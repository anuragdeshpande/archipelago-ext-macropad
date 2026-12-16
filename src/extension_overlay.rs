use crate::devices::virtual_pad_blueprint;
use crate::engine::{active_profile, ActionEngine, EngineOutcome};
use crate::extension::{MacroPadState, SyncMask};
use crate::model::{DeviceConfig, DeviceDefinition, NormalizedInputEvent};
use crate::ui::{attach_battery_telemetry, build_overlay_spec_json_with_live};
use archipelago_sdk::traits::{Context, RingTarget};
use serde_json::json;
use std::collections::HashSet;

impl MacroPadState {
    pub fn ring_targets_snapshot(&self) -> Vec<RingTarget> {
        self.build_ring_targets(true)
    }

    pub async fn sync_ring_targets(&self, ctx: &Context) {
        if !self.config.enabled {
            ctx.update_ring_targets(Vec::new()).await;
            return;
        }
        ctx.update_ring_targets(self.build_ring_targets(self.offline_preview)).await;
    }

    fn build_ring_targets(&self, include_when_disconnected: bool) -> Vec<RingTarget> {
        let attached = self.transports.attached_devices();
        let all_defs = self.registry.all_cloned();
        let configured_attached: Vec<_> = attached
            .into_iter()
            .filter(|d| self.is_attached_device_configured(d, &all_defs))
            .collect();
        let mut defs: Vec<DeviceDefinition> = if !configured_attached.is_empty() {
            configured_attached.iter().map(|d| self.definition_for_attached(d)).collect()
        } else if include_when_disconnected {
            all_defs
        } else {
            Vec::new()
        };
        for vpad in &self.config.virtual_pads {
            defs.push(virtual_pad_blueprint(vpad));
        }
        let mut seen = HashSet::new();
        defs.into_iter()
            .filter(|def| seen.insert(def.id.clone()))
            .filter(|def| self.config.device_config(&def.id).is_none_or(|c| c.enabled))
            .map(|def| {
                let icon = if def.controls.iter().any(|c| c.has_display_lcd) {
                    "square.grid.3x3.fill"
                } else {
                    "dial.medium.fill"
                };
                let label = self
                    .config
                    .device_config(&def.id)
                    .and_then(|c| c.custom_name.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&def.name);
                RingTarget::new(format!("overlay_toggle:{}", def.id), short_ring_title(label))
                    .icon(icon)
            })
            .collect()
    }

    pub(crate) async fn clear_keymap_overlay(&mut self, ctx: &Context) {
        self.last_overlay_payload = None;
        ctx.send_raw_event("clear_keymap_overlay", json!({})).await;
    }

    pub async fn sync_keymap_overlay(&mut self, ctx: &Context) {
        let Some(dev_id) = self.active_overlay_device_id.as_deref() else {
            return;
        };
        if !self.config.enabled {
            self.clear_keymap_overlay(ctx).await;
            return;
        }
        let Some(dev_def) = self.device_definition_by_id(dev_id) else {
            self.clear_keymap_overlay(ctx).await;
            return;
        };
        let dev_cfg = self.config.device_config(dev_id).cloned().unwrap_or_else(|| DeviceConfig::clean_for_device(&dev_def));
        if !dev_cfg.enabled {
            self.clear_keymap_overlay(ctx).await;
            return;
        }
        let Some(profile) = active_profile(&dev_cfg) else {
            return;
        };
        let live_driver = self.drivers.iter().find(|(_, d)| d.blueprint().id == dev_id);
        let battery = live_driver
            .and_then(|(k, _)| self.transports.battery_for(k))
            .or_else(|| {
                self.telemetry_by_key
                    .values()
                    .find(|t| t.device_id == dev_id)
                    .and_then(|t| t.battery_percent.map(|p| (p, t.is_charging)))
            });
        let folder_stack = live_driver
            .and_then(|(k, _)| self.engines.get(k))
            .map(|e| e.folder_stack().to_vec())
            .or_else(|| self.editor_folder_stacks.get(&(dev_id.to_string(), profile.id.clone())).cloned())
            .unwrap_or_default();
        let active_ids = live_driver.map(|(_, d)| d.active_control_ids()).unwrap_or_default();
        let dial_dir = live_driver.and_then(|(_, d)| d.active_dial_direction());
        let dial_degrees = live_driver.and_then(|(_, d)| d.dial_rotation_degrees());
        let mut spec = build_overlay_spec_json_with_live(
            &dev_def,
            &dev_cfg,
            profile,
            &folder_stack,
            &active_ids,
            dial_dir,
            dial_degrees,
            self.config.hold_threshold_ms,
            &self.dock_widget_catalog,
            &self.dock_widget_previews,
            &self.live_tile_states,
        );
        attach_battery_telemetry(&mut spec, battery);
        if self.last_overlay_payload.as_ref() == Some(&spec) {
            return;
        }
        self.last_overlay_payload = Some(spec.clone());
        ctx.send_raw_event("set_keymap_overlay", spec).await;
    }

