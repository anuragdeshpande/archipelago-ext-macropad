use crate::devices::ack05::{
    ACK05_BLE_HID_SERVICE_UUID, ACK05_BLE_VENDOR_SERVICE_UUID, ACK05_PRODUCT_ID, ACK05_VENDOR_ID,
};
use crate::devices::{
    virtual_pad_blueprint, DeviceDescriptorRegistry, DeviceDriver, ELGATO_VENDOR_ID,
};
use crate::engine::{ActionEngine, FolderFrame};
use crate::extension_profile_actions::{parse_ctrl_scope, parse_profile_scope};
use crate::extension_ui_actions::parse_device_action;
use crate::learning::LearningSession;
use crate::model::{
    default_dock_widget_catalog, preview_cache_key, ActionKind, DeviceConfig, DeviceDefinition,
    DeviceTelemetry, DockWidgetKeyDescriptor, DockWidgetKeyTileSnapshot, MacroPadConfig,
    MediaCommand, MouseOperation, SystemOperation, TransportKind,
};
use crate::storage::ConfigStore;
use crate::transport::{command_to_ipc, HardwareDeviceInfo, HardwareTransportCommand, HidDeviceFilter, TransportManager};
use crate::ui::{
    build_settings_pane, build_settings_pane_json, DeviceRenderEntry, OnboardingState,
    SettingsRenderState,
};
use archipelago_sdk::events::ExtensionEvent;
use archipelago_sdk::manifest::{Category, ExtensionManifest, ExtensionManifestBuilder, Permission, Surface};
use archipelago_sdk::sdui::SDUINode;
use archipelago_sdk::traits::{ArchipelagoExtension, Context, DockWidget};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const MAX_DIAGNOSTIC_LINES: usize = 50;

#[derive(Clone, Copy, Default)]
pub struct SyncMask {
    pub persist: bool,
    pub lcd: bool,
    pub surfaces: bool,
    pub overlay: bool,
}

impl SyncMask {
    pub const NONE: Self = Self { persist: false, lcd: false, surfaces: false, overlay: false };
    pub const LCD: Self = Self { persist: false, lcd: true, surfaces: false, overlay: false };
    pub const SURFACES: Self = Self { persist: false, lcd: false, surfaces: true, overlay: false };
    pub const LCD_AND_SURFACES: Self = Self { persist: false, lcd: true, surfaces: true, overlay: false };
    pub const CONFIG_AND_SURFACES: Self = Self { persist: true, lcd: false, surfaces: true, overlay: false };
    pub const ALL: Self = Self { persist: true, lcd: true, surfaces: true, overlay: false };
}

pub struct MacroPadState {
    pub store: ConfigStore,
    pub config: MacroPadConfig,
    pub registry: DeviceDescriptorRegistry,
    pub transports: TransportManager,
    pub drivers: HashMap<String, Box<dyn DeviceDriver>>,
    pub engines: HashMap<String, ActionEngine>,
    pub telemetry_by_key: HashMap<String, DeviceTelemetry>,
    pub selected_controls: HashMap<String, String>,
    pub editor_folder_stacks: HashMap<(String, String), Vec<FolderFrame>>,
    pub running_apps: Vec<(String, String)>,
    pub draft_new_profiles: HashMap<String, (String, String)>,
    pub draft_virtual_pad: (String, String),
    pub dial_pulse_visible: HashMap<String, bool>,
    pub active_overlay_device_id: Option<String>,
    pub learning: LearningSession,
    pub onboarding: OnboardingState,
    pub offline_preview: bool,
    pub scan_status: Option<String>,
    pub diagnostics_logs: Vec<String>,
    pub exported_json_preview: Option<String>,
    pub low_battery_alerted: HashSet<String>,
    pub dock_widget_catalog: Vec<DockWidgetKeyDescriptor>,
    pub dock_widget_previews: HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
    pub custom_icon_tiles: HashMap<String, Vec<u8>>,
    pub folder_notices: HashMap<String, String>,
    pub last_lcd_frames: HashMap<(String, usize), Vec<u8>>,
}

