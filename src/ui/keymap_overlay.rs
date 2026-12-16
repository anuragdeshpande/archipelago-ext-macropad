use crate::brains::LiveTileState;
use crate::engine::FolderFrame;
use crate::model::{
    ActionKind, AppProfile, ControlKind, DeviceConfig, DeviceDefinition, DockWidgetKeyDescriptor,
    DockWidgetKeyTileSnapshot,
};
use crate::ui::keymap::{
    build_profile_key_map_payload_with_live, chassis_style_for, default_geometry,
    InteractiveKeyMapControl, InteractiveKeyMapPayload,
};
use serde_json::Value;
use std::collections::HashMap;

/// Attaches optional live battery telemetry onto an `interactive_key_map` node or `set_keymap_overlay` payload.
pub fn attach_battery_telemetry(value: &mut Value, battery: Option<(u8, bool)>) {
    let Some((percent, charging)) = battery else {
        return;
    };
    let clamped = percent.min(100);
    if let Some(obj) = value.as_object_mut() {
        if obj.contains_key("key_map") {
            obj.insert("battery_percent".into(), Value::from(clamped));
            obj.insert("is_charging".into(), Value::Bool(charging));
            if let Some(km) = obj.get_mut("key_map") {
                attach_battery_telemetry(km, Some((clamped, charging)));
            }
            return;
        }
        if let Some(payload) = obj.get_mut("payload") {
            attach_battery_telemetry(payload, Some((clamped, charging)));
            return;
        }
        obj.insert("battery_percent".into(), Value::from(clamped));
        obj.insert("is_charging".into(), Value::Bool(charging));
    }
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
                has_tactile_dot: ctrl.has_tactile_dot,
                popover_clear_action_id: None,
                popover_clear_tooltip: None,
                double_click_action_id: None,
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
        aspect_ratio: device
            .physical_width_mm
            .zip(device.physical_height_mm)
            .filter(|&(w, h)| w > 0.0 && h > 0.0)
            .map(|(w, h)| (w / h).clamp(0.6, 3.0))
            .unwrap_or_else(|| if device.id == "xppen-ack05" { 1.81 } else { 1.7 }),
        orientation_degrees: if device.supports_orientations { orientation_degrees } else { 0 },
        show_all_labels: true,
        appearance_key: Some(format!("macropad_overlay:{}", device.id)),
        navigation_context_key: None,
        pager: None,
        battery_percent: None,
        is_charging: None,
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
    build_overlay_spec_json_with_live(
        device,
        device_config,
        profile,
        folder_stack,
        active_control_ids,
        active_dial_direction,
        dial_rotation_degrees,
        hold_threshold_ms,
        dock_catalog,
        dock_previews,
        &HashMap::new(),
    )
}

/// Builds `set_keymap_overlay` payload with live plugin/variable tile feedback applied.
pub fn build_overlay_spec_json_with_live(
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
    live_tile_states: &HashMap<String, LiveTileState>,
) -> Value {
    let mut payload = build_profile_key_map_payload_with_live(
        device,
        profile,
        folder_stack,
        None,
        active_control_ids,
        active_dial_direction,
        dial_rotation_degrees,
        profile.orientation_degrees,
        true,
        hold_threshold_ms,
        false,
        &format!("overlay_trigger:{}", device.id),
        dock_catalog,
        dock_previews,
        live_tile_states,
    );
    payload.title = None;
    payload.subtitle = None;

    let mut breadcrumb = vec![profile.name.clone()];
    for (idx, frame) in folder_stack.iter().enumerate() {
        let name = profile
            .folders
            .get(&frame.folder_id)
            .map(|f| f.name.trim().to_string())
            .filter(|s| !s.is_empty())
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
            let mods: String = modifiers
                .iter()
                .map(|m| match m.as_str() {
                    "command" | "cmd" => "⌘",
                    "shift" => "⇧",
                    "option" | "alt" => "⌥",
                    "control" | "ctrl" => "⌃",
                    other => other,
                })
                .collect();
            format!("{mods}{}", key.to_uppercase())
        }
        ActionKind::Macro { steps } => format!("Macro ({})", steps.len()),
        ActionKind::Mouse { operation } => format!("{operation:?}"),
        ActionKind::MediaControl { command } => format!("{command:?}"),
        ActionKind::SystemAction { action } => format!("{action:?}"),
        ActionKind::LaunchApp { app_identifier } => {
            app_identifier.rsplit('.').next().unwrap_or(app_identifier).into()
        }
        ActionKind::OpenUrl { .. } => "Open URL".into(),
        ActionKind::SwitchDialMode { target_mode_id } => target_mode_id
            .as_ref()
            .map(|id| format!("Dial {id}"))
            .unwrap_or_else(|| "Dial Mode".into()),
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
        ActionKind::PluginAction { action_type, .. } => action_type.clone(),
        ActionKind::Flow { steps } => format!("Flow ({})", steps.len()),
        ActionKind::VariableOp { name, .. } => format!("Var {name}"),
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

/// Replaces `macropad_keymap_placeholder:*`, `macropad_cal_keymap_placeholder:*`,
/// and `macropad_appearance_placeholder:*` with their structured SDUI v2 nodes.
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
