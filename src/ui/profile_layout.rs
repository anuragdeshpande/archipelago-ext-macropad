use crate::engine::FolderFrame;
use crate::model::{AppProfile, ControlKind, DeviceDefinition};
use crate::ui::builders::{btn_group, btn_item, opt, picker, section};
use crate::ui::keymap::short_action_label;
use archipelago_sdk::sdui::{
    ButtonStyle, CalloutNode, SDUINode, SegmentedControlNode, SegmentedOption, TextNode, TextStyle,
    Tone,
};

/// Builds the reusable visual-pad & folder navigation layout shared by every application profile.
pub fn build_profile_subpanel_nodes(
    device: &DeviceDefinition,
    profile: &AppProfile,
    folder_stack: &[FolderFrame],
    folder_notice: Option<&str>,
    is_active_profile: bool,
) -> Vec<SDUINode> {
    let dev_id = &device.id;
    let prof_id = &profile.id;
    let prefix = format!("dev:{dev_id}:prof:{prof_id}");

    let mut header_children = Vec::new();
    if let Some(notice) = folder_notice {
        header_children.push(SDUINode::Callout(CalloutNode {
            id: format!("{prefix}:folder_notice"),
            title: Some("Back Key Required".into()),
            message: notice.into(),
            icon: Some("exclamationmark.triangle.fill".into()),
            tone: Tone::Warning,
            action_title: None,
            action_id: None,
        }));
    }
    if let Some(top) = folder_stack.last() {
        let active_folder = profile.folders.get(&top.folder_id);
        let page_count = active_folder.map(|f| f.page_count()).unwrap_or(1);
        let crumb: Vec<String> = folder_stack
            .iter()
            .enumerate()
            .map(|(i, frame)| {
                let name = profile.folders.get(&frame.folder_id).map(|f| f.name.clone()).unwrap_or_else(|| frame.folder_id.clone());
                let count = profile.folders.get(&frame.folder_id).map(|f| f.page_count()).unwrap_or(1);
                if i + 1 == folder_stack.len() && count > 1 {
                    format!("{name} (Page {}/{count})", frame.page_index + 1)
                } else {
                    name
                }
            })
            .collect();
        header_children.push(SDUINode::Text(
            TextNode::new(format!("{prefix}:folder_crumb"), format!("Folder: Root / {}", crumb.join(" / ")))
                .style(TextStyle::Body)
                .bold(),
        ));
        let mut nav_btns = vec![
            btn_item(&format!("{prefix}:folder_up_btn"), "Up One Folder", Some("arrow.uturn.backward"), &format!("{prefix}:folder_up"), ButtonStyle::Default),
            btn_item(&format!("{prefix}:folder_root_btn"), "Back to Root", Some("house"), &format!("{prefix}:folder_root"), ButtonStyle::Default),
        ];
        if top.page_index > 0 {
            nav_btns.push(btn_item(&format!("{prefix}:page_prev_btn"), "Prev Page", Some("chevron.left"), &format!("{prefix}:folder_page_prev"), ButtonStyle::Default));
        }
        if top.page_index + 1 < page_count {
            nav_btns.push(btn_item(&format!("{prefix}:page_next_btn"), "Next Page", Some("chevron.right"), &format!("{prefix}:folder_page_next"), ButtonStyle::Default));
        }
        header_children.push(btn_group(&format!("{prefix}:folder_nav_btns"), nav_btns));

        let mut page_btns = vec![
            btn_item(&format!("{prefix}:add_page_btn"), "Add Page", Some("plus.rectangle.on.rectangle"), &format!("{prefix}:folder_add_page"), ButtonStyle::Default),
        ];
        if page_count > 1 {
            page_btns.push(btn_item(&format!("{prefix}:rm_page_btn"), "Remove Page", Some("minus.circle"), &format!("{prefix}:folder_remove_page"), ButtonStyle::Destructive));
            page_btns.push(btn_item(&format!("{prefix}:auto_page_btn"), "Auto-Place Page Keys", Some("wand.and.stars"), &format!("{prefix}:folder_auto_pagination"), ButtonStyle::Default));
        }
        header_children.push(btn_group(&format!("{prefix}:folder_page_btns"), page_btns));

        if let Some(folder) = active_folder {
            let warnings = folder.missing_pagination_warnings();
            if !warnings.is_empty() {
                header_children.push(SDUINode::Callout(CalloutNode {
                    id: format!("{prefix}:pagination_warning"),
                    title: Some("Configure Page Navigation Keys".into()),
                    message: warnings.join(" "),
                    icon: Some("arrow.left.and.right.square".into()),
                    tone: Tone::Warning,
                    action_title: Some("Auto-Place Page Keys".into()),
                    action_id: Some(format!("{prefix}:folder_auto_pagination")),
                }));
            }
        }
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
