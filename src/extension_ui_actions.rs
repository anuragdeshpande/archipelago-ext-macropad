use crate::devices::ack05::{ACK05_BLE_HID_SERVICE_UUID, ACK05_BLE_VENDOR_SERVICE_UUID};
use crate::engine::switch_dial_mode;
use crate::extension::{MacroPadState, SyncMask};
use crate::extension_profile_actions::parse_profile_scope;
use crate::learning::{LearningPhase, LearningSession};
use crate::devices::is_virtual_device_id;
use crate::model::{
    preset_profile_for_device, ActionKind, ControlKind, DeviceConfig, MediaCommand, MouseOperation,
    PadNamePlacement, SystemOperation,
};
use crate::transport::HardwareTransportCommand;
use crate::ui::build_dial_mode_live_activity;
use archipelago_sdk::traits::Context;
use serde_json::{json, Value};

/// Splits a scoped per-device action identifier (`"dev:<device_id>:<sub_action>"`).
pub fn parse_device_action(action_id: &str) -> Option<(&str, &str)> {
    let rest = action_id.strip_prefix("dev:")?;
    let (device_id, sub) = rest.split_once(':')?;
    (!device_id.is_empty() && !sub.is_empty()).then_some((device_id, sub))
}

impl MacroPadState {
    pub async fn handle_value_changed(&mut self, action_id: &str, value: Value, ctx: &Context) -> SyncMask {
        if let Some(mask) = self.handle_brains_value_changed(action_id, &value, ctx).await {
            return mask;
        }
        if let Some((dev_id, sub)) = parse_device_action(action_id) {
            if let Some((prof_id, tail)) = parse_profile_scope(sub) {
                return self.handle_profile_value(dev_id, prof_id, tail, &value);
            }
            return self.handle_device_value_changed(dev_id, sub, value, ctx).await;
        }
        match action_id {
            "enable_toggle" => {
                if let Some(v) = value.as_bool() {
                    self.config.enabled = v;
                    if !v {
                        self.brains.shutdown().await;
                        if self.active_overlay_device_id.take().is_some() {
                            self.clear_keymap_overlay(ctx).await;
                        }
                    }
                    return SyncMask::ALL;
                }
            }
            "show_all_labels" => {
                if let Some(v) = value.as_bool() {
                    self.config.show_all_labels = v;
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "live_activity_toasts" => {
                if let Some(v) = value.as_bool() {
                    self.config.show_live_activity_toasts = v;
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "show_unconfigured_devices" => {
                if let Some(v) = value.as_bool() {
                    self.config.show_unconfigured_devices = v;
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "draft_virtual_pad_name" => {
                if let Some(name) = value.as_str() {
                    self.draft_virtual_pad.0 = name.into();
                    return SyncMask::NONE;
                }
            }
            "draft_virtual_pad_preset" => {
                if let Some(preset) = value.as_str() {
                    self.draft_virtual_pad.1 = preset.into();
                    return SyncMask::NONE;
                }
            }
            "import_config" => {
                if let Some(raw) = value.as_str() {
                    match self.store.import_config_json(raw) {
                        Ok(imported) => {
                            self.variables = crate::brains::VariableStore::from_map(imported.variables.clone());
                            if !imported.enabled || !imported.bundeck.enabled {
                                self.brains.shutdown().await;
                            }
                            self.config = imported;
                            self.exported_json_preview = None;
                            self.log_trace("CONFIG imported from JSON");
                            return SyncMask::ALL;
                        }
                        Err(err) => {
                            self.log_trace(format!("ERR import_config: {err}"));
                            return SyncMask::SURFACES;
                        }
                    }
                }
            }
            _ => {}
        }
        SyncMask::NONE
    }

    async fn handle_device_value_changed(&mut self, dev_id: &str, sub: &str, value: Value, ctx: &Context) -> SyncMask {
        let Some(dev_def) = self.device_definition_by_id(dev_id) else {
            return SyncMask::NONE;
        };
        match sub {
            "toggle_enabled" => {
                if let Some(v) = value.as_bool() {
                    self.config.ensure_device_config(&dev_def).enabled = v;
                    if !v && self.active_overlay_device_id.as_deref() == Some(dev_id) {
                        self.active_overlay_device_id = None;
                        self.clear_keymap_overlay(ctx).await;
                    }
                    return SyncMask::ALL;
                }
            }
            "display_brightness" => {
                if let Some(num) = value.as_f64() {
                    let pct = num.clamp(0.0, 100.0).round() as u8;
                    self.config.ensure_device_config(&dev_def).display_brightness = pct;
                    for (key, drv) in &self.drivers {
                        if drv.blueprint().id == dev_id {
                            self.send_transport_commands(&drv.set_brightness_commands(key, pct), ctx).await;
                        }
                    }
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "hold_threshold_ms" => {
                if let Some(ms) = value.as_f64() {
                    self.config.hold_threshold_ms = ms.clamp(100.0, 2000.0).round() as u64;
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "pick_app_profile_template" => {
                if let Some(bid) = value.as_str() {
                    let name = self.running_apps.iter()
                        .find(|(id, _)| id.eq_ignore_ascii_case(bid))
                        .map(|(_, n)| n.clone())
                        .unwrap_or_else(|| bid.rsplit('.').next().unwrap_or(bid).to_string());
                    self.draft_new_profiles.insert(dev_id.into(), (name, bid.into()));
                    return SyncMask::SURFACES;
                }
            }
            "draft_profile_name" => {
                if let Some(name) = value.as_str() {
                    let entry = self.draft_new_profiles.entry(dev_id.into()).or_default();
                    entry.0 = name.into();
                    return SyncMask::NONE;
                }
            }
            "draft_profile_bundle_id" => {
                if let Some(bid) = value.as_str() {
                    let entry = self.draft_new_profiles.entry(dev_id.into()).or_default();
                    entry.1 = bid.into();
                    return SyncMask::NONE;
                }
            }
            "custom_name" => {
                if let Some(raw) = value.as_str() {
                    let trimmed = raw.trim().to_string();
                    self.config.ensure_device_config(&dev_def).custom_name =
                        (!trimmed.is_empty()).then_some(trimmed.clone());
                    if is_virtual_device_id(dev_id) && !trimmed.is_empty() {
                        if let Some(vp) = self.config.virtual_pads.iter_mut().find(|p| p.id == dev_id) {
                            vp.name = trimmed;
                        }
                    }
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "name_placement" => {
                if let Some(raw) = value.as_str() {
                    self.config.ensure_device_config(&dev_def).name_placement = PadNamePlacement::parse(raw);
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "toggle_hotkey" => {
                return self.handle_device_toggle_hotkey(dev_id, &value);
            }
            _ => {}
        }
        SyncMask::NONE
    }

    pub async fn handle_button_clicked(&mut self, action_id: &str, ctx: &Context) -> SyncMask {
        if let Some(mask) = self.handle_overlay_button_clicked(action_id, ctx).await {
            return mask;
        }
        if let Some(mask) = self.handle_brains_button_clicked(action_id).await {
            return mask;
        }
        if let Some((dev_id, sub)) = parse_device_action(action_id) {
            if let Some((prof_id, tail)) = parse_profile_scope(sub) {
                return self.handle_profile_button(dev_id, prof_id, tail);
            }
            return self.handle_device_button_clicked(dev_id, sub, ctx).await;
        }

        match action_id {
            "scan_devices" | "ble_scan_start" => {
                let cmds = [
                    HardwareTransportCommand::RescanDevices,
                    HardwareTransportCommand::StartBleScan {
                        service_uuids: vec![ACK05_BLE_VENDOR_SERVICE_UUID.into(), ACK05_BLE_HID_SERVICE_UUID.into()],
                    },
                ];
                self.send_transport_commands(&cmds, ctx).await;
                ctx.send_raw_event("desktop_query_running_apps", json!({ "request_id": "scan-apps" })).await;
                let all_defs = self.registry.all_cloned();
                let attached = self.transports.attached_devices();
                let configured_len = attached.iter().filter(|d| self.is_attached_device_configured(d, &all_defs)).count();
                let unconfigured_len = attached.len().saturating_sub(configured_len);
                self.scan_status = Some(if configured_len == 0 && unconfigured_len == 0 {
                    "Scanning USB & paired Bluetooth devices… Ensure Input Monitoring and Bluetooth permissions are granted above.".into()
                } else if configured_len == 0 && !self.config.show_unconfigured_devices {
                    format!(
                        "No configured macropad found · {unconfigured_len} unconfigured paired device(s) hidden."
                    )
                } else if configured_len == 0 {
                    format!("Found {unconfigured_len} unconfigured paired device(s) ready to calibrate.")
                } else if unconfigured_len > 0 && !self.config.show_unconfigured_devices {
                    format!(
                        "Rescanned hardware · {configured_len} configured device(s) connected ({unconfigured_len} unconfigured hidden)."
                    )
                } else {
                    format!("Rescanned hardware · {configured_len} configured device(s) connected.")
                });
                self.log_trace("SCAN hardware rescan + paired BLE refresh requested");
                SyncMask::SURFACES
            }
            "refresh_running_apps" => {
                ctx.send_raw_event("desktop_query_running_apps", json!({ "request_id": "refresh-apps" })).await;
                SyncMask::NONE
            }
            "toggle_offline_preview" => {
                self.offline_preview = !self.offline_preview;
                SyncMask::SURFACES
            }
            "add_virtual_pad" => {
                let (name, preset) = self.draft_virtual_pad.clone();
                self.add_virtual_pad(&name, &preset)
            }
            "start_open_learning" => {
                self.onboarding.active = true;
                self.onboarding.step = 3;
                self.onboarding.device_id = None;
                self.learning = LearningSession::new_open_ended();
                self.learning.discover_next_control(None, ControlKind::Button);
                SyncMask::SURFACES
            }
            "cancel_learning" => {
                self.onboarding.active = false;
                self.learning = LearningSession::from_blueprint(&self.learning_target_device());
                SyncMask::SURFACES
            }
            "learn_capture_baseline" => {
                self.learning = LearningSession::from_blueprint(&self.learning_target_device());
                self.learning.advance_next();
                SyncMask::SURFACES
            }
            "learn_next" => {
                let target = self.learning_target_device();
                if matches!(self.learning.phase(), LearningPhase::CapturingBaseline) {
                    self.learning.advance_next();
                } else if target.controls.is_empty() && self.learning.audit_coverage(&target).verified_control_ids.is_empty() {
                    self.learning.discover_next_control(None, ControlKind::Button);
                } else {
                    self.learning.advance_next();
                    if matches!(self.learning.phase(), LearningPhase::Completed) {
                        self.finalize_learned_device();
                        self.onboarding.active = false;
                    }
                }
                SyncMask::SURFACES
            }
            "onboarding_finish" => {
                self.onboarding.active = false;
                self.config.onboarding_completed = true;
                SyncMask::CONFIG_AND_SURFACES
            }
            "export_config" => {
                if let Ok(json) = self.store.export_config_json(&self.config) {
                    self.exported_json_preview = Some(json);
                    SyncMask::SURFACES
                } else {
                    SyncMask::NONE
                }
            }
            "reset_defaults" => {
                if let Ok(defaults) = self.store.reset_to_defaults() {
                    self.config = defaults;
                    self.exported_json_preview = None;
                    self.editor_folder_stacks.clear();
                    self.log_trace("CONFIG reset to clean defaults");
                    SyncMask::ALL
                } else {
                    SyncMask::NONE
                }
            }
            "clear_diagnostics" => {
                self.diagnostics_logs.clear();
                SyncMask::SURFACES
            }
            _ => SyncMask::NONE,
        }
    }

    async fn handle_device_button_clicked(&mut self, dev_id: &str, sub: &str, ctx: &Context) -> SyncMask {
        let Some(dev_def) = self.device_definition_by_id(dev_id) else {
            return SyncMask::NONE;
        };
        if let Some(ctrl_id) = sub.strip_prefix("select_control:") {
            self.selected_controls.insert(dev_id.to_string(), ctrl_id.to_string());
            return SyncMask::SURFACES;
        }
        if let Some(preset_id) = sub.strip_prefix("apply_preset:") {
            if let Some(preset) = preset_profile_for_device(preset_id, &dev_def) {
                let cfg = self.config.ensure_device_config(&dev_def);
                if let Some(existing) = cfg.profiles.iter_mut().find(|p| p.id == preset.id) {
                    *existing = preset;
                } else {
                    cfg.profiles.push(preset);
                }
                return SyncMask::ALL;
            }
            return SyncMask::NONE;
        }
        match sub {
            "add_app_profile" => self.add_application_profile(dev_id),
            "duplicate_virtual_pad" => self.duplicate_virtual_pad(dev_id),
            "delete_virtual_pad" => self.delete_virtual_pad(dev_id, ctx).await,
            "start_learning" => {
                self.onboarding.active = true;
                self.onboarding.step = 3;
                self.onboarding.device_id = Some(dev_id.to_string());
                self.learning = LearningSession::from_blueprint(&dev_def);
                SyncMask::SURFACES
            }
            "reset_device" => {
                self.config.devices.insert(dev_id.to_string(), DeviceConfig::clean_for_device(&dev_def));
                self.editor_folder_stacks.retain(|(d, _), _| d != dev_id);
                self.log_trace(format!("RESET device bindings for {dev_id}"));
                SyncMask::ALL
            }
            "cycle_dial_mode" => {
                let cfg = self.config.ensure_device_config(&dev_def);
                if let Some((mid, mname)) = switch_dial_mode(cfg, None) {
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_dial_mode_live_activity(&mid, &mname)).await;
                    }
                    SyncMask::CONFIG_AND_SURFACES
                } else {
                    SyncMask::NONE
                }
            }
            _ => SyncMask::NONE,
        }
    }
}

pub fn parse_media_command(id: &str) -> Option<MediaCommand> {
    Some(match id {
        "play_pause" => MediaCommand::PlayPause,
        "next_track" => MediaCommand::NextTrack,
        "previous_track" => MediaCommand::PreviousTrack,
        "volume_up" => MediaCommand::VolumeUp,
        "volume_down" => MediaCommand::VolumeDown,
        "mute" => MediaCommand::Mute,
        _ => return None,
    })
}

pub fn parse_mouse_op(id: &str) -> Option<MouseOperation> {
    Some(match id {
        "left_click" => MouseOperation::LeftClick,
        "right_click" => MouseOperation::RightClick,
        "middle_click" => MouseOperation::MiddleClick,
        "double_click" => MouseOperation::DoubleClick,
        "scroll_up" => MouseOperation::ScrollUp,
        "scroll_down" => MouseOperation::ScrollDown,
        _ => return None,
    })
}

pub fn parse_system_op(id: &str) -> Option<SystemOperation> {
    Some(match id {
        "mission_control" => SystemOperation::MissionControl,
        "app_expose" => SystemOperation::AppExpose,
        "show_desktop" => SystemOperation::ShowDesktop,
        "switch_monitor" => SystemOperation::SwitchMonitor,
        "brightness_up" => SystemOperation::DisplayBrightnessUp,
        "brightness_down" => SystemOperation::DisplayBrightnessDown,
        _ => return None,
    })
}

pub fn parse_shortcut_value(shortcut: &Value) -> Option<ActionKind> {
    let display = shortcut.get("display_string").or_else(|| shortcut.get("displayString")).and_then(Value::as_str)?.trim();
    if display.is_empty() { return Some(ActionKind::Disabled); }
    let key = display.chars().last().map(|c| c.to_ascii_lowercase().to_string()).unwrap_or_else(|| "a".into());
    let modifiers = [('⌘', "command"), ('⇧', "shift"), ('⌥', "option"), ('⌃', "control")]
        .into_iter()
        .filter(|(sym, _)| display.contains(*sym))
        .map(|(_, name)| name.to_string())
        .collect();
    Some(ActionKind::Shortcut { key, modifiers })
}
