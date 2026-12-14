use crate::devices::driver::{DeviceDriver, DriverDecodeOutput};
use crate::model::{
    ControlDefinition, ControlGeometry, ControlKind, ControlShape, DeviceDefinition,
    NormalizedInputEvent, PacketNormalizer, RawPacket, RawSignalSignature, TransportKind,
};
use crate::transport::{HardwareDeviceInfo, HardwareTransportCommand};
use std::time::{Duration, Instant};

pub const ACK05_VENDOR_ID: u16 = 0x28BD;
pub const ACK05_PRODUCT_ID: u16 = 0x0202;
pub const ACK05_VENDOR_USAGE_PAGE: u16 = 0xFF0A;
pub const ACK05_BLE_HID_SERVICE_UUID: &str = "1812";
pub const ACK05_BLE_VENDOR_SERVICE_UUID: &str = "FFE0";
pub const ACK05_BLE_VENDOR_WRITE_CHAR_UUID: &str = "0001";
const DIAL_PULSE_MS: u64 = 220;

// Normalized coordinates match the physical 127.55mm × 70.49mm (1.81:1) ACK05 chassis:
// Top-left dial bulge (x=0.035..0.345), open lower-left palm/battery deck, and 4×3 right keypad.
const BUTTON_GRID: &[(&str, &str, ControlShape, f64, f64, f64, f64, bool, usize)] = &[
    ("k1", "K1", ControlShape::RoundedRect, 0.415, 0.165, 0.122, 0.228, false, 0),
    ("k2", "K2", ControlShape::RoundedRect, 0.557, 0.165, 0.122, 0.228, false, 1),
    ("k3", "K3", ControlShape::RoundedRect, 0.699, 0.165, 0.122, 0.228, false, 2),
    ("k4", "K4", ControlShape::RoundedRect, 0.415, 0.429, 0.122, 0.228, false, 3),
    ("k5", "K5", ControlShape::RoundedRect, 0.557, 0.429, 0.122, 0.228, true, 4),
    ("k6", "K6", ControlShape::RoundedRect, 0.699, 0.429, 0.122, 0.228, false, 5),
    ("k7", "K7", ControlShape::RoundedRect, 0.841, 0.165, 0.122, 0.492, false, 6),
    ("k8", "K8", ControlShape::RoundedRect, 0.415, 0.693, 0.122, 0.228, false, 7),
    ("k9", "K9", ControlShape::RoundedRect, 0.557, 0.693, 0.264, 0.228, false, 8),
    ("k10", "K10", ControlShape::RoundedRect, 0.841, 0.693, 0.122, 0.228, false, 9),
    ("k11", "Dial Center", ControlShape::Circle, 0.131, 0.213, 0.118, 0.214, false, 10),
];

/// Clean-room hardware blueprint for the XP-Pen ACK05 Wireless Shortcut Remote (0x28BD:0x0202).
/// Uses normalized 0.0–1.0 physical grid proportions; raw signatures target vendor interface `0xFF0A` / BLE `FFE0`.
pub fn ack05_blueprint() -> DeviceDefinition {
    let mut controls: Vec<ControlDefinition> = BUTTON_GRID
        .iter()
        .map(|&(id, label, shape, x, y, width, height, has_tactile_dot, bit_idx)| ControlDefinition {
            id: id.into(),
            label: label.into(),
            kind: ControlKind::Button,
            has_display_lcd: false,
            has_tactile_dot,
            geometry: Some(ControlGeometry { x, y, width, height, shape }),
            signature: Some(RawSignalSignature {
                report_id: 0x02,
                byte_offset: if bit_idx < 8 { 2 } else { 3 },
                bitmask: 1u8 << (bit_idx % 8),
                expected_value: None,
                is_signed_delta: false,
            }),
        })
        .collect();

    controls.push(ControlDefinition {
        id: "d1".into(),
        label: "Rotary Dial".into(),
        kind: ControlKind::RotaryEncoder,
        has_display_lcd: false,
        has_tactile_dot: false,
        geometry: Some(ControlGeometry {
            x: 0.035,
            y: 0.040,
            width: 0.310,
            height: 0.560,
            shape: ControlShape::Ring,
        }),
        signature: Some(RawSignalSignature {
            report_id: 0x02,
            byte_offset: 7,
            bitmask: 0,
            expected_value: Some(0x01),
            is_signed_delta: true,
        }),
    });

    DeviceDefinition {
        id: "xppen-ack05".into(),
        name: "XP-Pen ACK05 Shortcut Remote".into(),
        vendor_id: ACK05_VENDOR_ID,
        product_id: ACK05_PRODUCT_ID,
        supported_transports: vec![
            TransportKind::UsbWirelessDongle,
            TransportKind::UsbHid,
            TransportKind::BluetoothLe,
        ],
        controls,
        supports_orientations: true,
        physical_width_mm: Some(127.55),
        physical_height_mm: Some(70.49),
    }
}