    pub async fn toggle_overlay_for_device(&mut self, dev_id: &str, ctx: &Context) -> SyncMask {
        if self.active_overlay_device_id.as_deref() == Some(dev_id) {
            self.active_overlay_device_id = None;
            self.clear_keymap_overlay(ctx).await;
            self.log_trace(format!("OVERLAY closed ({dev_id})"));
            SyncMask::NONE
        } else {
            self.active_overlay_device_id = Some(dev_id.to_string());
            self.log_trace(format!("OVERLAY opened ({dev_id})"));
            SyncMask::OVERLAY
        }
    }

    pub async fn handle_overlay_button_clicked(&mut self, action_id: &str, ctx: &Context) -> Option<SyncMask> {
        if let Some(dev_id) = action_id.strip_prefix("overlay_toggle:") {
            if self.device_definition_by_id(dev_id).is_none() {
                return Some(SyncMask::NONE);
            }
            return Some(self.toggle_overlay_for_device(dev_id, ctx).await);
        }
        if let Some(dev_id) = action_id.strip_prefix("overlay_dismiss:") {
            if self.active_overlay_device_id.as_deref() == Some(dev_id) {
                self.active_overlay_device_id = None;
                self.clear_keymap_overlay(ctx).await;
            }
            return Some(SyncMask::NONE);
        }
        if let Some(dev_id) = action_id.strip_prefix("overlay_back:") {
            return Some(self.pop_overlay_folder(dev_id));
        }
        if let Some(rest) = action_id.strip_prefix("overlay_trigger:") {
            if let Some((dev_id, ctrl_id)) = rest.split_once(':') {
                return Some(self.trigger_overlay_control(dev_id, ctrl_id, ctx).await);
            }
        }
        None
    }

    fn pop_overlay_folder(&mut self, dev_id: &str) -> SyncMask {
        let Some(dev_def) = self.device_definition_by_id(dev_id) else {
            return SyncMask::NONE;
        };
        let cfg = self.config.ensure_device_config(&dev_def);
        let prof_id = active_profile(cfg).map(|p| p.id.clone()).unwrap_or_else(|| "global".into());
        let popped_stack = self.editor_folder_stacks
            .get_mut(&(dev_id.to_string(), prof_id))
            .is_some_and(|s| s.pop().is_some());
        let keys: Vec<String> = self.drivers.iter()
            .filter(|(_, d)| d.blueprint().id == dev_id)
            .map(|(k, _)| k.clone())
            .collect();
        let mut popped_engine = false;
        for key in keys {
            if let Some(eng) = self.engines.get_mut(&key) {
                popped_engine |= eng.pop_folder();
            }
        }
        if popped_stack || popped_engine {
            SyncMask::LCD_AND_SURFACES
        } else {
            SyncMask::NONE
        }
    }

    async fn trigger_overlay_control(&mut self, dev_id: &str, ctrl_id: &str, ctx: &Context) -> SyncMask {
        let Some(dev_def) = self.device_definition_by_id(dev_id) else {
            return SyncMask::NONE;
        };
        let global_enabled = self.config.enabled;
        let hold_ms = self.config.hold_threshold_ms;
        let matching_key = self.drivers.iter().find(|(_, d)| d.blueprint().id == dev_id).map(|(k, _)| k.clone());
        let (prof_id, outcomes, new_stack) = {
            let dev_cfg = self.config.ensure_device_config(&dev_def);
            let prof_id = active_profile(dev_cfg).map(|p| p.id.clone()).unwrap_or_else(|| "global".into());
            let saved_stack = self.editor_folder_stacks.get(&(dev_id.to_string(), prof_id.clone())).cloned().unwrap_or_default();
            let ev = NormalizedInputEvent::TouchTap { control_id: ctrl_id.to_string() };
            if let Some(ref key) = matching_key {
                let engine = self.engines.entry(key.clone()).or_default();
                let out = engine.handle_event(&ev, 0, global_enabled, hold_ms, dev_cfg);
                (prof_id, out, engine.folder_stack().to_vec())
            } else {
                let mut tmp = ActionEngine::new();
                for frame in saved_stack {
                    tmp.enter_folder(frame.folder_id.clone());
                    let pages = crate::engine::active_profile(dev_cfg)
                        .and_then(|p| p.folders.get(&frame.folder_id))
                        .map(|f| f.page_count())
                        .unwrap_or(1);
                    tmp.set_folder_page(frame.page_index, pages);
                }
                let out = tmp.handle_event(&ev, 0, global_enabled, hold_ms, dev_cfg);
                (prof_id, out, tmp.folder_stack().to_vec())
            }
        };
        let mut mask = SyncMask::NONE;
        for outcome in outcomes {
            if matches!(outcome, EngineOutcome::FolderChanged { .. }) {
                self.editor_folder_stacks.insert((dev_id.to_string(), prof_id.clone()), new_stack.clone());
            }
            let m = self
                .dispatch_outcome_with_control(Some(dev_id), Some(ctrl_id), outcome, ctx)
                .await;
            mask.persist |= m.persist;
            mask.lcd |= m.lcd;
            mask.surfaces |= m.surfaces;
            mask.overlay |= m.overlay;
        }
        mask
    }
}

fn short_ring_title(name: &str) -> String {
    if name.contains("ACK05") {
        "ACK05 Pad".into()
    } else if name.contains("Stream Deck") {
        name.replace("Elgato ", "")
    } else {
        name.to_string()
    }
}
