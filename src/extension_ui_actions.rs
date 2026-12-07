use crate::devices::ack05::ACK05_BLE_HID_SERVICE_UUID;
use crate::engine::{switch_dial_mode, switch_layer};
use crate::extension::{MacroPadState, SyncMask};
use crate::learning::{LearningPhase, LearningSession};
use crate::model::{
    preset_profile_for_device, ActionKind, ControlKind, DeviceConfig, MediaCommand, MouseOperation,
    SystemOperation,
};
use crate::transport::HardwareTransportCommand;
use crate::ui::{build_dial_mode_live_activity, build_layer_live_activity};
use archipelago_sdk::traits::Context;
use serde_json::Value;

/// Splits a scoped per-device action identifier (`"dev:<device_id>:<sub_action>"`).
pub fn parse_device_action(action_id: &str) -> Option<(&str, &str)> {
    let rest = action_id.strip_prefix("dev:")?;
    let (device_id, sub) = rest.split_once(':')?;
    (!device_id.is_empty() && !sub.is_empty()).then_some((device_id, sub))
}

impl MacroPadState {
    pub async fn handle_value_changed(&mut self, action_id: &str, value: Value, ctx: &Context) -> SyncMask {
        if let Some((dev_id, sub)) = parse_device_action(action_id) {
            return self.handle_device_value_changed(dev_id, sub, value, ctx).await;
        }
        match action_id {
            "enable_toggle" => {
                if let Some(v) = value.as_bool() {
                    self.config.enabled = v;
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
            "import_config" => {
                if let Some(raw) = value.as_str() {
                    match self.store.import_config_json(raw) {
                        Ok(imported) => {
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
                    return SyncMask::ALL;
                }
            }
            "orientation_changed" => {
                let deg = value.as_str().and_then(|s| s.parse::<u16>().ok()).or_else(|| value.as_u64().map(|n| n as u16));
                if let Some(d) = deg {
                    self.config.ensure_device_config(&dev_def).orientation_degrees = (d % 360) / 90 * 90;
                    return SyncMask::CONFIG_AND_SURFACES;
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
            "select_profile" => {
                if let Some(id) = value.as_str() {
                    let cfg = self.config.ensure_device_config(&dev_def);
                    if cfg.profiles.iter().any(|p| p.id == id) {
                        cfg.active_profile_id = id.into();
                        return SyncMask::ALL;
                    }
                }
            }
            "select_layer" => {
                let cfg = self.config.ensure_device_config(&dev_def);
                if let Some((lid, lname)) = value.as_str().and_then(|id| switch_layer(cfg, Some(id))) {
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_layer_live_activity(&lid, &lname)).await;
                    }
                    return SyncMask::ALL;
                }
            }
            "select_dial_mode" => {
                let cfg = self.config.ensure_device_config(&dev_def);
                if let Some((mid, mname)) = value.as_str().and_then(|id| switch_dial_mode(cfg, Some(id))) {
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_dial_mode_live_activity(&mid, &mname)).await;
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
            "edit_control_label" => {
                if let Some(label) = value.as_str() {
                    let trimmed = label.trim().to_string();
                    self.mutate_binding(dev_id, |b| b.custom_label = (!trimmed.is_empty()).then_some(trimmed));
                    return SyncMask::ALL;
                }
            }
            "edit_control_action_kind" => {
                if let Some(kind_id) = value.as_str() {
                    let action = Self::default_action_for_kind(kind_id);
                    self.mutate_binding(dev_id, |b| b.primary_action = action);
                    return SyncMask::ALL;
                }
            }
            "edit_control_media_cmd" => {
                if let Some(cmd) = value.as_str().and_then(parse_media_command) {
                    self.mutate_binding(dev_id, |b| b.primary_action = ActionKind::MediaControl { command: cmd });
                    return SyncMask::ALL;
                }
            }
            "edit_control_mouse_op" => {
                if let Some(op) = value.as_str().and_then(parse_mouse_op) {
                    self.mutate_binding(dev_id, |b| b.primary_action = ActionKind::Mouse { operation: op });
                    return SyncMask::ALL;
                }
            }
            "edit_control_system_op" => {
                if let Some(op) = value.as_str().and_then(parse_system_op) {
                    self.mutate_binding(dev_id, |b| b.primary_action = ActionKind::SystemAction { action: op });
                    return SyncMask::ALL;
                }
            }
            "edit_control_target" => {
                if let Some(target) = value.as_str() {
                    let val = target.trim().to_string();
                    self.mutate_binding(dev_id, |b| match &mut b.primary_action {
                        ActionKind::LaunchApp { app_identifier } => *app_identifier = val,
                        ActionKind::OpenUrl { url } => *url = val,
                        _ => {}
                    });
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            _ => {}
        }
        SyncMask::NONE
    }

    pub async fn handle_button_clicked(&mut self, action_id: &str, ctx: &Context) -> SyncMask {
        if let Some((dev_id, sub)) = parse_device_action(action_id) {
            return self.handle_device_button_clicked(dev_id, sub, ctx).await;
        }

        match action_id {
            "scan_devices" | "ble_scan_start" => {
                let cmds = [
                    HardwareTransportCommand::RescanDevices,
                    HardwareTransportCommand::StartBleScan {
                        service_uuids: vec![ACK05_BLE_HID_SERVICE_UUID.into()],
                    },
                ];
                self.send_transport_commands(&cmds, ctx).await;
                let attached_len = self.transports.attached_devices().len();
                self.scan_status = Some(if attached_len == 0 {
                    "Scanning USB & Bluetooth devices… Ensure Input Monitoring and Bluetooth permissions are granted above.".into()
                } else {
                    format!("Rescanned hardware · {attached_len} device(s) connected.")
                });
                self.log_trace("SCAN hardware rescan + BLE scan requested");
                SyncMask::SURFACES
            }
            "toggle_offline_preview" => {
                self.offline_preview = !self.offline_preview;
                SyncMask::SURFACES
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
            "start_learning" => {
                self.onboarding.active = true;
                self.onboarding.step = 3;
                self.onboarding.device_id = Some(dev_id.to_string());
                self.learning = LearningSession::from_blueprint(&dev_def);
                SyncMask::SURFACES
            }
            "reset_device" => {
                self.config.devices.insert(dev_id.to_string(), DeviceConfig::clean_for_device(&dev_def));
                self.log_trace(format!("RESET device bindings for {dev_id}"));
                SyncMask::ALL
            }
            "cycle_layer" => {
                let cfg = self.config.ensure_device_config(&dev_def);
                if let Some((lid, lname)) = switch_layer(cfg, None) {
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_layer_live_activity(&lid, &lname)).await;
                    }
                    SyncMask::ALL
                } else {
                    SyncMask::NONE
                }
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

fn parse_media_command(id: &str) -> Option<MediaCommand> {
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

fn parse_mouse_op(id: &str) -> Option<MouseOperation> {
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

fn parse_system_op(id: &str) -> Option<SystemOperation> {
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
