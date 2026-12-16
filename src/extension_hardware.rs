use crate::devices::ack05::ACK05_VENDOR_USAGE_PAGE;
use crate::devices::{driver_for_device, ELGATO_VENDOR_ID};
use crate::engine::{active_bindings, ActionEngine, EngineOutcome};
use crate::extension::{MacroPadState, SyncMask};
use crate::learning::{LearningFrameOutcome, LearningPhase};
use crate::model::{DeviceConfig, DeviceTelemetry, TransportKind};
use crate::transport::manager::AttachOutcome;
use crate::transport::{parse_host_event, HardwareTransportCommand, HardwareTransportEvent};
use crate::ui::{
    build_connection_live_activity, build_dial_mode_live_activity, build_low_battery_live_activity,
};
use archipelago_sdk::traits::Context;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

impl MacroPadState {
    pub fn handle_frontmost_app_changed(&mut self, bundle_id: Option<&str>, app_name: Option<&str>) -> SyncMask {
        let mut any_changed = false;
        let attached_keys: Vec<String> = self.drivers.keys().cloned().collect();
        for key in attached_keys {
            let dev_id = self.drivers[&key].blueprint().id;
            if let Some(dev_cfg) = self.config.devices.get_mut(&dev_id) {
                let eng = self.engines.entry(key).or_default();
                if eng.set_frontmost_app_with_name(bundle_id, app_name, dev_cfg) {
                    any_changed = true;
                }
            }
        }
        let vpad_ids: Vec<String> = self.config.virtual_pads.iter().map(|p| p.id.clone()).collect();
        for vpad_id in vpad_ids {
            if let Some(dev_cfg) = self.config.devices.get_mut(&vpad_id) {
                let mut tmp = ActionEngine::new();
                if tmp.set_frontmost_app_with_name(bundle_id, app_name, dev_cfg) {
                    self.editor_folder_stacks.retain(|(d, _), _| d != &vpad_id);
                    any_changed = true;
                }
            }
        }
        if any_changed {
            self.log_trace(format!("APP -> {}", bundle_id.or(app_name).unwrap_or("unknown")));
            SyncMask::ALL
        } else {
            SyncMask::NONE
        }
    }

    pub async fn sync_device_lcd_layer(&mut self, ctx: &Context) {
        if !self.config.enabled {
            return;
        }
        let keys: Vec<String> = self.drivers.keys().cloned().collect();
        for key in keys {
            let Some(drv) = self.drivers.get(&key) else { continue; };
            let bp = drv.blueprint();
            if !bp.controls.iter().any(|c| c.has_display_lcd) {
                continue;
            }
            let default_cfg = DeviceConfig::clean_for_device(&bp);
            let dev_cfg = self.config.device_config(&bp.id).unwrap_or(&default_cfg);
            if !dev_cfg.enabled {
                continue;
            }
            let fstack = self.engines.get(&key).map(ActionEngine::folder_stack).unwrap_or(&[]);
            let btn_count = bp.controls.iter().filter(|c| c.kind == crate::model::ControlKind::Button).count().max(1);
            let key_number_offset = fstack.last().map(|f| f.page_index * btn_count).unwrap_or(0);
            if let Some(bindings) = active_bindings(dev_cfg, fstack) {
                let slots = drv.render_lcd_jpegs_with_live_state(
                    bindings,
                    &bp,
                    &self.dock_widget_previews,
                    &self.custom_icon_tiles,
                    key_number_offset,
                    &self.live_tile_states,
                );
                let mut cmds = Vec::new();
                for (slot_idx, jpeg) in slots {
                    if self.last_lcd_frames.get(&(key.clone(), slot_idx)) != Some(&jpeg) {
                        cmds.extend(drv.encode_lcd_slot_commands(&key, slot_idx, &jpeg));
                        self.last_lcd_frames.insert((key.clone(), slot_idx), jpeg);
                    }
                }
                if !cmds.is_empty() {
                    self.send_transport_commands(&cmds, ctx).await;
                }
            }
        }
    }