impl MacroPadState {
    pub fn new(store: ConfigStore) -> Self {
        let config = store.load_config().unwrap_or_default();
        let mut registry = DeviceDescriptorRegistry::default();
        if let Ok(learned) = store.load_learned_devices() {
            learned.into_iter().for_each(|dev| registry.register(dev));
        }
        let blueprint = crate::devices::ack05_blueprint();

        Self {
            store,
            config,
            registry,
            transports: TransportManager::new(),
            drivers: HashMap::new(),
            engines: HashMap::new(),
            telemetry_by_key: HashMap::new(),
            selected_controls: HashMap::new(),
            editor_folder_stacks: HashMap::new(),
            running_apps: Vec::new(),
            draft_new_profiles: HashMap::new(),
            draft_virtual_pad: (String::new(), "4x3".into()),
            dial_pulse_visible: HashMap::new(),
            active_overlay_device_id: None,
            learning: LearningSession::from_blueprint(&blueprint),
            onboarding: OnboardingState::default(),
            offline_preview: false,
            scan_status: None,
            diagnostics_logs: Vec::new(),
            exported_json_preview: None,
            low_battery_alerted: HashSet::new(),
            dock_widget_catalog: default_dock_widget_catalog(),
            dock_widget_previews: HashMap::new(),
            custom_icon_tiles: HashMap::new(),
            folder_notices: HashMap::new(),
            last_lcd_frames: HashMap::new(),
        }
    }

    pub fn learning_target_device(&self) -> DeviceDefinition {
        self.onboarding
            .device_id
            .as_deref()
            .and_then(|id| self.registry.get(id))
            .cloned()
            .unwrap_or_else(crate::devices::ack05_blueprint)
    }

    pub fn definition_for_attached(&self, info: &HardwareDeviceInfo) -> DeviceDefinition {
        if let Some(drv) = self.drivers.get(&info.device_key) {
            return drv.blueprint();
        }
        let all_defs = self.registry.all_cloned();
        if let Some(matched) = TransportManager::match_definition(info, &all_defs) {
            return matched.clone();
        }
        DeviceDefinition {
            id: info.device_key.clone(),
            name: info.name.clone(),
            vendor_id: info.vendor_id,
            product_id: info.product_id,
            supported_transports: vec![info.transport],
            controls: Vec::new(),
            supports_orientations: false,
            physical_width_mm: None,
            physical_height_mm: None,
        }
    }

    pub fn selected_control_for(&self, def: &DeviceDefinition) -> String {
        if let Some(sel) = self.selected_controls.get(&def.id) {
            if def.controls.iter().any(|c| &c.id == sel) {
                return sel.clone();
            }
        }
        def.controls.first().map(|c| c.id.clone()).unwrap_or_else(|| "k1".into())
    }

    pub fn log_trace(&mut self, line: impl Into<String>) {
        if self.diagnostics_logs.len() >= MAX_DIAGNOSTIC_LINES { self.diagnostics_logs.remove(0); }
        self.diagnostics_logs.push(line.into());
    }

    pub fn persist_config(&mut self) {
        if let Err(err) = self.store.save_config(&self.config) {
            self.log_trace(format!("ERR save_config: {err}"));
        }
    }

    /// Returns `true` when an attached device matches a built-in or user-calibrated macropad blueprint.
    pub fn is_attached_device_configured(&self, dev: &HardwareDeviceInfo, all_defs: &[DeviceDefinition]) -> bool {
        self.drivers.contains_key(&dev.device_key) || TransportManager::match_definition(dev, all_defs).is_some()
    }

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
        })
    }

    pub fn render_settings_node(&self) -> SDUINode { self.with_render_state(build_settings_pane) }
    pub fn render_settings_json(&self) -> Value { self.with_render_state(build_settings_pane_json) }

    pub async fn sync_surfaces(&self, ctx: &Context) {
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
            _ => ActionKind::Disabled,
        }
    }
}

pub struct MacroPadExtension {
    state: MacroPadState,
}

impl Default for MacroPadExtension {
    fn default() -> Self { Self::new() }
}

impl MacroPadExtension {
    pub fn new() -> Self { Self::with_store(ConfigStore::from_env_or_default()) }
    pub fn with_store(store: ConfigStore) -> Self { Self { state: MacroPadState::new(store) } }
    pub fn state(&self) -> &MacroPadState { &self.state }
}

#[async_trait]
impl ArchipelagoExtension for MacroPadExtension {
    fn manifest(&self) -> ExtensionManifest {
        ExtensionManifestBuilder::new("com.archipelago.macropad")
            .name("MacroPad")
            .version("0.5.0")
            .summary("Cross-platform generic macropad, dial, and touch-deck controller.")
            .description("Control XP-Pen ACK05, Elgato Stream Deck, and any learnable BLE or USB HID macropad natively in Archipelago.")
            .icon("dial.medium.fill")
            .author("Archipelago")
            .category(Category::Productivity)
            .surface(Surface::SettingsPane)
            .surface(Surface::LiveActivity)
            .permission(Permission::host("accessibility").justification("Dispatches mapped keyboard shortcuts, mouse events, media keys, and system actions to the foreground app."))
            .permission(Permission::host("input_monitoring").justification("Reads raw HID reports and renders LCD keys on USB macropads via the Archipelago host."))
            .permission(Permission::host("bluetooth").justification("Connects directly to Bluetooth LE macropads without requiring a proprietary dongle."))
            .entrypoint("archipelago-macropad")
            .min_app_version("1.0.0")
            .build()
    }

