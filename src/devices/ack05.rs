use crate::devices::driver::{DeviceDriver, DriverDecodeOutput};
use crate::model::{
    ControlDefinition, ControlGeometry, ControlKind, ControlShape, DeviceDefinition,
    PacketNormalizer, RawPacket, RawSignalSignature, TransportKind,
};
use crate::transport::{HardwareDeviceInfo, HardwareTransportCommand};

pub const ACK05_VENDOR_ID: u16 = 0x28BD;
pub const ACK05_PRODUCT_ID: u16 = 0x0202;
pub const ACK05_VENDOR_USAGE_PAGE: u16 = 0xFF0A;
pub const ACK05_BLE_HID_SERVICE_UUID: &str = "1812";
pub const ACK05_BLE_VENDOR_SERVICE_UUID: &str = "0000FF00-0000-1000-8000-00805F9B34FB";
pub const ACK05_BLE_VENDOR_WRITE_CHAR_UUID: &str = "0000FF01-0000-1000-8000-00805F9B34FB";

const BUTTON_GRID: &[(&str, &str, f64, f64, f64, f64, usize)] = &[
    ("k1", "K1", 0.42, 0.24, 0.11, 0.20, 0),
    ("k2", "K2", 0.55, 0.24, 0.11, 0.20, 1),
    ("k3", "K3", 0.68, 0.24, 0.11, 0.20, 2),
    ("k4", "K4", 0.42, 0.48, 0.11, 0.20, 3),
    ("k5", "K5", 0.55, 0.48, 0.11, 0.20, 4),
    ("k6", "K6", 0.68, 0.48, 0.11, 0.20, 5),
    ("k7", "K7 (Tall)", 0.81, 0.24, 0.11, 0.44, 6),
    ("k8", "K8", 0.42, 0.72, 0.11, 0.20, 7),
    ("k9", "K9 (Wide)", 0.55, 0.72, 0.24, 0.20, 8),
    ("k10", "K10", 0.81, 0.72, 0.11, 0.20, 9),
    ("k11", "Dial Center", 0.21, 0.36, 0.10, 0.20, 10),
];

/// Clean-room hardware blueprint for the XP-Pen ACK05 Wireless Shortcut Remote (0x28BD:0x0202).
/// Uses normalized 0.0–1.0 physical grid proportions; raw signatures target vendor interface `0xFF0A`.
pub fn ack05_blueprint() -> DeviceDefinition {
    let mut controls: Vec<ControlDefinition> = BUTTON_GRID
        .iter()
        .map(|&(id, label, x, y, width, height, bit_idx)| ControlDefinition {
            id: id.into(),
            label: label.into(),
            kind: ControlKind::Button,
            has_display_lcd: false,
            geometry: Some(ControlGeometry { x, y, width, height, shape: ControlShape::RoundedRect }),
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
        geometry: Some(ControlGeometry { x: 0.14, y: 0.22, width: 0.24, height: 0.48, shape: ControlShape::Ring }),
        signature: Some(RawSignalSignature {
            report_id: 0x02,
            byte_offset: 4,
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
        supported_transports: vec![TransportKind::UsbWirelessDongle, TransportKind::UsbHid, TransportKind::BluetoothLe],
        controls,
        supports_orientations: true,
    }
}

/// Clean-room driver for the XP-Pen ACK05 Shortcut Remote across USB dongle, wired USB-C, and direct BLE.
#[derive(Debug, Clone)]
pub struct Ack05Driver {
    normalizer: PacketNormalizer,
}

impl Default for Ack05Driver {
    fn default() -> Self {
        Self::new()
    }
}

impl Ack05Driver {
    pub fn new() -> Self {
        Self { normalizer: PacketNormalizer::new(ack05_blueprint()) }
    }

    fn vendor_cmd(sub_cmd: u8, arg: u8, len: usize) -> Vec<u8> {
        let mut payload = vec![0u8; len];
        payload[..4].copy_from_slice(&[0x02, 0xB4, sub_cmd, arg]);
        payload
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
            TransportKind::BluetoothLe => vec![HardwareTransportCommand::WriteBleCharacteristic {
                device_key: device_key.into(),
                service_uuid: ACK05_BLE_VENDOR_SERVICE_UUID.into(),
                characteristic_uuid: ACK05_BLE_VENDOR_WRITE_CHAR_UUID.into(),
                payload: Self::vendor_cmd(0x01, 0x01, 4),
                with_response: true,
            }],
            TransportKind::UsbHid | TransportKind::UsbWirelessDongle => {
                vec![HardwareTransportCommand::SendHidOutputReport {
                    device_key: device_key.into(),
                    report_id: 0x02,
                    payload: Self::vendor_cmd(0x01, 0x01, 64),
                }]
            }
        }
    }

    fn decode_report(&mut self, report_id: u8, payload: &[u8]) -> DriverDecodeOutput {
        if payload.is_empty() {
            return DriverDecodeOutput::default();
        }
        if report_id == 0x02 && payload.get(1).copied() == Some(0xF2) {
            return DriverDecodeOutput {
                events: Vec::new(),
                battery_percent: payload.get(2).map(|p| (*p).min(100)),
                is_charging: payload.get(3).map(|&b| b != 0),
            };
        }
        let packet = RawPacket { report_id, payload: payload.to_vec() };
        DriverDecodeOutput { events: self.normalizer.normalize(&packet), battery_percent: None, is_charging: None }
    }

    fn active_control_ids(&self) -> Vec<String> {
        self.normalizer.active_control_ids()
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
