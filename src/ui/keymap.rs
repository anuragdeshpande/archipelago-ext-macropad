use crate::engine::{active_bindings_for_profile, FolderFrame};
use crate::model::{
    preview_cache_key, ActionKind, AppProfile, ControlBinding, ControlKind, ControlShape,
    DeviceDefinition, DockWidgetKeyDescriptor, DockWidgetKeyTileSnapshot,
};
use crate::ui::inspector::build_control_popover_tabs;
pub use crate::ui::keymap_overlay::{
    build_device_appearance_node, build_overlay_spec_json, inject_interactive_key_maps,
    short_action_label,
};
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
    pub popover_clear_action_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub popover_clear_tooltip: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub double_click_action_id: Option<String>,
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
pub struct InteractiveKeyMapPager {
    pub current_page: usize,
    pub page_count: usize,
    pub page_titles: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub select_page_action_prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prev_page_action_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_page_action_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reorder_page_action_prefix: Option<String>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub navigation_context_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pager: Option<InteractiveKeyMapPager>,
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
                    .map(|f| f.name.trim().to_string())
                    .filter(|s| !s.is_empty())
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
pub(crate) fn build_profile_key_map_payload(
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
    let button_count = device
        .controls
        .iter()
        .filter(|c| c.kind == ControlKind::Button)
        .count()
        .max(1);
    let page_index = folder_stack.last().map(|f| f.page_index).unwrap_or(0);
    let page_offset = page_index * button_count;
    let mut button_ordinal = 0usize;

    let controls = device
        .controls
        .iter()
        .enumerate()
        .map(|(idx, ctrl)| {
            let geom = ctrl.geometry.clone().unwrap_or_else(|| default_geometry(idx, ctrl.kind));
            let display_label = if ctrl.kind == ControlKind::Button {
                let n = page_offset + button_ordinal + 1;
                button_ordinal += 1;
                format!("Key {n}")
            } else {
                ctrl.label.clone()
            };
            let binding = bindings.iter().find(|b| b.control_id == ctrl.id);
            let is_folder = binding.is_some_and(|b| matches!(b.primary_action, ActionKind::OpenFolder { .. }));
            let is_back = binding.is_some_and(|b| matches!(b.primary_action, ActionKind::FolderBack));
            let has_clearable_primary = binding
                .is_some_and(|b| !matches!(b.primary_action, ActionKind::Disabled));
            let double_click_action_id = if include_popover_tabs {
                binding.and_then(|b| match &b.primary_action {
                    ActionKind::OpenFolder { folder_id, .. } => {
                        Some(format!("dev:{}:prof:{}:enter_folder:{}", device.id, profile.id, folder_id))
                    }
                    _ => None,
                })
            } else {
                None
            };
            let (popover_clear_action_id, popover_clear_tooltip) =
                if include_popover_tabs && ctrl.kind == ControlKind::Button && has_clearable_primary {
                    (
                        Some(format!(
                            "dev:{}:prof:{}:ctrl:{}:clear_primary",
                            device.id, profile.id, ctrl.id
                        )),
                        Some("Clear Primary Action".into()),
                    )
                } else {
                    (None, None)
                };
            let dock_preview = binding.and_then(|b| match &b.primary_action {
                ActionKind::DockWidget { widget_id, tab_id } => {
                    dock_previews.get(&preview_cache_key(widget_id, tab_id.as_deref()))
                }
                _ => None,
            });
            let (key_label, sublabel) = if ctrl.kind == ControlKind::RotaryEncoder {
                (
                    display_label.clone(),
                    profile.dial_modes.iter().find(|d| d.id == profile.active_dial_mode_id).map(|d| d.name.clone()),
                )
            } else if let Some(preview) = dock_preview {
                let title = binding
                    .and_then(|b| b.custom_label.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(preview.title.as_str())
                    .to_string();
                let value = (!preview.value_text.is_empty()).then(|| preview.value_text.clone());
                (title, value)
            } else if let Some(b) = binding {
                let explicit_name = b
                    .custom_label
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| match &b.primary_action {
                        ActionKind::OpenFolder { folder_id, name } => (!name.trim().is_empty())
                            .then_some(name.trim())
                            .or_else(|| {
                                profile
                                    .folders
                                    .get(folder_id)
                                    .map(|f| f.name.trim())
                                    .filter(|s| !s.is_empty())
                            }),
                        _ => None,
                    });
                if let Some(name) = explicit_name {
                    (name.to_string(), None)
                } else if !matches!(b.primary_action, ActionKind::Disabled) {
                    let fallback = short_action_label(&b.primary_action);
                    let sub = (!fallback.trim().is_empty()).then_some(fallback);
                    (display_label.clone(), sub)
                } else {
                    (display_label.clone(), None)
                }
            } else {
                (display_label.clone(), None)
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
                label: key_label,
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
                popover_clear_action_id,
                popover_clear_tooltip,
                double_click_action_id,
                active_direction: (ctrl.kind == ControlKind::RotaryEncoder)
                    .then(|| active_dial_direction.map(str::to_string))
                    .flatten(),
                rotation_degrees: (ctrl.kind == ControlKind::RotaryEncoder)
                    .then_some(dial_rotation_degrees)
                    .flatten(),
                popover_title: include_popover_tabs.then(|| format!("{} · {}", profile.name, display_label)),
                popover_tabs: include_popover_tabs
                    .then(|| build_control_popover_tabs(device, profile, ctrl, &display_label, binding, hold_threshold_ms, dock_catalog)),
                preview_rgb_b64: dock_preview.and_then(|p| p.preview_rgb_b64.clone()),
                preview_size_px: dock_preview.and_then(|p| p.preview_rgb_b64.as_ref().and(p.preview_size_px)),
            }
        })
        .collect();

    let nav_context = if folder_stack.is_empty() {
        format!("{}:root", profile.id)
    } else {
        let chain: Vec<String> = folder_stack
            .iter()
            .map(|f| format!("{}:p{}", f.folder_id, f.page_index))
            .collect();
        format!("{}:{}", profile.id, chain.join("/"))
    };

    let pager = if include_popover_tabs {
        folder_stack.last().and_then(|top| {
            let folder = profile.folders.get(&top.folder_id)?;
            let count = folder.page_count();
            if count <= 1 {
                return None;
            }
            let prefix = format!("dev:{}:prof:{}", device.id, profile.id);
            let page_titles = (0..count)
                .map(|i| {
                    let start = i * button_count + 1;
                    let end = (i + 1) * button_count;
                    format!("Page {} ({start}–{end})", i + 1)
                })
                .collect();
            Some(InteractiveKeyMapPager {
                current_page: top.page_index.min(count.saturating_sub(1)),
                page_count: count,
                page_titles,
                select_page_action_prefix: Some(format!("{prefix}:folder_select_page:")),
                prev_page_action_id: Some(format!("{prefix}:folder_page_prev")),
                next_page_action_id: Some(format!("{prefix}:folder_page_next")),
                reorder_page_action_prefix: Some(format!("{prefix}:folder_reorder_page:")),
            })
        })
    } else {
        None
    };

    let aspect_ratio = if device.id == "xppen-ack05" {
        2.1
    } else {
        device
            .physical_width_mm
            .zip(device.physical_height_mm)
            .filter(|&(w, h)| w > 0.0 && h > 0.0)
            .map(|(w, h)| (w / h).clamp(0.6, 3.0))
            .unwrap_or(1.7)
    };

    InteractiveKeyMapPayload {
        title: Some(device.name.clone()),
        subtitle: folder_breadcrumb_for(profile, folder_stack),
        chassis_style: Some(chassis_style_for(device).into()),
        aspect_ratio,
        orientation_degrees: if device.supports_orientations { orientation_degrees } else { 0 },
        show_all_labels,
        appearance_key: Some(format!("macropad_overlay:{}", device.id)),
        navigation_context_key: Some(nav_context),
        pager,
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
        aspect_ratio: if device.id == "xppen-ack05" { 2.1 } else { 1.7 },
        orientation_degrees: if device.supports_orientations { orientation_degrees } else { 0 },
        show_all_labels: true,
        appearance_key: Some(format!("macropad_overlay:{}", device.id)),
        navigation_context_key: None,
        pager: None,
        controls,
    };

    serde_json::json!({
        "type": "interactive_key_map",
        "id": format!("macropad_calibration_keymap:{}", device.id),
        "payload": payload
    })
}
