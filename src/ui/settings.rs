use crate::learning::LearningPhase;
use crate::ui::builders::{btn_group, btn_item, opt, picker, section};
use crate::ui::editor::{build_diagnostics_disclosure, build_editor_sections};
use crate::ui::keymap::build_interactive_key_map_node;
use crate::ui::onboarding::{build_onboarding_section, OnboardingState};
use crate::ui::builders::{disclosure, stack};
use crate::model::{DeviceDefinition, DeviceTelemetry, MacroPadConfig};
use archipelago_sdk::sdui::{
    ButtonNode, ButtonStyle, CalloutNode, ExtensionHeaderNode, LayoutAlignment, LayoutAxis,
    MetricRowNode, PermissionItem, SDUINode, TextNode, TextStyle, Tone,
};
use serde_json::Value;

/// Summary of a physically attached HID or Bluetooth LE hardware controller.
pub struct AttachedDeviceSummary<'a> {
    pub device_key: &'a str,
    pub display_name: &'a str,
    pub transport_label: &'a str,
    pub battery_percent: Option<u8>,
    pub is_charging: bool,
    pub has_blueprint: bool,
}

/// Full input state used to render the contextual SDUI v2 Settings pane.
pub struct SettingsRenderState<'a> {
    pub config: &'a MacroPadConfig,
    pub telemetry: Option<&'a DeviceTelemetry>,
    pub devices: &'a [&'a DeviceDefinition],
    pub active_device: &'a DeviceDefinition,
    pub attached_devices: &'a [AttachedDeviceSummary<'a>],
    pub active_attached_key: Option<&'a str>,
    pub selected_control_id: &'a str,
    pub active_control_ids: &'a [String],
    pub learning_phase: &'a LearningPhase,
    pub learned_count: usize,
    pub audit_report: Option<&'a crate::learning::CoverageAuditReport>,
    pub onboarding: &'a OnboardingState,
    pub offline_preview: bool,
    pub scan_status: Option<&'a str>,
    pub connected_count: usize,
    pub diagnostics_logs: &'a [String],
    pub exported_json_preview: Option<&'a str>,
}

