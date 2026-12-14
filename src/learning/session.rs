use crate::learning::diff::{diff_report_with_noise, matches_release_state};
use crate::model::{
    ControlDefinition, ControlKind, DeviceDefinition, RawSignalSignature, TransportKind,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LearningPhase {
    Idle,
    CapturingBaseline,
    AwaitingControl { control_id: String, prompt: String, expected_kind: ControlKind },
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LearningFrameOutcome {
    BaselineUpdated,
    SignatureCaptured { control_id: String, signature: RawSignalSignature },
    ReleaseVerified { control_id: String },
    IgnoredNoise,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CoverageAuditReport {
    pub device_id: String,
    pub verified_control_ids: Vec<String>,
    pub missing_control_ids: Vec<String>,
    pub duplicate_signature_controls: Vec<String>,
    pub unverified_release_controls: Vec<String>,
}

impl CoverageAuditReport {
    pub fn has_gaps(&self) -> bool {
        !self.missing_control_ids.is_empty()
            || !self.duplicate_signature_controls.is_empty()
            || !self.unverified_release_controls.is_empty()
    }
}

/// Interactive capture & learning harness that discovers raw control signals one by one.
#[derive(Debug, Clone)]
pub struct LearningSession {
    phase: LearningPhase,
    target_queue: Vec<(String, String, ControlKind)>,
    baselines: HashMap<u8, Vec<u8>>,
    noise_masks: HashMap<u8, Vec<u8>>,
    learned: HashMap<String, RawSignalSignature>,
    learned_kinds: HashMap<String, ControlKind>,
    learned_labels: HashMap<String, String>,
    release_verified: HashSet<String>,
    awaiting_release: Option<String>,
    discovered_counter: usize,
}

impl LearningSession {
    pub fn new_open_ended() -> Self {
        Self {
            phase: LearningPhase::CapturingBaseline,
            target_queue: Vec::new(),
            baselines: HashMap::new(),
            noise_masks: HashMap::new(),
            learned: HashMap::new(),
            learned_kinds: HashMap::new(),
            learned_labels: HashMap::new(),
            release_verified: HashSet::new(),
            awaiting_release: None,
            discovered_counter: 0,
        }
    }

    pub fn from_blueprint(device: &DeviceDefinition) -> Self {
        let mut session = Self::new_open_ended();
        session.target_queue = device
            .controls
            .iter()
            .map(|c| {
                session.learned_kinds.insert(c.id.clone(), c.kind);
                session.learned_labels.insert(c.id.clone(), c.label.clone());
                let verb = match c.kind {
                    ControlKind::Button => "Press and release",
                    ControlKind::RotaryEncoder => "Turn clockwise",
                    ControlKind::TouchSurface => "Tap or slide",
                };
                (c.id.clone(), format!("{verb} {}", c.label), c.kind)
            })
            .collect();
        session
    }

    pub fn phase(&self) -> &LearningPhase { &self.phase }
    pub fn learned_signatures(&self) -> &HashMap<String, RawSignalSignature> { &self.learned }
    pub fn is_release_verified(&self, control_id: &str) -> bool { self.release_verified.contains(control_id) }
    pub fn awaiting_release_control(&self) -> Option<&str> { self.awaiting_release.as_deref() }

    pub fn record_baseline(&mut self, report_id: u8, payload: &[u8]) {
        if let Some(existing) = self.baselines.get(&report_id) {
            let mask = self.noise_masks.entry(report_id).or_insert_with(|| vec![0; payload.len().max(existing.len())]);
            if mask.len() < payload.len() { mask.resize(payload.len(), 0); }
            for (idx, (&a, &b)) in existing.iter().zip(payload).enumerate() {
                if a != b { mask[idx] = 0xFF; }
            }
        } else {
            self.baselines.insert(report_id, payload.to_vec());
            self.noise_masks.insert(report_id, vec![0; payload.len()]);
        }
    }

    pub fn prompt_control(&mut self, control_id: impl Into<String>, prompt: impl Into<String>, expected_kind: ControlKind) {
        let id = control_id.into();
        self.learned_kinds.entry(id.clone()).or_insert(expected_kind);
        self.learned_labels.entry(id.clone()).or_insert_with(|| id.clone());
        self.awaiting_release = None;
        self.phase = LearningPhase::AwaitingControl { control_id: id, prompt: prompt.into(), expected_kind };
    }

    pub fn discover_next_control(&mut self, label_override: Option<String>, expected_kind: ControlKind) -> &LearningPhase {
        self.discovered_counter += 1;
        let id = format!("ctrl_{}", self.discovered_counter);
        let label = label_override.unwrap_or_else(|| format!("Control {}", self.discovered_counter));
        self.learned_kinds.insert(id.clone(), expected_kind);
        self.learned_labels.insert(id.clone(), label.clone());
        self.awaiting_release = None;
        self.phase = LearningPhase::AwaitingControl { control_id: id, prompt: format!("Activate {label}"), expected_kind };
        &self.phase
    }

    pub fn advance_next(&mut self) -> &LearningPhase {
        self.awaiting_release = None;
        self.phase = if self.target_queue.is_empty() {
            LearningPhase::Completed
        } else {
            let (control_id, prompt, expected_kind) = self.target_queue.remove(0);
            LearningPhase::AwaitingControl { control_id, prompt, expected_kind }
        };
        &self.phase
    }

    pub fn finish(&mut self) {
        self.awaiting_release = None;
        self.phase = LearningPhase::Completed;
    }

    pub fn record_sample(&mut self, report_id: u8, sample: &[u8]) -> Option<RawSignalSignature> {
        let LearningPhase::AwaitingControl { control_id, expected_kind, .. } = &self.phase else {
            return None;
        };
        let (control_id, expected_kind) = (control_id.clone(), *expected_kind);
        let baseline = self.baselines.get(&report_id).map(Vec::as_slice).unwrap_or(&[]);
        let noise_mask = self.noise_masks.get(&report_id).map(Vec::as_slice).unwrap_or(&[]);
        let diff = diff_report_with_noise(report_id, baseline, noise_mask, sample, expected_kind)?;
        self.learned.insert(control_id.clone(), diff.signature.clone());
        if expected_kind == ControlKind::RotaryEncoder {
            self.release_verified.insert(control_id);
            self.awaiting_release = None;
        } else {
            self.awaiting_release = Some(control_id);
        }
        Some(diff.signature)
    }

    pub fn ingest_frame(&mut self, report_id: u8, payload: &[u8]) -> LearningFrameOutcome {
        if matches!(self.phase, LearningPhase::CapturingBaseline) {
            self.record_baseline(report_id, payload);
            return LearningFrameOutcome::BaselineUpdated;
        }
        if let Some(control_id) = self.awaiting_release.clone() {
            let released = self.learned.get(&control_id).is_some_and(|sig| {
                let base = self.baselines.get(&report_id).map(Vec::as_slice).unwrap_or(&[]);
                sig.report_id == report_id && matches_release_state(base, payload, sig)
            });
            if released {
                self.release_verified.insert(control_id.clone());
                self.awaiting_release = None;
                return LearningFrameOutcome::ReleaseVerified { control_id };
            }
            return LearningFrameOutcome::IgnoredNoise;
        }
        if let Some(signature) = self.record_sample(report_id, payload) {
            if let LearningPhase::AwaitingControl { control_id, .. } = &self.phase {
                return LearningFrameOutcome::SignatureCaptured { control_id: control_id.clone(), signature };
            }
        }
        LearningFrameOutcome::IgnoredNoise
    }

    pub fn audit_coverage(&self, device: &DeviceDefinition) -> CoverageAuditReport {
        self.audit_coverage_with_options(device, false)
    }

    pub fn audit_coverage_with_options(&self, device: &DeviceDefinition, require_release_verification: bool) -> CoverageAuditReport {
        let (mut verified, mut missing, mut duplicates, mut unverified_release) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        let mut seen = HashSet::new();

        for ctrl in &device.controls {
            let Some(sig) = self.learned.get(&ctrl.id) else {
                missing.push(ctrl.id.clone());
                continue;
            };
            verified.push(ctrl.id.clone());
            if !seen.insert((sig.report_id, sig.byte_offset, sig.bitmask, sig.expected_value, sig.is_signed_delta)) {
                duplicates.push(ctrl.id.clone());
            }
            if require_release_verification && ctrl.kind != ControlKind::RotaryEncoder && !self.release_verified.contains(&ctrl.id) {
                unverified_release.push(ctrl.id.clone());
            }
        }

        CoverageAuditReport {
            device_id: device.id.clone(),
            verified_control_ids: verified,
            missing_control_ids: missing,
            duplicate_signature_controls: duplicates,
            unverified_release_controls: unverified_release,
        }
    }

    pub fn apply_to_device(&self, template: &DeviceDefinition) -> DeviceDefinition {
        let mut calibrated = template.clone();
        for control in &mut calibrated.controls {
            if let Some(sig) = self.learned.get(&control.id) {
                control.signature = Some(sig.clone());
            }
        }
        calibrated
    }

    pub fn build_discovered_device(&self, id: impl Into<String>, name: impl Into<String>, vendor_id: u16, product_id: u16, transports: Vec<TransportKind>) -> DeviceDefinition {
        let mut entries: Vec<_> = self.learned.iter().collect();
        entries.sort_by(|(a, _), (b, _)| a.cmp(b));
        let controls = entries
            .into_iter()
            .map(|(cid, sig)| ControlDefinition {
                id: cid.clone(),
                label: self.learned_labels.get(cid).cloned().unwrap_or_else(|| cid.clone()),
                kind: self.learned_kinds.get(cid).copied().unwrap_or(ControlKind::Button),
                has_display_lcd: false,
                has_tactile_dot: false,
                geometry: None,
                signature: Some(sig.clone()),
            })
            .collect();

        DeviceDefinition {
            id: id.into(),
            name: name.into(),
            vendor_id,
            product_id,
            supported_transports: if transports.is_empty() { vec![TransportKind::UsbHid] } else { transports },
            controls,
            supports_orientations: false,
            physical_width_mm: None,
            physical_height_mm: None,
        }
    }
}
