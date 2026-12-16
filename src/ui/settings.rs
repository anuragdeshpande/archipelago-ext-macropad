use crate::brains::LiveTileState;
use crate::engine::{active_profile, FolderFrame};
use crate::learning::{CoverageAuditReport, LearningPhase};
use crate::model::{
    ControlKind, DeviceConfig, DeviceDefinition, DockWidgetKeyDescriptor,
    DockWidgetKeyTileSnapshot, MacroPadConfig,
};
use crate::ui::brains_settings::build_brains_section;
use crate::ui::builders::{btn_group, btn_item, disclosure, opt, picker, section, stack, text_input, toggle};
use crate::ui::editor::{build_device_subpanel_nodes, build_diagnostics_disclosure};
use crate::ui::keymap::{
    attach_battery_telemetry, build_calibration_key_map_node, build_device_appearance_node,
    build_profile_key_map_node_with_live, inject_interactive_key_maps,
};
use crate::ui::onboarding::{build_calibration_nodes, OnboardingState};
use archipelago_sdk::sdui::{
    ButtonNode, ButtonStyle, CalloutNode, ExtensionHeaderNode, LayoutAlignment, LayoutAxis,
    MetricRowNode, NavigationLinkNode, PermissionItem, SDUINode, TextNode, TextStyle, Tone,
};
use serde_json::Value;
use std::collections::HashMap;

/// View model for one connected device (or offline blueprint preview) rendered as a collapsed sub-panel row.
pub struct DeviceRenderEntry<'a> {
    pub definition: &'a DeviceDefinition,
    pub device_config: &'a DeviceConfig,
    pub transport_label: &'a str,
    pub battery_percent: Option<u8>,
    pub is_charging: bool,
    pub has_blueprint: bool,
    pub selected_control_id: &'a str,
    pub active_control_ids: &'a [String],
    pub active_dial_direction: Option<&'a str>,
    pub dial_rotation_degrees: Option<f64>,
    pub draft_profile_name: &'a str,
    pub draft_profile_bundle_id: &'a str,
}

/// Full input state used to render the contextual SDUI v2 Settings pane.
pub struct SettingsRenderState<'a> {
    pub config: &'a MacroPadConfig,
    pub entries: &'a [DeviceRenderEntry<'a>],
    pub attached_count: usize,
    pub unconfigured_attached_count: usize,
    pub learning_device: Option<&'a DeviceDefinition>,
    pub learning_phase: &'a LearningPhase,
    pub learned_count: usize,
    pub audit_report: Option<&'a CoverageAuditReport>,
    pub onboarding: &'a OnboardingState,
    pub offline_preview: bool,
    pub scan_status: Option<&'a str>,
    pub diagnostics_logs: &'a [String],
    pub exported_json_preview: Option<&'a str>,
    pub running_apps: &'a [(String, String)],
    pub folder_stacks: &'a HashMap<(String, String), Vec<FolderFrame>>,
    pub folder_notices: &'a HashMap<String, String>,
    pub virtual_draft_name: &'a str,
    pub virtual_draft_preset: &'a str,
    pub dock_catalog: &'a [DockWidgetKeyDescriptor],
    pub dock_previews: &'a HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
    pub live_tile_states: &'a HashMap<String, LiveTileState>,
    pub bundeck_status: (bool, usize, usize, Option<&'a str>),
    pub variable_count: usize,
}

impl SettingsRenderState<'_> {
    pub fn folder_stack_for(&self, device_id: &str, profile_id: &str) -> Vec<FolderFrame> {
        self.folder_stacks
            .get(&(device_id.to_string(), profile_id.to_string()))
            .cloned()
            .unwrap_or_default()
    }
}

