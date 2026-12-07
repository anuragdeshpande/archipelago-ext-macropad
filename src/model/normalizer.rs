use crate::model::{
    ControlKind, DeviceDefinition, NormalizedInputEvent, RawPacket, RawSignalSignature,
};
use std::collections::HashSet;

/// Deterministic normalization engine converting raw HID/BLE packets + signatures
/// into device-agnostic `NormalizedInputEvent`s.
#[derive(Debug, Clone)]
pub struct PacketNormalizer {
    device: DeviceDefinition,
    pressed_controls: HashSet<String>,
}

impl PacketNormalizer {
    pub fn new(device: DeviceDefinition) -> Self {
        Self {
            device,
            pressed_controls: HashSet::new(),
        }
    }

    pub fn device(&self) -> &DeviceDefinition {
        &self.device
    }

    pub fn set_device(&mut self, device: DeviceDefinition) {
        self.device = device;
        self.pressed_controls.clear();
    }

    /// Returns currently depressed control IDs for live SDUI press highlight.
    pub fn active_control_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.pressed_controls.iter().cloned().collect();
        ids.sort();
        ids
    }

    /// Releases any tracked pressed controls (e.g., on device disconnect or sleep).
    pub fn release_all(&mut self) -> Vec<NormalizedInputEvent> {
        let mut ids: Vec<String> = self.pressed_controls.drain().collect();
        ids.sort();
        ids.into_iter()
            .map(|control_id| NormalizedInputEvent::ButtonUp { control_id })
            .collect()
    }

    /// Decodes a single raw report packet against all control signatures in `self.device`.
    pub fn normalize(&mut self, packet: &RawPacket) -> Vec<NormalizedInputEvent> {
        let mut events = Vec::new();

        for control in &self.device.controls {
            let Some(sig) = &control.signature else {
                continue;
            };
            if sig.report_id != packet.report_id {
                continue;
            }
            let Some(&byte) = packet.payload.get(sig.byte_offset) else {
                continue;
            };

            match control.kind {
                ControlKind::Button => {
                    let is_active = is_discrete_signal_active(byte, sig);
                    let was_active = self.pressed_controls.contains(&control.id);
                    if is_active && !was_active {
                        self.pressed_controls.insert(control.id.clone());
                        events.push(NormalizedInputEvent::ButtonDown {
                            control_id: control.id.clone(),
                        });
                    } else if !is_active && was_active {
                        self.pressed_controls.remove(&control.id);
                        events.push(NormalizedInputEvent::ButtonUp {
                            control_id: control.id.clone(),
                        });
                    }
                }
                ControlKind::RotaryEncoder => {
                    if sig.is_signed_delta {
                        let delta = (byte as i8) as i16;
                        if delta != 0 {
                            events.push(NormalizedInputEvent::EncoderTick {
                                control_id: control.id.clone(),
                                delta,
                            });
                        }
                    } else if is_discrete_signal_active(byte, sig) {
                        events.push(NormalizedInputEvent::EncoderTick {
                            control_id: control.id.clone(),
                            delta: 1,
                        });
                    }
                }
                ControlKind::TouchSurface => {
                    if sig.is_signed_delta {
                        let delta = (byte as i8) as i16;
                        if delta != 0 {
                            events.push(NormalizedInputEvent::TouchSlide {
                                control_id: control.id.clone(),
                                delta,
                            });
                        }
                    } else {
                        let is_active = is_discrete_signal_active(byte, sig);
                        let was_active = self.pressed_controls.contains(&control.id);
                        if is_active && !was_active {
                            self.pressed_controls.insert(control.id.clone());
                            events.push(NormalizedInputEvent::TouchTap {
                                control_id: control.id.clone(),
                            });
                        } else if !is_active && was_active {
                            self.pressed_controls.remove(&control.id);
                        }
                    }
                }
            }
        }

        events
    }
}

fn is_discrete_signal_active(byte: u8, sig: &RawSignalSignature) -> bool {
    match sig.expected_value {
        Some(expected) if sig.bitmask == 0 => byte == expected,
        Some(expected) => (byte & sig.bitmask) == (expected & sig.bitmask),
        None if sig.bitmask != 0 => (byte & sig.bitmask) == sig.bitmask,
        None => byte != 0,
    }
}
