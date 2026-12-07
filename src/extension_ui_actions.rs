use crate::devices::ack05::ACK05_BLE_HID_SERVICE_UUID;
use crate::engine::{switch_dial_mode, switch_layer};
use crate::extension::{MacroPadState, SyncMask};
use crate::learning::{LearningPhase, LearningSession};
use crate::model::{preset_profile, ActionKind, ControlKind};
use crate::transport::HardwareTransportCommand;
use crate::ui::{build_dial_mode_live_activity, build_layer_live_activity};
use archipelago_sdk::traits::Context;
use serde_json::Value;

impl MacroPadState {
    pub async fn handle_value_changed(&mut self, action_id: &str, value: Value, ctx: &Context) -> SyncMask {
        match action_id {
            "enable_toggle" => {
                if let Some(v) = value.as_bool() { self.config.enabled = v; return SyncMask::CONFIG_AND_SURFACES; }
            }
            "orientation_changed" => {
                let deg = value.as_str().and_then(|s| s.parse::<u16>().ok()).or_else(|| value.as_u64().map(|n| n as u16));
                if let Some(d) = deg { self.config.orientation_degrees = (d % 360) / 90 * 90; return SyncMask::CONFIG_AND_SURFACES; }
            }
            "show_all_labels" => {
                if let Some(v) = value.as_bool() { self.config.show_all_labels = v; return SyncMask::CONFIG_AND_SURFACES; }
            }
            "live_activity_toasts" => {
                if let Some(v) = value.as_bool() { self.config.show_live_activity_toasts = v; return SyncMask::CONFIG_AND_SURFACES; }
            }
            "display_brightness" => {
                if let Some(num) = value.as_f64() {
                    let pct = num.clamp(0.0, 100.0).round() as u8;
                    self.config.display_brightness = pct;
                    for (key, drv) in &self.drivers {
                        self.send_transport_commands(&drv.set_brightness_commands(key, pct), ctx).await;
                    }
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "select_device" => {
                if let Some(id) = value.as_str().filter(|id| self.registry.get(id).is_some()) {
                    self.config.active_device_id = Some(id.into());
                    self.selected_control_id = self.active_device().controls.first().map(|c| c.id.clone()).unwrap_or_else(|| "k1".into());
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "select_attached_device" => {
                if let Some(key) = value.as_str() {
                    if self.transports.select_device(key) {
                        self.refresh_active_device_state();
                        return SyncMask::ALL;
                    }
                }
            }
            "select_profile" => {
                if let Some(id) = value.as_str().filter(|id| self.config.profiles.iter().any(|p| p.id == *id)) {
                    self.config.active_profile_id = id.into();
                    return SyncMask::ALL;
                }
            }
            "select_layer" => {
                if let Some((lid, lname)) = value.as_str().and_then(|id| switch_layer(&mut self.config, Some(id))) {
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_layer_live_activity(&lid, &lname)).await;
                    }
                    return SyncMask::ALL;
                }
            }
            "select_dial_mode" => {
                if let Some((mid, mname)) = value.as_str().and_then(|id| switch_dial_mode(&mut self.config, Some(id))) {
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_dial_mode_live_activity(&mid, &mname)).await;
                    }
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "edit_control_label" => {
                if let Some(label) = value.as_str() {
                    let trimmed = label.trim().to_string();
                    self.mutate_selected_binding(|b| b.custom_label = (!trimmed.is_empty()).then_some(trimmed));
                    return SyncMask::ALL;
                }
            }
            "edit_control_action_kind" => {
                if let Some(kind_id) = value.as_str() {
                    let action = Self::default_action_for_kind(kind_id);
                    self.mutate_selected_binding(|b| b.primary_action = action);
                    return SyncMask::ALL;
                }
            }
            "edit_control_target" => {
                if let Some(target) = value.as_str() {
                    let val = target.trim().to_string();
                    self.mutate_selected_binding(|b| match &mut b.primary_action {
                        ActionKind::LaunchApp { app_identifier } => *app_identifier = val,
                        ActionKind::OpenUrl { url } => *url = val,
                        _ => {}
                    });
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            "hold_threshold_ms" => {
                if let Some(ms) = value.as_f64() {
                    self.config.hold_threshold_ms = ms.clamp(100.0, 2000.0).round() as u64;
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

    pub async fn handle_button_clicked(&mut self, action_id: &str, ctx: &Context) -> SyncMask {
        if let Some(ctrl_id) = action_id.strip_prefix("select_control:") {
            self.selected_control_id = ctrl_id.into();
            return SyncMask::SURFACES;
        }
        if let Some(preset_id) = action_id.strip_prefix("apply_preset:") {
            if let Some(preset) = preset_profile(preset_id) {
                if let Some(existing) = self.config.profiles.iter_mut().find(|p| p.id == preset.id) {
                    *existing = preset;
                } else {
                    self.config.profiles.push(preset);
                }
                return SyncMask::CONFIG_AND_SURFACES;
            }
            return SyncMask::NONE;
        }

        match action_id {
            "open_onboarding" => {
                self.onboarding.active = true;
                self.onboarding.step = 1;
                SyncMask::SURFACES
            }
            "onboarding_next" => {
                if self.onboarding.step < 4 {
                    self.onboarding.step += 1;
                    SyncMask::SURFACES
                } else {
                    self.onboarding.active = false;
                    self.config.onboarding_completed = true;
                    SyncMask::CONFIG_AND_SURFACES
                }
            }
            "onboarding_finish" => {
                self.onboarding.active = false;
                self.config.onboarding_completed = true;
                SyncMask::CONFIG_AND_SURFACES
            }
            "scan_devices" | "ble_scan_start" => {
                let cmds = [
                    HardwareTransportCommand::RescanDevices,
                    HardwareTransportCommand::StartBleScan {
                        service_uuids: vec![ACK05_BLE_HID_SERVICE_UUID.into(), "180F".into()],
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
            "cancel_learning" => {
                self.onboarding.active = false;
                self.learning = LearningSession::from_blueprint(&self.active_device());
                SyncMask::SURFACES
            }
            "start_learning" | "start_open_learning" => {
                if action_id == "start_open_learning" {
                    self.learning = LearningSession::new_open_ended();
                    self.learning.discover_next_control(None, ControlKind::Button);
                } else {
                    self.learning = LearningSession::from_blueprint(&self.active_device());
                }
                self.onboarding.active = true;
                self.onboarding.step = 3;
                SyncMask::SURFACES
            }
            "learn_capture_baseline" => {
                self.learning = LearningSession::from_blueprint(&self.active_device());
                self.learning.advance_next();
                SyncMask::SURFACES
            }
            "learn_next" => {
                if matches!(self.learning.phase(), LearningPhase::CapturingBaseline) {
                    self.learning.advance_next();
                } else if self.learning.audit_coverage(&self.active_device()).verified_control_ids.is_empty() && self.active_device().controls.is_empty() {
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
            "cycle_layer" => {
                if let Some((lid, lname)) = switch_layer(&mut self.config, None) {
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_layer_live_activity(&lid, &lname)).await;
                    }
                    SyncMask::ALL
                } else {
                    SyncMask::NONE
                }
            }
            "cycle_dial_mode" => {
                if let Some((mid, mname)) = switch_dial_mode(&mut self.config, None) {
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_dial_mode_live_activity(&mid, &mname)).await;
                    }
                    SyncMask::CONFIG_AND_SURFACES
                } else {
                    SyncMask::NONE
                }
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
                    self.log_trace("CONFIG reset to defaults");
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
