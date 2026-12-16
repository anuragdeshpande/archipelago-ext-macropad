use archipelago_sdk::events::ExtensionEvent;
use archipelago_sdk::ipc::{read_message, write_message, IPCError, IPCMessage, IPCMessageKind};
use archipelago_sdk::traits::{ArchipelagoExtension, Context, HostCommand};
use std::error::Error;
use tokio::io::{stdin, stdout};
use tokio::sync::mpsc;

const ACTIVE_POLL_INTERVAL_MS: u64 = 140;
const IDLE_POLL_INTERVAL_MS: u64 = 1500;

/// Optional hint allowing an extension to slow background polling when no holds,
/// double-taps, or dial animations are in flight.
pub trait AdaptivePollExtension: ArchipelagoExtension {
    fn is_polling_idle(&self) -> bool {
        false
    }
}

/// Runs an Archipelago extension with a dedicated stdin reader task so `tokio::select!`
/// never cancels `read_message` mid-frame when an outbound `HostCommand` wakes the loop.
pub async fn run_cancel_safe<E: ArchipelagoExtension>(
    extension: E,
) -> Result<(), Box<dyn Error>> {
    run_cancel_safe_inner(extension, |_| false).await
}

/// Runs an extension implementing `AdaptivePollExtension` with demand-driven idle backoff.
pub async fn run_cancel_safe_adaptive<E: AdaptivePollExtension>(
    extension: E,
) -> Result<(), Box<dyn Error>> {
    run_cancel_safe_inner(extension, E::is_polling_idle).await
}

async fn run_cancel_safe_inner<E: ArchipelagoExtension>(
    mut extension: E,
    is_idle: fn(&E) -> bool,
) -> Result<(), Box<dyn Error>> {
    let mut reader = stdin();
    let mut writer = stdout();

    let (tx, mut rx) = mpsc::channel::<HostCommand>(2048);
    let mut ctx = Context::new(tx);

    let manifest = extension.manifest();
    let init_msg = IPCMessage {
        kind: IPCMessageKind::Handshake,
        request_id: None,
        method: Some("register_extension".to_string()),
        payload: Some(serde_json::to_value(&manifest)?),
        nonce: Some(format!("init-{}", manifest.id)),
        error: None,
    };
    write_message(&mut writer, &init_msg).await?;

    let ring_targets = extension.ring_targets();
    if !ring_targets.is_empty() {
        write_message(&mut writer, &IPCMessage::event("set_ring_targets", serde_json::to_value(&ring_targets)?)).await?;
    }
    if let Some(dock_widget) = extension.dock_widget() {
        write_message(&mut writer, &IPCMessage::event("set_dock_widget", serde_json::to_value(&dock_widget)?)).await?;
    }
    if let Some(live_activity) = extension.live_activity() {
        write_message(&mut writer, &IPCMessage::event("set_live_activity", serde_json::to_value(&live_activity)?)).await?;
    }
    if let Some(settings_pane) = extension.settings_pane() {
        write_message(&mut writer, &IPCMessage::event("set_settings_pane", serde_json::to_value(&settings_pane)?)).await?;
    }

    extension.on_start(&mut ctx).await;

    let (in_tx, mut in_rx) = mpsc::channel::<Result<IPCMessage, IPCError>>(256);
    let reader_handle = tokio::spawn(async move {
        loop {
            let res = read_message(&mut reader).await;
            let is_err = res.is_err();
            if in_tx.send(res).await.is_err() || is_err {
                break;
            }
        }
    });

    let mut next_poll_at = tokio::time::Instant::now()
        + std::time::Duration::from_millis(ACTIVE_POLL_INTERVAL_MS);

    loop {
        let poll_delay = if is_idle(&extension) {
            std::time::Duration::from_millis(IDLE_POLL_INTERVAL_MS)
        } else {
            std::time::Duration::from_millis(ACTIVE_POLL_INTERVAL_MS)
        };
        if next_poll_at > tokio::time::Instant::now() + poll_delay {
            next_poll_at = tokio::time::Instant::now() + poll_delay;
        }
        tokio::select! {
            biased;
            cmd_opt = rx.recv() => {
                if let Some(cmd) = cmd_opt {
                    let msg = command_to_ipc(cmd)?;
                    write_message(&mut writer, &msg).await?;
                }
            }
            inbound = in_rx.recv() => {
                let Some(msg_res) = inbound else { break; };
                match msg_res {
                    Ok(msg) => match msg.kind {
                        IPCMessageKind::Heartbeat => {
                            let nonce = msg.nonce.unwrap_or_else(|| "hb".to_string());
                            write_message(&mut writer, &IPCMessage::heartbeat_ack(nonce)).await?;
                        }
                        IPCMessageKind::Event => {
                            if let Some(mut payload) = msg.payload {
                                if let Some(obj) = payload.as_object_mut() {
                                    if !obj.contains_key("name") {
                                        if let Some(method) = &msg.method {
                                            obj.insert("name".to_string(), serde_json::Value::String(method.clone()));
                                        }
                                    }
                                }
                                let method = msg.method.unwrap_or_default();
                                let event = if matches!(
                                    method.as_str(),
                                    "host_hid_event"
                                        | "host_ble_event"
                                        | "host_frontmost_app_changed"
                                        | "host_dock_widgets_catalog"
                                        | "host_dock_widget_previews"
                                        | "host_icon_tiles"
                                        | "host_desktop_response"
                                ) {
                                    ExtensionEvent::Custom { event_name: method, payload }
                                } else {
                                    serde_json::from_value::<ExtensionEvent>(payload.clone())
                                        .unwrap_or(ExtensionEvent::Custom { event_name: method, payload })
                                };
                                extension.on_event(event, &mut ctx).await;
                            }
                        }
                        IPCMessageKind::Terminate => break,
                        _ => {}
                    },
                    Err(IPCError::StreamClosed) => break,
                    Err(err) => {
                        eprintln!("[macropad-runtime] IPC read error: {err}");
                        break;
                    }
                }
            }
            _ = tokio::time::sleep_until(next_poll_at) => {
                next_poll_at = tokio::time::Instant::now() + poll_delay;
                extension.on_event(
                    ExtensionEvent::Custom {
                        event_name: "__poll_tick".to_string(),
                        payload: serde_json::Value::Null,
                    },
                    &mut ctx,
                ).await;
            }
        }
    }

    reader_handle.abort();
    Ok(())
}

