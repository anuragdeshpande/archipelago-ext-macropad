use crate::model::{
    ActionKind, ControlDefinition, ControlKind, DeviceDefinition, LayerDefinition, MediaCommand,
    MouseOperation, SystemOperation,
};
use crate::ui::builders::{disclosure, opt, picker, section, text_input};
use crate::ui::keymap::short_action_label;
use archipelago_sdk::sdui::{SDUINode, ShortcutRecorderNode, StepperNode};

fn scoped(device_id: &str, suffix: &str) -> String {
    format!("dev:{device_id}:{suffix}")
}

/// Builds the Selected Control Binding Inspector scoped to a single physical device.
pub fn build_control_inspector_section(
    device: &DeviceDefinition,
    hold_threshold_ms: u64,
    ctrl: &ControlDefinition,
    layer: Option<&LayerDefinition>,
) -> SDUINode {
    let dev_id = &device.id;
    let has_rotary = device.controls.iter().any(|c| c.kind == ControlKind::RotaryEncoder);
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
        ActionKind::LaunchApp { .. } => "launch_app",
        ActionKind::OpenUrl { .. } => "open_url",
        ActionKind::Macro { .. } => "macro",
        ActionKind::ToggleCheatSheet | ActionKind::Disabled => "disabled",
    };

    let mut kind_list = vec![
        ("disabled", "Unassigned"),
        ("shortcut", "Keyboard Shortcut"),
        ("media", "Media & Volume"),
        ("mouse", "Mouse Action"),
        ("system", "System Action"),
        ("switch_layer", "Cycle Key Bank"),
        ("launch_app", "Launch Application"),
        ("open_url", "Open URL"),
    ];
    if has_rotary {
        kind_list.insert(6, ("switch_dial_mode", "Cycle Dial Mode"));
    }
    let action_options = kind_list.into_iter().map(|(id, title)| opt(id, title, None, None, false)).collect();

    let mut children = vec![
        text_input(&scoped(dev_id, "control_label_input"), "Custom Key Label", custom_label, Some(&ctrl.label), false, &scoped(dev_id, "edit_control_label"), true),
        picker(&scoped(dev_id, "control_action_kind_picker"), "Primary Action", Some(&short_action_label(primary)), Some("bolt.fill"), action_kind_id, action_options, &scoped(dev_id, "edit_control_action_kind"), None),
    ];

    match primary {
        ActionKind::Shortcut { .. } => {
            children.push(SDUINode::ShortcutRecorder(ShortcutRecorderNode {
                id: scoped(dev_id, "control_shortcut_recorder"),
                label: "Record Shortcut".into(),
                subtitle: Some("Click to capture a keyboard shortcut for this control.".into()),
                shortcut: None,
                action_id: scoped(dev_id, "edit_control_shortcut"),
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
            let opts = [
                ("play_pause", "Play / Pause"),
                ("next_track", "Next Track"),
                ("previous_track", "Previous Track"),
                ("volume_up", "Volume Up"),
                ("volume_down", "Volume Down"),
                ("mute", "Mute Audio"),
            ].into_iter().map(|(id, lbl)| opt(id, lbl, None, None, false)).collect();
            children.push(picker(&scoped(dev_id, "media_cmd_picker"), "Media Command", None, Some("speaker.wave.2"), cur, opts, &scoped(dev_id, "edit_control_media_cmd"), None));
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
            let opts = [
                ("left_click", "Left Click"),
                ("right_click", "Right Click"),
                ("double_click", "Double Click"),
                ("scroll_up", "Scroll Up"),
                ("scroll_down", "Scroll Down"),
            ].into_iter().map(|(id, lbl)| opt(id, lbl, None, None, false)).collect();
            children.push(picker(&scoped(dev_id, "mouse_op_picker"), "Mouse Operation", None, Some("computermouse"), cur, opts, &scoped(dev_id, "edit_control_mouse_op"), None));
        }
        ActionKind::SystemAction { action } => {
            let cur = match action {
                SystemOperation::MissionControl => "mission_control",
                SystemOperation::AppExpose => "app_expose",
                SystemOperation::ShowDesktop => "show_desktop",
                SystemOperation::SwitchMonitor => "switch_monitor",
                SystemOperation::DisplayBrightnessUp => "brightness_up",
                SystemOperation::DisplayBrightnessDown => "brightness_down",
            };
            let opts = [
                ("mission_control", "Mission Control / Task View"),
                ("app_expose", "App Exposé"),
                ("show_desktop", "Show Desktop"),
            ].into_iter().map(|(id, lbl)| opt(id, lbl, None, None, false)).collect();
            children.push(picker(&scoped(dev_id, "system_op_picker"), "System Action", None, Some("macwindow"), cur, opts, &scoped(dev_id, "edit_control_system_op"), None));
        }
        ActionKind::LaunchApp { app_identifier } => {
            children.push(text_input(&scoped(dev_id, "control_target_input"), "Target Application ID", app_identifier, Some("com.apple.Terminal"), false, &scoped(dev_id, "edit_control_target"), true));
        }
        ActionKind::OpenUrl { url } => {
            children.push(text_input(&scoped(dev_id, "control_target_input"), "Target URL", url, Some("https://..."), false, &scoped(dev_id, "edit_control_target"), true));
        }
        _ => {}
    }

    if ctrl.kind == ControlKind::Button {
        children.push(disclosure(
            &scoped(dev_id, "hold_action_group"),
            "Dual-Function Tap / Hold",
            Some(format!("Hold Action: {hold_summary} · {hold_threshold_ms}ms")),
            "timer",
            vec![SDUINode::Stepper(StepperNode {
                id: scoped(dev_id, "hold_threshold_stepper"),
                label: "Hold Threshold".into(),
                subtitle: Some("Presses held longer trigger the secondary action.".into()),
                value: hold_threshold_ms as f64,
                min: 150.0,
                max: 1200.0,
                step: 50.0,
                unit: Some("ms".into()),
                precision: 0,
                action_id: scoped(dev_id, "hold_threshold_ms"),
                is_disabled: false,
            })],
        ));
    }

    section(&scoped(dev_id, "control_inspector_section"), &format!("Key Binding · {}", ctrl.label), None, children)
}
