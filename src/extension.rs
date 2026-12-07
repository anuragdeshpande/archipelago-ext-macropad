use crate::devices::ack05::{
    ACK05_BLE_HID_SERVICE_UUID, ACK05_BLE_VENDOR_SERVICE_UUID, ACK05_PRODUCT_ID, ACK05_VENDOR_ID,
};
use crate::devices::{DeviceDescriptorRegistry, DeviceDriver, ELGATO_VENDOR_ID};
use crate::engine::{active_profile, active_profile_mut, ActionEngine};
use crate::learning::LearningSession;
use crate::model::{
    ActionKind, ControlBinding, DeviceDefinition, DeviceTelemetry, MacroPadConfig, MediaCommand,
    MouseOperation, SystemOperation, TransportKind,
};
use crate::storage::ConfigStore;
use crate::transport::{command_to_ipc, HardwareTransportCommand, HidDeviceFilter, TransportManager};
use crate::ui::{
    build_dock_widget, build_settings_pane, build_settings_pane_json, AttachedDeviceSummary,
    OnboardingState, SettingsRenderState,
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
}

impl SyncMask {
    pub const NONE: Self = Self { persist: false, lcd: false, surfaces: false };
    pub const SURFACES: Self = Self { persist: false, lcd: false, surfaces: true };
    pub const CONFIG_AND_SURFACES: Self = Self { persist: true, lcd: false, surfaces: true };
    pub const ALL: Self = Self { persist: true, lcd: true, surfaces: true };
}

pub struct MacroPadState {
    pub store: ConfigStore,
    pub config: MacroPadConfig,
    pub registry: DeviceDescriptorRegistry,
    pub transports: TransportManager,
    pub drivers: HashMap<String, Box<dyn DeviceDriver>>,
    pub engine: ActionEngine,
    pub telemetry: Option<DeviceTelemetry>,
    pub learning: LearningSession,
    pub onboarding: OnboardingState,
    pub selected_control_id: String,
    pub offline_preview: bool,
    pub scan_status: Option<String>,
    pub diagnostics_logs: Vec<String>,
    pub exported_json_preview: Option<String>,
    pub low_battery_alerted: HashSet<String>,
}

impl MacroPadState {
    pub fn new(store: ConfigStore) -> Self {
        let config = store.load_config().unwrap_or_default();
        let mut registry = DeviceDescriptorRegistry::default();
        if let Ok(learned) = store.load_learned_devices() {
            learned.into_iter().for_each(|dev| registry.register(dev));
        }
        let blueprint = config.active_device_id.as_deref().and_then(|id| registry.get(id)).cloned()
            .unwrap_or_else(crate::devices::ack05_blueprint);

        Self {
            store,
            config,
            registry,
            transports: TransportManager::new(),
            drivers: HashMap::new(),
            engine: ActionEngine::new(),
            telemetry: None,
            learning: LearningSession::from_blueprint(&blueprint),
            onboarding: OnboardingState::default(),
            selected_control_id: "k1".into(),
            offline_preview: false,
            scan_status: None,
            diagnostics_logs: Vec::new(),
            exported_json_preview: None,
            low_battery_alerted: HashSet::new(),
        }
    }