    pub async fn poll_runtime_tick(&mut self, ctx: &Context) -> SyncMask {
        let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        let mut mask = SyncMask::NONE;

        let attached = self.transports.attached_devices().into_iter().cloned().collect::<Vec<_>>();
        let keys: Vec<String> = self.drivers.keys().cloned().collect();
        for key in keys {
            let Some(drv) = self.drivers.get(&key) else { continue; };
            let dial_now = drv.active_dial_direction().is_some();
            let dial_was = self.dial_pulse_visible.get(&key).copied().unwrap_or(false);
            if dial_was && !dial_now {
                self.dial_pulse_visible.insert(key.clone(), false);
                mask.overlay = true;
            } else if dial_now {
                self.dial_pulse_visible.insert(key.clone(), true);
            }

            let dev_id = drv.blueprint().id;
            let transport_kind = attached.iter().find(|d| d.device_key == key).map(|d| d.transport);
            let poll_interval_ms: u64 = if self.transports.battery_for(&key).is_none() {
                match self.battery_poll_attempts.get(&key).copied().unwrap_or(0) {
                    0 => 2_000,
                    1 => 5_000,
                    2 => 15_000,
                    _ => 60_000,
                }
            } else {
                60_000
            };
            let last_poll = self.last_battery_poll_ms.get(&key).copied().unwrap_or(0);
            let dev_enabled = self.config.devices.get(&dev_id).is_none_or(|c| c.enabled);
            if self.config.enabled && dev_enabled && now_ms.saturating_sub(last_poll) >= poll_interval_ms {
                if let Some(transport) = transport_kind {
                    let poll_cmds = drv.battery_poll_commands(&key, transport);
                    if !poll_cmds.is_empty() {
                        self.last_battery_poll_ms.insert(key.clone(), now_ms);
                        *self.battery_poll_attempts.entry(key.clone()).or_insert(0) += 1;
                        self.send_transport_commands(&poll_cmds, ctx).await;
                    }
                }
            }

            let Some(dev_cfg) = self.config.devices.get_mut(&dev_id) else { continue; };
            let hold_ms = self.config.hold_threshold_ms;
            let global_enabled = self.config.enabled;
            let outcomes = self.engines.entry(key).or_default().poll_holds(now_ms, global_enabled, hold_ms, dev_cfg);
            for outcome in outcomes {
                let m = self.dispatch_outcome(outcome, ctx).await;
                mask.persist |= m.persist;
                mask.lcd |= m.lcd;
                mask.surfaces |= m.surfaces;
                mask.overlay |= m.overlay;
            }
        }
        let _ = self
            .brains
            .maybe_idle_shutdown(now_ms, self.config.bundeck.idle_shutdown_secs)
            .await;
        mask
    }