/// Builds the typed contextual `SDUINode` settings tree with collapsed per-device & per-app sub-panels.
pub fn build_settings_pane(state: &SettingsRenderState<'_>) -> SDUINode {
    let perms = [
        ("accessibility", "Dispatches keyboard shortcuts, mouse events, media keys, and system actions to the foreground app."),
        ("input_monitoring", "Reads HID reports and sends LCD updates to USB macropads and HID wireless remotes via Archipelago host."),
        ("bluetooth", "Connects to paired Bluetooth LE macropads without a proprietary dongle."),
    ]
    .into_iter()
    .map(|(k, r)| PermissionItem { kind: k.into(), reason: Some(r.into()) })
    .collect();

    let header = SDUINode::ExtensionHeader(ExtensionHeaderNode {
        id: "macropad_header".into(),
        title: "Enable".into(),
        subtitle: if state.config.enabled {
            if state.attached_count == 0 && state.entries.is_empty() {
                "Active — waiting for a connected macropad or virtual pad".into()
            } else if state.attached_count == 0 {
                format!("Active — {} virtual pad(s) configured", state.entries.len())
            } else {
                format!("Active — {} connected device(s)", state.attached_count)
            }
        } else {
            "Paused — all hardware mappings bypassed".into()
        },
        icon_name: "dial.medium.fill".into(),
        tint_color: "#0DFDCA".into(),
        is_enabled: state.config.enabled,
        action_id: "enable_toggle".into(),
        required_permissions: perms,
        status_text: None,
        status_tone: None,
    });

    let mut children = vec![header];
    if state.config.enabled {
        if state.entries.is_empty() && !state.offline_preview {
            children.extend(build_disconnected_sections(state));
        } else {
            children.push(build_devices_list_section(state));
            children.push(build_brains_card(state));
            children.push(build_preferences_section(state));
        }
    }

    stack("macropad_settings_root", LayoutAxis::Vertical, LayoutAlignment::Leading, 12.0, children)
}

fn build_disconnected_sections(state: &SettingsRenderState<'_>) -> Vec<SDUINode> {
    let mut device_children = vec![
        SDUINode::MetricRow(MetricRowNode {
            id: "connection_metric".into(),
            label: "Hardware Status".into(),
            value_text: Some("No macropad connected".into()),
            badge_text: None,
            icon: Some("cable.connector".into()),
            tone: None,
            trailing_nodes: Vec::new(),
        }),
        SDUINode::Callout(CalloutNode {
            id: "scan_devices_callout".into(),
            title: Some("Connect or Pair a Macropad".into()),
            message: "Attach a USB Stream Deck or wireless dongle, or pair your Bluetooth remote in system Bluetooth Settings (for XP-Pen ACK05, hold Dial Center 6s), then click Scan for Devices.".into(),
            icon: Some("dot.radiowaves.left.and.right".into()),
            tone: Tone::Neutral,
            action_title: Some("Scan for Devices".into()),
            action_id: Some("scan_devices".into()),
        }),
    ];

    if let Some(status) = state.scan_status {
        device_children.push(SDUINode::Text(
            TextNode::new("scan_status_text", status).style(TextStyle::Secondary),
        ));
    }
    device_children.push(build_show_unconfigured_toggle(state));

    let advanced = disclosure(
        "offline_tools_disclosure",
        "Offline Preview & Diagnostics",
        Some(format!("{} diagnostic event(s)", state.diagnostics_logs.len())),
        "wrench.and.screwdriver",
        vec![
            SDUINode::Button(
                ButtonNode::new("preview_offline_btn", "Preview Supported Devices Offline", "toggle_offline_preview")
                    .icon("slider.horizontal.3")
                    .style(ButtonStyle::Default),
            ),
            build_diagnostics_disclosure(state.diagnostics_logs),
        ],
    );

    vec![
        section("devices_empty_section", "Connected Devices & Virtual Pads", None, device_children),
        section("virtual_pads_empty_section", "Virtual Macropads", Some("Create unlimited software-only pads that open on screen from the Radial Ring or a global hotkey."), vec![
            build_add_virtual_pad_disclosure(state),
        ]),
        build_brains_card(state),
        section("offline_tools_section", "Advanced", None, vec![advanced]),
    ]
}

