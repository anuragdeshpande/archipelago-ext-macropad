use crate::learning::LearningPhase;
use crate::model::DeviceDefinition;
use crate::ui::builders::{btn_group, btn_item, progress, section};
use crate::ui::SettingsRenderState;
use archipelago_sdk::sdui::{ButtonStyle, SDUINode, TextNode, TextStyle, Tone};

/// Tracks whether on-demand Learn / Calibration Mode is currently active.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OnboardingState {
    pub active: bool,
    pub step: u8,
    pub device_id: Option<String>,
}

/// Builds the Calibration / Learn Mode sub-panel nodes hosted inside a `NavigationLinkNode`
/// so native Settings Back navigation returns directly to the parent device or Preferences page.
pub fn build_calibration_nodes(
    state: &SettingsRenderState<'_>,
    device: Option<&DeviceDefinition>,
) -> Vec<SDUINode> {
    let target = state.learning_device.or(device);
    let target_name = target.map(|d| d.name.as_str()).unwrap_or("Macropad");
    let total_controls = target.map(|d| d.controls.len()).unwrap_or(1).max(1);
    let active_for_target = state.onboarding.active
        && target.map(|d| d.id.as_str()) == state.onboarding.device_id.as_deref();

    let (prompt_msg, count) = if active_for_target {
        let msg = match state.learning_phase {
            LearningPhase::CapturingBaseline => {
                "Do not touch any buttons. Click Capture Baseline to record the idle packet.".into()
            }
            LearningPhase::AwaitingControl { prompt, control_id, .. } => {
                format!("{prompt} ({control_id})")
            }
            LearningPhase::Completed => "All queued controls verified.".into(),
            LearningPhase::Idle => "Ready to calibrate.".into(),
        };
        (msg, state.learned_count)
    } else {
        ("Click Start Calibration to record the idle packet and verify every control.".into(), 0)
    };
    let zero_gaps = active_for_target && state.audit_report.is_some_and(|a| !a.has_gaps());

    let mut children = Vec::new();
    if let Some(dev) = device {
        children.push(SDUINode::Text(
            TextNode::new(
                format!("macropad_cal_keymap_placeholder:{}", dev.id),
                format!("Calibrate Preview · {}", dev.name),
            )
            .style(TextStyle::Secondary),
        ));
    }

    children.push(progress(
        "learn_progress",
        &format!("Calibrate · {target_name}"),
        count as f64,
        total_controls as f64,
        prompt_msg,
        if zero_gaps { Tone::Success } else { Tone::Accent },
    ));

    if active_for_target {
        if let Some(report) = state.audit_report {
            let summary = if report.has_gaps() {
                format!(
                    "Verified: {} · Missing: {} · Collisions: {}",
                    report.verified_control_ids.len(),
                    report.missing_control_ids.join(", "),
                    report.duplicate_signature_controls.len()
                )
            } else {
                format!("Zero gaps! All {} controls verified.", report.verified_control_ids.len())
            };
            children.push(SDUINode::Text(
                TextNode::new("learn_gap_summary", summary).style(TextStyle::Secondary),
            ));
        }
    }

    let start_action = device
        .map(|d| format!("dev:{}:start_learning", d.id))
        .unwrap_or_else(|| "start_open_learning".into());

    let buttons = if !active_for_target {
        vec![btn_item(
            "learn_start_btn",
            "Start Calibration",
            Some("waveform.path.ecg"),
            &start_action,
            ButtonStyle::Prominent,
        )]
    } else {
        let in_baseline = matches!(state.learning_phase, LearningPhase::CapturingBaseline | LearningPhase::Idle);
        vec![
            btn_item(
                "learn_baseline_btn",
                "Capture Baseline",
                Some("waveform"),
                "learn_capture_baseline",
                if in_baseline { ButtonStyle::Prominent } else { ButtonStyle::Default },
            ),
            btn_item(
                "learn_next_btn",
                "Next Control",
                Some("forward.fill"),
                "learn_next",
                if in_baseline { ButtonStyle::Default } else { ButtonStyle::Prominent },
            ),
            btn_item("learn_finish_btn", "Save Calibration", Some("checkmark.circle"), "onboarding_finish", ButtonStyle::Default),
            btn_item("learn_cancel_btn", "Reset Calibration", None, "cancel_learning", ButtonStyle::Default),
        ]
    };

    children.push(btn_group("learn_controls_btns", buttons));

    vec![section(
        "onboarding_wizard_section",
        "Control Calibration",
        Some("Use the Back button in the toolbar to return to your device configuration at any time."),
        children,
    )]
}
