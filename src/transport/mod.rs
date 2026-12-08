pub mod manager;

pub use manager::TransportManager;

use crate::model::{RawPacket, TransportKind};
use serde::{Deserialize, Serialize};

/// Filter passed to Archipelago's host HID bridge for non-blocking device enumeration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HidDeviceFilter {
    pub vendor_id: Option<u16>,
    pub product_id: Option<u16>,
    pub usage_page: Option<u16>,
    pub usage: Option<u16>,
}

/// Metadata describing an attached USB HID, wireless dongle, or Bluetooth LE hardware device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HardwareDeviceInfo {
    pub device_key: String,
    pub name: String,
    pub vendor_id: u16,
    pub product_id: u16,
    #[serde(default)]
    pub usage_page: Option<u16>,
    #[serde(default)]
    pub usage: Option<u16>,
    pub transport: TransportKind,
    #[serde(default)]
    pub service_uuids: Vec<String>,
    #[serde(default)]
    pub firmware_version: Option<String>,
}

/// Unified inbound hardware event streamed from Archipelago's host HID/BLE bridges.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HardwareTransportEvent {
    DeviceAttached {
        device: HardwareDeviceInfo,
    },
    DeviceDetached {
        device_key: String,
    },
    InputReport {
        device_key: String,
        packet: RawPacket,
    },
    BatteryUpdated {
        device_key: String,
        percent: u8,
        #[serde(default)]
        is_charging: bool,
    },
    BleStateChanged {
        state: String,
    },
    BleReady {
        device_key: String,
        #[serde(default)]
        service_uuids: Vec<String>,
    },
    SleepWakeRecovered,
}

/// Outbound command issued by the extension to Archipelago's host HID/BLE bridges.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HardwareTransportCommand {
    SubscribeHid {
        filters: Vec<HidDeviceFilter>,
    },
    UnsubscribeHid,
    SendHidOutputReport {
        device_key: String,
        report_id: u8,
        payload: Vec<u8>,
    },
    SendHidFeatureReport {
        device_key: String,
        report_id: u8,
        payload: Vec<u8>,
    },
    SubscribeBle {
        service_uuids: Vec<String>,
    },
    StartBleScan {
        service_uuids: Vec<String>,
    },
    StopBleScan,
    ConnectBleDevice {
        device_key: String,
    },
    WriteBleCharacteristic {
        device_key: String,
        service_uuid: String,
        characteristic_uuid: String,
        payload: Vec<u8>,
        with_response: bool,
    },
    RescanDevices,
}

/// Encodes a `HardwareTransportCommand` into an Archipelago IPC `(method, payload)` pair.
pub fn command_to_ipc(cmd: &HardwareTransportCommand) -> (&'static str, serde_json::Value) {
    match cmd {
        HardwareTransportCommand::SubscribeHid { filters } => (
            "hardware_subscribe_hid",
            serde_json::json!({ "filters": filters }),
        ),
        HardwareTransportCommand::UnsubscribeHid => {
            ("hardware_unsubscribe_hid", serde_json::json!({}))
        }
        HardwareTransportCommand::SendHidOutputReport {
            device_key,
            report_id,
            payload,
        } => (
            "hardware_hid_send_output",
            serde_json::json!({
                "device_key": device_key,
                "report_id": report_id,
                "payload": payload,
            }),
        ),
        HardwareTransportCommand::SendHidFeatureReport {
            device_key,
            report_id,
            payload,
        } => (
            "hardware_hid_send_feature",
            serde_json::json!({
                "device_key": device_key,
                "report_id": report_id,
                "payload": payload,
            }),
        ),
        HardwareTransportCommand::SubscribeBle { service_uuids } => (
            "hardware_subscribe_ble",
            serde_json::json!({ "service_uuids": service_uuids }),
        ),
        HardwareTransportCommand::StartBleScan { service_uuids } => (
            "hardware_ble_scan_start",
            serde_json::json!({ "service_uuids": service_uuids }),
        ),
        HardwareTransportCommand::StopBleScan => ("hardware_ble_scan_stop", serde_json::json!({})),
        HardwareTransportCommand::ConnectBleDevice { device_key } => (
            "hardware_ble_connect",
            serde_json::json!({ "device_key": device_key }),
        ),
        HardwareTransportCommand::WriteBleCharacteristic {
            device_key,
            service_uuid,
            characteristic_uuid,
            payload,
            with_response,
        } => (
            "hardware_ble_write",
            serde_json::json!({
                "device_key": device_key,
                "service_uuid": service_uuid,
                "characteristic_uuid": characteristic_uuid,
                "payload": payload,
                "with_response": with_response,
            }),
        ),
        HardwareTransportCommand::RescanDevices => ("hardware_rescan", serde_json::json!({})),
    }
}

/// Parses an inbound `host_hid_event` or `host_ble_event` payload into `HardwareTransportEvent`.
pub fn parse_host_event(
    event_name: &str,
    payload: &serde_json::Value,
) -> Option<HardwareTransportEvent> {
    if !matches!(event_name, "host_hid_event" | "host_ble_event") {
        return None;
    }

    if let Ok(parsed) = serde_json::from_value::<HardwareTransportEvent>(payload.clone()) {
        return Some(parsed);
    }

    let kind = payload.get("kind").and_then(|v| v.as_str())?;
    match kind {
        "input_report" => {
            let device_key = payload.get("device_key")?.as_str()?.to_string();
            let report_id = payload
                .get("report_id")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u8;
            let bytes = payload
                .get("payload")
                .and_then(|v| v.as_array())?
                .iter()
                .filter_map(|v| v.as_u64().map(|n| n as u8))
                .collect();
            Some(HardwareTransportEvent::InputReport {
                device_key,
                packet: RawPacket {
                    report_id,
                    payload: bytes,
                },
            })
        }
        "device_detached" => Some(HardwareTransportEvent::DeviceDetached {
            device_key: payload.get("device_key")?.as_str()?.to_string(),
        }),
        "sleep_wake_recovered" => Some(HardwareTransportEvent::SleepWakeRecovered),
        _ => None,
    }
}
