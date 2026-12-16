use crate::devices::virtual_pad_blueprint;
use crate::model::{
    preview_cache_key, ActionKind, DeviceConfig, DeviceDefinition, DockWidgetKeyDescriptor,
    DockWidgetKeyTileSnapshot, MediaCommand, MouseOperation, SystemOperation,
};
use crate::transport::{command_to_ipc, HardwareTransportCommand};
use crate::ui::{
    build_settings_pane, build_settings_pane_json, DeviceRenderEntry, SettingsRenderState,
};
use archipelago_sdk::sdui::SDUINode;
use archipelago_sdk::traits::Context;
use serde_json::{json, Value};
use std::collections::HashSet;

use super::{transport_label, MacroPadState, SyncMask};

impl MacroPadState {
    fn with_render_state<R>(&self, f: impl FnOnce(&SettingsRenderState<'_>) -> R) -> R {
        struct OwnedEntry {
            definition: DeviceDefinition,
            device_config: DeviceConfig,
            transport_label: &'static str,
            battery_percent: Option<u8>,
            is_charging: bool,
            has_blueprint: bool,
            selected_control_id: String,
            active_control_ids: Vec<String>,
            active_dial_direction: Option<&'static str>,
            dial_rotation_degrees: Option<f64>,
            draft_profile_name: String,
            draft_profile_bundle_id: String,
        }

        let raw_attached = self.transports.attached_devices();
        let all_defs = self.registry.all_cloned();
        let configured_attached_count = raw_attached
            .iter()
            .filter(|dev| self.is_attached_device_configured(dev, &all_defs))
            .count();
        let unconfigured_attached_count = raw_attached.len().saturating_sub(configured_attached_count);

        let mut owned: Vec<OwnedEntry> = if !raw_attached.is_empty() {
            raw_attached
                .iter()
                .filter_map(|dev| {
                    let has_blueprint = self.is_attached_device_configured(dev, &all_defs);
                    if !has_blueprint && !self.config.show_unconfigured_devices {
                        return None;
                    }
                    let definition = self.definition_for_attached(dev);
                    let device_config = self.config.device_config(&definition.id).cloned().unwrap_or_else(|| DeviceConfig::clean_for_device(&definition));
                    let (battery_percent, is_charging) = self.transports.battery_for(&dev.device_key).map(|(p, c)| (Some(p), c)).unwrap_or((None, false));
                    let drv = self.drivers.get(&dev.device_key);
                    let active_control_ids = drv.map(|d| d.active_control_ids()).unwrap_or_default();
                    let active_dial_direction = drv.and_then(|d| d.active_dial_direction());
                    let dial_rotation_degrees = drv.and_then(|d| d.dial_rotation_degrees());
                    let selected_control_id = self.selected_control_for(&definition);
                    let (draft_profile_name, draft_profile_bundle_id) = self.draft_new_profiles.get(&definition.id).cloned().unwrap_or_default();
                    Some(OwnedEntry {
                        definition, device_config, transport_label: transport_label(dev.transport),
                        battery_percent, is_charging, has_blueprint, selected_control_id,
                        active_control_ids, active_dial_direction, dial_rotation_degrees,
                        draft_profile_name, draft_profile_bundle_id,
                    })
                })
                .collect()
        } else if self.offline_preview {
            self.registry
                .all_cloned()
                .into_iter()
                .map(|definition| {
                    let device_config = self.config.device_config(&definition.id).cloned().unwrap_or_else(|| DeviceConfig::clean_for_device(&definition));
                    let selected_control_id = self.selected_control_for(&definition);
                    let (draft_profile_name, draft_profile_bundle_id) = self.draft_new_profiles.get(&definition.id).cloned().unwrap_or_default();
                    OwnedEntry {
                        definition, device_config, transport_label: "Offline Blueprint",
                        battery_percent: None, is_charging: false, has_blueprint: true, selected_control_id,
                        active_control_ids: Vec::new(), active_dial_direction: None, dial_rotation_degrees: None,
                        draft_profile_name, draft_profile_bundle_id,
                    }
                })
                .collect()
        } else {
            Vec::new()
        };

        for vpad in &self.config.virtual_pads {
            let definition = virtual_pad_blueprint(vpad);
            let device_config = self
                .config
                .device_config(&definition.id)
                .cloned()
                .unwrap_or_else(|| DeviceConfig::clean_for_device(&definition));
            let selected_control_id = self.selected_control_for(&definition);
            let (draft_profile_name, draft_profile_bundle_id) = self
                .draft_new_profiles
                .get(&definition.id)
                .cloned()
                .unwrap_or_default();
            owned.push(OwnedEntry {
                definition,
                device_config,
                transport_label: "Virtual Pad",
                battery_percent: None,
                is_charging: false,
                has_blueprint: true,
                selected_control_id,
                active_control_ids: Vec::new(),
                active_dial_direction: None,
                dial_rotation_degrees: None,
                draft_profile_name,
                draft_profile_bundle_id,
            });
        }

        let entries: Vec<DeviceRenderEntry<'_>> = owned
            .iter()
            .map(|o| DeviceRenderEntry {
                definition: &o.definition,
                device_config: &o.device_config,
                transport_label: o.transport_label,
                battery_percent: o.battery_percent,
                is_charging: o.is_charging,
                has_blueprint: o.has_blueprint,
                selected_control_id: &o.selected_control_id,
                active_control_ids: &o.active_control_ids,
                active_dial_direction: o.active_dial_direction,
                dial_rotation_degrees: o.dial_rotation_degrees,
                draft_profile_name: &o.draft_profile_name,
                draft_profile_bundle_id: &o.draft_profile_bundle_id,
            })
            .collect();

        let learn_dev = self.onboarding.active.then(|| self.learning_target_device());
        let audit = learn_dev.as_ref().filter(|_| !self.learning.learned_signatures().is_empty()).map(|d| self.learning.audit_coverage(d));

        f(&SettingsRenderState {
            config: &self.config,
            entries: &entries,
            attached_count: configured_attached_count,
            unconfigured_attached_count,
            learning_device: learn_dev.as_ref(),
            learning_phase: self.learning.phase(),
            learned_count: self.learning.learned_signatures().len(),
            audit_report: audit.as_ref(),
            onboarding: &self.onboarding,
            offline_preview: self.offline_preview,
            scan_status: self.scan_status.as_deref(),
            diagnostics_logs: &self.diagnostics_logs,
            exported_json_preview: self.exported_json_preview.as_deref(),
            running_apps: &self.running_apps,
            folder_stacks: &self.editor_folder_stacks,
            folder_notices: &self.folder_notices,
            virtual_draft_name: &self.draft_virtual_pad.0,
            virtual_draft_preset: &self.draft_virtual_pad.1,
            dock_catalog: &self.dock_widget_catalog,
            dock_previews: &self.dock_widget_previews,
            live_tile_states: &self.live_tile_states,
            bundeck_status: self.brains.status_snapshot(),
            variable_count: self.variables.all().len(),
        })
    }

    pub fn render_settings_node(&self) -> SDUINode { self.with_render_state(build_settings_pane) }
    pub fn render_settings_json(&self) -> Value { self.with_render_state(build_settings_pane_json) }

    pub async fn sync_surfaces(&mut self, ctx: &Context) {
        ctx.send_raw_event("set_settings_pane", self.render_settings_json()).await;
        self.sync_ring_targets(ctx).await;
        self.sync_keymap_overlay(ctx).await;
    }

    pub async fn send_transport_commands(&self, cmds: &[HardwareTransportCommand], ctx: &Context) {
        for cmd in cmds {
            let (method, payload) = command_to_ipc(cmd);
            ctx.send_raw_event(method, payload).await;
        }
    }

    pub fn collect_dock_widget_subscription_keys(&self) -> Vec<Value> {
        let mut seen: HashSet<(String, Option<String>)> = HashSet::new();
        let mut keys = Vec::new();
        let mut record_action = |action: &ActionKind| {
            if let ActionKind::DockWidget { widget_id, tab_id } = action {
                let k = preview_cache_key(widget_id, tab_id.as_deref());
                if seen.insert(k.clone()) {
                    keys.push(json!({ "widget_id": k.0, "tab_id": k.1 }));
                }
            }
        };
        for dev in self.config.devices.values().filter(|d| d.enabled) {
            for prof in &dev.profiles {
                for b in &prof.bindings {
                    record_action(&b.primary_action);
                    if let Some(ref h) = b.hold_action { record_action(h); }
                }
                for folder in prof.folders.values() {
                    for page in &folder.pages {
                        for b in &page.bindings {
                            record_action(&b.primary_action);
                            if let Some(ref h) = b.hold_action { record_action(h); }
                        }
                    }
                }
            }
        }
        keys
    }

    pub async fn sync_dock_widget_subscriptions(&self, ctx: &Context) {
        let keys = self.collect_dock_widget_subscription_keys();
        ctx.send_raw_event(
            "subscribe_dock_widget_keys",
            json!({ "keys": keys, "preview_size_px": 72 }),
        )
        .await;
    }

    pub fn handle_dock_widgets_catalog_event(&mut self, payload: &Value) -> SyncMask {
        let Some(raw) = payload.get("widgets") else { return SyncMask::NONE; };
        if let Ok(items) = serde_json::from_value::<Vec<DockWidgetKeyDescriptor>>(raw.clone()) {
            if !items.is_empty() {
                self.dock_widget_catalog = items;
                return SyncMask::SURFACES;
            }
        }
        SyncMask::NONE
    }

    pub fn handle_dock_widget_previews_event(&mut self, payload: &Value) -> SyncMask {
        let Some(raw) = payload.get("previews") else { return SyncMask::NONE; };
        let Ok(items) = serde_json::from_value::<Vec<DockWidgetKeyTileSnapshot>>(raw.clone()) else {
            return SyncMask::NONE;
        };
        for item in items {
            let key = preview_cache_key(&item.widget_id, item.tab_id.as_deref());
            self.dock_widget_previews.insert(key, item);
        }
        SyncMask {
            persist: false,
            lcd: true,
            surfaces: false,
            overlay: self.active_overlay_device_id.is_some(),
        }
    }

    pub async fn reconcile(&mut self, mask: SyncMask, ctx: &Context) {
        if mask.persist {
            self.persist_config();
            self.sync_dock_widget_subscriptions(ctx).await;
            self.sync_host_event_subscriptions(ctx).await;
            self.sync_icon_tile_requests(ctx).await;
        }
        if mask.lcd { self.sync_device_lcd_layer(ctx).await; }
        if mask.surfaces {
            self.sync_surfaces(ctx).await;
        } else if mask.overlay {
            self.sync_keymap_overlay(ctx).await;
        }
    }

    pub fn finalize_learned_device(&mut self) {
        let target = self.learning_target_device();
        let calibrated = self.learning.apply_to_device(&target);
        let _ = self.store.save_learned_device(&calibrated);
        self.registry.register(calibrated.clone());
        for drv in self.drivers.values_mut().filter(|d| d.blueprint().id == calibrated.id) {
            drv.apply_calibrated_definition(calibrated.clone());
        }
    }

    pub fn device_definition_by_id(&self, device_id: &str) -> Option<DeviceDefinition> {
        self.registry
            .get(device_id)
            .cloned()
            .or_else(|| {
                self.config
                    .virtual_pads
                    .iter()
                    .find(|p| p.id == device_id)
                    .map(virtual_pad_blueprint)
            })
            .or_else(|| {
                self.drivers.values().map(|d| d.blueprint()).find(|bp| bp.id == device_id)
            })
    }

    pub fn handle_desktop_response(&mut self, payload: &Value) -> SyncMask {
        if payload.get("kind").and_then(Value::as_str) != Some("running_apps") {
            return SyncMask::NONE;
        }
        let Some(arr) = payload.get("apps").and_then(Value::as_array) else {
            return SyncMask::NONE;
        };
        let mut parsed = Vec::new();
        let mut seen = HashSet::new();
        for item in arr {
            let bid = item.get("bundle_id").or_else(|| item.get("bundleId")).and_then(Value::as_str).unwrap_or("").trim();
            let name = item.get("name").or_else(|| item.get("localizedName")).and_then(Value::as_str).unwrap_or(bid).trim();
            if !bid.is_empty() && seen.insert(bid.to_ascii_lowercase()) {
                parsed.push((bid.to_string(), name.to_string()));
            }
        }
        parsed.sort_by(|a, b| a.1.cmp(&b.1));
        self.running_apps = parsed;
        SyncMask::SURFACES
    }

    pub fn default_action_for_kind(kind_id: &str) -> ActionKind {
        match kind_id {
            "shortcut" => ActionKind::Shortcut { key: "a".into(), modifiers: vec!["command".into()] },
            "media" => ActionKind::MediaControl { command: MediaCommand::PlayPause },
            "mouse" => ActionKind::Mouse { operation: MouseOperation::LeftClick },
            "system" => ActionKind::SystemAction { action: SystemOperation::MissionControl },
            "switch_dial_mode" => ActionKind::SwitchDialMode { target_mode_id: None },
            "launch_app" => ActionKind::LaunchApp { app_identifier: "com.apple.Terminal".into() },
            "open_url" => ActionKind::OpenUrl { url: "https://archipelago.app".into() },
            "toggle_overlay" => ActionKind::ToggleKeyMapOverlay,
            "toggle_ring" => ActionKind::ToggleRadialRing,
            "folder_page_prev" => ActionKind::FolderPagePrev,
            "folder_page_next" => ActionKind::FolderPageNext,
            "dock_widget" => ActionKind::DockWidget {
                widget_id: "archipelago.perfMonitor".into(),
                tab_id: Some("cpu".into()),
            },
            "plugin_action" => ActionKind::PluginAction {
                provider: "bundeck".into(),
                action_type: "http.http".into(),
                parameters: json!({ "url": "http://127.0.0.1", "method": "GET" }),
            },
            "flow" => ActionKind::Flow {
                steps: vec![crate::brains::NativeFlowNode::ToggleVar {
                    name: "deckToggle".into(),
                }],
            },
            "variable" => ActionKind::VariableOp {
                name: "deckToggle".into(),
                operation: crate::brains::VariableOperation::Toggle,
                value: None,
            },
            _ => ActionKind::Disabled,
        }
    }
}