    pub async fn handle_hardware_event(&mut self, event_name: &str, payload: &Value, ctx: &Context) -> SyncMask {
        let Some(hw_event) = parse_host_event(event_name, payload) else {
            return SyncMask::NONE;
        };

        match hw_event {
            HardwareTransportEvent::DeviceAttached { device } => {
                match self.transports.attach_or_replace(&device) {
                    AttachOutcome::IgnoredDuplicate => return SyncMask::NONE,
                    AttachOutcome::Replaced(old_key) => {
                        self.drivers.remove(&old_key);
                        self.engines.remove(&old_key);
                        self.telemetry_by_key.remove(&old_key);
                        self.dial_pulse_visible.remove(&old_key);
                        self.last_lcd_frames.retain(|(k, _), _| k != &old_key);
                    }
                    AttachOutcome::Inserted => {}
                }
                if let Some(existing_drv) = self.drivers.get(&device.device_key) {
                    let bp = existing_drv.blueprint();
                    let dev_cfg = self.config.device_config(&bp.id);
                    if !device.device_key.starts_with("hid-") && device.transport == TransportKind::BluetoothLe
                        && !device.service_uuids.is_empty()
                        && self.config.enabled && dev_cfg.is_none_or(|c| c.enabled)
                    {
                        let writes: Vec<_> = existing_drv
                            .init_commands(&device.device_key, device.transport)
                            .into_iter()
                            .filter(|c| !matches!(c, HardwareTransportCommand::ConnectBleDevice { .. }))
                            .collect();
                        self.send_transport_commands(&writes, ctx).await;
                    }
                    return SyncMask::NONE;
                }
                self.log_trace(format!(
                    "ATTACH {} ({:04X}:{:04X}) via {:?}",
                    device.name, device.vendor_id, device.product_id, device.transport
                ));
                let (bp, is_configured) = if let Some(drv) = driver_for_device(&device, &self.registry) {
                    let bp = drv.blueprint();
                    let dev_cfg = self.config.ensure_device_config(&bp).clone();
                    let allow_init = !device.device_key.starts_with("hid-")
                        || (device.transport != TransportKind::BluetoothLe
                            && device.usage_page.is_none_or(|p| p == ACK05_VENDOR_USAGE_PAGE || device.vendor_id == ELGATO_VENDOR_ID));
                    if allow_init && self.config.enabled && dev_cfg.enabled {
                        self.send_transport_commands(&drv.init_commands(&device.device_key, device.transport), ctx).await;
                        if dev_cfg.display_brightness != 80 {
                            self.send_transport_commands(&drv.set_brightness_commands(&device.device_key, dev_cfg.display_brightness), ctx).await;
                        }
                    }
                    self.drivers.insert(device.device_key.clone(), drv);
                    self.engines.entry(device.device_key.clone()).or_insert_with(ActionEngine::new);
                    (bp, true)
                } else {
                    self.log_trace(format!(
                        "ATTACH (unconfigured) {} ({:04X}:{:04X})",
                        device.name, device.vendor_id, device.product_id
                    ));
                    (self.definition_for_attached(&device), false)
                };

                self.selected_controls
                    .entry(bp.id.clone())
                    .or_insert_with(|| bp.controls.first().map(|c| c.id.clone()).unwrap_or_else(|| "k1".into()));
                self.last_lcd_frames.retain(|(k, _), _| k != &device.device_key);

                let (battery_percent, is_charging) = self
                    .transports
                    .battery_for(&device.device_key)
                    .map(|(p, c)| (Some(p), c))
                    .unwrap_or((None, false));
                self.telemetry_by_key.insert(
                    device.device_key.clone(),
                    DeviceTelemetry {
                        device_id: bp.id,
                        device_name: device.name.clone(),
                        connected: true,
                        transport: device.transport,
                        battery_percent,
                        is_charging,
                        firmware_version: device.firmware_version,
                    },
                );
                if is_configured {
                    self.scan_status = Some(format!("Connected: {}", device.name));
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_connection_live_activity(&device.name, true)).await;
                    }
                }
                SyncMask::LCD_AND_SURFACES
            }
            HardwareTransportEvent::DeviceDetached { device_key } => {
                let had = self.transports.attached_devices().into_iter().find(|d| d.device_key == device_key).map(|d| d.name.clone());
                let detached_bp_id = self.drivers.get(&device_key).map(|d| d.blueprint().id);
                self.transports.handle_event(&HardwareTransportEvent::DeviceDetached { device_key: device_key.clone() });
                let Some(name) = had else {
                    return SyncMask::NONE;
                };
                self.drivers.remove(&device_key);
                self.engines.remove(&device_key);
                self.telemetry_by_key.remove(&device_key);
                self.dial_pulse_visible.remove(&device_key);
                self.low_battery_alerted.remove(&device_key);
                self.last_battery_poll_ms.remove(&device_key);
                self.battery_poll_attempts.remove(&device_key);
                self.last_lcd_frames.retain(|(k, _), _| k != &device_key);
                self.log_trace(format!("DETACH {device_key}"));
                let detached_is_configured = detached_bp_id.is_some();
                if let Some(bp_id) = detached_bp_id {
                    if self.active_overlay_device_id.as_deref() == Some(bp_id.as_str())
                        && !self.drivers.values().any(|d| d.blueprint().id == bp_id)
                    {
                        self.active_overlay_device_id = None;
                        self.clear_keymap_overlay(ctx).await;
                    }
                }
                if detached_is_configured {
                    let all_defs = self.registry.all_cloned();
                    if !self
                        .transports
                        .attached_devices()
                        .iter()
                        .any(|d| self.is_attached_device_configured(d, &all_defs))
                    {
                        self.scan_status = Some(format!("Disconnected: {name}"));
                    }
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_connection_live_activity(&name, false)).await;
                    }
                }
                SyncMask::SURFACES
            }
            HardwareTransportEvent::BleReady { device_key, service_uuids } => {
                let has_vendor = service_uuids.iter().any(|s| s.eq_ignore_ascii_case("FFE0") || s.contains("FFE0"));
                if !has_vendor {
                    return SyncMask::NONE;
                }
                self.log_trace(format!("BLE READY [{device_key}] services={service_uuids:?}"));
                if let Some(drv) = self.drivers.get(&device_key) {
                    let bp = drv.blueprint();
                    let dev_cfg = self.config.device_config(&bp.id);
                    if self.config.enabled && dev_cfg.is_none_or(|c| c.enabled) {
                        let writes: Vec<_> = drv
                            .init_commands(&device_key, TransportKind::BluetoothLe)
                            .into_iter()
                            .filter(|c| !matches!(c, HardwareTransportCommand::ConnectBleDevice { .. }))
                            .collect();
                        self.send_transport_commands(&writes, ctx).await;
                    }
                }
                SyncMask::NONE
            }
            HardwareTransportEvent::BatteryUpdated { device_key, percent, is_charging } => {
                self.transports.handle_event(&HardwareTransportEvent::BatteryUpdated { device_key: device_key.clone(), percent, is_charging });
                self.update_battery(&device_key, percent, is_charging, ctx).await;
                SyncMask::SURFACES
            }
            HardwareTransportEvent::SleepWakeRecovered => {
                self.log_trace("WAKE sleep_wake_recovered");
                let attached = self.transports.attached_devices();
                for (key, drv) in &self.drivers {
                    if let Some(info) = attached.iter().find(|d| d.device_key == *key) {
                        let allow_init = !info.device_key.starts_with("hid-")
                            || (info.transport != TransportKind::BluetoothLe
                                && info.usage_page.is_none_or(|p| p == ACK05_VENDOR_USAGE_PAGE || info.vendor_id == ELGATO_VENDOR_ID));
                        if allow_init {
                            self.send_transport_commands(&drv.init_commands(key, info.transport), ctx).await;
                        }
                    }
                }
                self.send_transport_commands(&self.transports.ble_reconnect_commands(), ctx).await;
                self.last_lcd_frames.clear();
                SyncMask::LCD
            }
            HardwareTransportEvent::InputReport { device_key, packet } => {
                self.handle_input_report(&device_key, packet.report_id, &packet.payload, ctx).await
            }
            HardwareTransportEvent::BleStateChanged { state } => {
                self.transports.handle_event(&HardwareTransportEvent::BleStateChanged { state: state.clone() });
                self.log_trace(format!("BLE state -> {state}"));
                SyncMask::NONE
            }
        }
    }

    async fn handle_input_report(&mut self, device_key: &str, report_id: u8, payload: &[u8], ctx: &Context) -> SyncMask {
        let hex = payload.iter().take(24).map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" ");
        self.log_trace(format!("HID/BLE [{device_key}] id=0x{report_id:02X} [{hex}]"));

        if self.onboarding.active
            && matches!(self.learning.phase(), LearningPhase::CapturingBaseline | LearningPhase::AwaitingControl { .. })
        {
            if let Some(drv) = self.drivers.get_mut(device_key) {
                let _ = drv.decode_report(report_id, payload);
                if drv.active_dial_direction().is_some() {
                    self.dial_pulse_visible.insert(device_key.to_string(), true);
                }
            }
            let outcome = self.learning.ingest_frame(report_id, payload);
            self.log_trace(format!("LEARN -> {outcome:?}"));
            if matches!(outcome, LearningFrameOutcome::ReleaseVerified { .. }) {
                self.learning.advance_next();
                if matches!(self.learning.phase(), LearningPhase::Completed) {
                    self.finalize_learned_device();
                }
            }
            return SyncMask::SURFACES;
        }

        let Some((decoded, bp, dial_dir)) = self.drivers.get_mut(device_key).map(|d| (d.decode_report(report_id, payload), d.blueprint(), d.active_dial_direction())) else {
            return SyncMask::NONE;
        };
        if dial_dir.is_some() {
            self.dial_pulse_visible.insert(device_key.to_string(), true);
        }

        let mut mask = if decoded.events.is_empty() { SyncMask::NONE } else { SyncMask::OVERLAY };
        if let Some(bat) = decoded.battery_percent {
            if self.update_battery(device_key, bat, decoded.is_charging.unwrap_or(false), ctx).await {
                mask.surfaces = true;
            }
        }

        let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        if !decoded.events.is_empty() && self.active_overlay_device_id.is_none() {
            let continuous_only = decoded.events.iter().all(|ev| {
                matches!(
                    ev,
                    crate::model::NormalizedInputEvent::EncoderTick { .. }
                        | crate::model::NormalizedInputEvent::TouchSlide { .. }
                )
            });
            if !continuous_only {
                mask.surfaces = true;
            }
        }
        let global_enabled = self.config.enabled;
        let hold_ms = self.config.hold_threshold_ms;
        self.config.ensure_device_config(&bp);

        for norm_ev in &decoded.events {
            self.log_trace(format!("EVENT [{}] {norm_ev:?}", bp.id));
        }

        let (outcomes, folder_path) = {
            let dev_cfg = self.config.devices.get_mut(&bp.id).expect("ensured");
            let engine = self.engines.entry(device_key.to_string()).or_default();
            let mut all = Vec::new();
            for norm_ev in &decoded.events {
                let ev_ctrl = norm_ev.control_id().to_string();
                for out in engine.handle_event(norm_ev, now_ms, global_enabled, hold_ms, dev_cfg) {
                    all.push((ev_ctrl.clone(), out));
                }
            }
            (all, engine.folder_stack().to_vec())
        };
        for (ev_ctrl, outcome) in outcomes {
            if matches!(outcome, EngineOutcome::FolderChanged { .. }) {
                if let Some(dev_cfg) = self.config.devices.get(&bp.id) {
                    if let Some(p) = crate::engine::active_profile(dev_cfg) {
                        self.editor_folder_stacks.insert((bp.id.clone(), p.id.clone()), folder_path.clone());
                    }
                }
            }
            let m = self
                .dispatch_outcome_with_control(Some(&bp.id), Some(&ev_ctrl), outcome, ctx)
                .await;
            mask.persist |= m.persist;
            mask.lcd |= m.lcd;
            mask.surfaces |= m.surfaces;
            mask.overlay |= m.overlay;
        }
        mask
    }

    pub async fn dispatch_outcome(&mut self, outcome: EngineOutcome, ctx: &Context) -> SyncMask {
        self.dispatch_outcome_for_device(None, outcome, ctx).await
    }

    pub async fn dispatch_outcome_for_device(
        &mut self,
        dev_id: Option<&str>,
        outcome: EngineOutcome,
        ctx: &Context,
    ) -> SyncMask {
        self.dispatch_outcome_with_control(dev_id, None, outcome, ctx).await
    }

    pub async fn dispatch_outcome_with_control(
        &mut self,
        dev_id: Option<&str>,
        ctrl_id: Option<&str>,
        outcome: EngineOutcome,
        ctx: &Context,
    ) -> SyncMask {
        match outcome {
            EngineOutcome::DispatchAction(action) => {
                if matches!(
                    action,
                    crate::model::ActionKind::PluginAction { .. }
                        | crate::model::ActionKind::Flow { .. }
                        | crate::model::ActionKind::VariableOp { .. }
                ) {
                    return self.dispatch_brains_action(dev_id, ctrl_id, action, ctx).await;
                }
                self.log_trace(format!("ACTION {action:?}"));
                if let Some((method, payload)) = crate::engine::action_to_ipc(&action) {
                    ctx.send_raw_event(method, payload).await;
                }
                SyncMask::NONE
            }
            EngineOutcome::DialModeSwitched { mode_id, mode_name } => {
                if self.config.show_live_activity_toasts {
                    ctx.update_live_activity(build_dial_mode_live_activity(&mode_id, &mode_name)).await;
                }
                SyncMask::CONFIG_AND_SURFACES
            }
            EngineOutcome::FolderChanged { path } => {
                self.log_trace(format!("FOLDER -> {path:?}"));
                SyncMask::LCD_AND_SURFACES
            }
            EngineOutcome::ToggleKeyMapOverlay => {
                if let Some(id) = dev_id {
                    self.toggle_overlay_for_device(id, ctx).await
                } else {
                    SyncMask::NONE
                }
            }
            EngineOutcome::ToggleRadialRing => {
                self.log_trace("RING toggle_radial_ring");
                ctx.send_raw_event("toggle_radial_ring", json!({})).await;
                SyncMask::NONE
            }
        }
    }

    async fn update_battery(&mut self, device_key: &str, percent: u8, is_charging: bool, ctx: &Context) -> bool {
        let clamped = percent.min(100);
        let prev = self.transports.battery_for(device_key);
        let changed = prev != Some((clamped, is_charging));
        self.transports.set_battery(device_key, clamped, is_charging);
        self.battery_poll_attempts.remove(device_key);
        if changed {
            self.log_trace(format!("BATTERY [{device_key}] {clamped}% charging={is_charging}"));
        }
        if let Some(t) = self.telemetry_by_key.get_mut(device_key) {
            t.battery_percent = Some(clamped);
            t.is_charging = is_charging;
            if clamped <= 15 && !is_charging && self.low_battery_alerted.insert(device_key.into()) {
                ctx.update_live_activity(build_low_battery_live_activity(&t.device_name, clamped)).await;
            } else if clamped > 20 || is_charging {
                self.low_battery_alerted.remove(device_key);
            }
        }
        changed
    }
}
