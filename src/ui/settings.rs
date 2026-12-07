use crate::learning::{CoverageAuditReport, LearningPhase};
use crate::model::{DeviceDefinition, DeviceTelemetry, MacroPadConfig};
use crate::ui::builders::{section, stack, toggle};
use crate::ui::editor::build_editor_sections;
use crate::ui::keymap::{build_interactive_key_map_node, inject_interactive_key_map};
use crate::ui::onboarding::{build_onboarding_section, OnboardingState};
use archipelago_sdk::sdui::{
    ExtensionHeaderNode, LayoutAlignment, LayoutAxis, MetricRowNode, PermissionItem, SDUINode, Tone,
};
use serde_json::Value;

/// Full input state used to render the SDUI v2 Settings pane.
pub struct SettingsRenderState<'a> {
    pub config: &'a MacroPadConfig,
    pub telemetry: Option<&'a DeviceTelemetry>,
    pub devices: &'a [&'a DeviceDefinition],
    pub active_device: &'a DeviceDefinition,
    pub selected_control_id: &'a str,
    pub active_control_ids: &'a [String],
    pub learning_phase: &'a LearningPhase,
    pub learned_count: usize,
    pub audit_report: Option<&'a CoverageAuditReport>,
    pub onboarding: &'a OnboardingState,
    pub connected_count: usize,
    pub diagnostics_logs: &'a [String],
    pub exported_json_preview: Option<&'a str>,
}

/// Builds the typed `SDUINode` settings tree following Archipelago visual design invariants.
pub fn build_settings_pane(state: &SettingsRenderState<'_>) -> SDUINode {
    let perms = [
        ("accessibility", "Dispatches keyboard shortcuts, mouse events, and system actions to the active app."),
        ("input_monitoring", "Reads raw HID reports from USB dongles and wired macropads via Archipelago host."),
        ("bluetooth", "Connects directly to Bluetooth LE macropads without a USB dongle."),
    ]
    .into_iter()
    .map(|(k, r)| PermissionItem { kind: k.into(), reason: Some(r.into()) })
    .collect();

    let header = SDUINode::ExtensionHeader(ExtensionHeaderNode {
        id: "macropad_header".into(),
        title: "Enable".into(),
        subtitle: if state.config.enabled {
            "Active — listening for macropad controls".into()
        } else {
            "Paused — all hardware mappings bypassed".into()
        },
        icon_name: "dial.medium.fill".into(),
        tint_color: "#0DFDCA".into(),
        is_enabled: state.config.enabled,
        action_id: "enable_toggle".into(),
        required_permissions: perms,
    });

    let mut children = vec![header];
    if state.config.enabled {
        let status_text = match state.telemetry {
            Some(t) if t.connected => {
                let bat = t
                    .battery_percent
                    .map(|p| if t.is_charging { format!(" · {p}% ⚡") } else { format!(" · {p}%") })
                    .unwrap_or_default();
                format!("{} ({:?}){bat}", t.device_name, t.transport)
            }
            _ => "No hardware attached — attach USB/BLE or run Learn Mode".into(),
        };

        children.push(section("device_overview_section", "Hardware & Feedback", None, vec![
            SDUINode::MetricRow(MetricRowNode {
                id: "connection_metric".into(),
                label: "Active Device".into(),
                value_text: Some(status_text),
                badge_text: Some(format!("{}°", state.config.orientation_degrees)),
                icon: Some("cable.connector".into()),
                tone: state.telemetry.filter(|t| t.connected).map(|_| Tone::Success),
                trailing_nodes: Vec::new(),
            }),
            toggle(
                "live_activity_toasts_toggle",
                "Live Activity Mode Toasts",
                Some("Show Notch/Island confirmation when switching banks or dial modes."),
                Some("rectangle.topthird.inset.filled"),
                state.config.show_live_activity_toasts,
                "live_activity_toasts",
                Some("Transient toasts automatically pause their dismiss countdown while hovered."),
            ),
        ]));

        if state.onboarding.active || !state.config.onboarding_completed {
            children.push(build_onboarding_section(state));
        }

        children.extend(build_editor_sections(state));
    }

    stack("macropad_settings_root", LayoutAxis::Vertical, LayoutAlignment::Leading, 12.0, children)
}

/// Builds the full SDUI v2 Settings payload JSON with the live `interactive_key_map` node embedded.
pub fn build_settings_pane_json(state: &SettingsRenderState<'_>) -> Value {
    let mut json = serde_json::to_value(build_settings_pane(state)).unwrap_or(Value::Null);
    if state.config.enabled {
        let key_map = build_interactive_key_map_node(
            state.active_device,
            crate::engine::active_layer(state.config),
            Some(state.selected_control_id),
            state.active_control_ids,
            state.config.orientation_degrees,
            state.config.show_all_labels,
        );
        inject_interactive_key_map(&mut json, &key_map);
    }
    json
}
