use crate::ui::builders::stack;
use archipelago_sdk::sdui::{
    DividerNode, DividerStyle, ImageNode, ImageSource, LayoutAlignment, LayoutAxis, SDUINode,
    TextNode, TextStyle,
};
use archipelago_sdk::traits::{LiveActivity, LiveActivityBuilder};

fn text(id: impl Into<String>, content: impl Into<String>, style: TextStyle, bold: bool) -> SDUINode {
    let node = TextNode::new(id, content).style(style);
    SDUINode::Text(if bold { node.bold() } else { node })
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
