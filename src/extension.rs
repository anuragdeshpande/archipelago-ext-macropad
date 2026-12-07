use crate::devices::{ack05_blueprint, DeviceDescriptorRegistry};
use crate::learning::LearningSession;
use crate::model::{DeviceTelemetry, MacroPadConfig};
use crate::ui::{build_dock_widget, build_live_activity, build_settings_pane};
use archipelago_sdk::events::ExtensionEvent;
use archipelago_sdk::manifest::{
    Category, ExtensionManifest, ExtensionManifestBuilder, Permission, Surface,
};
use archipelago_sdk::sdui::SDUINode;
use archipelago_sdk::traits::{ArchipelagoExtension, Context, DockWidget};
use async_trait::async_trait;

pub struct MacroPadExtension {
    config: MacroPadConfig,
    registry: DeviceDescriptorRegistry,
    telemetry: Option<DeviceTelemetry>,
    learning: LearningSession,
}

impl Default for MacroPadExtension {
    fn default() -> Self {
        Self::new()
    }
}

impl MacroPadExtension {
    pub fn new() -> Self {
        Self {
            config: MacroPadConfig::default(),
            registry: DeviceDescriptorRegistry::default(),
            telemetry: None,
            learning: LearningSession::from_blueprint(&ack05_blueprint()),
        }
    }

    fn render_settings(&self) -> SDUINode {
        let devices = self.registry.list();
        build_settings_pane(
            &self.config,
            self.telemetry.as_ref(),
            &devices,
            self.learning.phase(),
        )
    }

    fn cycle_active_layer(&mut self) -> Option<String> {
        let profile = self
            .config
            .profiles
            .iter_mut()
            .find(|p| p.id == self.config.active_profile_id)?;
        if profile.layers.is_empty() {
            return None;
        }
        let current_idx = profile
            .layers
            .iter()
            .position(|l| l.id == profile.active_layer_id)
            .unwrap_or(0);
        let next_idx = (current_idx + 1) % profile.layers.len();
        profile.active_layer_id = profile.layers[next_idx].id.clone();
        Some(profile.layers[next_idx].name.clone())
    }
}

#[async_trait]
impl ArchipelagoExtension for MacroPadExtension {
    fn manifest(&self) -> ExtensionManifest {
        ExtensionManifestBuilder::new("com.archipelago.macropad")
            .name("MacroPad")
            .version("0.1.0")
            .summary("Cross-platform generic macropad, dial, and touch-deck controller.")
            .description(
                "Control XP-Pen ACK05, Elgato Stream Deck, and any learnable BLE or USB HID macropad natively in Archipelago.",
            )
            .icon("dial.medium.fill")
            .author("Archipelago")
            .category(Category::Productivity)
            .surface(Surface::SettingsPane)
            .surface(Surface::LiveActivity)
            .surface(Surface::DockWidget)
            .permission(
                Permission::host("accessibility").justification(
                    "Dispatches mapped keyboard shortcuts, mouse events, and system actions to the foreground app.",
                ),
            )
            .permission(
                Permission::host("input_monitoring").justification(
                    "Reads raw HID input reports from USB dongles and wired macropads via the Archipelago host.",
                ),
            )
            .permission(
                Permission::host("bluetooth").justification(
                    "Connects directly to Bluetooth LE macropads without requiring a proprietary dongle.",
                ),
            )
            .entrypoint("archipelago-macropad")
            .min_app_version("1.0.0")
            .build()
    }

    fn dock_widget(&self) -> Option<DockWidget> {
        Some(build_dock_widget(&self.config, self.telemetry.as_ref()))
    }

    fn settings_pane(&self) -> Option<SDUINode> {
        Some(self.render_settings())
    }

    async fn on_event(&mut self, event: ExtensionEvent, ctx: &mut Context) {
        match event {
            ExtensionEvent::ValueChanged {
                action_id, value, ..
            } if action_id == "enable_toggle" => {
                if let Some(enabled) = value.as_bool() {
                    self.config.enabled = enabled;
                    ctx.update_settings_pane(self.render_settings()).await;
                    ctx.update_dock_widget(build_dock_widget(
                        &self.config,
                        self.telemetry.as_ref(),
                    ))
                    .await;
                }
            }
            ExtensionEvent::ButtonClicked { action_id, .. } if action_id == "start_learning" => {
                self.learning = LearningSession::from_blueprint(&ack05_blueprint());
                self.learning.advance_next();
                ctx.update_settings_pane(self.render_settings()).await;
            }
            ExtensionEvent::ButtonClicked { action_id, .. } if action_id == "cycle_layer" => {
                if let Some(layer_name) = self.cycle_active_layer() {
                    ctx.update_settings_pane(self.render_settings()).await;
                    ctx.update_dock_widget(build_dock_widget(
                        &self.config,
                        self.telemetry.as_ref(),
                    ))
                    .await;
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_live_activity("MacroPad", &layer_name))
                            .await;
                    }
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_has_required_fields_and_permissions() {
        let ext = MacroPadExtension::new();
        let manifest = ext.manifest();
        assert_eq!(manifest.id, "com.archipelago.macropad");
        assert_eq!(manifest.permissions.len(), 3);
        assert!(manifest
            .permissions
            .iter()
            .all(|p| !p.justification.is_empty()));
        assert!(ext.settings_pane().is_some());
        assert!(ext.dock_widget().is_some());
    }
}
