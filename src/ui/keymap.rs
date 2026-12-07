use crate::model::{ActionKind, ControlKind, ControlShape, DeviceDefinition, LayerDefinition};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InteractiveKeyMapControl {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sublabel: Option<String>,
    pub kind: ControlKind,
    pub shape: ControlShape,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub is_selected: bool,
    pub is_active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InteractiveKeyMapPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    pub aspect_ratio: f64,
    pub orientation_degrees: u16,
    pub show_all_labels: bool,
    pub controls: Vec<InteractiveKeyMapControl>,
}

/// Builds a generic `interactive_key_map` SDUI v2 JSON node for the given device & active layer.
pub fn build_interactive_key_map_node(
    device: &DeviceDefinition,
    layer: Option<&LayerDefinition>,
    selected_control_id: Option<&str>,
    active_control_ids: &[String],
    orientation_degrees: u16,
    show_all_labels: bool,
) -> Value {
    let controls = device
        .controls
        .iter()
        .enumerate()
        .map(|(idx, ctrl)| {
            let geom = ctrl.geometry.clone().unwrap_or_else(|| crate::model::ControlGeometry {
                x: 0.08 + (idx % 5) as f64 * 0.18,
                y: 0.12 + (idx / 5) as f64 * 0.28,
                width: 0.14,
                height: 0.22,
                shape: match ctrl.kind {
                    ControlKind::RotaryEncoder => ControlShape::Ring,
                    ControlKind::TouchSurface => ControlShape::Strip,
                    ControlKind::Button => ControlShape::RoundedRect,
                },
            });
            let sublabel = layer
                .and_then(|l| l.bindings.iter().find(|b| b.control_id == ctrl.id))
                .filter(|b| !matches!(b.primary_action, ActionKind::Disabled) || b.custom_label.is_some())
                .map(|b| b.custom_label.clone().unwrap_or_else(|| short_action_label(&b.primary_action)));

            InteractiveKeyMapControl {
                id: ctrl.id.clone(),
                label: ctrl.label.clone(),
                sublabel,
                kind: ctrl.kind,
                shape: geom.shape,
                x: geom.x,
                y: geom.y,
                width: geom.width,
                height: geom.height,
                is_selected: selected_control_id == Some(ctrl.id.as_str()),
                is_active: active_control_ids.iter().any(|id| id == &ctrl.id),
                badge: ctrl.has_display_lcd.then(|| "LCD".into()),
                action_id: Some(format!("dev:{}:select_control:{}", device.id, ctrl.id)),
            }
        })
        .collect();

    let payload = InteractiveKeyMapPayload {
        title: Some(device.name.clone()),
        subtitle: layer.map(|l| l.name.clone()),
        aspect_ratio: if device.id == "xppen-ack05" { 2.1 } else { 1.7 },
        orientation_degrees: if device.supports_orientations { orientation_degrees } else { 0 },
        show_all_labels,
        controls,
    };

    serde_json::json!({
        "type": "interactive_key_map",
        "id": format!("macropad_interactive_key_map:{}", device.id),
        "payload": payload
    })
}

/// Formats a concise human-readable summary of an `ActionKind` for key tiles and labels.
pub fn short_action_label(action: &ActionKind) -> String {
    match action {
        ActionKind::Shortcut { key, modifiers } => {
            let mods: String = modifiers.iter().map(|m| match m.as_str() {
                "command" | "cmd" => "⌘",
                "shift" => "⇧",
                "option" | "alt" => "⌥",
                "control" | "ctrl" => "⌃",
                other => other,
            }).collect();
            format!("{mods}{}", key.to_uppercase())
        }
        ActionKind::Macro { steps } => format!("Macro ({})", steps.len()),
        ActionKind::Mouse { operation } => format!("{operation:?}"),
        ActionKind::MediaControl { command } => format!("{command:?}"),
        ActionKind::SystemAction { action } => format!("{action:?}"),
        ActionKind::LaunchApp { app_identifier } => app_identifier.rsplit('.').next().unwrap_or(app_identifier).into(),
        ActionKind::OpenUrl { .. } => "Open URL".into(),
        ActionKind::SwitchLayer { target_layer_id } => target_layer_id.as_ref().map(|id| format!("Bank {id}")).unwrap_or_else(|| "Next Bank".into()),
        ActionKind::SwitchDialMode { target_mode_id } => target_mode_id.as_ref().map(|id| format!("Dial {id}")).unwrap_or_else(|| "Dial Mode".into()),
        ActionKind::ToggleCheatSheet => "Unassigned".into(),
        ActionKind::Disabled => "Unassigned".into(),
    }
}

/// Replaces `macropad_keymap_placeholder:<device_id>` nodes across root & `destination_nodes`.
pub fn inject_interactive_key_maps(node: &mut Value, maps: &HashMap<String, Value>) {
    if let Some(id) = node.get("id").and_then(Value::as_str) {
        if let Some(dev_id) = id.strip_prefix("macropad_keymap_placeholder:") {
            if let Some(key_map) = maps.get(dev_id) {
                *node = key_map.clone();
                return;
            }
        }
    }
    for key in ["children", "destination_nodes"] {
        if let Some(arr) = node.get_mut(key).and_then(Value::as_array_mut) {
            for child in arr {
                inject_interactive_key_maps(child, maps);
            }
        }
    }
}
