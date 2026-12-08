use archipelago_macropad::devices::DeviceDescriptorRegistry;
use archipelago_macropad::model::{RawPacket, TransportKind};
use archipelago_macropad::transport::{
    command_to_ipc, parse_host_event, HardwareDeviceInfo, HardwareTransportCommand,
    HardwareTransportEvent, TransportManager,
};

#[test]
fn usb_hid_hotplug_attach_detach_and_ipc_roundtrip() {
    let mut mgr = TransportManager::new();
    let registry = DeviceDescriptorRegistry::default();

    let ack_info = HardwareDeviceInfo {
        device_key: "hid-28bd-0202-08400000".to_string(),
        name: "Shortcut Remote".to_string(),
        vendor_id: 0x28BD,
        product_id: 0x0202,
        usage_page: Some(0xFF0A),
        usage: Some(0x01),
        transport: TransportKind::UsbWirelessDongle,
        service_uuids: vec![],
        firmware_version: Some("1.2.0".to_string()),
    };

    mgr.handle_event(&HardwareTransportEvent::DeviceAttached {
        device: ack_info.clone(),
    });
    assert_eq!(mgr.attached_devices().len(), 1);
    assert_eq!(mgr.active_device_key(), Some("hid-28bd-0202-08400000"));

    let defs = registry.all_cloned();
    let matched = TransportManager::match_definition(&ack_info, &defs)
        .expect("match ack05");
    assert_eq!(matched.id, "xppen-ack05");

    let (method, payload) = command_to_ipc(&HardwareTransportCommand::SendHidOutputReport {
        device_key: ack_info.device_key.clone(),
        report_id: 0x02,
        payload: vec![0x02, 0xB4, 0x01, 0x01],
    });
    assert_eq!(method, "hardware_hid_send_output");
    assert_eq!(payload["report_id"], 2);

    let parsed = parse_host_event(
        "host_hid_event",
        &serde_json::json!({
            "kind": "input_report",
            "device_key": ack_info.device_key,
            "packet": {
                "report_id": 2,
                "payload": [2, 240, 1, 0, 0]
            }
        }),
    )
    .expect("parse input_report");
    assert_eq!(
        parsed,
        HardwareTransportEvent::InputReport {
            device_key: "hid-28bd-0202-08400000".to_string(),
            packet: RawPacket {
                report_id: 0x02,
                payload: vec![0x02, 0xF0, 0x01, 0x00, 0x00],
            }
        }
    );

    mgr.handle_event(&HardwareTransportEvent::DeviceDetached {
        device_key: "hid-28bd-0202-08400000".to_string(),
    });
    assert!(mgr.attached_devices().is_empty());
    assert_eq!(mgr.active_device_key(), None);
}

#[test]
fn ble_address_rotation_battery_and_sleep_wake_reconnect() {
    let mut mgr = TransportManager::new();
    mgr.handle_event(&HardwareTransportEvent::BleStateChanged {
        state: "powered_on".to_string(),
    });
    assert_eq!(mgr.ble_adapter_state(), "powered_on");

    mgr.handle_event(&HardwareTransportEvent::DeviceAttached {
        device: HardwareDeviceInfo {
            device_key: "ble-uuid-1111".to_string(),
            name: "Shortcut Remote".to_string(),
            vendor_id: 0,
            product_id: 0,
            usage_page: None,
            usage: None,
            transport: TransportKind::BluetoothLe,
            service_uuids: vec!["1812".to_string(), "180F".to_string()],
            firmware_version: None,
        },
    });
    mgr.handle_event(&HardwareTransportEvent::BatteryUpdated {
        device_key: "ble-uuid-1111".to_string(),
        percent: 72,
        is_charging: false,
    });
    assert_eq!(mgr.battery_for("ble-uuid-1111"), Some((72, false)));

    // Simulate BLE peripheral reconnect with rotated random address
    mgr.handle_event(&HardwareTransportEvent::DeviceAttached {
        device: HardwareDeviceInfo {
            device_key: "ble-uuid-2222".to_string(),
            name: "Shortcut Remote".to_string(),
            vendor_id: 0,
            product_id: 0,
            usage_page: None,
            usage: None,
            transport: TransportKind::BluetoothLe,
            service_uuids: vec!["1812".to_string()],
            firmware_version: None,
        },
    });
    assert_eq!(mgr.attached_devices().len(), 1);
    assert_eq!(mgr.active_device_key(), Some("ble-uuid-2222"));
    assert!(!mgr.ble_reconnect_commands().is_empty());
}