fn command_to_ipc(cmd: HostCommand) -> Result<IPCMessage, serde_json::Error> {
    let (method, payload) = match cmd {
        HostCommand::UpdateDockWidget { widget } => ("set_dock_widget", serde_json::to_value(widget)?),
        HostCommand::ClearDockWidget => ("clear_dock_widget", serde_json::json!({})),
        HostCommand::UpdateLiveActivity { activity } => ("set_live_activity", serde_json::to_value(activity)?),
        HostCommand::ClearLiveActivity => ("clear_live_activity", serde_json::json!({})),
        HostCommand::UpdateRingTargets { targets } => ("set_ring_targets", serde_json::to_value(targets)?),
        HostCommand::UpdateSettingsPane { pane } => ("set_settings_pane", serde_json::to_value(pane)?),
        HostCommand::ShowHud { message } => ("show_hud", serde_json::json!({ "message": message })),
        HostCommand::RequestScreenCapture { request } => {
            return Ok(IPCMessage::request("cap_req", "screen_capture", serde_json::to_value(request)?));
        }
        HostCommand::SubscribeCalendar { range_start_timestamp, range_end_timestamp } => (
            "subscribe_calendar",
            serde_json::json!({ "range_start_timestamp": range_start_timestamp, "range_end_timestamp": range_end_timestamp }),
        ),
        HostCommand::RequestCalendarSnapshot { range_start_timestamp, range_end_timestamp } => (
            "request_calendar_snapshot",
            serde_json::json!({ "range_start_timestamp": range_start_timestamp, "range_end_timestamp": range_end_timestamp }),
        ),
        HostCommand::OpenExternalUrl { url } => ("open_external_url", serde_json::json!({ "url": url })),
        HostCommand::ExpandDockWidget => ("expand_dock_widget", serde_json::json!({})),
        HostCommand::OpenCalendarApp { timestamp } => ("open_calendar_app", serde_json::json!({ "timestamp": timestamp })),
        HostCommand::RequestPermission { name } => ("request_permission", serde_json::json!({ "name": name })),
        HostCommand::StartElementPicker { request_id, mode } => (
            "start_element_picker",
            serde_json::json!({ "request_id": request_id, "mode": mode }),
        ),
        HostCommand::CancelElementPicker => ("cancel_element_picker", serde_json::json!({})),
        HostCommand::OpenExtensionSettings { extension_id } => (
            "open_extension_settings",
            serde_json::json!({ "extension_id": extension_id }),
        ),
        HostCommand::RawEvent { method, payload } => {
            return Ok(IPCMessage::event(method, payload));
        }
    };
    Ok(IPCMessage::event(method, payload))
}
