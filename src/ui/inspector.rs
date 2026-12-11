use crate::model::{
    ActionKind, ControlBinding, DockWidgetKeyDescriptor, DockWidgetTabDescriptor, MediaCommand,
    MouseOperation, SystemOperation,
};
use crate::ui::builders::{btn_item, opt, picker, text_input};
use crate::ui::keymap::{short_action_label, InteractiveKeyMapPopoverTab};
use archipelago_sdk::sdui::{
    ButtonGroupNode, ButtonNode, ButtonStyle, LayoutAlignment, SDUINode, ShortcutRecorderNode,
    StepperNode,
};
use serde_json::{json, Value};

fn pscope(device_id: &str, profile_id: &str, ctrl_id: &str, suffix: &str) -> String {
    format!("dev:{device_id}:prof:{profile_id}:ctrl:{ctrl_id}:{suffix}")
}

fn action_kind_id(action: &ActionKind) -> &'static str {
    match action {
        ActionKind::Shortcut { .. } => "shortcut",
        ActionKind::MediaControl { .. } => "media",
        ActionKind::Mouse { .. } => "mouse",
        ActionKind::SystemAction { .. } => "system",
        ActionKind::SwitchDialMode { .. } => "switch_dial_mode",
        ActionKind::LaunchApp { .. } => "launch_app",
        ActionKind::OpenUrl { .. } => "open_url",
        ActionKind::OpenFolder { .. } => "open_folder",
        ActionKind::FolderBack => "folder_back",
        ActionKind::FolderPagePrev => "folder_page_prev",
        ActionKind::FolderPageNext => "folder_page_next",
        ActionKind::ToggleKeyMapOverlay => "toggle_overlay",
        ActionKind::ToggleRadialRing => "toggle_ring",
        ActionKind::Macro { .. } => "macro",
        ActionKind::DockWidget { .. } => "dock_widget",
        ActionKind::ToggleCheatSheet | ActionKind::Disabled => "disabled",
    }
}

