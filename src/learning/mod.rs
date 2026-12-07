use crate::model::{ControlKind, DeviceDefinition, RawSignalSignature};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Current phase of an interactive control learning ("Learn Mode") session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LearningPhase {
    Idle,
    CapturingBaseline,
    AwaitingControl {
        control_id: String,
        prompt: String,
        expected_kind: ControlKind,
    },
    Completed,
}

/// Result of comparing an active HID/BLE report against an idle baseline report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffResult {
    pub signature: RawSignalSignature,
    pub changed_byte_count: usize,
}

/// Coverage audit comparing learned signals against a device blueprint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CoverageAuditReport {
    pub device_id: String,
    pub verified_control_ids: Vec<String>,
    pub missing_control_ids: Vec<String>,
    pub duplicate_signature_controls: Vec<String>,
}

impl CoverageAuditReport {
    pub fn has_gaps(&self) -> bool {
        !self.missing_control_ids.is_empty() || !self.duplicate_signature_controls.is_empty()
    }
}

/// Interactive capture & learning harness that discovers raw control signals one by one.
#[derive(Debug, Clone)]
pub struct LearningSession {
    phase: LearningPhase,
    target_queue: Vec<(String, String, ControlKind)>,
    baselines_by_report_id: HashMap<u8, Vec<u8>>,
    learned: HashMap<String, RawSignalSignature>,
}

impl LearningSession {
    /// Creates an open-ended learning session for discovering an unknown macropad.
    pub fn new_open_ended() -> Self {
        Self {
            phase: LearningPhase::CapturingBaseline,
            target_queue: Vec::new(),
            baselines_by_report_id: HashMap::new(),
            learned: HashMap::new(),
        }
    }

    /// Creates a guided learning session from a known `DeviceDefinition` blueprint.
    pub fn from_blueprint(device: &DeviceDefinition) -> Self {
        let queue = device
            .controls
            .iter()
            .map(|c| {
                let prompt = match c.kind {
                    ControlKind::Button => format!("Press and release {}", c.label),
                    ControlKind::RotaryEncoder => format!("Turn {} clockwise", c.label),
                    ControlKind::TouchSurface => format!("Tap or slide {}", c.label),
                };
                (c.id.clone(), prompt, c.kind)
            })
            .collect();

        Self {
            phase: LearningPhase::CapturingBaseline,
            target_queue: queue,
            baselines_by_report_id: HashMap::new(),
            learned: HashMap::new(),
        }
    }

    pub fn phase(&self) -> &LearningPhase {
        &self.phase
    }

    pub fn learned_signatures(&self) -> &HashMap<String, RawSignalSignature> {
        &self.learned
    }

    /// Records an idle baseline frame (first byte is treated as `report_id` if present).
    pub fn record_baseline(&mut self, report_id: u8, payload: &[u8]) {
        self.baselines_by_report_id
            .insert(report_id, payload.to_vec());
    }

    /// Advances from baseline capture (or current step) to prompt for a specific control.
    pub fn prompt_control(
        &mut self,
        control_id: impl Into<String>,
        prompt: impl Into<String>,
        expected_kind: ControlKind,
    ) {
        self.phase = LearningPhase::AwaitingControl {
            control_id: control_id.into(),
            prompt: prompt.into(),
            expected_kind,
        };
    }

    /// Advances to the next queued control from a guided blueprint, or marks completed.
    pub fn advance_next(&mut self) -> &LearningPhase {
        if self.target_queue.is_empty() {
            self.phase = LearningPhase::Completed;
        } else {
            let (control_id, prompt, expected_kind) = self.target_queue.remove(0);
            self.phase = LearningPhase::AwaitingControl {
                control_id,
                prompt,
                expected_kind,
            };
        }
        &self.phase
    }

    /// Captures an active sample frame and diffs it against the stored baseline for `report_id`.
    pub fn record_sample(&mut self, report_id: u8, sample: &[u8]) -> Option<RawSignalSignature> {
        let (control_id, expected_kind) = match &self.phase {
            LearningPhase::AwaitingControl {
                control_id,
                expected_kind,
                ..
            } => (control_id.clone(), *expected_kind),
            _ => return None,
        };

        let baseline = self
            .baselines_by_report_id
            .get(&report_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        let diff = diff_report(report_id, baseline, sample, expected_kind)?;
        self.learned.insert(control_id, diff.signature.clone());
        Some(diff.signature)
    }

    /// Audits learned signals against `device` to flag any missing or colliding controls.
    pub fn audit_coverage(&self, device: &DeviceDefinition) -> CoverageAuditReport {
        let mut verified = Vec::new();
        let mut missing = Vec::new();
        let mut seen_signatures: HashSet<(u8, usize, u8, Option<u8>, bool)> = HashSet::new();
        let mut duplicates = Vec::new();

        for control in &device.controls {
            if let Some(sig) = self.learned.get(&control.id) {
                verified.push(control.id.clone());
                let key = (
                    sig.report_id,
                    sig.byte_offset,
                    sig.bitmask,
                    sig.expected_value,
                    sig.is_signed_delta,
                );
                if !seen_signatures.insert(key) {
                    duplicates.push(control.id.clone());
                }
            } else {
                missing.push(control.id.clone());
            }
        }

        CoverageAuditReport {
            device_id: device.id.clone(),
            verified_control_ids: verified,
            missing_control_ids: missing,
            duplicate_signature_controls: duplicates,
        }
    }
}

/// Diffs an idle baseline payload against an active sample payload to extract a signal signature.
pub fn diff_report(
    report_id: u8,
    baseline: &[u8],
    sample: &[u8],
    expected_kind: ControlKind,
) -> Option<DiffResult> {
    if sample.is_empty() {
        return None;
    }

    let max_len = sample.len().max(baseline.len());
    let mut changed_indices = Vec::new();
    for idx in 0..max_len {
        let base_b = baseline.get(idx).copied().unwrap_or(0);
        let samp_b = sample.get(idx).copied().unwrap_or(0);
        if base_b != samp_b {
            changed_indices.push((idx, base_b, samp_b));
        }
    }

    let (byte_offset, base_b, samp_b) = *changed_indices.first()?;
    let delta_xor = base_b ^ samp_b;
    let is_signed_delta = matches!(
        expected_kind,
        ControlKind::RotaryEncoder | ControlKind::TouchSurface
    );

    let (bitmask, expected_value) = if is_signed_delta {
        (0, Some(samp_b))
    } else if delta_xor.is_power_of_two() && base_b == 0 {
        (delta_xor, None)
    } else if (samp_b & !base_b).is_power_of_two() && (samp_b & !base_b) != 0 {
        (samp_b & !base_b, None)
    } else {
        (delta_xor, Some(samp_b))
    };

    Some(DiffResult {
        signature: RawSignalSignature {
            report_id,
            byte_offset,
            bitmask,
            expected_value,
            is_signed_delta,
        },
        changed_byte_count: changed_indices.len(),
    })
}
