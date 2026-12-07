use crate::engine::active_layer;
use crate::learning::{CoverageAuditReport, LearningPhase};
use crate::model::{ControlKind, DeviceConfig, DeviceDefinition, MacroPadConfig};
use crate::ui::builders::{btn_group, btn_item, disclosure, section, stack, text_input, toggle};
use crate::ui::editor::{build_device_subpanel_nodes, build_diagnostics_disclosure};
use crate::ui::keymap::{build_interactive_key_map_node, inject_interactive_key_maps};
use crate::ui::onboarding::{build_onboarding_section, OnboardingState};
use archipelago_sdk::sdui::{
    ButtonNode, ButtonStyle, CalloutNode, ExtensionHeaderNode, LayoutAlignment, LayoutAxis,
    MetricRowNode, NavigationLinkNode, PermissionItem, SDUINode, TextNode, TextStyle, Tone,
};
use serde_json::Value;
use std::collections::HashMap;

/// View model for one connected device (or offline blueprint preview) rendered as a collapsed sub-panel row.
pub struct DeviceRenderEntry<'a> {
    pub definition: &'a DeviceDefinition,
    pub device_config: &'a DeviceConfig,
    pub transport_label: &'a str,
    pub battery_percent: Option<u8>,
    pub is_charging: bool,
    pub has_blueprint: bool,
    pub selected_control_id: &'a str,
    pub active_control_ids: &'a [String],
}

/// Full input state used to render the contextual SDUI v2 Settings pane.
pub struct SettingsRenderState<'a> {
    pub config: &'a MacroPadConfig,
    pub entries: &'a [DeviceRenderEntry<'a>],
    pub attached_count: usize,
    pub learning_device: Option<&'a DeviceDefinition>,
    pub learning_phase: &'a LearningPhase,
    pub learned_count: usize,
    pub audit_report: Option<&'a CoverageAuditReport>,
    pub onboarding: &'a OnboardingState,
    pub offline_preview: bool,
    pub scan_status: Option<&'a str>,
    pub diagnostics_logs: &'a [String],
    pub exported_json_preview: Option<&'a str>,
}

