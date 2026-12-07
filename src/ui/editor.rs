use crate::engine::{active_layer, active_profile};
use crate::model::ControlKind;
use crate::ui::builders::{btn_group, btn_item, disclosure, opt, picker, section, text_input, toggle};
use crate::ui::inspector::build_control_inspector_section;
use crate::ui::keymap::short_action_label;
use crate::ui::SettingsRenderState;
use archipelago_sdk::sdui::{
    ButtonNode, ButtonStyle, LabeledSliderNode, LogViewerNode, SDUINode, SegmentedControlNode,
    SegmentedOption, TextNode, TextStyle,
};

/// Builds the Visual Pad Editor, Selected-Control Binding Inspector, and Preferences/Tools sections.
pub fn build_editor_sections(state: &SettingsRenderState<'_>) -> Vec<SDUINode> {
    let config = state.config;
    let device = state.active_device;
    let profile = active_profile(config);
    let layer = active_layer(config);
    let mut sections = Vec::new();

    // 1. Visual Pad & Context Pickers (Profile, Key Bank, conditional Dial Mode & Rotation)
    let profile_opts = config.profiles.iter().map(|p| opt(&p.id, &p.name, p.app_identifier.clone(), Some("app.badge"), false)).collect();
    let layer_opts = profile.map(|p| {
        p.layers.iter().map(|l| opt(&l.id, &l.name, Some(format!("{} bindings", l.bindings.len())), Some("square.stack.3d.up"), !l.enabled)).collect()
    }).unwrap_or_default();

    let mut pad_children = vec![
        picker("profile_picker", "Profile", None, Some("person.crop.rectangle.stack"), profile.map(|p| p.id.as_str()).unwrap_or("global"), profile_opts, "select_profile", Some("Profiles switch automatically when your foreground app changes.")),
        picker("layer_picker", "Key Bank", None, Some("square.grid.2x2"), profile.map(|p| p.active_layer_id.as_str()).unwrap_or("g1"), layer_opts, "select_layer", None),
    ];

    if device.controls.iter().any(|c| c.kind == ControlKind::RotaryEncoder) {
        let dial_opts = profile.map(|p| {
            p.dial_modes.iter().map(|d| opt(&d.id, &d.name, Some(format!("CW: {} · CCW: {}", short_action_label(&d.clockwise_action), short_action_label(&d.counter_clockwise_action))), Some("dial.min"), false)).collect()
        }).unwrap_or_default();
        pad_children.push(picker("dial_mode_picker", "Dial Mode", None, Some("dial.high"), profile.map(|p| p.active_dial_mode_id.as_str()).unwrap_or("w1"), dial_opts, "select_dial_mode", None));
    }

    if device.supports_orientations {
        let seg_opts = ["0", "90", "180", "270"].into_iter().map(|deg| SegmentedOption {
            id: deg.into(),
            label: format!("{deg}°"),
            subtitle: None, badge: None, icon: None, tone: None,
            popover_title: None, popover_body: None, popover_footer: None, popover_nodes: None,
        }).collect();
        pad_children.push(SDUINode::SegmentedControl(SegmentedControlNode {
            id: "orientation_segmented".into(),
            label: Some("Pad Rotation".into()),
            subtitle: Some("Match how the remote rests on your desk.".into()),
            selected_id: config.orientation_degrees.to_string(),
            options: seg_opts,
            action_id: "orientation_changed".into(),
            info_text: Some("Rotates both the visual editor and cheat-sheet labels in 90° steps.".into()),
            is_disabled: false,
            compact_labels: true,
        }));
    }

    pad_children.push(SDUINode::Text(
        TextNode::new("macropad_keymap_placeholder", format!("Visual Map · {}", device.name)).style(TextStyle::Secondary),
    ));

    if device.controls.iter().any(|c| c.has_display_lcd) {
        pad_children.push(SDUINode::LabeledSlider(LabeledSliderNode {
            id: "display_brightness_slider".into(),
            label: "LCD Key Brightness".into(),
            subtitle: None,
            icon: Some("sun.max".into()),
            value: f64::from(config.display_brightness),
            min: 0.0,
            max: 100.0,
            step: Some(5.0),
            unit: Some("%".into()),
            precision: 0,
            action_id: "display_brightness".into(),
            info_text: Some("Adjusts Stream Deck hardware LCD backlight level.".into()),
            is_disabled: false,
        }));
    }

    sections.push(section(
        "visual_pad_section",
        &format!("Visual Pad · {}", device.name),
        Some("Click any control to inspect or rebind its action."),
        pad_children,
    ));

    // 2. Contextual Selected Control Inspector
    if let Some(ctrl) = device.controls.iter().find(|c| c.id == state.selected_control_id).or_else(|| device.controls.first()) {
        sections.push(build_control_inspector_section(config, ctrl, layer));
    }

    // 3. Preferences & Collapsed Presets/Backup/Diagnostics
    let mut tools_children = vec![
        btn_group("preset_buttons", vec![
            btn_item("preset_xcode", "+ Xcode", Some("hammer"), "apply_preset:xcode", ButtonStyle::Default),
            btn_item("preset_finder", "+ Finder", Some("folder"), "apply_preset:finder", ButtonStyle::Default),
            btn_item("preset_browser", "+ Safari", Some("safari"), "apply_preset:browser", ButtonStyle::Default),
            btn_item("preset_creative", "+ Creative", Some("paintbrush"), "apply_preset:creative", ButtonStyle::Default),
        ]),
        btn_group("config_io_buttons", vec![
            btn_item("export_cfg_btn", "Export Profiles JSON", Some("square.and.arrow.up"), "export_config", ButtonStyle::Default),
            btn_item("learn_open_btn", "Teach Unknown Device", Some("plus.magnifyingglass"), "start_open_learning", ButtonStyle::Default),
            btn_item("reset_cfg_btn", "Reset Defaults", Some("arrow.counterclockwise"), "reset_defaults", ButtonStyle::Destructive),
        ]),
    ];
    if let Some(exported) = state.exported_json_preview {
        tools_children.push(text_input("config_json_box", "Profile JSON (Paste to Import)", exported, None, true, "import_config", false));
    }
    tools_children.push(build_diagnostics_disclosure(state));

    sections.push(section("preferences_and_tools_section", "Preferences & Tools", None, vec![
        toggle(
            "show_all_labels_toggle",
            "Show All Key Labels",
            Some("Display bound action titles on every key tile."),
            Some("tag"),
            config.show_all_labels,
            "show_all_labels",
            None,
        ),
        toggle(
            "live_activity_toasts_toggle",
            "Live Activity Mode Toasts",
            Some("Show Notch/Island confirmation when switching banks or dial modes."),
            Some("rectangle.topthird.inset.filled"),
            config.show_live_activity_toasts,
            "live_activity_toasts",
            Some("Transient toasts pause their countdown while hovered."),
        ),
        disclosure(
            "tools_disclosure",
            "App Presets, Backup & Diagnostics",
            Some(format!("{} app profile(s) · {} packet event(s)", config.profiles.len(), state.diagnostics_logs.len())),
            "wrench.and.screwdriver",
            tools_children,
        ),
    ]));

    sections
}

/// Shared collapsed disclosure displaying live HID/BLE packet & action logs.
pub fn build_diagnostics_disclosure(state: &SettingsRenderState<'_>) -> SDUINode {
    disclosure(
        "diagnostics_disclosure",
        "Live Packet & Action Diagnostics",
        Some(format!("{} recent event(s)", state.diagnostics_logs.len())),
        "terminal",
        vec![
            SDUINode::LogViewer(LogViewerNode {
                id: "diagnostics_log_viewer".into(),
                title: Some("HID / BLE & Action Trace".into()),
                lines: state.diagnostics_logs.to_vec(),
                max_height: 180.0,
                monospaced: true,
                ansi_colors: true,
                show_line_numbers: true,
                searchable: true,
            }),
            SDUINode::Button(ButtonNode::new("clear_logs_btn", "Clear Trace", "clear_diagnostics").style(ButtonStyle::Default)),
        ],
    )
}