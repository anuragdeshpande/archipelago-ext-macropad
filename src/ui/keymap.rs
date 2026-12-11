use crate::engine::{active_bindings_for_profile, FolderFrame};
use crate::model::{
    preview_cache_key, ActionKind, AppProfile, ControlBinding, ControlKind, ControlShape,
    DeviceConfig, DeviceDefinition, DockWidgetKeyDescriptor, DockWidgetKeyTileSnapshot,
};
use crate::ui::inspector::build_control_popover_tabs;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InteractiveKeyMapPopoverTab {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub nodes: Vec<Value>,
}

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_name: Option<String>,
    #[serde(default)]
    pub is_folder: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_direction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotation_degrees: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub popover_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub popover_tabs: Option<Vec<InteractiveKeyMapPopoverTab>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_rgb_b64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_size_px: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InteractiveKeyMapPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chassis_style: Option<String>,
    pub aspect_ratio: f64,
    pub orientation_degrees: u16,
    pub show_all_labels: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub appearance_key: Option<String>,
    pub controls: Vec<InteractiveKeyMapControl>,
}

fn chassis_style_for(device: &DeviceDefinition) -> &'static str {
    if device.controls.iter().any(|c| c.has_display_lcd) {
        "lcd_deck"
    } else if device.id == "xppen-ack05" {
        "matte_remote"
    } else {
        "generic"
    }
}

fn default_geometry(idx: usize, kind: ControlKind) -> crate::model::ControlGeometry {
    crate::model::ControlGeometry {
        x: 0.08 + (idx % 5) as f64 * 0.18,
        y: 0.12 + (idx / 5) as f64 * 0.28,
        width: 0.14,
        height: 0.22,
        shape: match kind {
            ControlKind::RotaryEncoder => ControlShape::Ring,
            ControlKind::TouchSurface => ControlShape::Strip,
            ControlKind::Button => ControlShape::RoundedRect,
        },
    }
}

fn folder_breadcrumb_for(profile: &AppProfile, folder_stack: &[FolderFrame]) -> Option<String> {
    if folder_stack.is_empty() {
        Some(profile.name.clone())
    } else {
        let names: Vec<String> = folder_stack
            .iter()
            .enumerate()
            .map(|(idx, frame)| {
                let name = profile
                    .folders
                    .get(&frame.folder_id)
                    .map(|f| f.name.clone())
                    .unwrap_or_else(|| frame.folder_id.clone());
                let count = profile
                    .folders
                    .get(&frame.folder_id)
                    .map(|f| f.page_count())
                    .unwrap_or(1);
                if idx + 1 == folder_stack.len() && count > 1 {
                    format!("{name} ({}/{count})", frame.page_index + 1)
                } else {
                    name
                }
            })
            .collect();
        Some(format!("Root / {}", names.join(" / ")))
    }
}

