use crate::model::{AppProfile, ControlKind, DeviceDefinition};
use crate::ui::builders::{btn_group, btn_item, opt, picker, section};
use crate::ui::keymap::short_action_label;
use archipelago_sdk::sdui::{
    ButtonStyle, SDUINode, SegmentedControlNode, SegmentedOption, TextNode, TextStyle,
};

/// Builds the reusable visual-pad & folder navigation layout shared by every application profile.
pub fn build_profile_subpanel_nodes(
    device: &DeviceDefinition,
    profile: &AppProfile,
    folder_stack: &[String],
    is_active_profile: bool,
) -> Vec<SDUINode> {
    let dev_id = &device.id;
    let prof_id = &profile.id;
    let prefix = format!("dev:{dev_id}:prof:{prof_id}");

    let mut header_children = Vec::new();
    if !folder_stack.is_empty() {
        let crumb: Vec<String> = folder_stack
            .iter()
            .map(|fid| profile.folders.get(fid).map(|f| f.name.clone()).unwrap_or_else(|| fid.clone()))
            .collect();
        header_children.push(SDUINode::Text(
            TextNode::new(format!("{prefix}:folder_crumb"), format!("Folder: Root / {}", crumb.join(" / ")))
                .style(TextStyle::Body)
                .bold(),
        ));
        header_children.push(btn_group(
            &format!("{prefix}:folder_nav_btns"),
            vec![
                btn_item(&format!("{prefix}:folder_up_btn"), "Up One Folder", Some("arrow.uturn.backward"), &format!("{prefix}:folder_up"), ButtonStyle::Default),
                btn_item(&format!("{prefix}:folder_root_btn"), "Back to Root", Some("house"), &format!("{prefix}:folder_root"), ButtonStyle::Default),
            ],
        ));
    }

    if device.supports_orientations {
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
            id: format!("{prefix}:orientation_segmented"),
            label: Some("Pad Rotation".into()),
            subtitle: Some("Orientation for this application profile.".into()),
            selected_id: profile.orientation_degrees.to_string(),
            options: seg_opts,
            action_id: format!("{prefix}:orientation_changed"),
            info_text: Some("Rotates both the settings layout and 1:1 on-screen overlay in 90° steps for this profile.".into()),
            is_disabled: false,
            compact_labels: true,
        }));
    }

    if device.controls.iter().any(|c| c.kind == ControlKind::RotaryEncoder) && !profile.dial_modes.is_empty() {
        let dial_opts = profile
            .dial_modes
            .iter()
            .map(|d| opt(&d.id, &d.name, Some(format!("CW: {} · CCW: {}", short_action_label(&d.clockwise_action), short_action_label(&d.counter_clockwise_action))), None, false))
            .collect();
        header_children.push(picker(
            &format!("{prefix}:dial_mode_picker"),
            "Dial Mode",
            None,
            Some("dial.high"),
            &profile.active_dial_mode_id,
            dial_opts,
            &format!("{prefix}:select_dial_mode"),
            None,
        ));
    }

    header_children.push(SDUINode::Text(
        TextNode::new(
            format!("macropad_keymap_placeholder:{dev_id}:{prof_id}"),
            format!("Visual Map · {} · {}", device.name, profile.name),
        )
        .style(TextStyle::Secondary),
    ));

    let mut action_btns = Vec::new();
    if !is_active_profile {
        action_btns.push(btn_item(
            &format!("{prefix}:activate_btn"),
            "Preview This Profile Now",
            Some("checkmark.circle"),
            &format!("{prefix}:activate"),
            ButtonStyle::Prominent,
        ));
    }
    if prof_id != "global" {
        action_btns.push(btn_item(
            &format!("{prefix}:delete_btn"),
            "Remove Application Profile",
            Some("trash"),
            &format!("{prefix}:delete"),
            ButtonStyle::Destructive,
        ));
    }
    if !action_btns.is_empty() {
        header_children.push(btn_group(&format!("{prefix}:profile_actions"), action_btns));
    }

    let subtitle = profile
        .app_identifier
        .as_deref()
        .map(|app| format!("Auto-loads when {app} is active · Click any control to configure Single Press & Hold tabs."))
        .unwrap_or_else(|| "Default fallback profile when no app-specific match is active · Click any control to configure.".into());

    vec![section(
        &format!("{prefix}:layout_section"),
        &format!("{} · {}", device.name, profile.name),
        Some(&subtitle),
        header_children,
    )]
}
