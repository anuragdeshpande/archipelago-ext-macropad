use crate::learning::LearningPhase;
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

/// Builds the focused Calibration / Learn Mode section shown only when explicitly started for a device.
pub fn build_onboarding_section(state: &SettingsRenderState<'_>) -> SDUINode {
    let target_name = state.learning_device.map(|d| d.name.as_str()).unwrap_or("Macropad");
    let total_controls = state.learning_device.map(|d| d.controls.len()).unwrap_or(1).max(1);
    let prompt_msg = match state.learning_phase {
        LearningPhase::CapturingBaseline => "Do not touch any buttons. Click Capture Baseline to record the idle packet.".into(),
        LearningPhase::AwaitingControl { prompt, control_id, .. } => format!("{prompt} ({control_id})"),
        LearningPhase::Completed => "All queued controls verified.".into(),
        LearningPhase::Idle => "Ready to calibrate.".into(),
    };
    let zero_gaps = state.audit_report.map(|a| !a.has_gaps()).unwrap_or(false);

    let mut children = vec![progress(
        "learn_progress",
        &format!("Calibrate · {target_name}"),
        state.learned_count as f64,
        total_controls as f64,
        prompt_msg,
        if zero_gaps { Tone::Success } else { Tone::Accent },
    )];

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
        children.push(SDUINode::Text(TextNode::new("learn_gap_summary", summary).style(TextStyle::Secondary)));
    }

    let in_baseline = matches!(state.learning_phase, LearningPhase::CapturingBaseline | LearningPhase::Idle);
    children.push(btn_group("learn_controls_btns", vec![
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
        btn_item("learn_finish_btn", "Done", Some("checkmark.circle"), "onboarding_finish", ButtonStyle::Default),
        btn_item("learn_cancel_btn", "Cancel", None, "cancel_learning", ButtonStyle::Default),
    ]));

    section(
        "onboarding_wizard_section",
        "Control Calibration",
        Some("Capture idle state, then trigger each physical button or dial one by one."),
        children,
    )
}
