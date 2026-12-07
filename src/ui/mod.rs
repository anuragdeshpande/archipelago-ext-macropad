use crate::learning::LearningPhase;
use crate::model::{DeviceDefinition, DeviceTelemetry, MacroPadConfig};
use archipelago_sdk::sdui::{
    ButtonNode, ButtonStyle, CalloutNode, ExtensionHeaderNode, LayoutAlignment, LayoutAxis,
    MetricRowNode, PermissionItem, SDUINode, SectionNode, TextNode, TextStyle, Tone,
};
use archipelago_sdk::traits::{DockWidget, DockWidgetBuilder, LiveActivity, LiveActivityBuilder};

/// Builds the SDUI v2 Settings pane following Archipelago surface design rules.
pub fn build_settings_pane(
    config: &MacroPadConfig,
    telemetry: Option<&DeviceTelemetry>,
    devices: &[&DeviceDefinition],
    learning_phase: &LearningPhase,
) -> SDUINode {
    let header = SDUINode::ExtensionHeader(ExtensionHeaderNode {
        id: "macropad_header".to_string(),
        title: "Enable".to_string(),
        subtitle: if config.enabled {
            "Active — listening for macropad controls".to_string()
        } else {
            "Paused — all hardware mappings bypassed".to_string()
        },
        icon_name: "dial.medium.fill".to_string(),
        tint_color: "#0DFDCA".to_string(),
        is_enabled: config.enabled,
        action_id: "enable_toggle".to_string(),
        required_permissions: vec![
            PermissionItem {
                kind: "accessibility".to_string(),
                reason: Some(
                    "Dispatches keyboard shortcuts, mouse events, and system actions to the active app."
                        .to_string(),
                ),
            },
            PermissionItem {
                kind: "input_monitoring".to_string(),
                reason: Some(
                    "Reads raw HID reports from USB dongles and wired macropads via Archipelago host."
                        .to_string(),
                ),
            },
            PermissionItem {
                kind: "bluetooth".to_string(),
                reason: Some(
                    "Connects directly to Bluetooth LE macropads without a USB dongle."
                        .to_string(),
                ),
            },
        ],
    });

    let mut children = vec![header];

    // Progressive disclosure: hide dependent configuration when disabled.
    if config.enabled {
        let status_text = match telemetry {
            Some(t) if t.connected => {
                let bat = t
                    .battery_percent
                    .map(|p| format!(" · {p}%"))
                    .unwrap_or_default();
                format!("Connected ({:?}){bat}", t.transport)
            }
            _ => "No hardware connected — ready to pair or run Learn Mode".to_string(),
        };

        let active_profile = config
            .profiles
            .iter()
            .find(|p| p.id == config.active_profile_id)
            .or_else(|| config.profiles.first());

        let layer_name = active_profile
            .and_then(|p| p.layers.iter().find(|l| l.id == p.active_layer_id))
            .map(|l| l.name.as_str())
            .unwrap_or("Group 1");

        let dial_name = active_profile
            .and_then(|p| p.dial_modes.iter().find(|d| d.id == p.active_dial_mode_id))
            .map(|d| d.name.as_str())
            .unwrap_or("Zoom");

        let device_names = devices
            .iter()
            .map(|d| d.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");

        let learn_status = match learning_phase {
            LearningPhase::Idle => "Idle".to_string(),
            LearningPhase::CapturingBaseline => "Capturing idle baseline…".to_string(),
            LearningPhase::AwaitingControl { prompt, .. } => prompt.clone(),
            LearningPhase::Completed => "All controls verified".to_string(),
        };

        children.push(SDUINode::Section(SectionNode {
            id: "device_overview_section".to_string(),
            title: Some("Device & Mapping Status".to_string()),
            subtitle: Some(format!("Built-in blueprints: {device_names}")),
            footer: None,
            children: vec![
                SDUINode::MetricRow(MetricRowNode {
                    id: "connection_metric".to_string(),
                    label: "Hardware".to_string(),
                    value_text: Some(status_text),
                    badge_text: None,
                    icon: Some("cable.connector".to_string()),
                    tone: None,
                    trailing_nodes: Vec::new(),
                }),
                SDUINode::MetricRow(MetricRowNode {
                    id: "active_state_metric".to_string(),
                    label: "Active Bank & Dial".to_string(),
                    value_text: Some(format!("{layer_name} · {dial_name}")),
                    badge_text: Some(format!("{}°", config.orientation_degrees)),
                    icon: Some("square.grid.3x3".to_string()),
                    tone: Some(Tone::Accent),
                    trailing_nodes: Vec::new(),
                }),
            ],
        }));

        children.push(SDUINode::Section(SectionNode {
            id: "learning_harness_section".to_string(),
            title: Some("Control Capture & Learn Mode".to_string()),
            subtitle: Some(
                "Map buttons, rotary encoders, or touch surfaces one by one and verify zero gaps."
                    .to_string(),
            ),
            footer: None,
            children: vec![
                SDUINode::Callout(CalloutNode {
                    id: "learn_callout".to_string(),
                    title: Some("Interactive Control Mapper".to_string()),
                    message: learn_status,
                    icon: Some("waveform.path.ecg".to_string()),
                    tone: Tone::Neutral,
                    action_title: Some("Start Learn Mode".to_string()),
                    action_id: Some("start_learning".to_string()),
                }),
                SDUINode::Button(
                    ButtonNode::new(
                        "cycle_layer_btn",
                        "Next Key Group",
                        "cycle_layer",
                    )
                    .icon("arrow.triangle.2.circlepath")
                    .style(ButtonStyle::Default),
                ),
            ],
        }));
    }

    SDUINode::Container {
        id: "macropad_settings_root".to_string(),
        axis: LayoutAxis::Vertical,
        alignment: LayoutAlignment::Leading,
        spacing: 12.0,
        children,
    }
}

/// Builds the 3-state Archipelago Dock Widget for live layer/battery glanceability.
pub fn build_dock_widget(
    config: &MacroPadConfig,
    telemetry: Option<&DeviceTelemetry>,
) -> DockWidget {
    let active_profile = config
        .profiles
        .iter()
        .find(|p| p.id == config.active_profile_id)
        .or_else(|| config.profiles.first());

    let layer_badge = active_profile
        .map(|p| p.active_layer_id.to_uppercase())
        .unwrap_or_else(|| "G1".to_string());

    let dial_name = active_profile
        .and_then(|p| p.dial_modes.iter().find(|d| d.id == p.active_dial_mode_id))
        .map(|d| d.name.clone())
        .unwrap_or_else(|| "Zoom".to_string());

    let battery_text = telemetry
        .and_then(|t| t.battery_percent)
        .map(|p| format!("{p}%"))
        .unwrap_or_else(|| "Ready".to_string());

    let default_square = SDUINode::Container {
        id: "dock_square".to_string(),
        axis: LayoutAxis::Vertical,
        alignment: LayoutAlignment::Center,
        spacing: 4.0,
        children: vec![
            SDUINode::Text(
                TextNode::new("dock_layer", layer_badge.clone())
                    .style(TextStyle::Headline)
                    .bold(),
            ),
            SDUINode::Text(TextNode::new("dock_sub", battery_text.clone()).style(TextStyle::Caption)),
        ],
    };

    let hover_expanded = SDUINode::Container {
        id: "dock_hover".to_string(),
        axis: LayoutAxis::Horizontal,
        alignment: LayoutAlignment::Center,
        spacing: 8.0,
        children: vec![
            SDUINode::Text(
                TextNode::new("hover_layer", format!("{layer_badge} · {dial_name}"))
                    .style(TextStyle::Body)
                    .bold(),
            ),
            SDUINode::Text(
                TextNode::new("hover_bat", battery_text).style(TextStyle::Secondary),
            ),
        ],
    };

    let vertical_expanded = SDUINode::Container {
        id: "dock_expanded".to_string(),
        axis: LayoutAxis::Vertical,
        alignment: LayoutAlignment::Leading,
        spacing: 8.0,
        children: vec![
            SDUINode::Text(
                TextNode::new("expanded_title", format!("MacroPad · {layer_badge}"))
                    .style(TextStyle::Headline)
                    .bold(),
            ),
            SDUINode::Text(
                TextNode::new("expanded_dial", format!("Dial Mode: {dial_name}"))
                    .style(TextStyle::Secondary),
            ),
            SDUINode::Button(ButtonNode::new(
                "dock_next_layer",
                "Switch Layer",
                "cycle_layer",
            )),
        ],
    };

    DockWidgetBuilder::new("macropad_status_widget")
        .title("MacroPad")
        .preview_width(220.0)
        .expanded_size(260.0, 160.0)
        .default_square(default_square)
        .hover_expanded(hover_expanded)
        .vertical_expanded(vertical_expanded)
        .build()
}

/// Builds a transient Notch/Island Live Activity when switching layers or dial modes.
pub fn build_live_activity(title: &str, detail: &str) -> LiveActivity {
    LiveActivityBuilder::new("macropad_mode_switch")
        .leading(SDUINode::Text(
            TextNode::new("la_title", title).style(TextStyle::Headline).bold(),
        ))
        .trailing(SDUINode::Text(
            TextNode::new("la_detail", detail).style(TextStyle::Secondary),
        ))
        .duration_seconds(1.75)
        .build()
}