/// Clean-room driver for the XP-Pen ACK05 Shortcut Remote across USB dongle, wired USB-C, and direct BLE.
#[derive(Debug, Clone)]
pub struct Ack05Driver {
    normalizer: PacketNormalizer,
    last_dial_pulse: Option<(Instant, bool)>,
    dial_angle_degrees: f64,
}

impl Default for Ack05Driver {
    fn default() -> Self {
        Self::new()
    }
}

impl Ack05Driver {
    pub fn new() -> Self {
        Self { normalizer: PacketNormalizer::new(ack05_blueprint()), last_dial_pulse: None, dial_angle_degrees: 0.0 }
    }

    /// 10-byte raw bitmask unlock sequence switching ACK05 out of default HID keyboard/mouse emulation.
    fn raw_mode_unlock_packet(len: usize) -> Vec<u8> {
        let mut payload = vec![0u8; len.max(10)];
        payload[..3].copy_from_slice(&[0x02, 0xB0, 0x04]);
        payload
    }

    /// Queries vendor battery level + charging flag (`[0x02, 0xB8, 0x04, ...]`) since ACK05 omits GATT `180F`/`2A19`.
    fn battery_query_packet(len: usize) -> Vec<u8> {
        let mut payload = vec![0u8; len.max(10)];
        payload[..3].copy_from_slice(&[0x02, 0xB8, 0x04]);
        payload
    }

    fn vendor_cmd(sub_cmd: u8, arg: u8, len: usize) -> Vec<u8> {
        let mut payload = vec![0u8; len];
        payload[..4].copy_from_slice(&[0x02, 0xB4, sub_cmd, arg]);
        payload
    }

    /// Normalizes raw USB HID or BLE notification frames into a canonical `[0x02, tag, ...]` buffer.
    fn normalize_raw_frame(report_id: u8, payload: &[u8]) -> Option<Vec<u8>> {
        if payload.len() >= 2 && payload[0] == 0x02 {
            return Some(payload.to_vec());
        }
        if report_id == 0x02 && matches!(payload.first().copied(), Some(0xF0 | 0xF2)) {
            let mut full = Vec::with_capacity(payload.len() + 1);
            full.push(0x02);
            full.extend_from_slice(payload);
            return Some(full);
        }
        None
    }

    fn dial_pulse_active(&self) -> Option<bool> {
        self.last_dial_pulse
            .and_then(|(at, cw)| (at.elapsed() <= Duration::from_millis(DIAL_PULSE_MS)).then_some(cw))
    }
}

