use archipelago_macropad::devices::{
    ack05_blueprint, streamdeck_mk2_blueprint, Ack05Driver, DeviceDriver, StreamDeckDriver,
    ELGATO_VENDOR_ID, STREAMDECK_MINI_PID, STREAMDECK_MK2_PID, STREAMDECK_XL_PID,
};
use archipelago_macropad::learning::{LearningPhase, LearningSession};
use archipelago_macropad::model::{
    ActionKind, ControlBinding, NormalizedInputEvent, TransportKind,
};
use archipelago_macropad::transport::HardwareTransportCommand;

fn has_jpeg_marker(bytes: &[u8], marker: u8) -> bool {
    bytes.windows(2).any(|w| w[0] == 0xFF && w[1] == marker)
}

#[test]
fn ack05_driver_emits_init_decodes_all_12_controls_and_passes_learn_mode_zero_gaps() {
    let mut drv = Ack05Driver::new();
    let usb_cmds = drv.init_commands("dev-usb", TransportKind::UsbWirelessDongle);
    assert_eq!(usb_cmds.len(), 3);
    assert!(matches!(
        &usb_cmds[0],
        HardwareTransportCommand::SendHidOutputReport { report_id: 0x02, payload, .. }
        if payload[1] == 0xB0 && payload[2] == 0x04
    ));
    assert!(matches!(
        &usb_cmds[1],
        HardwareTransportCommand::SendHidOutputReport { report_id: 0x02, payload, .. }
        if payload[1] == 0xB4 && payload[2] == 0x01
    ));
    assert!(matches!(
        &usb_cmds[2],
        HardwareTransportCommand::SendHidOutputReport { report_id: 0x02, payload, .. }
        if payload[1] == 0xB8 && payload[2] == 0x04
    ));

    let ble_cmds = drv.init_commands("ble-1234", TransportKind::BluetoothLe);
    assert_eq!(ble_cmds.len(), 3);
    assert!(matches!(&ble_cmds[0], HardwareTransportCommand::ConnectBleDevice { .. }));
    assert!(matches!(
        &ble_cmds[1],
        HardwareTransportCommand::WriteBleCharacteristic { service_uuid, characteristic_uuid, payload, with_response: false, .. }
        if service_uuid == "FFE0" && characteristic_uuid == "0001" && payload[..3] == [0x02, 0xB0, 0x04]
    ));
    assert!(matches!(
        &ble_cmds[2],
        HardwareTransportCommand::WriteBleCharacteristic { service_uuid, characteristic_uuid, payload, with_response: false, .. }
        if service_uuid == "FFE0" && characteristic_uuid == "0001" && payload[..3] == [0x02, 0xB8, 0x04]
    ));

    let poll_cmds = drv.battery_poll_commands("ble-1234", TransportKind::BluetoothLe);
    assert_eq!(poll_cmds.len(), 1);
    assert!(matches!(
        &poll_cmds[0],
        HardwareTransportCommand::WriteBleCharacteristic { service_uuid, characteristic_uuid, payload, with_response: false, .. }
        if service_uuid == "FFE0" && characteristic_uuid == "0001" && payload[..3] == [0x02, 0xB8, 0x04]
    ));

    for idx in 0..11 {
        let b2 = if idx < 8 { 1u8 << idx } else { 0 };
        let b3 = if idx >= 8 { 1u8 << (idx - 8) } else { 0 };
        let down = drv.decode_report(0x02, &[0x02, 0xF0, b2, b3, 0, 0, 0, 0, 0, 0]);
        assert_eq!(down.events, vec![NormalizedInputEvent::ButtonDown { control_id: format!("k{}", idx + 1) }]);
        let up = drv.decode_report(0x02, &[0x02, 0xF0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(up.events, vec![NormalizedInputEvent::ButtonUp { control_id: format!("k{}", idx + 1) }]);
    }

    // Wheel rotates on byte 7 (0x01 CW, 0x02/0xFF CCW) + active dial pulse direction & cumulative angle
    let cw = drv.decode_report(0x02, &[0x02, 0xF0, 0, 0, 0, 0, 0, 0x01, 0, 0]);
    assert_eq!(cw.events, vec![NormalizedInputEvent::EncoderTick { control_id: "d1".into(), delta: 1 }]);
    assert_eq!(drv.active_dial_direction(), Some("cw"));
    assert_eq!(drv.dial_rotation_degrees(), Some(18.0));
    let cw2 = drv.decode_report(0x02, &[0x02, 0xF0, 0, 0, 0, 0, 0, 0x01, 0, 0]);
    assert_eq!(cw2.events, vec![NormalizedInputEvent::EncoderTick { control_id: "d1".into(), delta: 1 }]);
    assert_eq!(drv.dial_rotation_degrees(), Some(36.0));
    let ccw = drv.decode_report(0x02, &[0x02, 0xF0, 0, 0, 0, 0, 0, 0x02, 0, 0]);
    assert_eq!(ccw.events, vec![NormalizedInputEvent::EncoderTick { control_id: "d1".into(), delta: -1 }]);
    assert_eq!(drv.active_dial_direction(), Some("ccw"));
    assert_eq!(drv.dial_rotation_degrees(), Some(18.0));
    let ccw_ff = drv.decode_report(0x02, &[0x02, 0xF0, 0, 0, 0, 0, 0, 0xFF, 0, 0]);
    assert_eq!(ccw_ff.events, vec![NormalizedInputEvent::EncoderTick { control_id: "d1".into(), delta: -1 }]);
    assert_eq!(drv.dial_rotation_degrees(), Some(0.0));

    // Real ACK05 vendor 0xF2 format: [0x02, 0xF2, 0x01, percent, charging, ...]
    let bat_real = drv.decode_report(0x02, &[0x02, 0xF2, 0x01, 78, 1, 0, 0, 0, 0, 0]);
    assert_eq!(bat_real.battery_percent, Some(78));
    assert_eq!(bat_real.is_charging, Some(true));

    let bat_low = drv.decode_report(0x02, &[0x02, 0xF2, 0x01, 1, 0, 0, 0, 0, 0, 0]);
    assert_eq!(bat_low.battery_percent, Some(1));
    assert_eq!(bat_low.is_charging, Some(false));

    let bat = drv.decode_report(0x02, &[0x02, 0xF2, 85, 1, 0]);
    assert_eq!(bat.battery_percent, Some(85));
    assert_eq!(bat.is_charging, Some(true));

    // Verify authentic ACK05 blueprint tactile dot & asymmetric keypad spans
    let ack_bp = ack05_blueprint();
    assert!(ack_bp.controls.iter().find(|c| c.id == "k5").is_some_and(|c| c.has_tactile_dot));
    assert!(!ack_bp.controls.iter().find(|c| c.id == "k1").is_some_and(|c| c.has_tactile_dot));
    let k7 = ack_bp.controls.iter().find(|c| c.id == "k7").and_then(|c| c.geometry.as_ref()).unwrap();
    let k9 = ack_bp.controls.iter().find(|c| c.id == "k9").and_then(|c| c.geometry.as_ref()).unwrap();
    assert!(k7.height > 0.40, "Expected K7 tall 1x2 right key");
    assert!(k9.width > 0.20, "Expected K9 wide 2x1 bottom key");

    // Firmware raw-mode init ack [0x02, 0xB0, 0x01, ...] must NOT trigger a phantom K1 press
    let ack = drv.decode_report(0x02, &[0x02, 0xB0, 0x01, 0, 0, 0, 0, 0, 0, 0]);
    assert!(ack.events.is_empty());

    let bp = ack05_blueprint();
    let mut session = LearningSession::from_blueprint(&bp);
    session.record_baseline(0x02, &[0x02, 0xF0, 0, 0, 0, 0, 0, 0, 0, 0]);
    for idx in 0..11 {
        session.advance_next();
        let b2 = if idx < 8 { 1u8 << idx } else { 0 };
        let b3 = if idx >= 8 { 1u8 << (idx - 8) } else { 0 };
        session.ingest_frame(0x02, &[0x02, 0xF0, b2, b3, 0, 0, 0, 0, 0, 0]);
        session.ingest_frame(0x02, &[0x02, 0xF0, 0, 0, 0, 0, 0, 0, 0, 0]);
    }
    session.advance_next();
    session.ingest_frame(0x02, &[0x02, 0xF0, 0, 0, 0, 0, 0, 0x01, 0, 0]);
    assert_eq!(session.advance_next(), &LearningPhase::Completed);
    let audit = session.audit_coverage_with_options(&bp, true);
    assert!(!audit.has_gaps());
    assert_eq!(audit.verified_control_ids.len(), 12);
}

#[test]
fn streamdeck_driver_resets_wakes_renders_real_baseline_jpeg_and_decodes_both_formats() {
    let mut mk2 = StreamDeckDriver::for_pid(STREAMDECK_MK2_PID).expect("mk2");
    assert_eq!(mk2.blueprint().vendor_id, ELGATO_VENDOR_ID);
    assert_eq!(mk2.blueprint().controls.len(), 15);

    // 1. init_commands emits Reset/Wake [0x03, 0x02] THEN Brightness [0x03, 0x08]
    let init_cmds = mk2.init_commands("sd-1", TransportKind::UsbHid);
    assert_eq!(init_cmds.len(), 2);
    assert!(matches!(
        &init_cmds[0],
        HardwareTransportCommand::SendHidFeatureReport { report_id: 0x03, payload, .. }
        if payload.len() == 32 && payload[0] == 0x03 && payload[1] == 0x02
    ));
    assert!(matches!(
        &init_cmds[1],
        HardwareTransportCommand::SendHidFeatureReport { report_id: 0x03, payload, .. }
        if payload.len() == 32 && payload[0] == 0x03 && payload[1] == 0x08
    ));

    // 2. Real Baseline YCbCr JPEG contains DQT (FF DB), SOF0 (FF C0), DHT (FF C4), SOS (FF DA), EOI (FF D9)
    let jpeg = StreamDeckDriver::render_key_jpeg("Build", [0x0D, 0xFD, 0xCA]);
    assert!(jpeg.starts_with(&[0xFF, 0xD8]), "Expected JPEG SOI");
    assert!(jpeg.ends_with(&[0xFF, 0xD9]), "Expected JPEG EOI");
    assert!(has_jpeg_marker(&jpeg, 0xDB), "Expected JPEG DQT quantization table");
    assert!(has_jpeg_marker(&jpeg, 0xC0), "Expected JPEG SOF0 baseline frame");
    assert!(has_jpeg_marker(&jpeg, 0xC4), "Expected JPEG DHT Huffman table");
    assert!(has_jpeg_marker(&jpeg, 0xDA), "Expected JPEG SOS scan data");
    assert!(jpeg.len() > 250, "Expected non-trivial encoded JPEG bytes, got {}", jpeg.len());

    // 3. Full raw HID report (macOS IOHIDDevice format: byte 0 = report_id 0x01)
    let mut report = vec![0u8; 20];
    report[0] = 0x01;
    report[2] = 0x0F;
    report[4] = 0x01;
    report[18] = 0x01;
    let pressed = mk2.decode_report(0x01, &report);
    assert_eq!(
        pressed.events,
        vec![
            NormalizedInputEvent::ButtonDown { control_id: "k1".into() },
            NormalizedInputEvent::ButtonDown { control_id: "k15".into() },
        ]
    );

    // Release + test OS report-id-stripped format ([0x00, 0x0F, 0x00, key0..])
    let mut release = vec![0u8; 20];
    release[0] = 0x01;
    release[2] = 0x0F;
    let _ = mk2.decode_report(0x01, &release);

    let mut stripped = vec![0u8; 19];
    stripped[1] = 0x0F; // key count
    stripped[4] = 0x01; // Key 2 when report_id byte 0 is stripped
    let stripped_press = mk2.decode_report(0x01, &stripped);
    assert_eq!(stripped_press.events, vec![NormalizedInputEvent::ButtonDown { control_id: "k2".into() }]);

    // 4. Brightness & layer packet rendering
    let bright_cmds = mk2.set_brightness_commands("sd-1", 65);
    assert!(matches!(
        &bright_cmds[0],
        HardwareTransportCommand::SendHidFeatureReport { report_id: 0x03, payload, .. }
        if payload[1] == 0x08 && payload[2] == 65
    ));

    let root_bindings = vec![ControlBinding {
        control_id: "k1".into(),
        custom_label: Some("Build".into()),
        custom_icon: None,
        primary_action: ActionKind::Shortcut { key: "b".into(), modifiers: vec!["command".into()] },
        hold_action: None,
    double_tap_action: None,
    }];
    let render_cmds = mk2.render_bindings_commands("sd-1", &root_bindings, &streamdeck_mk2_blueprint());
    assert!(render_cmds.len() >= 15);
    assert!(matches!(
        &render_cmds[0],
        HardwareTransportCommand::SendHidOutputReport { report_id: 0x02, payload, .. }
        if payload.len() == 1024 && payload[1] == 0x07 && payload[2] == 0
    ));

    // Folder & Back keys render cleanly into JPEG tiles too
    let folder_bindings = vec![
        ControlBinding {
            control_id: "k1".into(),
            custom_label: Some("Back".into()),
            custom_icon: None,
            primary_action: ActionKind::FolderBack,
            hold_action: None,
        double_tap_action: None,
        },
        ControlBinding {
            control_id: "k2".into(),
            custom_label: Some("Audio".into()),
            custom_icon: None,
            primary_action: ActionKind::OpenFolder { folder_id: "f1".into(), name: "Audio".into() },
            hold_action: None,
        double_tap_action: None,
        },
    ];
    let folder_cmds = mk2.render_bindings_commands("sd-1", &folder_bindings, &streamdeck_mk2_blueprint());
    assert!(folder_cmds.len() >= 15);

    // Sibling models
    assert_eq!(StreamDeckDriver::for_pid(STREAMDECK_MINI_PID).unwrap().blueprint().controls.len(), 6);
    assert_eq!(StreamDeckDriver::for_pid(STREAMDECK_XL_PID).unwrap().blueprint().controls.len(), 32);

    // 5. Live Dock Widget preview tiles encode baseline JPEGs (host RGB buffer + sparkline fallback)
    use archipelago_macropad::devices::streamdeck_render::{decode_base64, encode_rgb_tile_jpeg};
    use archipelago_macropad::model::DockWidgetKeyTileSnapshot;
    use std::collections::HashMap;

    let raw_rgb = vec![0x42u8; 72 * 72 * 3];
    let rgb_jpeg = encode_rgb_tile_jpeg(72, &raw_rgb).expect("rgb jpeg");
    assert!(rgb_jpeg.starts_with(&[0xFF, 0xD8]) && rgb_jpeg.ends_with(&[0xFF, 0xD9]));
    assert!(has_jpeg_marker(&rgb_jpeg, 0xC0));
    assert!(decode_base64("AQID").is_some_and(|b| b == [1, 2, 3]));

    let mut previews = HashMap::new();
    previews.insert(
        ("archipelago.perfMonitor".into(), Some("ram".into())),
        DockWidgetKeyTileSnapshot {
            widget_id: "archipelago.perfMonitor".into(),
            tab_id: Some("ram".into()),
            title: "RAM".into(),
            value_text: "14.2G".into(),
            subtitle: Some("62%".into()),
            metric_fraction: Some(0.62),
            sparkline: Some(vec![0.2, 0.4, 0.62]),
            accent_hex: Some("#A855F7".into()),
            symbol_name: Some("memorychip".into()),
            is_expanded: true,
            is_active_tab: true,
            preview_size_px: Some(72),
            preview_rgb_b64: None,
        },
    );
    let dock_bindings = vec![ControlBinding {
        control_id: "k3".into(),
        custom_label: Some("RAM".into()),
        custom_icon: None,
        primary_action: ActionKind::DockWidget {
            widget_id: "archipelago.perfMonitor".into(),
            tab_id: Some("ram".into()),
        },
        hold_action: None,
    double_tap_action: None,
    }];
    let slots = mk2.render_lcd_jpegs(&dock_bindings, &streamdeck_mk2_blueprint(), &previews);
    assert_eq!(slots.len(), 15);
    assert!(slots[2].1.starts_with(&[0xFF, 0xD8]) && has_jpeg_marker(&slots[2].1, 0xC0));
}