/// Shared DRY builder mapping any device + binding slice into `InteractiveKeyMapPayload`.
fn build_profile_key_map_payload(
    device: &DeviceDefinition,
    profile: &AppProfile,
    folder_stack: &[FolderFrame],
    selected_control_id: Option<&str>,
    active_control_ids: &[String],
    active_dial_direction: Option<&str>,
    dial_rotation_degrees: Option<f64>,
    orientation_degrees: u16,
    show_all_labels: bool,
    hold_threshold_ms: u64,
    include_popover_tabs: bool,
    action_prefix: &str,
    dock_catalog: &[DockWidgetKeyDescriptor],
    dock_previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
) -> InteractiveKeyMapPayload {
    let bindings: &[ControlBinding] = active_bindings_for_profile(profile, folder_stack).unwrap_or(&[]);
    let controls = device
        .controls
        .iter()
        .enumerate()
        .map(|(idx, ctrl)| {
            let geom = ctrl.geometry.clone().unwrap_or_else(|| default_geometry(idx, ctrl.kind));
            let binding = bindings.iter().find(|b| b.control_id == ctrl.id);
            let is_folder = binding.is_some_and(|b| matches!(b.primary_action, ActionKind::OpenFolder { .. }));
            let is_back = binding.is_some_and(|b| matches!(b.primary_action, ActionKind::FolderBack));
            let dock_preview = binding.and_then(|b| match &b.primary_action {
                ActionKind::DockWidget { widget_id, tab_id } => {
                    dock_previews.get(&preview_cache_key(widget_id, tab_id.as_deref()))
                }
                _ => None,
            });
            let sublabel = if ctrl.kind == ControlKind::RotaryEncoder {
                profile.dial_modes.iter().find(|d| d.id == profile.active_dial_mode_id).map(|d| d.name.clone())
            } else if let Some(preview) = dock_preview {
                let prefix = binding.and_then(|b| b.custom_label.clone()).unwrap_or_else(|| preview.title.clone());
                if preview.value_text.is_empty() {
                    Some(prefix)
                } else {
                    Some(format!("{prefix} {}", preview.value_text))
                }
            } else {
                binding
                    .filter(|b| !matches!(b.primary_action, ActionKind::Disabled) || b.custom_label.is_some())
                    .map(|b| b.custom_label.clone().unwrap_or_else(|| short_action_label(&b.primary_action)))
            };
            let icon_name = if let Some(custom_icon) = binding
                .and_then(|b| b.custom_icon.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(custom_icon.to_string())
            } else if is_folder {
                Some("folder.fill".into())
            } else if is_back {
                Some("arrow.uturn.backward".into())
            } else if binding.is_some_and(|b| matches!(b.primary_action, ActionKind::FolderPagePrev)) {
                Some("chevron.left.circle.fill".into())
            } else if binding.is_some_and(|b| matches!(b.primary_action, ActionKind::FolderPageNext)) {
                Some("chevron.right.circle.fill".into())
            } else if let Some(preview) = dock_preview {
                preview.symbol_name.clone().or_else(|| Some("dock.rectangle".into()))
            } else if binding.is_some_and(|b| matches!(b.primary_action, ActionKind::DockWidget { .. })) {
                Some("dock.rectangle".into())
            } else if binding.is_some_and(|b| matches!(b.primary_action, ActionKind::ToggleKeyMapOverlay)) {
                Some("rectangle.on.rectangle".into())
            } else if binding.is_some_and(|b| matches!(b.primary_action, ActionKind::ToggleRadialRing)) {
                Some("circle.hexagongrid.fill".into())
            } else {
                None
            };

            let is_physically_active = active_control_ids.iter().any(|id| id == &ctrl.id);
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
                is_selected: selected_control_id == Some(ctrl.id.as_str())
                    || dock_preview.is_some_and(|p| p.is_expanded && p.is_active_tab),
                is_active: is_physically_active,
                badge: ctrl.has_display_lcd.then(|| "LCD".into()),
                action_id: Some(format!("{action_prefix}:{}", ctrl.id)),
                icon_name,
                is_folder,
                active_direction: (ctrl.kind == ControlKind::RotaryEncoder)
                    .then(|| active_dial_direction.map(str::to_string))
                    .flatten(),
                rotation_degrees: (ctrl.kind == ControlKind::RotaryEncoder)
                    .then_some(dial_rotation_degrees)
                    .flatten(),
                popover_title: include_popover_tabs.then(|| format!("{} · {}", profile.name, ctrl.label)),
                popover_tabs: include_popover_tabs
                    .then(|| build_control_popover_tabs(device, profile, ctrl, binding, hold_threshold_ms, dock_catalog)),
                preview_rgb_b64: dock_preview.and_then(|p| p.preview_rgb_b64.clone()),
                preview_size_px: dock_preview.and_then(|p| p.preview_rgb_b64.as_ref().and(p.preview_size_px)),
            }
        })
        .collect();

    InteractiveKeyMapPayload {
        title: Some(device.name.clone()),
        subtitle: folder_breadcrumb_for(profile, folder_stack),
        chassis_style: Some(chassis_style_for(device).into()),
        aspect_ratio: if device.id == "xppen-ack05" { 2.1 } else { 1.7 },
        orientation_degrees: if device.supports_orientations { orientation_degrees } else { 0 },
        show_all_labels,
        appearance_key: Some(format!("macropad_overlay:{}", device.id)),
        controls,
    }
}