/// Builds the typed contextual `SDUINode` settings tree across Disabled, No Device, Connected, and Calibrating states.
pub fn build_settings_pane(state: &SettingsRenderState<'_>) -> SDUINode {
    let perms = [
        ("accessibility", "Dispatches keyboard shortcuts, mouse events, and system actions to the active app."),
        ("input_monitoring", "Reads raw HID reports from USB dongles, wired macropads, and Bluetooth HID remotes via Archipelago host."),
        ("bluetooth", "Connects to already-paired or advertising Bluetooth LE macropads without a proprietary dongle."),
    ]
    .into_iter()
    .map(|(k, r)| PermissionItem { kind: k.into(), reason: Some(r.into()) })
    .collect();

    let header = SDUINode::ExtensionHeader(ExtensionHeaderNode {
        id: "macropad_header".into(),
        title: "Enable".into(),
        subtitle: if state.config.enabled {
            if state.attached_devices.is_empty() {
                "Active — waiting for a connected macropad".into()
            } else {
                format!("Active — {} connected device(s)", state.attached_devices.len())
            }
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
        if state.onboarding.active {
            // State 3: Focused calibration / Learn Mode wizard
            children.push(build_onboarding_section(state));
        } else if state.attached_devices.is_empty() && !state.offline_preview {
            // State 1: Clean disconnected view — no editor or setup wizard clutter
            children.extend(build_disconnected_sections(state));
        } else {
            // State 2: Connected device(s) or explicit offline preview
            children.push(build_connection_section(state));
            children.extend(build_editor_sections(state));
        }
    }

    stack("macropad_settings_root", LayoutAxis::Vertical, LayoutAlignment::Leading, 12.0, children)
}

fn build_disconnected_sections(state: &SettingsRenderState<'_>) -> Vec<SDUINode> {
    let mut device_children = vec![
        SDUINode::MetricRow(MetricRowNode {
            id: "connection_metric".into(),
            label: "Hardware Status".into(),
            value_text: Some("No macropad connected".into()),
            badge_text: None,
            icon: Some("cable.connector".into()),
            tone: None,
            trailing_nodes: Vec::new(),
        }),
        SDUINode::Callout(CalloutNode {
            id: "scan_devices_callout".into(),
            title: Some("Connect or Pair a Macropad".into()),
            message: "Attach a USB macropad or connect your Bluetooth remote in macOS Bluetooth Settings (for XP-Pen ACK05, hold Dial Center 6s to pair), then click Scan for Devices.".into(),
            icon: Some("dot.radiowaves.left.and.right".into()),
            tone: Tone::Neutral,
            action_title: Some("Scan for Devices".into()),
            action_id: Some("scan_devices".into()),
        }),
    ];

    if let Some(status) = state.scan_status {
        device_children.push(SDUINode::Text(
            TextNode::new("scan_status_text", status).style(TextStyle::Secondary),
        ));
    }

    let offline_tools = disclosure(
        "offline_tools_disclosure",
        "Offline Configuration & Diagnostics",
        Some(format!("{} diagnostic event(s)", state.diagnostics_logs.len())),
        "wrench.and.screwdriver",
        vec![
            SDUINode::Button(
                ButtonNode::new("preview_offline_btn", "Preview & Edit Key Bindings Offline", "toggle_offline_preview")
                    .icon("slider.horizontal.3")
                    .style(ButtonStyle::Default),
            ),
            build_diagnostics_disclosure(state),
        ],
    );

    vec![
        section("devices_empty_section", "Devices", None, device_children),
        section("offline_tools_section", "Advanced", None, vec![offline_tools]),
    ]
}

fn build_connection_section(state: &SettingsRenderState<'_>) -> SDUINode {
    if state.attached_devices.is_empty() {
        let dev_opts = state.devices
            .iter()
            .map(|d| opt(&d.id, &d.name, Some(format!("{} controls", d.controls.len())), Some("dial.medium"), false))
            .collect();
        return section("connected_devices_section", "Offline Blueprint Preview", Some("No physical device attached — changes still save to your profiles."), vec![
            picker("offline_device_picker", "Device Layout", None, Some("keyboard"), &state.active_device.id, dev_opts, "select_device", None),
            btn_group("offline_preview_actions", vec![
                btn_item("offline_scan_btn", "Scan for Devices", Some("dot.radiowaves.left.and.right"), "scan_devices", ButtonStyle::Prominent),
                btn_item("exit_offline_btn", "Exit Offline Preview", None, "toggle_offline_preview", ButtonStyle::Default),
            ]),
        ]);
    }

    let active_summary = state.attached_devices
        .iter()
        .find(|d| Some(d.device_key) == state.active_attached_key)
        .unwrap_or(&state.attached_devices[0]);

    let battery_suffix = active_summary
        .battery_percent
        .map(|p| if active_summary.is_charging { format!(" · {p}% ⚡") } else { format!(" · {p}%") })
        .unwrap_or_default();
    let status_text = format!("{} · {}{}", active_summary.display_name, active_summary.transport_label, battery_suffix);

    let mut children = vec![SDUINode::MetricRow(MetricRowNode {
        id: "connection_metric".into(),
        label: "Connected Hardware".into(),
        value_text: Some(status_text),
        badge_text: Some(active_summary.transport_label.into()),
        icon: Some("cable.connector".into()),
        tone: Some(Tone::Success),
        trailing_nodes: Vec::new(),
    })];

    if state.attached_devices.len() > 1 {
        let attached_opts = state.attached_devices
            .iter()
            .map(|d| opt(d.device_key, d.display_name, Some(d.transport_label.into()), Some("dial.medium"), false))
            .collect();
        children.push(picker("attached_device_picker", "Active Device", None, Some("switch.2"), active_summary.device_key, attached_opts, "select_attached_device", None));
    }

    children.push(btn_group("connected_device_actions", vec![
        btn_item("rescan_devices_btn", "Rescan", Some("arrow.clockwise"), "scan_devices", ButtonStyle::Default),
        btn_item("calibrate_device_btn", "Calibrate Controls", Some("waveform.path.ecg"), "start_learning", ButtonStyle::Default),
    ]));

    if !active_summary.has_blueprint {
        children.push(SDUINode::Callout(CalloutNode {
            id: "unknown_device_callout".into(),
            title: Some("Unmapped Hardware Detected".into()),
            message: "No built-in layout matched this device. Use Learn Mode to record its buttons and dial.".into(),
            icon: Some("plus.magnifyingglass".into()),
            tone: Tone::Warning,
            action_title: Some("Teach This Device".into()),
            action_id: Some("start_open_learning".into()),
        }));
    }

    section("connected_devices_section", "Connected Devices", None, children)
}

/// Builds the full SDUI v2 Settings payload JSON, embedding `interactive_key_map` only when the editor is visible.
pub fn build_settings_pane_json(state: &SettingsRenderState<'_>) -> Value {
    let mut json = serde_json::to_value(build_settings_pane(state)).unwrap_or(Value::Null);
    if state.config.enabled && !state.onboarding.active && (!state.attached_devices.is_empty() || state.offline_preview) {
        let key_map = build_interactive_key_map_node(
            state.active_device,
            crate::engine::active_layer(state.config),
            Some(state.selected_control_id),
            state.active_control_ids,
            state.config.orientation_degrees,
            state.config.show_all_labels,
        );
        crate::ui::keymap::inject_interactive_key_map(&mut json, &key_map);
    }
    json
}