fn build_action_config_nodes(
    dev_id: &str,
    prof_id: &str,
    ctrl_id: &str,
    prefix: &str,
    kind_label: &str,
    action: &ActionKind,
    include_folder_actions: bool,
    has_rotary: bool,
    dock_catalog: &[DockWidgetKeyDescriptor],
) -> Vec<SDUINode> {
    let mut kind_list = vec![
        ("disabled", "Unassigned"),
        ("shortcut", "Keyboard Shortcut"),
        ("media", "Media & Volume"),
        ("mouse", "Mouse Action"),
        ("system", "System Action"),
        ("dock_widget", "Dock Widget / Tab"),
        ("launch_app", "Launch Application"),
        ("open_url", "Open URL"),
        ("toggle_overlay", "Toggle On-Screen Pad Overlay"),
        ("toggle_ring", "Toggle Radial Ring"),
    ];
    if has_rotary {
        kind_list.insert(6, ("switch_dial_mode", "Cycle Dial Mode"));
    }
    if include_folder_actions {
        kind_list.push(("open_folder", "Open Folder"));
        kind_list.push(("folder_back", "Back / Up Folder"));
        kind_list.push(("folder_page_prev", "Previous Folder Page"));
        kind_list.push(("folder_page_next", "Next Folder Page"));
    }
    let opts = kind_list.into_iter().map(|(id, title)| opt(id, title, None, None, false)).collect();
    let mut nodes = vec![picker(
        &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_kind_picker")),
        kind_label,
        Some(&short_action_label(action)),
        Some("bolt.fill"),
        action_kind_id(action),
        opts,
        &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_kind")),
        None,
    )];

    match action {
        ActionKind::Shortcut { .. } => {
            nodes.push(SDUINode::ShortcutRecorder(ShortcutRecorderNode {
                id: pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_shortcut_rec")),
                label: "Record Shortcut".into(),
                subtitle: Some(short_action_label(action)),
                shortcut: None,
                action_id: pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_shortcut")),
                allow_double_tap: false,
                allow_clear: true,
                info_text: None,
            }));
        }
        ActionKind::MediaControl { command } => {
            let cur = match command {
                MediaCommand::PlayPause => "play_pause",
                MediaCommand::NextTrack => "next_track",
                MediaCommand::PreviousTrack => "previous_track",
                MediaCommand::VolumeUp => "volume_up",
                MediaCommand::VolumeDown => "volume_down",
                MediaCommand::Mute => "mute",
            };
            let mopts = [
                ("play_pause", "Play / Pause"),
                ("next_track", "Next Track"),
                ("previous_track", "Previous Track"),
                ("volume_up", "Volume Up"),
                ("volume_down", "Volume Down"),
                ("mute", "Mute Audio"),
            ].into_iter().map(|(id, lbl)| opt(id, lbl, None, None, false)).collect();
            nodes.push(picker(
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_media_picker")),
                "Media Command",
                None,
                Some("speaker.wave.2"),
                cur,
                mopts,
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_media")),
                None,
            ));
        }
        ActionKind::Mouse { operation } => {
            let cur = match operation {
                MouseOperation::LeftClick => "left_click",
                MouseOperation::RightClick => "right_click",
                MouseOperation::MiddleClick => "middle_click",
                MouseOperation::DoubleClick => "double_click",
                MouseOperation::ScrollUp => "scroll_up",
                MouseOperation::ScrollDown => "scroll_down",
            };
            let mopts = [
                ("left_click", "Left Click"),
                ("right_click", "Right Click"),
                ("double_click", "Double Click"),
                ("scroll_up", "Scroll Up"),
                ("scroll_down", "Scroll Down"),
            ].into_iter().map(|(id, lbl)| opt(id, lbl, None, None, false)).collect();
            nodes.push(picker(
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_mouse_picker")),
                "Mouse Operation",
                None,
                Some("computermouse"),
                cur,
                mopts,
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_mouse")),
                None,
            ));
        }
        ActionKind::SystemAction { action: op } => {
            let cur = match op {
                SystemOperation::MissionControl => "mission_control",
                SystemOperation::AppExpose => "app_expose",
                SystemOperation::ShowDesktop => "show_desktop",
                SystemOperation::SwitchMonitor => "switch_monitor",
                SystemOperation::DisplayBrightnessUp => "brightness_up",
                SystemOperation::DisplayBrightnessDown => "brightness_down",
            };
            let sopts = [
                ("mission_control", "Mission Control / Task View"),
                ("app_expose", "App Exposé"),
                ("show_desktop", "Show Desktop"),
            ].into_iter().map(|(id, lbl)| opt(id, lbl, None, None, false)).collect();
            nodes.push(picker(
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_system_picker")),
                "System Action",
                None,
                Some("macwindow"),
                cur,
                sopts,
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_system")),
                None,
            ));
        }
        ActionKind::LaunchApp { app_identifier } => {
            nodes.push(text_input(
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_target_input")),
                "Target Application ID",
                app_identifier,
                Some("com.apple.Terminal"),
                false,
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_target")),
                true,
            ));
        }
        ActionKind::OpenUrl { url } => {
            nodes.push(text_input(
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_target_input")),
                "Target URL",
                url,
                Some("https://..."),
                false,
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_target")),
                true,
            ));
        }
        ActionKind::OpenFolder { folder_id, name } => {
            nodes.push(text_input(
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_folder_name_input")),
                "Folder Name",
                name,
                Some("Utilities"),
                false,
                &pscope(dev_id, prof_id, ctrl_id, "folder_name"),
                true,
            ));
            nodes.push(SDUINode::Button(
                ButtonNode::new(
                    pscope(dev_id, prof_id, ctrl_id, &format!("open_folder_editor:{folder_id}")),
                    format!("Open \"{name}\" in Editor"),
                    format!("dev:{dev_id}:prof:{prof_id}:enter_folder:{folder_id}"),
                )
                .icon("folder.badge.gearshape")
                .style(ButtonStyle::Prominent),
            ));
        }
        ActionKind::DockWidget { widget_id, tab_id } => {
            let widget_opts: Vec<_> = dock_catalog
                .iter()
                .map(|w| opt(&w.widget_id, &w.title, None, w.symbol_name.as_deref(), false))
                .collect();
            let current_widget_id = if dock_catalog.iter().any(|w| &w.widget_id == widget_id) {
                widget_id.as_str()
            } else {
                dock_catalog.first().map(|w| w.widget_id.as_str()).unwrap_or(widget_id.as_str())
            };
            nodes.push(picker(
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_dock_widget_picker")),
                "Dock Widget",
                None,
                Some("dock.rectangle"),
                current_widget_id,
                widget_opts,
                &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_dock_widget")),
                None,
            ));

            if let Some(widget_desc) = dock_catalog.iter().find(|w| w.widget_id == current_widget_id) {
                if !widget_desc.tabs.is_empty() {
                    let tab_title = |t: &DockWidgetTabDescriptor| {
                        if t.parent_tab_id.is_some() { format!("Sub: {}", t.title) } else { t.title.clone() }
                    };
                    let mut tab_opts = vec![opt("", "Widget Default", Some("Open default view".into()), None, false)];
                    tab_opts.extend(widget_desc.tabs.iter().map(|t| {
                        opt(&t.id, tab_title(t), t.subtitle.clone(), t.symbol_name.as_deref(), false)
                    }));
                    let current_tab = tab_id.as_deref().unwrap_or("");
                    nodes.push(picker(
                        &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_dock_tab_picker")),
                        "Tab / Sub-Tab",
                        None,
                        Some("square.split.2x1"),
                        current_tab,
                        tab_opts,
                        &pscope(dev_id, prof_id, ctrl_id, &format!("{prefix}_dock_tab")),
                        None,
                    ));
                }
            }
        }
        _ => {}
    }

    nodes
}