/// Builds a Settings `interactive_key_map` node with contextual editing popovers.
pub fn build_profile_key_map_node(
    device: &DeviceDefinition,
    profile: &AppProfile,
    folder_stack: &[FolderFrame],
    selected_control_id: Option<&str>,
    active_control_ids: &[String],
    active_dial_direction: Option<&str>,
    dial_rotation_degrees: Option<f64>,
    orientation_degrees: u16,
    show_all_labels: bool,
    hold_threshold_ms: u64,
    dock_catalog: &[DockWidgetKeyDescriptor],
    dock_previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
) -> Value {
    let payload = build_profile_key_map_payload(
        device, profile, folder_stack, selected_control_id, active_control_ids,
        active_dial_direction, dial_rotation_degrees, orientation_degrees, show_all_labels,
        hold_threshold_ms, true, &format!("dev:{}:select_control", device.id),
        dock_catalog, dock_previews,
    );
    serde_json::json!({
        "type": "interactive_key_map",
        "id": format!("macropad_interactive_key_map:{}:{}", device.id, profile.id),
        "payload": payload
    })
}

/// Builds a live 3D visual model for Calibration showing physical key depression & verification progress.
pub fn build_calibration_key_map_node(
    device: &DeviceDefinition,
    orientation_degrees: u16,
    active_control_ids: &[String],
    active_dial_direction: Option<&str>,
    dial_rotation_degrees: Option<f64>,
    prompted_control_id: Option<&str>,
    verified_control_ids: &[String],
) -> Value {
    let controls: Vec<InteractiveKeyMapControl> = device
        .controls
        .iter()
        .enumerate()
        .map(|(idx, ctrl)| {
            let geom = ctrl.geometry.clone().unwrap_or_else(|| default_geometry(idx, ctrl.kind));
            let is_verified = verified_control_ids.iter().any(|id| id == &ctrl.id);
            let is_prompted = prompted_control_id == Some(ctrl.id.as_str());
            InteractiveKeyMapControl {
                id: ctrl.id.clone(),
                label: ctrl.label.clone(),
                sublabel: if is_verified { Some("✓".into()) } else if is_prompted { Some("Press".into()) } else { None },
                kind: ctrl.kind,
                shape: geom.shape,
                x: geom.x,
                y: geom.y,
                width: geom.width,
                height: geom.height,
                is_selected: is_prompted || is_verified,
                is_active: active_control_ids.iter().any(|id| id == &ctrl.id),
                badge: ctrl.has_display_lcd.then(|| "LCD".into()),
                action_id: None,
                icon_name: is_verified.then(|| "checkmark.circle.fill".into()),
                is_folder: false,
                active_direction: (ctrl.kind == ControlKind::RotaryEncoder)
                    .then(|| active_dial_direction.map(str::to_string))
                    .flatten(),
                rotation_degrees: (ctrl.kind == ControlKind::RotaryEncoder)
                    .then_some(dial_rotation_degrees)
                    .flatten(),
                popover_title: None,
                popover_tabs: None,
                preview_rgb_b64: None,
                preview_size_px: None,
            }
        })
        .collect();

    let payload = InteractiveKeyMapPayload {
        title: Some(format!("{} · Live Test", device.name)),
        subtitle: Some(if prompted_control_id.is_some() {
            "Press or rotate highlighted control".into()
        } else {
            "Press any physical control to watch it react".into()
        }),
        chassis_style: Some(chassis_style_for(device).into()),
        aspect_ratio: if device.id == "xppen-ack05" { 2.1 } else { 1.7 },
        orientation_degrees: if device.supports_orientations { orientation_degrees } else { 0 },
        show_all_labels: true,
        appearance_key: Some(format!("macropad_overlay:{}", device.id)),
        controls,
    };

    serde_json::json!({
        "type": "interactive_key_map",
        "id": format!("macropad_calibration_keymap:{}", device.id),
        "payload": payload
    })
}