/// Builds the typed contextual `SDUINode` settings tree with collapsed per-device sub-panel items.
pub fn build_settings_pane(state: &SettingsRenderState<'_>) -> SDUINode {
    let perms = [
        ("accessibility", "Dispatches keyboard shortcuts, mouse events, media keys, and system actions to the foreground app."),
        ("input_monitoring", "Reads HID reports and sends LCD updates to USB macropads and HID wireless remotes via Archipelago host."),
        ("bluetooth", "Connects to paired or advertising Bluetooth LE macropads without a proprietary dongle."),
    ]
    .into_iter()
    .map(|(k, r)| PermissionItem { kind: k.into(), reason: Some(r.into()) })
    .collect();

    let header = SDUINode::ExtensionHeader(ExtensionHeaderNode {
        id: "macropad_header".into(),
        title: "Enable".into(),
        subtitle: if state.config.enabled {
            if state.attached_count == 0 {
                "Active — waiting for a connected macropad".into()
            } else {
                format!("Active — {} connected device(s)", state.attached_count)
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
            children.push(build_onboarding_section(state));
        } else if state.entries.is_empty() && !state.offline_preview {
            children.extend(build_disconnected_sections(state));
        } else {
            children.push(build_devices_list_section(state));
            children.push(build_preferences_section(state));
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
            message: "Attach a USB Stream Deck or wireless dongle, or pair your Bluetooth remote in system Bluetooth Settings (for XP-Pen ACK05, hold Dial Center 6s), then click Scan for Devices.".into(),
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

    let advanced = disclosure(
        "offline_tools_disclosure",
        "Offline Preview & Diagnostics",
        Some(format!("{} diagnostic event(s)", state.diagnostics_logs.len())),
        "wrench.and.screwdriver",
        vec![
            SDUINode::Button(
                ButtonNode::new("preview_offline_btn", "Preview Supported Devices Offline", "toggle_offline_preview")
                    .icon("slider.horizontal.3")
                    .style(ButtonStyle::Default),
            ),
            build_diagnostics_disclosure(state.diagnostics_logs),
        ],
    );

    vec![
        section("devices_empty_section", "Connected Devices", None, device_children),
        section("offline_tools_section", "Advanced", None, vec![advanced]),
    ]
}

fn build_devices_list_section(state: &SettingsRenderState<'_>) -> SDUINode {
    let mut children: Vec<SDUINode> = state
        .entries
        .iter()
        .map(|entry| {
            let dev = entry.definition;
            let cfg = entry.device_config;
            let icon = if dev.controls.iter().any(|c| c.has_display_lcd) {
                "square.grid.3x3.fill"
            } else if dev.controls.iter().any(|c| c.kind == ControlKind::RotaryEncoder) {
                "dial.medium.fill"
            } else {
                "keyboard"
            };
            let bat = entry.battery_percent.map(|p| {
                if entry.is_charging { format!(" · {p}% ⚡") } else { format!(" · {p}%") }
            }).unwrap_or_default();
            let bound_count = active_layer(cfg).map(|l| l.bindings.len()).unwrap_or(0);
            let subtitle = format!("{} · {} controls · {bound_count} bound{bat}", entry.transport_label, dev.controls.len());
            let badge = if !entry.has_blueprint {
                "Unmapped"
            } else if cfg.enabled {
                "Active"
            } else {
                "Paused"
            };

            SDUINode::NavigationLink(NavigationLinkNode {
                id: format!("device_subpanel:{}", dev.id),
                title: dev.name.clone(),
                subtitle: Some(subtitle),
                icon: Some(icon.into()),
                tint_color: cfg.enabled.then(|| "#0DFDCA".into()),
                badge_text: Some(badge.into()),
                destination_title: dev.name.clone(),
                destination_nodes: build_device_subpanel_nodes(entry, state.config.hold_threshold_ms),
            })
        })
        .collect();

    if state.attached_count == 0 {
        children.push(btn_group("offline_preview_actions", vec![
            btn_item("offline_scan_btn", "Scan for Devices", Some("dot.radiowaves.left.and.right"), "scan_devices", ButtonStyle::Prominent),
            btn_item("exit_offline_btn", "Exit Offline Preview", None, "toggle_offline_preview", ButtonStyle::Default),
        ]));
    } else {
        children.push(btn_group("connected_device_actions", vec![
            btn_item("rescan_devices_btn", "Rescan Devices", Some("arrow.clockwise"), "scan_devices", ButtonStyle::Default),
        ]));
    }

    if let Some(status) = state.scan_status {
        children.push(SDUINode::Text(
            TextNode::new("scan_status_text", status).style(TextStyle::Secondary),
        ));
    }

    let (title, subtitle) = if state.attached_count == 0 {
        ("Offline Blueprint Preview", Some("No physical hardware connected — select any blueprint to configure profiles offline."))
    } else {
        ("Connected Devices", Some("All connected devices run simultaneously. Select a device to configure its keys and backlight."))
    };

    section("connected_devices_section", title, subtitle, children)
}

fn build_preferences_section(state: &SettingsRenderState<'_>) -> SDUINode {
    let mut tools_children = vec![
        btn_group("config_io_buttons", vec![
            btn_item("export_cfg_btn", "Export Config JSON", Some("square.and.arrow.up"), "export_config", ButtonStyle::Default),
            btn_item("learn_open_btn", "Teach Unknown Device", Some("plus.magnifyingglass"), "start_open_learning", ButtonStyle::Default),
            btn_item("reset_cfg_btn", "Reset All Devices", Some("arrow.counterclockwise"), "reset_defaults", ButtonStyle::Destructive),
        ]),
    ];
    if let Some(exported) = state.exported_json_preview {
        tools_children.push(text_input("config_json_box", "Config JSON (Paste to Import)", exported, None, true, "import_config", false));
    }
    tools_children.push(build_diagnostics_disclosure(state.diagnostics_logs));

    section("preferences_and_tools_section", "Global Preferences & Diagnostics", None, vec![
        toggle(
            "show_all_labels_toggle",
            "Show Key Action Labels",
            Some("Display bound action names under every key in the visual pad."),
            Some("tag"),
            state.config.show_all_labels,
            "show_all_labels",
            None,
        ),
        toggle(
            "live_activity_toasts_toggle",
            "Live Activity Mode Toasts",
            Some("Show Notch/Island confirmation when switching banks or dial modes."),
            Some("rectangle.topthird.inset.filled"),
            state.config.show_live_activity_toasts,
            "live_activity_toasts",
            Some("Transient toasts pause their countdown while hovered."),
        ),
        disclosure(
            "tools_disclosure",
            "Backup, Learn Mode & Packet Trace",
            Some(format!("{} diagnostic event(s)", state.diagnostics_logs.len())),
            "wrench.and.screwdriver",
            tools_children,
        ),
    ])
}

/// Builds the full SDUI v2 Settings payload JSON, embedding `interactive_key_map` inside every device sub-panel.
pub fn build_settings_pane_json(state: &SettingsRenderState<'_>) -> Value {
    let mut json = serde_json::to_value(build_settings_pane(state)).unwrap_or(Value::Null);
    if state.config.enabled && !state.onboarding.active && !state.entries.is_empty() {
        let mut maps = HashMap::new();
        for entry in state.entries {
            if !entry.device_config.enabled {
                continue;
            }
            let key_map = build_interactive_key_map_node(
                entry.definition,
                active_layer(entry.device_config),
                Some(entry.selected_control_id),
                entry.active_control_ids,
                entry.device_config.orientation_degrees,
                state.config.show_all_labels,
            );
            maps.insert(entry.definition.id.clone(), key_map);
        }
        inject_interactive_key_maps(&mut json, &maps);
    }
    json
}
