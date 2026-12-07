use crate::learning::LearningPhase;
use crate::ui::builders::{btn_group, btn_item, opt, picker, progress, section};
use crate::ui::SettingsRenderState;
use archipelago_sdk::sdui::{ButtonNode, ButtonStyle, CalloutNode, SDUINode, TextNode, TextStyle, Tone};

/// State passed to the Guided Onboarding & "Learn Your Macropad" SDUI wizard.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnboardingState {
    pub active: bool,
    pub step: u8,
}

impl Default for OnboardingState {
    fn default() -> Self {
        Self { active: false, step: 1 }
    }
}

/// Builds the 4-step Guided Onboarding & Learn Mode wizard section.
pub fn build_onboarding_section(state: &SettingsRenderState<'_>) -> SDUINode {
    let total_controls = state.active_device.controls.len().max(1);
    let step_label = match state.onboarding.step {
        1 => "Step 1 of 4 · Connect Macropad",
        2 => "Step 2 of 4 · Choose Blueprint or Learn New",
        3 => "Step 3 of 4 · Interactive Control Capture",
        _ => "Step 4 of 4 · Quick-Start App Presets",
    };

    let mut children = vec![progress(
        "onboarding_progress",
        step_label,
        f64::from(state.onboarding.step.clamp(1, 4)),
        4.0,
        if state.connected_count > 0 {
            format!("{} device(s) connected", state.connected_count)
        } else {
            "Waiting for USB or Bluetooth LE connection".into()
        },
        Tone::Accent,
    )];

    match state.onboarding.step {
        1 => {
            children.push(SDUINode::Callout(CalloutNode {
                id: "onboarding_connect_hint".into(),
                title: Some("Connect USB Dongle, Wired USB-C, or Direct Bluetooth LE".into()),
                message: "For XP-Pen ACK05 without a dongle: unplug the USB receiver and hold Dial Center (K11) for ~6 seconds until the LED blinks blue, then click Scan Bluetooth LE.".into(),
                icon: Some("dot.radiowaves.left.and.right".into()),
                tone: Tone::Neutral,
                action_title: Some("Scan Bluetooth LE".into()),
                action_id: Some("ble_scan_start".into()),
            }));
            children.push(SDUINode::Button(
                ButtonNode::new("onboarding_step1_next", "Continue to Device Blueprint", "onboarding_next")
                    .style(ButtonStyle::Prominent),
            ));
        }
        2 => {
            let options = state.devices
                .iter()
                .map(|d| opt(&d.id, &d.name, Some(format!("{} controls", d.controls.len())), Some("dial.medium"), false))
                .collect();
            children.push(picker(
                "onboarding_device_picker",
                "Device Blueprint",
                Some("Use a verified built-in blueprint or teach Archipelago any new HID/BLE macropad."),
                Some("keyboard"),
                &state.active_device.id,
                options,
                "select_device",
                Some("Built-in blueprints include XP-Pen ACK05 (12 controls) and Elgato Stream Deck MK.2 (15 LCD keys)."),
            ));
            children.push(btn_group("onboarding_step2_actions", vec![
                btn_item("ob_start_guided", "Start Guided Learn Mode", Some("waveform.path.ecg"), "start_learning", ButtonStyle::Prominent),
                btn_item("ob_start_open", "Learn Unknown Macropad", Some("plus.magnifyingglass"), "start_open_learning", ButtonStyle::Default),
                btn_item("ob_skip_learn", "Skip to Presets", None, "onboarding_next", ButtonStyle::Default),
            ]));
        }
        3 => {
            let prompt_msg = match state.learning_phase {
                LearningPhase::CapturingBaseline => "Do not touch any buttons. Click Capture Idle Baseline first.".into(),
                LearningPhase::AwaitingControl { prompt, control_id, .. } => format!("{prompt} ({control_id})"),
                LearningPhase::Completed => "All queued controls processed.".into(),
                LearningPhase::Idle => "Ready to capture.".into(),
            };
            let zero_gaps = state.audit_report.map(|a| !a.has_gaps()).unwrap_or(false);
            children.push(progress(
                "learn_progress",
                "Control Capture Progress",
                state.learned_count as f64,
                total_controls as f64,
                prompt_msg,
                if zero_gaps { Tone::Success } else { Tone::Accent },
            ));
            if let Some(report) = state.audit_report {
                let summary = if report.has_gaps() {
                    format!("Verified: {} · Missing: {} · Collisions: {}", report.verified_control_ids.len(), report.missing_control_ids.join(", "), report.duplicate_signature_controls.len())
                } else {
                    format!("Zero gaps! All {} controls verified.", report.verified_control_ids.len())
                };
                children.push(SDUINode::Text(TextNode::new("learn_gap_summary", summary).style(TextStyle::Secondary)));
            }
            children.push(btn_group("learn_controls_btns", vec![
                btn_item("learn_baseline_btn", "Capture Baseline", Some("waveform"), "learn_capture_baseline", ButtonStyle::Default),
                btn_item("learn_next_btn", "Next Control", Some("forward.fill"), "learn_next", ButtonStyle::Prominent),
                btn_item("learn_finish_btn", "Finish & Audit", Some("checkmark.circle"), "onboarding_next", ButtonStyle::Default),
            ]));
        }
        _ => {
            children.push(SDUINode::Text(
                TextNode::new("onboarding_presets_desc", format!("Add ready-made bindings for your favorite apps ({} active profile(s) configured):", state.config.profiles.len()))
                    .style(TextStyle::Secondary),
            ));
            children.push(btn_group("onboarding_preset_buttons", vec![
                btn_item("preset_xcode", "+ Xcode", Some("hammer"), "apply_preset:xcode", ButtonStyle::Default),
                btn_item("preset_finder", "+ Finder", Some("folder"), "apply_preset:finder", ButtonStyle::Default),
                btn_item("preset_browser", "+ Safari", Some("safari"), "apply_preset:browser", ButtonStyle::Default),
                btn_item("preset_creative", "+ Creative", Some("paintbrush"), "apply_preset:creative", ButtonStyle::Default),
            ]));
            children.push(SDUINode::Button(
                ButtonNode::new("onboarding_done_btn", "Complete Setup", "onboarding_finish").style(ButtonStyle::Prominent),
            ));
        }
    }

    section(
        "onboarding_wizard_section",
        "Guided Macropad Setup",
        Some("Connect hardware, verify controls with zero gaps, and load app shortcuts."),
        children,
    )
}
