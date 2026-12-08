use crate::model::DeviceConfig;
use crate::ui::builders::{btn_group, btn_item, disclosure, opt, picker, section, text_input, toggle};
use crate::ui::onboarding::build_calibration_nodes;
use crate::ui::profile_layout::build_profile_subpanel_nodes;
use crate::ui::{DeviceRenderEntry, SettingsRenderState};
use archipelago_sdk::sdui::{
    ButtonNode, ButtonStyle, CalloutNode, LabeledSliderNode, LogViewerNode, NavigationLinkNode,
    SDUINode, SegmentedControlNode, SegmentedOption, Tone,
};

fn scoped(device_id: &str, suffix: &str) -> String {
    format!("dev:{device_id}:{suffix}")
}

fn curated_common_apps() -> Vec<(&'static str, &'static str)> {
    vec![
        ("com.apple.dt.Xcode", "Xcode"),
        ("com.apple.Safari", "Safari"),
        ("com.apple.finder", "Finder"),
        ("com.microsoft.VSCode", "Visual Studio Code"),
        ("com.figma.Desktop", "Figma"),
        ("com.google.Chrome", "Google Chrome"),
        ("com.apple.Terminal", "Terminal"),
    ]
}

/// Builds the dedicated configuration sections pushed when clicking a device's collapsed sub-panel item.
pub fn build_device_subpanel_nodes(state: &SettingsRenderState<'_>, entry: &DeviceRenderEntry<'_>) -> Vec<SDUINode> {
    let dev = entry.definition;
    let cfg: &DeviceConfig = entry.device_config;
    let dev_id = &dev.id;

    let status_subtitle = match entry.battery_percent {
        Some(p) if entry.is_charging => format!("{} · {}% charging", entry.transport_label, p),
        Some(p) => format!("{} · {}% battery", entry.transport_label, p),
        None => entry.transport_label.to_string(),
    };

    let mut header_children = vec![toggle(
        &scoped(dev_id, "device_enabled_toggle"),
        "Enable This Device",
        Some("Process hardware inputs and update LCD keys independently of other controllers."),
        Some("power"),
        cfg.enabled,
        &scoped(dev_id, "toggle_enabled"),
        None,
    )];

    if cfg.enabled && dev.supports_orientations {
        let seg_opts = ["0", "90", "180", "270"]
            .into_iter()
            .map(|deg| SegmentedOption {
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
            })
            .collect();
        header_children.push(SDUINode::SegmentedControl(SegmentedControlNode {
            id: scoped(dev_id, "orientation_segmented"),
            label: Some("Pad Rotation".into()),
            subtitle: Some("Match how this remote rests on your desk.".into()),
            selected_id: cfg.orientation_degrees.to_string(),
            options: seg_opts,
            action_id: scoped(dev_id, "orientation_changed"),
            info_text: Some("Rotates every profile canvas in 90° steps.".into()),
            is_disabled: false,
            compact_labels: true,
        }));
    }

    if cfg.enabled && dev.controls.iter().any(|c| c.has_display_lcd) {
        header_children.push(SDUINode::LabeledSlider(LabeledSliderNode {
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

    let mut nodes = vec![section(&scoped(dev_id, "device_header_section"), &dev.name, Some(&status_subtitle), header_children)];

    if !entry.has_blueprint {
        nodes.push(section(&scoped(dev_id, "unmapped_section"), "Unmapped Hardware", None, vec![
            SDUINode::Callout(CalloutNode {
                id: scoped(dev_id, "unknown_device_callout"),
                title: Some("No Built-In Layout Matched".into()),
                message: "Open Calibrate Controls below to record physical presses and build a custom blueprint.".into(),
                icon: Some("plus.magnifyingglass".into()),
                tone: Tone::Warning,
                action_title: None,
                action_id: None,
            }),
        ]));
    }

    if !cfg.enabled {
        return nodes;
    }

    // Application Profiles section: collapsed per-application NavigationLink items reusing one shared core layout.
    let mut profile_children: Vec<SDUINode> = cfg
        .profiles
        .iter()
        .map(|profile| {
            let is_active = cfg.active_profile_id == profile.id;
            let bound_count: usize = profile.layers.iter().map(|l| l.bindings.len()).sum::<usize>()
                + profile.folders.values().map(|f| f.bindings.len()).sum::<usize>();
            let app_sub = profile
                .app_identifier
                .as_deref()
                .map(|id| format!("{id} · {bound_count} binding(s)"))
                .unwrap_or_else(|| format!("Default fallback · {bound_count} binding(s)"));
            let folder_stack = state.folder_stack_for(dev_id, &profile.id);

            SDUINode::NavigationLink(NavigationLinkNode {
                id: format!("profile_subpanel:{dev_id}:{}", profile.id),
                title: profile.name.clone(),
                subtitle: Some(app_sub),
                icon: Some(if profile.app_identifier.is_some() { "app.badge" } else { "globe" }.into()),
                tint_color: is_active.then(|| "#0DFDCA".into()),
                badge_text: is_active.then(|| "Active".into()),
                destination_title: format!("{} · {}", dev.name, profile.name),
                destination_nodes: build_profile_subpanel_nodes(dev, profile, &folder_stack, is_active),
            })
        })
        .collect();

    profile_children.push(build_add_profile_disclosure(dev_id, entry.draft_profile_name, entry.draft_profile_bundle_id, state.running_apps));

    nodes.push(section(
        &scoped(dev_id, "application_profiles_section"),
        "Application Profiles",
        Some("Auto-loads the matching layout when your foreground application changes. Open a profile to customize keys."),
        profile_children,
    ));

    // Calibration pushed onto SDUISubpageNavigator so native toolbar Back always returns here.
    nodes.push(section(&scoped(dev_id, "device_tools_section"), "Calibration & Maintenance", None, vec![
        SDUINode::NavigationLink(NavigationLinkNode {
            id: format!("device_calibration:{dev_id}"),
            title: "Calibrate Controls".into(),
            subtitle: Some("Record idle baseline & verify every key and wheel tick.".into()),
            icon: Some("waveform.path.ecg".into()),
            tint_color: None,
            badge_text: None,
            destination_title: format!("Calibrate · {}", dev.name),
            destination_nodes: build_calibration_nodes(state, Some(dev)),
        }),
        disclosure(
            &scoped(dev_id, "device_tools_disclosure"),
            "Reset & Clear Bindings",
            Some(format!("{} profile(s) configured", cfg.profiles.len())),
            "wrench.and.screwdriver",
            vec![btn_group(&scoped(dev_id, "calibrate_btns"), vec![
                btn_item(&scoped(dev_id, "reset_device_btn"), "Reset Device Bindings", Some("trash"), &scoped(dev_id, "reset_device"), ButtonStyle::Destructive),
            ])],
        ),
    ]));

    nodes
}

fn build_add_profile_disclosure(
    dev_id: &str,
    draft_name: &str,
    draft_bundle: &str,
    running_apps: &[(String, String)],
) -> SDUINode {
    let mut app_opts: Vec<_> = running_apps
        .iter()
        .map(|(bid, name)| opt(bid, name, Some(bid.clone()), Some("app.dashed"), false))
        .collect();
    for (bid, name) in curated_common_apps() {
        if !running_apps.iter().any(|(existing, _)| existing.eq_ignore_ascii_case(bid)) {
            app_opts.push(opt(bid, name, Some(bid.into()), Some("app"), false));
        }
    }
    let selected: String = if app_opts.iter().any(|o| o.id.eq_ignore_ascii_case(draft_bundle)) {
        draft_bundle.to_string()
    } else {
        app_opts.first().map(|o| o.id.clone()).unwrap_or_else(|| "com.apple.dt.Xcode".into())
    };

    disclosure(
        &scoped(dev_id, "add_app_profile_disclosure"),
        "Add Application Profile",
        Some("Create a layout triggered automatically for an app.".into()),
        "plus.app",
        vec![
            picker(
                &scoped(dev_id, "pick_app_preset"),
                "Choose Running or Popular App",
                None,
                Some("apps.iphone"),
                &selected,
                app_opts,
                &scoped(dev_id, "pick_app_profile_template"),
                None,
            ),
            text_input(
                &scoped(dev_id, "new_profile_name_input"),
                "Profile Name",
                draft_name,
                Some("e.g. Xcode"),
                false,
                &scoped(dev_id, "draft_profile_name"),
                true,
            ),
            text_input(
                &scoped(dev_id, "new_profile_bundle_input"),
                "App Bundle ID or Name",
                draft_bundle,
                Some("e.g. com.apple.dt.Xcode"),
                false,
                &scoped(dev_id, "draft_profile_bundle_id"),
                true,
            ),
            btn_group(&scoped(dev_id, "add_profile_btns"), vec![
                btn_item(&scoped(dev_id, "confirm_add_profile_btn"), "Create Application Profile", Some("plus.circle.fill"), &scoped(dev_id, "add_app_profile"), ButtonStyle::Prominent),
                btn_item(&scoped(dev_id, "refresh_apps_btn"), "Refresh Running Apps", Some("arrow.clockwise"), "refresh_running_apps", ButtonStyle::Default),
            ]),
        ],
    )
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