/// Builds the non-dismissable contextual tabbed popover tabs for a single physical control.
pub fn build_control_popover_tabs(
    device: &crate::model::DeviceDefinition,
    profile: &crate::model::AppProfile,
    ctrl: &crate::model::ControlDefinition,
    binding: Option<&ControlBinding>,
    hold_threshold_ms: u64,
    dock_catalog: &[DockWidgetKeyDescriptor],
) -> Vec<InteractiveKeyMapPopoverTab> {
    let dev_id = &device.id;
    let prof_id = &profile.id;
    let has_rotary = device.controls.iter().any(|c| c.kind == crate::model::ControlKind::RotaryEncoder);
    let allow_folders = device.controls.len() > 2;

    if ctrl.kind == crate::model::ControlKind::RotaryEncoder {
        let mode = profile
            .dial_modes
            .iter()
            .find(|d| d.id == profile.active_dial_mode_id)
            .or_else(|| profile.dial_modes.first());
        let dial_opts = profile
            .dial_modes
            .iter()
            .map(|d| opt(&d.id, &d.name, None, Some("dial.low"), false))
            .collect();
        let mut dial_nodes = vec![picker(
            &pscope(dev_id, prof_id, &ctrl.id, "dial_mode_picker"),
            "Dial Mode",
            None,
            Some("dial.high"),
            mode.map(|m| m.id.as_str()).unwrap_or("w1"),
            dial_opts,
            &format!("dev:{dev_id}:prof:{prof_id}:select_dial_mode"),
            None,
        )];
        if let Some(m) = mode {
            dial_nodes.extend(build_action_config_nodes(dev_id, prof_id, &ctrl.id, "dial_cw", "Clockwise (CW)", &m.clockwise_action, false, false, dock_catalog));
            dial_nodes.extend(build_action_config_nodes(dev_id, prof_id, &ctrl.id, "dial_ccw", "Counter-Clockwise (CCW)", &m.counter_clockwise_action, false, false, dock_catalog));
        }
        return vec![InteractiveKeyMapPopoverTab {
            id: "dial".into(),
            title: "Dial Mode".into(),
            icon: Some("dial.high".into()),
            nodes: dial_nodes.into_iter().filter_map(|n| serde_json::to_value(n).ok()).collect(),
        }];
    }

    let custom_label = binding.and_then(|b| b.custom_label.as_deref()).unwrap_or("");
    let custom_icon = binding.and_then(|b| b.custom_icon.as_deref());
    let primary = binding.map(|b| &b.primary_action).unwrap_or(&ActionKind::Disabled);
    let hold_action = binding.and_then(|b| b.hold_action.as_ref()).unwrap_or(&ActionKind::Disabled);

    let mut single_values: Vec<Value> = vec![
        serde_json::to_value(text_input(
            &pscope(dev_id, prof_id, &ctrl.id, "label_input"),
            "Key Label",
            custom_label,
            Some(&ctrl.label),
            false,
            &pscope(dev_id, prof_id, &ctrl.id, "label"),
            true,
        )).unwrap_or(Value::Null),
        json!({
            "type": "icon_picker",
            "id": pscope(dev_id, prof_id, &ctrl.id, "icon_picker"),
            "label": "Key Icon",
            "subtitle": "Search Nucleo, Bootstrap, Material, Font Awesome, or custom SVG/PNG.",
            "selected_icon": custom_icon,
            "placeholder": "Choose Icon…",
            "action_id": pscope(dev_id, prof_id, &ctrl.id, "icon"),
            "is_disabled": false
        }),
    ];
    if let ActionKind::OpenFolder { folder_id, name } = primary {
        single_values.push(serde_json::to_value(text_input(
            &pscope(dev_id, prof_id, &ctrl.id, "folder_name_input"),
            "Folder Name",
            name,
            Some("Folder Name"),
            false,
            &pscope(dev_id, prof_id, &ctrl.id, "folder_name"),
            true,
        )).unwrap_or(Value::Null));
        single_values.push(serde_json::to_value(SDUINode::ButtonGroup(ButtonGroupNode {
            id: pscope(dev_id, prof_id, &ctrl.id, "enter_folder_btn_group"),
            buttons: vec![btn_item(
                &pscope(dev_id, prof_id, &ctrl.id, "enter_folder_btn"),
                "Open & Edit Folder Keys",
                Some("folder.badge.gearshape"),
                &format!("dev:{dev_id}:prof:{prof_id}:enter_folder:{folder_id}"),
                ButtonStyle::Prominent,
            )],
            spacing: 8.0,
            alignment: LayoutAlignment::Leading,
        })).unwrap_or(Value::Null));
    }
    for n in build_action_config_nodes(dev_id, prof_id, &ctrl.id, "primary", "Single Press Action", primary, allow_folders, has_rotary, dock_catalog) {
        if let Ok(v) = serde_json::to_value(n) { single_values.push(v); }
    }
    if !matches!(primary, ActionKind::Disabled) {
        if let Ok(v) = serde_json::to_value(SDUINode::ButtonGroup(ButtonGroupNode {
            id: pscope(dev_id, prof_id, &ctrl.id, "clear_btn_group"),
            buttons: vec![btn_item(&pscope(dev_id, prof_id, &ctrl.id, "clear_btn"), "Clear Primary Action", Some("xmark.circle"), &pscope(dev_id, prof_id, &ctrl.id, "clear_primary"), ButtonStyle::Destructive)],
            spacing: 8.0,
            alignment: LayoutAlignment::Leading,
        })) {
            single_values.push(v);
        }
    }

    let mut dual_nodes = build_action_config_nodes(dev_id, prof_id, &ctrl.id, "hold", "Hold Action", hold_action, false, has_rotary, dock_catalog);
    dual_nodes.push(SDUINode::Stepper(StepperNode {
        id: pscope(dev_id, prof_id, &ctrl.id, "hold_threshold_stepper"),
        label: "Hold Threshold".into(),
        subtitle: Some("Presses held longer trigger the Hold action.".into()),
        value: hold_threshold_ms as f64,
        min: 150.0,
        max: 1200.0,
        step: 50.0,
        unit: Some("ms".into()),
        precision: 0,
        action_id: format!("dev:{dev_id}:hold_threshold_ms"),
        is_disabled: false,
    }));
    let dual_values: Vec<Value> = dual_nodes.into_iter().filter_map(|n| serde_json::to_value(n).ok()).collect();

    vec![
        InteractiveKeyMapPopoverTab { id: "single".into(), title: "Single Press".into(), icon: Some("hand.tap".into()), nodes: single_values },
        InteractiveKeyMapPopoverTab { id: "dual".into(), title: "Dual Function".into(), icon: Some("timer".into()), nodes: dual_values },
    ]
}