#[test]
fn deduplicates_multi_collection_hid_and_prefers_hid_over_generic_ble_uuid() {
    let mut mgr = TransportManager::new();
    // 1. Standard usage_page=1 USB interface attaches first, then vendor usage_page=0xFF0A upgrades it
    mgr.handle_event(&HardwareTransportEvent::DeviceAttached {
        device: HardwareDeviceInfo {
            device_key: "hid-28bd-0202-08400000-0001".into(),
            name: "Shortcut Remote".into(),
            vendor_id: 0x28BD,
            product_id: 0x0202,
            usage_page: Some(0x0001),
            usage: Some(0x06),
            transport: TransportKind::UsbHid,
            service_uuids: vec![],
            firmware_version: None,
        },
    });
    mgr.handle_event(&HardwareTransportEvent::DeviceAttached {
        device: HardwareDeviceInfo {
            device_key: "hid-28bd-0202-08400000-ff0a".into(),
            name: "Shortcut Remote".into(),
            vendor_id: 0x28BD,
            product_id: 0x0202,
            usage_page: Some(0xFF0A),
            usage: Some(0x01),
            transport: TransportKind::UsbHid,
            service_uuids: vec![],
            firmware_version: None,
        },
    });
    assert_eq!(mgr.attached_devices().len(), 1);
    assert_eq!(mgr.active_device_key(), Some("hid-28bd-0202-08400000-ff0a"));

    // Lower-priority digitizer collection (0x000D) does not replace vendor (0xFF0A)
    mgr.handle_event(&HardwareTransportEvent::DeviceAttached {
        device: HardwareDeviceInfo {
            device_key: "hid-28bd-0202-08400000-000d".into(),
            name: "Shortcut Remote".into(),
            vendor_id: 0x28BD,
            product_id: 0x0202,
            usage_page: Some(0x000D),
            usage: Some(0x01),
            transport: TransportKind::UsbHid,
            service_uuids: vec![],
            firmware_version: None,
        },
    });
    assert_eq!(mgr.attached_devices().len(), 1);
    assert_eq!(mgr.active_device_key(), Some("hid-28bd-0202-08400000-ff0a"));

    // Switching to another distinct attached device (Stream Deck MK.2) keeps both active & selectable
    mgr.handle_event(&HardwareTransportEvent::DeviceAttached {
        device: HardwareDeviceInfo {
            device_key: "hid-0fd9-0080-00114000-000c".into(),
            name: "Stream Deck MK.2".into(),
            vendor_id: 0x0FD9,
            product_id: 0x0080,
            usage_page: Some(0x000C),
            usage: Some(0x01),
            transport: TransportKind::UsbHid,
            service_uuids: vec![],
            firmware_version: None,
        },
    });
    assert_eq!(mgr.attached_devices().len(), 2);
    assert!(mgr.select_device("hid-0fd9-0080-00114000-000c"));
    assert_eq!(mgr.active_device_key(), Some("hid-0fd9-0080-00114000-000c"));
}

#[test]
fn parses_ble_ready_and_upgrades_ble_hid_collection_to_gatt_ble() {
    let ready = parse_host_event(
        "host_ble_event",
        &serde_json::json!({
            "kind": "ble_ready",
            "device_key": "ble-abc",
            "service_uuids": ["FFE0", "180F"]
        }),
    )
    .expect("parse ble_ready");
    assert_eq!(
        ready,
        HardwareTransportEvent::BleReady {
            device_key: "ble-abc".into(),
            service_uuids: vec!["FFE0".into(), "180F".into()],
        }
    );

    let mut mgr = TransportManager::new();
    mgr.handle_event(&HardwareTransportEvent::DeviceAttached {
        device: HardwareDeviceInfo {
            device_key: "hid-28bd-0202-00000001-0001".into(),
            name: "Shortcut Remote".into(),
            vendor_id: 0x28BD,
            product_id: 0x0202,
            usage_page: Some(0x0001),
            usage: Some(0x02),
            transport: TransportKind::BluetoothLe,
            service_uuids: vec![],
            firmware_version: None,
        },
    });
    mgr.handle_event(&HardwareTransportEvent::DeviceAttached {
        device: HardwareDeviceInfo {
            device_key: "ble-abc".into(),
            name: "Shortcut Remote".into(),
            vendor_id: 0,
            product_id: 0,
            usage_page: None,
            usage: None,
            transport: TransportKind::BluetoothLe,
            service_uuids: vec!["FFE0".into()],
            firmware_version: None,
        },
    });
    assert_eq!(mgr.attached_devices().len(), 1);
    assert_eq!(mgr.active_device_key(), Some("ble-abc"));
}
