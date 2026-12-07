use crate::model::{ActionKind, ControlDefinition, ControlKind, LayerDefinition, MacroPadConfig};
use crate::ui::builders::{disclosure, opt, picker, section, text_input};
use crate::ui::keymap::short_action_label;
use archipelago_sdk::sdui::{SDUINode, ShortcutRecorderNode, StepperNode};

const ACTION_KINDS: &[(&str, &str)] = &[
    ("shortcut", "Keyboard Shortcut"),
    ("media", "Media Control"),
    ("mouse", "Mouse Action"),
    ("system", "System Action"),
    ("switch_layer", "Cycle Key Bank"),
    ("switch_dial_mode", "Cycle Dial Mode"),
    ("toggle_cheat_sheet", "Toggle Cheat Sheet"),
    ("launch_app", "Launch Application"),
    ("open_url", "Open URL"),
    ("disabled", "Disabled"),
];

/// Builds the Selected Control Binding Inspector showing only fields relevant to the chosen action & control kind.
pub fn build_control_inspector_section(
    config: &MacroPadConfig,
    ctrl: &ControlDefinition,
    layer: Option<&LayerDefinition>,
) -> SDUINode {
    let binding = layer.and_then(|l| l.bindings.iter().find(|b| b.control_id == ctrl.id));
    let custom_label = binding.and_then(|b| b.custom_label.as_deref()).unwrap_or("");
    let primary = binding.map(|b| &b.primary_action).unwrap_or(&ActionKind::Disabled);
    let hold_summary = binding.and_then(|b| b.hold_action.as_ref()).map(short_action_label).unwrap_or_else(|| "None".into());

    let action_kind_id = match primary {
        ActionKind::Shortcut { .. } => "shortcut",
        ActionKind::MediaControl { .. } => "media",
        ActionKind::Mouse { .. } => "mouse",
        ActionKind::SystemAction { .. } => "system",
        ActionKind::SwitchLayer { .. } => "switch_layer",
        ActionKind::SwitchDialMode { .. } => "switch_dial_mode",
        ActionKind::ToggleCheatSheet => "toggle_cheat_sheet",
        ActionKind::LaunchApp { .. } => "launch_app",
        ActionKind::OpenUrl { .. } => "open_url",
        ActionKind::Macro { .. } => "macro",
        ActionKind::Disabled => "disabled",
    };

    let action_options = ACTION_KINDS.iter().map(|&(id, title)| opt(id, title, None, None, false)).collect();
    let mut children = vec![
        text_input("control_label_input", "Custom Key Label", custom_label, Some(&ctrl.label), false, "edit_control_label", true),
        picker("control_action_kind_picker", "Primary Action", Some(&short_action_label(primary)), Some("bolt.fill"), action_kind_id, action_options, "edit_control_action_kind", None),
    ];

    if matches!(primary, ActionKind::Shortcut { .. }) {
        children.push(SDUINode::ShortcutRecorder(ShortcutRecorderNode {
            id: "control_shortcut_recorder".into(),
            label: "Record Shortcut".into(),
            subtitle: Some("Click to capture a keyboard shortcut for this control.".into()),
            shortcut: None,
            action_id: "edit_control_shortcut".into(),
            allow_double_tap: false,
            allow_clear: true,
            info_text: None,
        }));
    }

    if let Some((field_label, placeholder, target)) = match primary {
        ActionKind::LaunchApp { app_identifier } => Some(("Target Application ID", "com.apple.Terminal", app_identifier.as_str())),
        ActionKind::OpenUrl { url } => Some(("Target URL", "https://...", url.as_str())),
        _ => None,
    } {
        children.push(text_input("control_target_input", field_label, target, Some(placeholder), false, "edit_control_target", true));
    }

    if ctrl.kind == ControlKind::Button {
        children.push(disclosure(
            "hold_action_group",
            "Dual-Function Tap / Hold",
            Some(format!("Hold Action: {hold_summary} · {}ms", config.hold_threshold_ms)),
            "timer",
            vec![SDUINode::Stepper(StepperNode {
                id: "hold_threshold_stepper".into(),
                label: "Hold Threshold".into(),
                subtitle: Some("Presses held longer trigger the secondary action.".into()),
                value: config.hold_threshold_ms as f64,
                min: 150.0,
                max: 1200.0,
                step: 50.0,
                unit: Some("ms".into()),
                precision: 0,
                action_id: "hold_threshold_ms".into(),
                is_disabled: false,
            })],
        ));
    }

    section("control_inspector_section", &format!("Key Binding · {}", ctrl.label), None, children)
}