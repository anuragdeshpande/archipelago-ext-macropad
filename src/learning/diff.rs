use crate::model::{ControlKind, RawSignalSignature};
use serde::{Deserialize, Serialize};

/// Result of comparing an active HID/BLE report against an idle baseline report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffResult {
    pub signature: RawSignalSignature,
    pub changed_byte_count: usize,
}

/// Diffs an idle baseline payload against an active sample payload (with optional noise mask).
pub fn diff_report_with_noise(
    report_id: u8,
    baseline: &[u8],
    noise_mask: &[u8],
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
        let mask_b = noise_mask.get(idx).copied().unwrap_or(0);
        let meaningful_base = base_b & !mask_b;
        let meaningful_samp = samp_b & !mask_b;
        if meaningful_base != meaningful_samp {
            changed_indices.push((idx, meaningful_base, meaningful_samp, samp_b));
        }
    }

    let (byte_offset, base_b, samp_masked, raw_samp_b) = *changed_indices.first()?;
    let delta_xor = base_b ^ samp_masked;
    let is_signed_delta = matches!(
        expected_kind,
        ControlKind::RotaryEncoder | ControlKind::TouchSurface
    );

    let (bitmask, expected_value) = if is_signed_delta {
        (0, Some(raw_samp_b))
    } else if delta_xor.is_power_of_two() && base_b == 0 {
        (delta_xor, None)
    } else if (samp_masked & !base_b).is_power_of_two() && (samp_masked & !base_b) != 0 {
        (samp_masked & !base_b, None)
    } else {
        (delta_xor, Some(raw_samp_b))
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

/// Diffs an idle baseline payload against an active sample payload to extract a signal signature.
pub fn diff_report(
    report_id: u8,
    baseline: &[u8],
    sample: &[u8],
    expected_kind: ControlKind,
) -> Option<DiffResult> {
    diff_report_with_noise(report_id, baseline, &[], sample, expected_kind)
}

/// Checks whether a frame matches the baseline (returned to rest) on the given signature.
pub fn matches_release_state(baseline: &[u8], sample: &[u8], sig: &RawSignalSignature) -> bool {
    let base_b = baseline.get(sig.byte_offset).copied().unwrap_or(0);
    let samp_b = sample.get(sig.byte_offset).copied().unwrap_or(0);

    if sig.is_signed_delta {
        return samp_b == base_b || samp_b == 0;
    }

    match sig.expected_value {
        Some(expected) if sig.bitmask == 0 => samp_b != expected,
        Some(expected) => (samp_b & sig.bitmask) != (expected & sig.bitmask),
        None if sig.bitmask != 0 => (samp_b & sig.bitmask) == (base_b & sig.bitmask),
        None => samp_b == base_b,
    }
}