/// Builds the generic `set_keymap_overlay` payload exposing any device layout as a live interactive screen surface.
pub fn build_overlay_spec_json(
    device: &DeviceDefinition,
    device_config: &DeviceConfig,
    profile: &AppProfile,
    folder_stack: &[FolderFrame],
    active_control_ids: &[String],
    active_dial_direction: Option<&str>,
    dial_rotation_degrees: Option<f64>,
    hold_threshold_ms: u64,
    dock_catalog: &[DockWidgetKeyDescriptor],
    dock_previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
) -> Value {
    let mut payload = build_profile_key_map_payload(
        device, profile, folder_stack, None, active_control_ids,
        active_dial_direction, dial_rotation_degrees, profile.orientation_degrees, true,
        hold_threshold_ms, false, &format!("overlay_trigger:{}", device.id),
        dock_catalog, dock_previews,
    );
    // Avoid duplicating title/subtitle header inside the overlay canvas itself.
    payload.title = None;
    payload.subtitle = None;

    let mut breadcrumb = vec![profile.name.clone()];
    for (idx, frame) in folder_stack.iter().enumerate() {
        let name = profile
            .folders
            .get(&frame.folder_id)
            .map(|f| f.name.clone())
            .unwrap_or_else(|| frame.folder_id.clone());
        let count = profile
            .folders
            .get(&frame.folder_id)
            .map(|f| f.page_count())
            .unwrap_or(1);
        if idx + 1 == folder_stack.len() && count > 1 {
            breadcrumb.push(format!("{name} ({}/{count})", frame.page_index + 1));
        } else {
            breadcrumb.push(name);
        }
    }
    let display_title = device_config
        .custom_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&device.name);

    serde_json::json!({
        "id": format!("macropad_overlay:{}", device.id),
        "title": display_title,
        "subtitle": profile.app_identifier.clone().unwrap_or_else(|| "All Applications".into()),
        "icon_name": if device.controls.iter().any(|c| c.has_display_lcd) { "square.grid.3x3.fill" } else { "dial.medium.fill" },
        "breadcrumb": breadcrumb,
        "can_go_back": !folder_stack.is_empty(),
        "back_action_id": format!("overlay_back:{}", device.id),
        "dismiss_action_id": format!("overlay_dismiss:{}", device.id),
        "title_placement": device_config.name_placement.as_str(),
        "physical_width_mm": device.physical_width_mm,
        "physical_height_mm": device.physical_height_mm,
        "key_map": payload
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
        ActionKind::SwitchDialMode { target_mode_id } => target_mode_id.as_ref().map(|id| format!("Dial {id}")).unwrap_or_else(|| "Dial Mode".into()),
        ActionKind::OpenFolder { name, .. } => name.clone(),
        ActionKind::FolderBack => "Back".into(),
        ActionKind::FolderPagePrev => "Prev Page".into(),
        ActionKind::FolderPageNext => "Next Page".into(),
        ActionKind::ToggleKeyMapOverlay => "Pad Overlay".into(),
        ActionKind::ToggleRadialRing => "Radial Ring".into(),
        ActionKind::DockWidget { widget_id, tab_id } => {
            if let Some(tab) = tab_id.as_deref().filter(|s| !s.is_empty()) {
                tab.to_uppercase()
            } else {
                widget_id.rsplit('.').next().unwrap_or(widget_id).into()
            }
        }
        ActionKind::ToggleCheatSheet | ActionKind::Disabled => "Unassigned".into(),
    }
}

/// Builds a generic `surface_appearance` SDUI v2 node linking a device to host Glass overrides.
pub fn build_device_appearance_node(device: &DeviceDefinition) -> Value {
    serde_json::json!({
        "type": "surface_appearance",
        "id": format!("dev:{}:appearance", device.id),
        "surface_key": format!("macropad_overlay:{}", device.id),
        "surface_title": device.name,
        "header_title": "Appearance"
    })
}

/// Replaces `macropad_keymap_placeholder:<device_id>:<profile_id>`, `macropad_cal_keymap_placeholder:<device_id>`,
/// and `macropad_appearance_placeholder:<device_id>` with their structured SDUI v2 nodes.
pub fn inject_interactive_key_maps(
    node: &mut Value,
    maps: &HashMap<String, Value>,
    cal_maps: &HashMap<String, Value>,
    appearance_nodes: &HashMap<String, Value>,
) {
    if let Some(id) = node.get("id").and_then(Value::as_str) {
        if let Some(key) = id.strip_prefix("macropad_keymap_placeholder:") {
            if let Some(key_map) = maps.get(key) {
                *node = key_map.clone();
                return;
            }
        }
        if let Some(dev_id) = id.strip_prefix("macropad_cal_keymap_placeholder:") {
            if let Some(key_map) = cal_maps.get(dev_id) {
                *node = key_map.clone();
                return;
            }
        }
        if let Some(dev_id) = id.strip_prefix("macropad_appearance_placeholder:") {
            if let Some(appearance) = appearance_nodes.get(dev_id) {
                *node = appearance.clone();
                return;
            }
        }
    }
    for key in ["children", "destination_nodes"] {
        if let Some(arr) = node.get_mut(key).and_then(Value::as_array_mut) {
            for child in arr {
                inject_interactive_key_maps(child, maps, cal_maps, appearance_nodes);
            }
        }
    }
}