    fn dock_widget(&self) -> Option<DockWidget> { None }
    fn settings_pane(&self) -> Option<SDUINode> { Some(self.state.render_settings_node()) }

    async fn on_start(&mut self, ctx: &mut Context) {
        let cmds = [
            HardwareTransportCommand::SubscribeHid {
                filters: vec![
                    HidDeviceFilter { vendor_id: Some(ACK05_VENDOR_ID), product_id: Some(ACK05_PRODUCT_ID), usage_page: None, usage: None },
                    HidDeviceFilter { vendor_id: Some(ELGATO_VENDOR_ID), product_id: None, usage_page: None, usage: None },
                ],
            },
            HardwareTransportCommand::SubscribeBle {
                service_uuids: vec![ACK05_BLE_VENDOR_SERVICE_UUID.into(), ACK05_BLE_HID_SERVICE_UUID.into(), "180F".into()],
            },
            HardwareTransportCommand::RescanDevices,
        ];
        self.state.send_transport_commands(&cmds, ctx).await;
        self.state.sync_host_event_subscriptions(ctx).await;
        ctx.send_raw_event("desktop_query_running_apps", json!({ "request_id": "init-apps" })).await;
        self.state.sync_dock_widget_subscriptions(ctx).await;
        self.state.sync_icon_tile_requests(ctx).await;
        self.state.sync_surfaces(ctx).await;
        self.state.sync_device_lcd_layer(ctx).await;
    }

    async fn on_event(&mut self, event: ExtensionEvent, ctx: &mut Context) {
        let mask = match event {
            ExtensionEvent::ValueChanged { action_id, value, .. } => self.state.handle_value_changed(&action_id, value, ctx).await,
            ExtensionEvent::ShortcutChanged { action_id, shortcut, .. } => {
                if let Some((dev_id, sub)) = parse_device_action(&action_id) {
                    if sub == "toggle_hotkey" {
                        self.state.handle_device_toggle_hotkey(dev_id, &shortcut)
                    } else if let Some((prof_id, tail)) = parse_profile_scope(sub) {
                        if let Some((ctrl_id, op)) = parse_ctrl_scope(tail) {
                            self.state.handle_profile_shortcut(dev_id, prof_id, ctrl_id, op, &shortcut)
                        } else { SyncMask::NONE }
                    } else { SyncMask::NONE }
                } else { SyncMask::NONE }
            }
            ExtensionEvent::ButtonClicked { action_id, .. } => self.state.handle_button_clicked(&action_id, ctx).await,
            ExtensionEvent::Custom { event_name, payload } => match event_name.as_str() {
                "host_hid_event" | "host_ble_event" => self.state.handle_hardware_event(&event_name, &payload, ctx).await,
                "host_frontmost_app_changed" => {
                    let bundle_id = payload.get("bundle_id").and_then(Value::as_str);
                    let app_name = payload.get("app_name").and_then(Value::as_str);
                    self.state.handle_frontmost_app_changed(bundle_id, app_name)
                }
                "host_desktop_response" => self.state.handle_desktop_response(&payload),
                "host_dock_widgets_catalog" => self.state.handle_dock_widgets_catalog_event(&payload),
                "host_dock_widget_previews" => self.state.handle_dock_widget_previews_event(&payload),
                "host_icon_tiles" => self.state.handle_host_icon_tiles_event(&payload),
                "__poll_tick" => self.state.poll_runtime_tick(ctx).await,
                _ => SyncMask::NONE,
            },
            _ => SyncMask::NONE,
        };
        self.state.reconcile(mask, ctx).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_has_required_fields_permissions_and_no_dock_widget() {
        let ext = MacroPadExtension::with_store(ConfigStore::with_dir(std::env::temp_dir().join("archipelago-macropad-manifest-test")));
        let manifest = ext.manifest();
        assert_eq!(manifest.id, "com.archipelago.macropad");
        assert_eq!(manifest.version, "0.5.0");
        assert_eq!(manifest.permissions.len(), 3);
        assert!(manifest.permissions.iter().all(|p| !p.justification.is_empty()));
        assert!(ext.settings_pane().is_some());
        assert!(ext.dock_widget().is_none());
    }
}

fn transport_label(kind: TransportKind) -> &'static str {
    match kind {
        TransportKind::UsbHid => "USB",
        TransportKind::UsbWirelessDongle => "USB Dongle",
        TransportKind::BluetoothLe => "Bluetooth LE",
    }
}
