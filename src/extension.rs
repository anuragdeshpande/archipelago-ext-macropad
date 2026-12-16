use crate::brains::{BunDeckEngineManager, LiveTileState, VariableStore};
use crate::devices::ack05::{
    ACK05_BLE_HID_SERVICE_UUID, ACK05_BLE_VENDOR_SERVICE_UUID, ACK05_PRODUCT_ID, ACK05_VENDOR_ID,
};
use crate::devices::{DeviceDescriptorRegistry, DeviceDriver, ELGATO_VENDOR_ID};
use crate::engine::{ActionEngine, FolderFrame};
use crate::extension_profile_actions::{parse_ctrl_scope, parse_profile_scope};
use crate::extension_ui_actions::parse_device_action;
use crate::learning::LearningSession;
use crate::model::{
    default_dock_widget_catalog, DeviceDefinition, DeviceTelemetry,
    DockWidgetKeyDescriptor, DockWidgetKeyTileSnapshot, MacroPadConfig, TransportKind,
};
use crate::runtime::AdaptivePollExtension;
use crate::storage::ConfigStore;
use crate::transport::{HardwareDeviceInfo, HardwareTransportCommand, HidDeviceFilter, TransportManager};
use crate::ui::OnboardingState;
use archipelago_sdk::events::ExtensionEvent;
use archipelago_sdk::manifest::{
    AttributionItem, Category, ExtensionCredits, ExtensionManifest, ExtensionManifestBuilder,
    Permission, SourceRepositoryCredit, Surface,
};
use archipelago_sdk::sdui::SDUINode;
use archipelago_sdk::traits::{ArchipelagoExtension, Context, DockWidget};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[path = "extension_render.rs"]
mod extension_render;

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
    pub const OVERLAY: Self = Self { persist: false, lcd: false, surfaces: false, overlay: true };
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
    pub(crate) last_overlay_payload: Option<Value>,
    pub(crate) battery_poll_attempts: HashMap<String, u32>,
    pub learning: LearningSession,
    pub onboarding: OnboardingState,
    pub offline_preview: bool,
    pub scan_status: Option<String>,
    pub diagnostics_logs: Vec<String>,
    pub exported_json_preview: Option<String>,
    pub low_battery_alerted: HashSet<String>,
    pub(crate) last_battery_poll_ms: HashMap<String, u64>,
    pub dock_widget_catalog: Vec<DockWidgetKeyDescriptor>,
    pub dock_widget_previews: HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
    pub custom_icon_tiles: HashMap<String, Vec<u8>>,
    pub folder_notices: HashMap<String, String>,
    pub last_lcd_frames: HashMap<(String, usize), Vec<u8>>,
    pub brains: BunDeckEngineManager,
    pub variables: VariableStore,
    pub live_tile_states: HashMap<String, LiveTileState>,
}

impl MacroPadState {
    pub fn new(store: ConfigStore) -> Self {
        let config = store.load_config().unwrap_or_default();
        let variables = VariableStore::from_map(config.variables.clone());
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
            last_overlay_payload: None,
            battery_poll_attempts: HashMap::new(),
            learning: LearningSession::from_blueprint(&blueprint),
            onboarding: OnboardingState::default(),
            offline_preview: false,
            scan_status: None,
            diagnostics_logs: Vec::new(),
            exported_json_preview: None,
            low_battery_alerted: HashSet::new(),
            last_battery_poll_ms: HashMap::new(),
            dock_widget_catalog: default_dock_widget_catalog(),
            dock_widget_previews: HashMap::new(),
            custom_icon_tiles: HashMap::new(),
            folder_notices: HashMap::new(),
            last_lcd_frames: HashMap::new(),
            brains: BunDeckEngineManager::new(),
            variables,
            live_tile_states: HashMap::new(),
        }
    }

    pub fn has_active_runtime_timers(&self) -> bool {
        self.engines.values().any(ActionEngine::has_pending_timers)
            || self.dial_pulse_visible.values().any(|&v| v)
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
            .version(env!("CARGO_PKG_VERSION"))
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
            .credits(ExtensionCredits {
                based_on: Some(SourceRepositoryCredit {
                    name: "BunDeck".into(),
                    repository_url: "https://github.com/mikelgmh/BunDeck".into(),
                    author: "mikelgmh (Mikel Granero)".into(),
                    license: "MIT".into(),
                    notes: Some("Integrates BunDeck's MIT-licensed plugin & automation engine as an opt-in, lazily-loaded headless layer beneath Archipelago MacroPad's AGPL-3.0-or-later hardware & surface runtime, preserving upstream MIT copyright notices.".into()),
                }),
                attributions: vec![
                    AttributionItem {
                        id: "bundeck".into(),
                        title: "BunDeck".into(),
                        author: Some("mikelgmh (Mikel Granero)".into()),
                        license: Some("MIT".into()),
                        url: Some("https://github.com/mikelgmh/BunDeck".into()),
                        summary: "Headless local-first plugin, flow, and variable automation engine folded into MacroPad.".into(),
                        icon_name: "puzzlepiece.extension".into(),
                    },
                    AttributionItem {
                        id: "archipelago-sdk".into(),
                        title: "archipelago-sdk".into(),
                        author: Some("Archipelago Contributors".into()),
                        license: Some("MIT".into()),
                        url: None,
                        summary: "Out-of-process SDUI v2 and hardware IPC SDK.".into(),
                        icon_name: "shippingbox".into(),
                    },
                    AttributionItem {
                        id: "tokio-serde".into(),
                        title: "Tokio & Serde".into(),
                        author: None,
                        license: Some("MIT / Apache-2.0".into()),
                        url: None,
                        summary: "Async runtime and typed serialization for Rust hardware drivers.".into(),
                        icon_name: "bolt".into(),
                    },
                ],
            })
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

impl AdaptivePollExtension for MacroPadExtension {
    fn is_polling_idle(&self) -> bool {
        !self.state.has_active_runtime_timers()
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
        assert_eq!(manifest.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(manifest.permissions.len(), 3);
        assert!(manifest.permissions.iter().all(|p| !p.justification.is_empty()));
        let credits = manifest.credits.as_ref().expect("BunDeck credits must be present");
        let based_on = credits.based_on.as_ref().expect("based_on BunDeck must be present");
        assert_eq!(based_on.name, "BunDeck");
        assert_eq!(based_on.repository_url, "https://github.com/mikelgmh/BunDeck");
        assert_eq!(based_on.license, "MIT");
        assert!(credits.attributions.iter().any(|a| a.id == "bundeck"));
        assert!(ext.settings_pane().is_some());
        assert!(ext.dock_widget().is_none());
    }
}

pub(crate) fn transport_label(kind: TransportKind) -> &'static str {
    match kind {
        TransportKind::UsbHid => "USB",
        TransportKind::UsbWirelessDongle => "USB Dongle",
        TransportKind::BluetoothLe => "Bluetooth LE",
    }
}