fn build_brains_card(state: &SettingsRenderState<'_>) -> SDUINode {
    let (running, plugins, actions, err) = state.bundeck_status;
    build_brains_section(&state.config.bundeck, running, plugins, actions, err, state.variable_count)
}

fn build_show_unconfigured_toggle(state: &SettingsRenderState<'_>) -> SDUINode {
    let subtitle = if !state.config.show_unconfigured_devices && state.unconfigured_attached_count > 0 {
        format!(
            "Show paired USB/Bluetooth devices without a macropad layout ({} hidden).",
            state.unconfigured_attached_count
        )
    } else {
        "Show paired USB/Bluetooth devices without a macropad layout so you can calibrate them."
            .into()
    };
    toggle(
        "show_unconfigured_devices_toggle",
        "Show Unconfigured Paired Devices",
        Some(&subtitle),
        Some("eye"),
        state.config.show_unconfigured_devices,
        "show_unconfigured_devices",
        None,
    )
}

fn build_add_virtual_pad_disclosure(state: &SettingsRenderState<'_>) -> SDUINode {
    let preset_opts = vec![
        opt("3x3", "3 × 3 (9 Keys)", None, Some("square.grid.3x3"), false),
        opt("4x3", "4 × 3 (12 Keys)", None, Some("square.grid.3x3.fill"), false),
        opt("5x3", "5 × 3 (15 Keys)", None, Some("rectangle.grid.3x2.fill"), false),
        opt("5x4", "5 × 4 (20 Keys)", None, Some("rectangle.grid.3x2.fill"), false),
    ];
    disclosure(
        "add_virtual_pad_disclosure",
        "Add Virtual Pad",
        Some("Create a software-only pad with full App Profiles, Folders, and Icons.".into()),
        "plus.rectangle.on.rectangle",
        vec![
            text_input(
                "virtual_pad_name_input",
                "Virtual Pad Name",
                state.virtual_draft_name,
                Some("e.g. Studio Deck"),
                false,
                "draft_virtual_pad_name",
                true,
            ),
            picker(
                "virtual_pad_preset_picker",
                "Key Grid Layout",
                None,
                Some("square.grid.3x3"),
                state.virtual_draft_preset,
                preset_opts,
                "draft_virtual_pad_preset",
                None,
            ),
            btn_group("virtual_pad_add_btns", vec![
                btn_item("add_virtual_pad_btn", "Create Virtual Pad", Some("plus.circle.fill"), "add_virtual_pad", ButtonStyle::Prominent),
            ]),
        ],
    )
}

fn battery_sf_symbol(percent: u8, is_charging: bool) -> &'static str {
    if is_charging {
        return "battery.100.bolt";
    }
    match percent {
        88..=100 => "battery.100",
        63..=87 => "battery.75",
        38..=62 => "battery.50",
        13..=37 => "battery.25",
        _ => "battery.0",
    }
}