impl DeviceDriver for Ack05Driver {
    fn driver_id(&self) -> &'static str {
        "xppen-ack05"
    }

    fn matches(&self, info: &HardwareDeviceInfo) -> bool {
        (info.vendor_id == ACK05_VENDOR_ID && info.product_id == ACK05_PRODUCT_ID)
            || info.name.to_ascii_lowercase().contains("ack05")
            || info.name.to_ascii_lowercase().contains("shortcut remote")
    }

    fn blueprint(&self) -> DeviceDefinition {
        self.normalizer.device().clone()
    }

    fn init_commands(&self, device_key: &str, transport: TransportKind) -> Vec<HardwareTransportCommand> {
        match transport {
            TransportKind::BluetoothLe if device_key.starts_with("hid-") => Vec::new(),
            TransportKind::BluetoothLe => vec![
                HardwareTransportCommand::ConnectBleDevice { device_key: device_key.into() },
                HardwareTransportCommand::WriteBleCharacteristic {
                    device_key: device_key.into(),
                    service_uuid: ACK05_BLE_VENDOR_SERVICE_UUID.into(),
                    characteristic_uuid: ACK05_BLE_VENDOR_WRITE_CHAR_UUID.into(),
                    payload: Self::raw_mode_unlock_packet(10),
                    with_response: false,
                },
                HardwareTransportCommand::WriteBleCharacteristic {
                    device_key: device_key.into(),
                    service_uuid: ACK05_BLE_VENDOR_SERVICE_UUID.into(),
                    characteristic_uuid: ACK05_BLE_VENDOR_WRITE_CHAR_UUID.into(),
                    payload: Self::battery_query_packet(10),
                    with_response: false,
                },
            ],
            TransportKind::UsbHid | TransportKind::UsbWirelessDongle => vec![
                HardwareTransportCommand::SendHidOutputReport {
                    device_key: device_key.into(),
                    report_id: 0x02,
                    payload: Self::raw_mode_unlock_packet(32),
                },
                HardwareTransportCommand::SendHidOutputReport {
                    device_key: device_key.into(),
                    report_id: 0x02,
                    payload: Self::vendor_cmd(0x01, 0x01, 64),
                },
                HardwareTransportCommand::SendHidOutputReport {
                    device_key: device_key.into(),
                    report_id: 0x02,
                    payload: Self::battery_query_packet(32),
                },
            ],
        }
    }

    fn battery_poll_commands(&self, device_key: &str, transport: TransportKind) -> Vec<HardwareTransportCommand> {
        match transport {
            TransportKind::BluetoothLe if device_key.starts_with("hid-") => Vec::new(),
            TransportKind::BluetoothLe => vec![HardwareTransportCommand::WriteBleCharacteristic {
                device_key: device_key.into(),
                service_uuid: ACK05_BLE_VENDOR_SERVICE_UUID.into(),
                characteristic_uuid: ACK05_BLE_VENDOR_WRITE_CHAR_UUID.into(),
                payload: Self::battery_query_packet(10),
                with_response: false,
            }],
            TransportKind::UsbHid | TransportKind::UsbWirelessDongle => vec![
                HardwareTransportCommand::SendHidOutputReport {
                    device_key: device_key.into(),
                    report_id: 0x02,
                    payload: Self::battery_query_packet(32),
                },
            ],
        }
    }

    fn decode_report(&mut self, report_id: u8, payload: &[u8]) -> DriverDecodeOutput {
        let Some(frame) = Self::normalize_raw_frame(report_id, payload) else {
            return DriverDecodeOutput::default();
        };

        if frame.get(1).copied() == Some(0xF2) {
            // Wire format is `[0x02, 0xF2, 0x01, <percent>, <charging>, ...]`; guard against truncating tag `0x01`.
            let (battery_percent, is_charging) = match frame.get(2).copied() {
                Some(0x01) if frame.len() >= 4 => (
                    Some(frame[3].min(100)),
                    frame.get(4).map(|&b| b != 0),
                ),
                Some(0x01) => (None, None),
                Some(0x00) if frame.len() >= 4 && frame[3] > 1 => (
                    Some(frame[3].min(100)),
                    frame.get(4).map(|&b| b != 0),
                ),
                Some(pct) => (Some(pct.min(100)), frame.get(3).map(|&b| b != 0)),
                None => (None, None),
            };
            return DriverDecodeOutput {
                events: Vec::new(),
                battery_percent,
                is_charging,
            };
        }

        // Only `02 F0` packets represent live button/wheel state; ignore firmware ACK frames like `02 B0 01`.
        if frame.get(1).copied() != Some(0xF0) {
            return DriverDecodeOutput::default();
        }

        // Suppress rotary encoder byte before generic normalizer runs; handle wheel directions cleanly below.
        let mut button_frame = frame.clone();
        if button_frame.len() > 7 {
            button_frame[7] = 0;
        }
        let packet = RawPacket { report_id: 0x02, payload: button_frame };
        let mut events = self.normalizer.normalize(&packet);

        let dial_byte = frame.get(7).copied().unwrap_or(0);
        let wheel_delta: i16 = match dial_byte {
            0x01 => 1,
            0x02 | 0xFF => -1,
            _ => 0,
        };
        if wheel_delta != 0 {
            self.last_dial_pulse = Some((Instant::now(), wheel_delta > 0));
            self.dial_angle_degrees += f64::from(wheel_delta) * 18.0;
            events.push(NormalizedInputEvent::EncoderTick { control_id: "d1".into(), delta: wheel_delta });
        }
        DriverDecodeOutput { events, battery_percent: None, is_charging: None }
    }

    fn active_control_ids(&self) -> Vec<String> {
        let mut ids = self.normalizer.active_control_ids();
        if self.dial_pulse_active().is_some() && !ids.iter().any(|id| id == "d1") {
            ids.push("d1".into());
        }
        ids
    }

    fn active_dial_direction(&self) -> Option<&'static str> {
        self.dial_pulse_active().map(|cw| if cw { "cw" } else { "ccw" })
    }

    fn dial_rotation_degrees(&self) -> Option<f64> {
        Some(self.dial_angle_degrees)
    }

    fn apply_calibrated_definition(&mut self, device: DeviceDefinition) {
        self.normalizer.set_device(device);
    }

    fn set_brightness_commands(&self, device_key: &str, percent: u8) -> Vec<HardwareTransportCommand> {
        vec![HardwareTransportCommand::SendHidOutputReport {
            device_key: device_key.into(),
            report_id: 0x02,
            payload: Self::vendor_cmd(0x04, percent.min(100), 64),
        }]
    }
}