    pub fn active_device(&self) -> DeviceDefinition {
        self.config.active_device_id.as_deref()
            .and_then(|id| self.registry.get(id))
            .or_else(|| self.registry.get("xppen-ack05"))
            .cloned()
            .unwrap_or_else(crate::devices::ack05_blueprint)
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

    fn with_render_state<R>(&self, f: impl FnOnce(&SettingsRenderState<'_>) -> R) -> R {
        let active_dev = self.active_device();
        let devices = self.registry.list();
        let all_defs = self.registry.all_cloned();
        let active_controls = self.transports.active_device_key()
            .and_then(|k| self.drivers.get(k))
            .map(|d| d.active_control_ids())
            .unwrap_or_default();
        let audit = (!self.learning.learned_signatures().is_empty())
            .then(|| self.learning.audit_coverage(&active_dev));
        let raw_attached = self.transports.attached_devices();
        let attached_summaries: Vec<AttachedDeviceSummary<'_>> = raw_attached
            .iter()
            .map(|dev| {
                let (battery_percent, is_charging) = self
                    .transports
                    .battery_for(&dev.device_key)
                    .map(|(p, c)| (Some(p), c))
                    .unwrap_or((None, false));
                let matched = TransportManager::match_definition(dev, &all_defs);
                AttachedDeviceSummary {
                    device_key: &dev.device_key,
                    display_name: matched.map(|m| m.name.as_str()).unwrap_or(&dev.name),
                    transport_label: transport_label(dev.transport),
                    battery_percent,
                    is_charging,
                    has_blueprint: matched.is_some() || self.drivers.contains_key(&dev.device_key),
                }
            })
            .collect();

        f(&SettingsRenderState {
            config: &self.config,
            telemetry: self.telemetry.as_ref(),
            devices: &devices,
            active_device: &active_dev,
            attached_devices: &attached_summaries,
            active_attached_key: self.transports.active_device_key(),
            selected_control_id: &self.selected_control_id,
            active_control_ids: &active_controls,
            learning_phase: self.learning.phase(),
            learned_count: self.learning.learned_signatures().len(),
            audit_report: audit.as_ref(),
            onboarding: &self.onboarding,
            offline_preview: self.offline_preview,
            scan_status: self.scan_status.as_deref(),
            connected_count: attached_summaries.len(),
            diagnostics_logs: &self.diagnostics_logs,
            exported_json_preview: self.exported_json_preview.as_deref(),
        })
    }

    pub fn render_settings_node(&self) -> SDUINode { self.with_render_state(build_settings_pane) }
    pub fn render_settings_json(&self) -> Value { self.with_render_state(build_settings_pane_json) }

    pub async fn sync_surfaces(&self, ctx: &Context) {
        ctx.send_raw_event("set_settings_pane", self.render_settings_json()).await;
        ctx.update_dock_widget(build_dock_widget(&self.config, self.telemetry.as_ref())).await;
    }

    pub async fn send_transport_commands(&self, cmds: &[HardwareTransportCommand], ctx: &Context) {
        for cmd in cmds {
            let (method, payload) = command_to_ipc(cmd);
            ctx.send_raw_event(method, payload).await;
        }
    }

    pub async fn reconcile(&mut self, mask: SyncMask, ctx: &Context) {
        if mask.persist { self.persist_config(); }
        if mask.lcd { self.sync_device_lcd_layer(ctx).await; }
        if mask.surfaces { self.sync_surfaces(ctx).await; }
    }

    pub fn finalize_learned_device(&mut self) {
        let calibrated = self.learning.apply_to_device(&self.active_device());
        let _ = self.store.save_learned_device(&calibrated);
        self.registry.register(calibrated.clone());
        for drv in self.drivers.values_mut().filter(|d| d.blueprint().id == calibrated.id) {
            drv.apply_calibrated_definition(calibrated.clone());
        }
    }

    pub fn mutate_selected_binding(&mut self, mutator: impl FnOnce(&mut ControlBinding)) {
        let ctrl_id = self.selected_control_id.clone();
        if let Some(p) = active_profile_mut(&mut self.config) {
            let aid = p.active_layer_id.clone();
            if let Some(layer) = p.layers.iter_mut().find(|l| l.id == aid) {
                if let Some(b) = layer.bindings.iter_mut().find(|b| b.control_id == ctrl_id) {
                    mutator(b);
                } else {
                    let mut b = ControlBinding { control_id: ctrl_id, custom_label: None, primary_action: ActionKind::Disabled, hold_action: None };
                    mutator(&mut b);
                    layer.bindings.push(b);
                }
            }
        }
    }

    pub fn default_action_for_kind(kind_id: &str) -> ActionKind {
        match kind_id {
            "shortcut" => ActionKind::Shortcut { key: "a".into(), modifiers: vec!["command".into()] },
            "media" => ActionKind::MediaControl { command: MediaCommand::PlayPause },
            "mouse" => ActionKind::Mouse { operation: MouseOperation::LeftClick },
            "system" => ActionKind::SystemAction { action: SystemOperation::MissionControl },
            "switch_layer" => ActionKind::SwitchLayer { target_layer_id: None },
            "switch_dial_mode" => ActionKind::SwitchDialMode { target_mode_id: None },
            "toggle_cheat_sheet" => ActionKind::ToggleCheatSheet,
            "launch_app" => ActionKind::LaunchApp { app_identifier: "com.apple.Terminal".into() },
            "open_url" => ActionKind::OpenUrl { url: "https://archipelago.app".into() },
            _ => ActionKind::Disabled,
        }
    }

    pub fn active_profile_name(&self) -> String {
        active_profile(&self.config).map(|p| p.name.clone()).unwrap_or_else(|| "Global".into())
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
            .version("0.1.1")
            .summary("Cross-platform generic macropad, dial, and touch-deck controller.")
            .description("Control XP-Pen ACK05, Elgato Stream Deck, and any learnable BLE or USB HID macropad natively in Archipelago.")
            .icon("dial.medium.fill")
            .author("Archipelago")
            .category(Category::Productivity)
            .surface(Surface::SettingsPane)
            .surface(Surface::LiveActivity)
            .surface(Surface::DockWidget)
            .permission(Permission::host("accessibility").justification("Dispatches mapped keyboard shortcuts, mouse events, and system actions to the foreground app."))
            .permission(Permission::host("input_monitoring").justification("Reads raw HID reports from USB dongles and wired macropads via the Archipelago host."))
            .permission(Permission::host("bluetooth").justification("Connects directly to Bluetooth LE macropads without requiring a proprietary dongle."))
            .entrypoint("archipelago-macropad")
            .min_app_version("1.0.0")
            .build()
    }

    fn dock_widget(&self) -> Option<DockWidget> { Some(build_dock_widget(&self.state.config, self.state.telemetry.as_ref())) }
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
                service_uuids: vec![ACK05_BLE_HID_SERVICE_UUID.into(), "180F".into(), ACK05_BLE_VENDOR_SERVICE_UUID.into()],
            },
            HardwareTransportCommand::RescanDevices,
        ];
        self.state.send_transport_commands(&cmds, ctx).await;
        ctx.send_raw_event("subscribe_host_events", json!({ "events": ["frontmost_app"] })).await;
        self.state.sync_surfaces(ctx).await;
    }

    async fn on_event(&mut self, event: ExtensionEvent, ctx: &mut Context) {
        let mask = match event {
            ExtensionEvent::ValueChanged { action_id, value, .. } => self.state.handle_value_changed(&action_id, value, ctx).await,
            ExtensionEvent::ShortcutChanged { action_id, shortcut, .. } if action_id == "edit_control_shortcut" => {
                crate::extension_ui_actions::parse_shortcut_value(&shortcut).map(|action| {
                    self.state.mutate_selected_binding(|b| b.primary_action = action);
                    SyncMask::ALL
                }).unwrap_or(SyncMask::NONE)
            }
            ExtensionEvent::ButtonClicked { action_id, .. } => self.state.handle_button_clicked(&action_id, ctx).await,
            ExtensionEvent::Custom { event_name, payload } => match event_name.as_str() {
                "host_hid_event" | "host_ble_event" => self.state.handle_hardware_event(&event_name, &payload, ctx).await,
                "host_frontmost_app_changed" => {
                    let app = payload.get("bundle_id").and_then(Value::as_str);
                    if self.state.engine.set_frontmost_app(app, &mut self.state.config) {
                        self.state.log_trace(format!("APP -> {} (profile={})", app.unwrap_or("unknown"), self.state.active_profile_name()));
                        SyncMask::ALL
                    } else {
                        SyncMask::NONE
                    }
                }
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
    fn manifest_has_required_fields_and_permissions() {
        let ext = MacroPadExtension::with_store(ConfigStore::with_dir(std::env::temp_dir().join("archipelago-macropad-manifest-test")));
        let manifest = ext.manifest();
        assert_eq!(manifest.id, "com.archipelago.macropad");
        assert_eq!(manifest.permissions.len(), 3);
        assert!(manifest.permissions.iter().all(|p| !p.justification.is_empty()));
        assert!(ext.settings_pane().is_some());
        assert!(ext.dock_widget().is_some());
    }
}

fn transport_label(kind: TransportKind) -> &'static str {
    match kind {
        TransportKind::UsbHid => "USB",
        TransportKind::UsbWirelessDongle => "USB Dongle",
        TransportKind::BluetoothLe => "Bluetooth LE",
    }
}