fn build_devices_list_section(state: &SettingsRenderState<'_>) -> SDUINode {
    let mut children: Vec<SDUINode> = state
        .entries
        .iter()
        .map(|entry| {
            let dev = entry.definition;
            let cfg = entry.device_config;
            let icon = if dev.controls.iter().any(|c| c.has_display_lcd) {
                "square.grid.3x3.fill"
            } else if dev.controls.iter().any(|c| c.kind == ControlKind::RotaryEncoder) {
                "dial.medium.fill"
            } else {
                "keyboard"
            };
            let bat = entry.battery_percent.map(|p| {
                if entry.is_charging { format!(" · {p}% Charging") } else { format!(" · {p}%") }
            }).unwrap_or_default();
            let subtitle = if !entry.has_blueprint {
                format!("{} · Paired · Not configured{bat}", entry.transport_label)
            } else {
                let active_prof_name = active_profile(cfg).map(|p| p.name.as_str()).unwrap_or("Global");
                format!(
                    "{} · {} · {} profile(s){bat}",
                    entry.transport_label, active_prof_name, cfg.profiles.len()
                )
            };
            let (badge_text, badge_icon, badge_tone) = if !entry.has_blueprint {
                ("Unmapped".to_string(), None, None)
            } else if !cfg.enabled {
                ("Paused".to_string(), None, None)
            } else if let Some(p) = entry.battery_percent {
                let tone = if entry.is_charging {
                    Some(Tone::Success)
                } else if p <= 20 {
                    Some(Tone::Warning)
                } else {
                    None
                };
                (format!("{p}%"), Some(battery_sf_symbol(p, entry.is_charging).to_string()), tone)
            } else {
                ("Active".to_string(), None, None)
            };

            let display_name = cfg
                .custom_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&dev.name);

            SDUINode::NavigationLink(NavigationLinkNode {
                id: format!("device_subpanel:{}", dev.id),
                title: display_name.to_string(),
                subtitle: Some(subtitle),
                icon: Some(icon.into()),
                tint_color: (entry.has_blueprint && cfg.enabled).then(|| "#0DFDCA".into()),
                badge_text: Some(badge_text),
                badge_icon,
                badge_tone,
                destination_title: display_name.to_string(),
                destination_nodes: build_device_subpanel_nodes(state, entry),
            })
        })
        .collect();

    children.push(build_add_virtual_pad_disclosure(state));
    children.push(build_show_unconfigured_toggle(state));

    if state.attached_count == 0 && !(state.unconfigured_attached_count > 0 && state.config.show_unconfigured_devices) {
        let mut btns = vec![
            btn_item("offline_scan_btn", "Scan for Devices", Some("dot.radiowaves.left.and.right"), "scan_devices", ButtonStyle::Prominent),
        ];
        if state.offline_preview {
            btns.push(btn_item("exit_offline_btn", "Exit Offline Preview", None, "toggle_offline_preview", ButtonStyle::Default));
        } else {
            btns.push(btn_item("enter_offline_btn", "Preview Physical Devices Offline", Some("slider.horizontal.3"), "toggle_offline_preview", ButtonStyle::Default));
        }
        children.push(btn_group("offline_preview_actions", btns));
    } else {
        children.push(btn_group("connected_device_actions", vec![
            btn_item("rescan_devices_btn", "Rescan Devices", Some("arrow.clockwise"), "scan_devices", ButtonStyle::Default),
        ]));
    }

    if let Some(status) = state.scan_status {
        children.push(SDUINode::Text(
            TextNode::new("scan_status_text", status).style(TextStyle::Secondary),
        ));
    }

    let (title, subtitle) = if state.attached_count == 0 && !(state.unconfigured_attached_count > 0 && state.config.show_unconfigured_devices) && !state.offline_preview {
        ("Virtual Pads", Some("Configure software-only pads or scan to pair physical hardware."))
    } else if state.attached_count == 0 && !(state.unconfigured_attached_count > 0 && state.config.show_unconfigured_devices) {
        ("Devices & Offline Blueprints", Some("Manage virtual pads or configure physical blueprints offline."))
    } else {
        ("Connected Devices & Virtual Pads", Some("All physical and virtual pads run simultaneously. Select a pad to configure profiles and folders."))
    };

    section("connected_devices_section", title, subtitle, children)
}

