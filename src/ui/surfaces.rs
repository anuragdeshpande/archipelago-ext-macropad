use crate::engine::{active_layer, active_profile};
use crate::model::{DeviceTelemetry, MacroPadConfig};
use crate::ui::builders::stack;
use crate::ui::keymap::short_action_label;
use archipelago_sdk::sdui::{
    ButtonNode, ButtonStyle, DividerNode, DividerStyle, ImageNode, ImageSource, LayoutAlignment,
    LayoutAxis, SDUINode, TextNode, TextStyle,
};
use archipelago_sdk::traits::{DockWidget, DockWidgetBuilder, LiveActivity, LiveActivityBuilder};

fn text(id: impl Into<String>, content: impl Into<String>, style: TextStyle, bold: bool) -> SDUINode {
    let node = TextNode::new(id, content).style(style);
    SDUINode::Text(if bold { node.bold() } else { node })
}

/// Builds the 3-state Archipelago Dock Widget for live bank, dial mode, battery, and key cheat-sheet.
pub fn build_dock_widget(config: &MacroPadConfig, telemetry: Option<&DeviceTelemetry>) -> DockWidget {
    let profile = active_profile(config);
    let layer = active_layer(config);
    let layer_badge = profile.map(|p| p.active_layer_id.to_uppercase()).unwrap_or_else(|| "G1".into());
    let profile_name = profile.map(|p| p.name.as_str()).unwrap_or("Global");
    let dial_name = profile
        .and_then(|p| p.dial_modes.iter().find(|d| d.id == p.active_dial_mode_id))
        .map(|d| d.name.as_str())
        .unwrap_or("Zoom");
    let battery_text = telemetry
        .and_then(|t| t.battery_percent)
        .map(|p| format!("{p}%"))
        .unwrap_or_else(|| if config.enabled { "Ready" } else { "Off" }.into());

    let default_square = stack("dock_square", LayoutAxis::Vertical, LayoutAlignment::Center, 4.0, vec![
        text("dock_layer", &layer_badge, TextStyle::Headline, true),
        text("dock_sub", &battery_text, TextStyle::Caption, false),
    ]);
    let summary = format!("{profile_name} · {layer_badge} · {dial_name}");
    let hover_expanded = stack("dock_hover", LayoutAxis::Horizontal, LayoutAlignment::Center, 8.0, vec![
        text("hover_layer", &summary, TextStyle::Body, true),
        text("hover_bat", &battery_text, TextStyle::Secondary, false),
    ]);

    let mut expanded_children = vec![
        text("expanded_title", summary, TextStyle::Headline, true),
        SDUINode::Divider(DividerNode { id: "dock_cheat_divider".into(), style: DividerStyle::CenteredPartial }),
    ];
    if let Some(l) = layer {
        for b in l.bindings.iter().take(6) {
            let title = b.custom_label.clone().unwrap_or_else(|| short_action_label(&b.primary_action));
            expanded_children.push(text(format!("cheat_{}", b.control_id), format!("{}: {title}", b.control_id.to_uppercase()), TextStyle::Caption, false));
        }
    }
    expanded_children.push(stack("dock_actions_row", LayoutAxis::Horizontal, LayoutAlignment::Center, 8.0, vec![
        SDUINode::Button(ButtonNode::new("dock_next_layer", "Next Bank", "cycle_layer").style(ButtonStyle::Default)),
        SDUINode::Button(ButtonNode::new("dock_next_dial", "Dial Mode", "cycle_dial_mode").style(ButtonStyle::Default)),
    ]));

    DockWidgetBuilder::new("macropad_status_widget")
        .title("MacroPad")
        .preview_width(250.0)
        .expanded_size(280.0, 220.0)
        .default_square(default_square)
        .hover_expanded(hover_expanded)
        .vertical_expanded(stack("dock_expanded", LayoutAxis::Vertical, LayoutAlignment::Leading, 4.0, expanded_children))
        .build()
}

/// Builds a transient Notch/Island Live Activity (`1.75s` dismiss, centered partial divider, 4px/8px scale).
pub fn build_live_activity(icon_name: &str, primary: &str, detail: &str) -> LiveActivity {
    let leading = stack("la_leading", LayoutAxis::Horizontal, LayoutAlignment::Center, 4.0, vec![
        SDUINode::Image(ImageNode {
            id: "la_icon".into(),
            source: ImageSource::System { name: icon_name.into() },
            width: Some(14.0),
            height: Some(14.0),
            corner_radius: 0.0,
        }),
        text("la_title", primary, TextStyle::Headline, true),
    ]);
    let expanded = stack("la_expanded", LayoutAxis::Vertical, LayoutAlignment::Center, 8.0, vec![
        SDUINode::Divider(DividerNode { id: "la_hover_sep".into(), style: DividerStyle::CenteredPartial }),
        text("la_hover_detail", format!("{primary} · {detail}"), TextStyle::Caption, false),
    ]);
    LiveActivityBuilder::new("macropad_mode_switch")
        .leading(leading)
        .trailing(text("la_detail", detail, TextStyle::Secondary, false))
        .expanded(expanded)
        .duration_seconds(1.75)
        .build()
}

pub fn build_layer_live_activity(layer_id: &str, layer_name: &str) -> LiveActivity {
    build_live_activity("square.stack.3d.up", &layer_id.to_uppercase(), layer_name)
}

pub fn build_dial_mode_live_activity(mode_id: &str, mode_name: &str) -> LiveActivity {
    build_live_activity("dial.medium.fill", &mode_id.to_uppercase(), mode_name)
}

pub fn build_connection_live_activity(device_name: &str, connected: bool) -> LiveActivity {
    build_live_activity("cable.connector", device_name, if connected { "Connected" } else { "Disconnected" })
}

pub fn build_low_battery_live_activity(device_name: &str, percent: u8) -> LiveActivity {
    build_live_activity("battery.25percent", device_name, &format!("{percent}%"))
}
