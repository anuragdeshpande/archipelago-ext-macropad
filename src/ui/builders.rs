use archipelago_sdk::sdui::{
    ButtonGroupNode, ButtonItem, ButtonStyle, DisclosureGroupNode, LayoutAlignment, LayoutAxis,
    PickerNode, PickerStyle, ProgressNode, SDUINode, SectionNode, SettingsPickerOption,
    TextInputNode, ToggleNode, Tone,
};

pub fn section(id: &str, title: &str, subtitle: Option<&str>, children: Vec<SDUINode>) -> SDUINode {
    SDUINode::Section(SectionNode {
        id: id.into(),
        title: Some(title.into()),
        subtitle: subtitle.map(Into::into),
        footer: None,
        children,
    })
}

pub fn toggle(id: &str, label: &str, subtitle: Option<&str>, icon: Option<&str>, is_on: bool, action_id: &str, info_text: Option<&str>) -> SDUINode {
    SDUINode::Toggle(ToggleNode {
        id: id.into(),
        label: label.into(),
        subtitle: subtitle.map(Into::into),
        icon: icon.map(Into::into),
        is_on,
        action_id: action_id.into(),
        info_text: info_text.map(Into::into),
        is_disabled: false,
    })
}

pub fn opt(id: impl Into<String>, title: impl Into<String>, subtitle: Option<String>, icon: Option<&str>, disabled: bool) -> SettingsPickerOption {
    SettingsPickerOption {
        id: id.into(),
        title: title.into(),
        subtitle,
        icon: icon.map(Into::into),
        badge: None,
        is_disabled: disabled,
        children: Vec::new(),
    }
}

pub fn picker(id: &str, label: &str, subtitle: Option<&str>, icon: Option<&str>, selected_id: &str, options: Vec<SettingsPickerOption>, action_id: &str, info_text: Option<&str>) -> SDUINode {
    SDUINode::Picker(PickerNode {
        id: id.into(),
        label: label.into(),
        subtitle: subtitle.map(Into::into),
        icon: icon.map(Into::into),
        selected_id: selected_id.into(),
        options,
        picker_style: PickerStyle::Menu,
        action_id: action_id.into(),
        info_text: info_text.map(Into::into),
        is_disabled: false,
    })
}

pub fn btn_item(id: &str, title: &str, icon: Option<&str>, action_id: &str, style: ButtonStyle) -> ButtonItem {
    ButtonItem {
        id: id.into(),
        title: Some(title.into()),
        icon: icon.map(Into::into),
        action_id: action_id.into(),
        style,
        is_disabled: false,
        tooltip: None,
    }
}

pub fn btn_group(id: &str, buttons: Vec<ButtonItem>) -> SDUINode {
    SDUINode::ButtonGroup(ButtonGroupNode {
        id: id.into(),
        buttons,
        spacing: 8.0,
        alignment: LayoutAlignment::Leading,
    })
}

pub fn text_input(id: &str, label: &str, text: &str, placeholder: Option<&str>, multiline: bool, action_id: &str, trigger_on_change: bool) -> SDUINode {
    SDUINode::TextInput(TextInputNode {
        id: id.into(),
        label: Some(label.into()),
        subtitle: None,
        text: text.into(),
        placeholder: placeholder.map(Into::into),
        multiline,
        min_lines: if multiline { 4 } else { 1 },
        action_id: action_id.into(),
        trigger_on_change,
        is_secure: false,
        is_disabled: false,
    })
}

pub fn disclosure(id: &str, title: &str, subtitle: Option<String>, icon: &str, children: Vec<SDUINode>) -> SDUINode {
    SDUINode::DisclosureGroup(DisclosureGroupNode {
        id: id.into(),
        title: title.into(),
        subtitle,
        icon: Some(icon.into()),
        tint_color: None,
        badge_text: None,
        is_expanded: false,
        toggle_value: None,
        toggle_action_id: None,
        action_id: None,
        children,
    })
}

pub fn progress(id: &str, label: &str, value: f64, total: f64, subtitle: String, tone: Tone) -> SDUINode {
    SDUINode::Progress(ProgressNode {
        id: id.into(),
        label: Some(label.into()),
        value: Some(value),
        total: Some(total),
        subtitle: Some(subtitle),
        tone,
    })
}

pub fn stack(id: &str, axis: LayoutAxis, alignment: LayoutAlignment, spacing: f64, children: Vec<SDUINode>) -> SDUINode {
    SDUINode::Container { id: id.into(), axis, alignment, spacing, children }
}
