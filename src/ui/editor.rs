use crate::engine::{active_layer, active_profile};
use crate::ui::builders::{btn_group, btn_item, disclosure, opt, picker, section, text_input, toggle};
use crate::ui::inspector::build_control_inspector_section;
use crate::ui::keymap::short_action_label;
use crate::ui::SettingsRenderState;
use archipelago_sdk::sdui::{
    ButtonNode, ButtonStyle, LabeledSliderNode, LogViewerNode, SDUINode, SegmentedControlNode,
    SegmentedOption, TextNode, TextStyle,
};

/// Builds the Visual Pad Editor, Selected-Control Binding Inspector, and Diagnostics sections.
pub fn build_editor_sections(state: &SettingsRenderState<'_>) -> Vec<SDUINode> {
    let config = state.config;
    let device = state.active_device;
    let profile = active_profile(config);
    let layer = active_layer(config);
    let mut sections = Vec::new();

    // 1. Visual Pad & Rotation Controls
    let mut pad_children = Vec::new();
    if device.supports_orientations {
        let seg_opts = ["0", "90", "180", "270"].into_iter().map(|deg| SegmentedOption {
            id: deg.into(),
            label: format!("{deg}°"),
            subtitle: None,
            badge: None,
            icon: None,
            tone: None,
            popover_title: None,
            popover_body: None,
            popover_footer: None,
            popover_nodes: None,
        }).collect();
        pad_children.push(SDUINode::SegmentedControl(SegmentedControlNode {
            id: "orientation_segmented".into(),
            label: Some("Pad Rotation".into()),
            subtitle: Some("Match how your shortcut remote rests on your desk.".into()),
            selected_id: config.orientation_degrees.to_string(),
            options: seg_opts,
            action_id: "orientation_changed".into(),
            info_text: Some("Rotates both the visual editor and cheat-sheet labels in 90° steps.".into()),
            is_disabled: false,
            compact_labels: true,
        }));
    }

    pad_children.push(toggle(
        "show_all_labels_toggle",
        "Show All Key Labels",
        Some("Display bound action titles directly on each control."),
        Some("tag"),
        config.show_all_labels,
        "show_all_labels",
        None,
    ));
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
        "Visual Pad Editor",
        Some("Click any control on the pad below to inspect or rebind its action."),
        pad_children,
    ));

    // 2. Profiles, Layer Banks & Dial Modes
    let profile_opts = config.profiles.iter().map(|p| opt(&p.id, &p.name, p.app_identifier.clone(), Some("app.badge"), false)).collect();
    let layer_opts = profile.map(|p| {
        p.layers.iter().map(|l| opt(&l.id, &l.name, Some(format!("{} bindings", l.bindings.len())), Some("square.stack.3d.up"), !l.enabled)).collect()
    }).unwrap_or_default();
    let dial_opts = profile.map(|p| {
        p.dial_modes.iter().map(|d| opt(&d.id, &d.name, Some(format!("CW: {} · CCW: {}", short_action_label(&d.clockwise_action), short_action_label(&d.counter_clockwise_action))), Some("dial.min"), false)).collect()
    }).unwrap_or_default();

    sections.push(section(
        "profiles_and_layers_section",
        "Profiles, Key Banks & Dial Modes",
        Some("Profiles switch automatically when your foreground app changes."),
        vec![
            picker("profile_picker", "Active Profile", None, Some("person.crop.rectangle.stack"), profile.map(|p| p.id.as_str()).unwrap_or("global"), profile_opts, "select_profile", Some("Global applies to every app unless a matching per-app profile exists.")),
            picker("layer_picker", "Key Bank", None, Some("square.grid.2x2"), profile.map(|p| p.active_layer_id.as_str()).unwrap_or("g1"), layer_opts, "select_layer", None),
            picker("dial_mode_picker", "Dial Mode", None, Some("dial.high"), profile.map(|p| p.active_dial_mode_id.as_str()).unwrap_or("w1"), dial_opts, "select_dial_mode", None),
        ],
    ));

    // 3. Selected Control Inspector
    if let Some(ctrl) = device.controls.iter().find(|c| c.id == state.selected_control_id).or_else(|| device.controls.first()) {
        sections.push(build_control_inspector_section(config, ctrl, layer));
    }

    // 4. Backup & Diagnostics
    let mut diag_children = vec![btn_group("config_io_buttons", vec![
        btn_item("export_cfg_btn", "Export Profiles JSON", Some("square.and.arrow.up"), "export_config", ButtonStyle::Default),
        btn_item("reset_cfg_btn", "Reset Defaults", Some("arrow.counterclockwise"), "reset_defaults", ButtonStyle::Destructive),
        btn_item("toggle_onboarding_btn", "Run Setup Wizard", Some("wand.and.stars"), "open_onboarding", ButtonStyle::Default),
    ])];
    if let Some(exported) = state.exported_json_preview {
        diag_children.push(text_input("config_json_box", "Profile JSON (Paste to Import)", exported, None, true, "import_config", false));
    }
    diag_children.push(disclosure(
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
    ));
    sections.push(section("diagnostics_and_backup_section", "Backup & Diagnostics", None, diag_children));

    sections
}
