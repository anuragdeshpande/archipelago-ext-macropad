use crate::engine::{active_layer, active_profile};
use crate::model::{ControlKind, DeviceConfig};
use crate::ui::builders::{btn_group, btn_item, disclosure, opt, picker, section, toggle};
use crate::ui::inspector::build_control_inspector_section;
use crate::ui::keymap::short_action_label;
use crate::ui::DeviceRenderEntry;
use archipelago_sdk::sdui::{
    ButtonNode, ButtonStyle, CalloutNode, LabeledSliderNode, LogViewerNode, SDUINode,
    SegmentedControlNode, SegmentedOption, TextNode, TextStyle, Tone,
};

fn scoped(device_id: &str, suffix: &str) -> String {
    format!("dev:{device_id}:{suffix}")
}

/// Builds the dedicated configuration sections pushed when clicking a device's collapsed sub-panel item.
pub fn build_device_subpanel_nodes(entry: &DeviceRenderEntry<'_>, hold_threshold_ms: u64) -> Vec<SDUINode> {
    let dev = entry.definition;
    let cfg: &DeviceConfig = entry.device_config;
    let dev_id = &dev.id;

    let status_subtitle = match entry.battery_percent {
        Some(p) if entry.is_charging => format!("{} · {}% charging", entry.transport_label, p),
        Some(p) => format!("{} · {}% battery", entry.transport_label, p),
        None => entry.transport_label.to_string(),
    };

    let mut nodes = vec![section(
        &scoped(dev_id, "device_header_section"),
        &dev.name,
        Some(&status_subtitle),
        vec![toggle(
            &scoped(dev_id, "device_enabled_toggle"),
            "Enable This Device",
            Some("Process hardware inputs and update LCD keys independently of other controllers."),
            Some("power"),
            cfg.enabled,
            &scoped(dev_id, "toggle_enabled"),
            None,
        )],
    )];

    if !entry.has_blueprint {
        nodes.push(section(&scoped(dev_id, "unmapped_section"), "Unmapped Hardware", None, vec![
            SDUINode::Callout(CalloutNode {
                id: scoped(dev_id, "unknown_device_callout"),
                title: Some("No Built-In Layout Matched".into()),
                message: "Record physical presses and dial turns with Learn Mode to generate a custom blueprint.".into(),
                icon: Some("plus.magnifyingglass".into()),
                tone: Tone::Warning,
                action_title: Some("Teach This Device".into()),
                action_id: Some("start_open_learning".into()),
            }),
        ]));
    }

    if !cfg.enabled {
        return nodes;
    }

    let profile = active_profile(cfg);
    let layer = active_layer(cfg);

    let profile_opts = cfg.profiles.iter().map(|p| opt(&p.id, &p.name, p.app_identifier.clone(), Some("app.badge"), false)).collect();
    let layer_opts = profile.map(|p| {
        p.layers.iter().map(|l| opt(&l.id, &l.name, Some(format!("{} bound", l.bindings.len())), Some("square.stack.3d.up"), !l.enabled)).collect()
    }).unwrap_or_default();

    let mut pad_children = vec![
        picker(&scoped(dev_id, "profile_picker"), "Profile", None, Some("person.crop.rectangle.stack"), profile.map(|p| p.id.as_str()).unwrap_or("global"), profile_opts, &scoped(dev_id, "select_profile"), Some("Profiles switch automatically when your foreground app changes.")),
        picker(&scoped(dev_id, "layer_picker"), "Key Bank", None, Some("square.grid.2x2"), profile.map(|p| p.active_layer_id.as_str()).unwrap_or("g1"), layer_opts, &scoped(dev_id, "select_layer"), None),
    ];

    if dev.controls.iter().any(|c| c.kind == ControlKind::RotaryEncoder) {
        let dial_opts = profile.map(|p| {
            p.dial_modes.iter().map(|d| opt(&d.id, &d.name, Some(format!("CW: {} · CCW: {}", short_action_label(&d.clockwise_action), short_action_label(&d.counter_clockwise_action))), Some("dial.min"), false)).collect()
        }).unwrap_or_default();
        pad_children.push(picker(&scoped(dev_id, "dial_mode_picker"), "Dial Mode", None, Some("dial.high"), profile.map(|p| p.active_dial_mode_id.as_str()).unwrap_or("w1"), dial_opts, &scoped(dev_id, "select_dial_mode"), None));
    }

    if dev.supports_orientations {
        let seg_opts = ["0", "90", "180", "270"].into_iter().map(|deg| SegmentedOption {
            id: deg.into(),
            label: format!("{deg}°"),
            subtitle: None, badge: None, icon: None, tone: None,
            popover_title: None, popover_body: None, popover_footer: None, popover_nodes: None,
        }).collect();
        pad_children.push(SDUINode::SegmentedControl(SegmentedControlNode {
            id: scoped(dev_id, "orientation_segmented"),
            label: Some("Pad Rotation".into()),
            subtitle: Some("Match how this remote rests on your desk.".into()),
            selected_id: cfg.orientation_degrees.to_string(),
            options: seg_opts,
            action_id: scoped(dev_id, "orientation_changed"),
            info_text: Some("Rotates the visual layout in 90° steps.".into()),
            is_disabled: false,
            compact_labels: true,
        }));
    }

    pad_children.push(SDUINode::Text(
        TextNode::new(format!("macropad_keymap_placeholder:{dev_id}"), format!("Visual Map · {}", dev.name)).style(TextStyle::Secondary),
    ));

    if dev.controls.iter().any(|c| c.has_display_lcd) {
        pad_children.push(SDUINode::LabeledSlider(LabeledSliderNode {
            id: scoped(dev_id, "display_brightness_slider"),
            label: "LCD Key Brightness".into(),
            subtitle: None,
            icon: Some("sun.max".into()),
            value: f64::from(cfg.display_brightness),
            min: 0.0,
            max: 100.0,
            step: Some(5.0),
            unit: Some("%".into()),
            precision: 0,
            action_id: scoped(dev_id, "display_brightness"),
            info_text: Some("Adjusts Stream Deck hardware LCD backlight level.".into()),
            is_disabled: false,
        }));
    }

    nodes.push(section(
        &scoped(dev_id, "visual_pad_section"),
        &format!("Visual Pad · {}", dev.name),
        Some("Click any control to inspect or bind an action."),
        pad_children,
    ));

    if let Some(ctrl) = dev.controls.iter().find(|c| c.id == entry.selected_control_id).or_else(|| dev.controls.first()) {
        nodes.push(build_control_inspector_section(dev, hold_threshold_ms, ctrl, layer));
    }

    let bound_count = layer.map(|l| l.bindings.len()).unwrap_or(0);
    nodes.push(section(&scoped(dev_id, "device_tools_section"), "Device Tools", None, vec![
        disclosure(
            &scoped(dev_id, "device_tools_disclosure"),
            "Calibration, Optional Presets & Reset",
            Some(format!("{} profile(s) · {bound_count} binding(s) in bank", cfg.profiles.len())),
            "wrench.and.screwdriver",
            vec![
                btn_group(&scoped(dev_id, "calibrate_btns"), vec![
                    btn_item(&scoped(dev_id, "calibrate_btn"), "Calibrate Controls", Some("waveform.path.ecg"), &scoped(dev_id, "start_learning"), ButtonStyle::Default),
                    btn_item(&scoped(dev_id, "reset_device_btn"), "Clear Device Bindings", Some("trash"), &scoped(dev_id, "reset_device"), ButtonStyle::Destructive),
                ]),
                btn_group(&scoped(dev_id, "preset_buttons"), vec![
                    btn_item(&scoped(dev_id, "preset_xcode"), "+ Xcode", Some("hammer"), &scoped(dev_id, "apply_preset:xcode"), ButtonStyle::Default),
                    btn_item(&scoped(dev_id, "preset_finder"), "+ Finder", Some("folder"), &scoped(dev_id, "apply_preset:finder"), ButtonStyle::Default),
                    btn_item(&scoped(dev_id, "preset_browser"), "+ Safari", Some("safari"), &scoped(dev_id, "apply_preset:browser"), ButtonStyle::Default),
                    btn_item(&scoped(dev_id, "preset_creative"), "+ Creative", Some("paintbrush"), &scoped(dev_id, "apply_preset:creative"), ButtonStyle::Default),
                ]),
            ],
        ),
    ]));

    nodes
}

/// Shared collapsed disclosure displaying live HID/BLE packet & action logs.
pub fn build_diagnostics_disclosure(logs: &[String]) -> SDUINode {
    disclosure(
        "diagnostics_disclosure",
        "Live Packet & Action Diagnostics",
        Some(format!("{} recent event(s)", logs.len())),
        "terminal",
        vec![
            SDUINode::LogViewer(LogViewerNode {
                id: "diagnostics_log_viewer".into(),
                title: Some("HID / BLE & Action Trace".into()),
                lines: logs.to_vec(),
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