fn build_preferences_section(state: &SettingsRenderState<'_>) -> SDUINode {
    let mut tools_children = vec![
        SDUINode::NavigationLink(NavigationLinkNode {
            id: "learn_unknown_device".into(),
            title: "Teach Unknown Device".into(),
            subtitle: Some("Discover & calibrate any unrecognized USB or Bluetooth controller.".into()),
            icon: Some("plus.magnifyingglass".into()),
            tint_color: None,
            badge_text: None,
            badge_icon: None,
            badge_tone: None,
            destination_title: "Teach Unknown Device".into(),
            destination_nodes: build_calibration_nodes(state, None),
        }),
        btn_group("config_io_buttons", vec![
            btn_item("export_cfg_btn", "Export Config JSON", Some("square.and.arrow.up"), "export_config", ButtonStyle::Default),
            btn_item("reset_cfg_btn", "Reset All Devices", Some("arrow.counterclockwise"), "reset_defaults", ButtonStyle::Destructive),
        ]),
    ];
    if let Some(exported) = state.exported_json_preview {
        tools_children.push(text_input("config_json_box", "Config JSON (Paste to Import)", exported, None, true, "import_config", false));
    }
    tools_children.push(build_diagnostics_disclosure(state.diagnostics_logs));

    section("preferences_and_tools_section", "Global Preferences & Diagnostics", None, vec![
        toggle(
            "show_all_labels_toggle",
            "Show Key Action Labels",
            Some("Display bound action names under every key in the visual pad."),
            Some("tag"),
            state.config.show_all_labels,
            "show_all_labels",
            None,
        ),
        toggle(
            "live_activity_toasts_toggle",
            "Live Activity Mode Toasts",
            Some("Show Notch/Island confirmation when switching profiles or dial modes."),
            Some("rectangle.topthird.inset.filled"),
            state.config.show_live_activity_toasts,
            "live_activity_toasts",
            Some("Transient toasts pause their countdown while hovered."),
        ),
        disclosure(
            "tools_disclosure",
            "Backup, Learn Mode & Packet Trace",
            Some(format!("{} diagnostic event(s)", state.diagnostics_logs.len())),
            "wrench.and.screwdriver",
            tools_children,
        ),
    ])
}

/// Builds the full SDUI v2 Settings payload JSON, embedding `interactive_key_map` inside profile & calibration sub-panels.
pub fn build_settings_pane_json(state: &SettingsRenderState<'_>) -> Value {
    let mut json = serde_json::to_value(build_settings_pane(state)).unwrap_or(Value::Null);
    if state.config.enabled && !state.entries.is_empty() {
        let mut maps = HashMap::new();
        let mut cal_maps = HashMap::new();
        let mut appearance_nodes = HashMap::new();
        let prompted_ctrl = match state.learning_phase {
            LearningPhase::AwaitingControl { control_id, .. } => Some(control_id.as_str()),
            _ => None,
        };
        let verified_ctrls: Vec<String> = state
            .audit_report
            .map(|r| r.verified_control_ids.clone())
            .unwrap_or_default();

        for entry in state.entries {
            let active_cal_target = state.onboarding.active
                && state.onboarding.device_id.as_deref() == Some(entry.definition.id.as_str());
            let cal_orient = active_profile(entry.device_config).map(|p| p.orientation_degrees).unwrap_or(0);
            cal_maps.insert(
                entry.definition.id.clone(),
                build_calibration_key_map_node(
                    entry.definition,
                    cal_orient,
                    entry.active_control_ids,
                    entry.active_dial_direction,
                    entry.dial_rotation_degrees,
                    active_cal_target.then_some(prompted_ctrl).flatten(),
                    if active_cal_target { &verified_ctrls } else { &[] },
                ),
            );
            if !entry.device_config.enabled {
                continue;
            }
            appearance_nodes.insert(entry.definition.id.clone(), build_device_appearance_node(entry.definition));
            for profile in &entry.device_config.profiles {
                let fstack = state.folder_stack_for(&entry.definition.id, &profile.id);
                let mut key_map = build_profile_key_map_node_with_live(
                    entry.definition,
                    profile,
                    &fstack,
                    Some(entry.selected_control_id),
                    entry.active_control_ids,
                    entry.active_dial_direction,
                    entry.dial_rotation_degrees,
                    profile.orientation_degrees,
                    state.config.show_all_labels,
                    state.config.hold_threshold_ms,
                    state.dock_catalog,
                    state.dock_previews,
                    state.live_tile_states,
                );
                attach_battery_telemetry(&mut key_map, entry.battery_percent.map(|p| (p, entry.is_charging)));
                maps.insert(format!("{}:{}", entry.definition.id, profile.id), key_map);
            }
        }
        inject_interactive_key_maps(&mut json, &maps, &cal_maps, &appearance_nodes);
    }
    json
}
