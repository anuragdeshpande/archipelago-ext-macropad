use archipelago_macropad::devices::{
    ack05_blueprint, streamdeck_mk2_blueprint, Ack05Driver, DeviceDriver, StreamDeckDriver,
    ELGATO_VENDOR_ID, STREAMDECK_MK2_PID, STREAMDECK_MINI_PID, STREAMDECK_XL_PID,
};
use archipelago_macropad::learning::{LearningPhase, LearningSession};
use archipelago_macropad::model::{
    ActionKind, ControlBinding, LayerDefinition, NormalizedInputEvent, TransportKind,
};
use archipelago_macropad::transport::HardwareTransportCommand;

#[test]
fn ack05_driver_emits_init_decodes_all_12_controls_and_passes_learn_mode_zero_gaps() {
    let mut drv = Ack05Driver::new();
    let usb_cmds = drv.init_commands("dev-usb", TransportKind::UsbWirelessDongle);
    assert_eq!(usb_cmds.len(), 1);
    assert!(matches!(
        &usb_cmds[0],
        HardwareTransportCommand::SendHidOutputReport { report_id: 0x02, payload, .. }
        if payload[1] == 0xB4 && payload[2] == 0x01
    ));

    let ble_cmds = drv.init_commands("dev-ble", TransportKind::BluetoothLe);
    assert!(matches!(
        &ble_cmds[0],
        HardwareTransportCommand::WriteBleCharacteristic { .. }
    ));

    // Verify all 11 buttons (k1..k11) + rotary dial (CW/CCW)
    for idx in 0..11 {
        let b2 = if idx < 8 { 1u8 << idx } else { 0 };
        let b3 = if idx >= 8 { 1u8 << (idx - 8) } else { 0 };
        let down = drv.decode_report(0x02, &[0x02, 0xF0, b2, b3, 0x00]);
        assert_eq!(
            down.events,
            vec![NormalizedInputEvent::ButtonDown {
                control_id: format!("k{}", idx + 1)
            }]
        );
        let up = drv.decode_report(0x02, &[0x02, 0xF0, 0x00, 0x00, 0x00]);
        assert_eq!(
            up.events,
            vec![NormalizedInputEvent::ButtonUp {
                control_id: format!("k{}", idx + 1)
            }]
        );
    }

    let cw = drv.decode_report(0x02, &[0x02, 0xF0, 0x00, 0x00, 0x01]);
    assert_eq!(
        cw.events,
        vec![NormalizedInputEvent::EncoderTick {
            control_id: "d1".to_string(),
            delta: 1
        }]
    );
    let ccw = drv.decode_report(0x02, &[0x02, 0xF0, 0x00, 0x00, 0xFF]);
    assert_eq!(
        ccw.events,
        vec![NormalizedInputEvent::EncoderTick {
            control_id: "d1".to_string(),
            delta: -1
        }]
    );

    // Verify battery packet
    let bat = drv.decode_report(0x02, &[0x02, 0xF2, 85, 1, 0]);
    assert_eq!(bat.battery_percent, Some(85));
    assert_eq!(bat.is_charging, Some(true));

    // Verify Learn Mode zero-gap audit with release verification
    let bp = ack05_blueprint();
    let mut session = LearningSession::from_blueprint(&bp);
    session.record_baseline(0x02, &[0x02, 0xF0, 0x00, 0x00, 0x00]);
    for idx in 0..11 {
        session.advance_next();
        let b2 = if idx < 8 { 1u8 << idx } else { 0 };
        let b3 = if idx >= 8 { 1u8 << (idx - 8) } else { 0 };
        session.ingest_frame(0x02, &[0x02, 0xF0, b2, b3, 0x00]);
        session.ingest_frame(0x02, &[0x02, 0xF0, 0x00, 0x00, 0x00]);
    }
    session.advance_next();
    session.ingest_frame(0x02, &[0x02, 0xF0, 0x00, 0x00, 0x01]);
    assert_eq!(session.advance_next(), &LearningPhase::Completed);
    let audit = session.audit_coverage_with_options(&bp, true);
    assert!(!audit.has_gaps());
    assert_eq!(audit.verified_control_ids.len(), 12);
}

#[test]
fn streamdeck_driver_decodes_matrix_sets_brightness_and_renders_lcd_chunks() {
    let mut mk2 = StreamDeckDriver::for_pid(STREAMDECK_MK2_PID).expect("mk2");
    assert_eq!(mk2.blueprint().vendor_id, ELGATO_VENDOR_ID);
    assert_eq!(mk2.blueprint().controls.len(), 15);

    // Key 1 (offset 4) & Key 15 (offset 18)
    let mut report = vec![0u8; 20];
    report[0] = 0x01;
    report[4] = 0x01;
    report[18] = 0x01;
    let pressed = mk2.decode_report(0x01, &report);
    assert_eq!(
        pressed.events,
        vec![
            NormalizedInputEvent::ButtonDown {
                control_id: "k1".to_string()
            },
            NormalizedInputEvent::ButtonDown {
                control_id: "k15".to_string()
            },
        ]
    );

    let bright_cmds = mk2.set_brightness_commands("sd-1", 65);
    assert!(matches!(
        &bright_cmds[0],
        HardwareTransportCommand::SendHidFeatureReport { report_id: 0x03, payload, .. }
        if payload[1] == 0x08 && payload[2] == 65
    ));

    let layer = LayerDefinition {
        id: "g1".to_string(),
        name: "G1".to_string(),
        enabled: true,
        bindings: vec![ControlBinding {
            control_id: "k1".to_string(),
            custom_label: Some("Build".to_string()),
            primary_action: ActionKind::Shortcut {
                key: "b".to_string(),
                modifiers: vec!["command".to_string()],
            },
            hold_action: None,
        }],
    };
    let render_cmds = mk2.render_layer_commands("sd-1", &layer, &streamdeck_mk2_blueprint());
    assert_eq!(render_cmds.len(), 15);
    assert!(matches!(
        &render_cmds[0],
        HardwareTransportCommand::SendHidOutputReport { report_id: 0x02, payload, .. }
        if payload.len() == 1024 && payload[1] == 0x07 && payload[2] == 0 && payload[3] == 1
    ));

    // Verify sibling models (Mini 6-key, XL 32-key)
    assert_eq!(
        StreamDeckDriver::for_pid(STREAMDECK_MINI_PID)
            .unwrap()
            .blueprint()
            .controls
            .len(),
        6
    );
    assert_eq!(
        StreamDeckDriver::for_pid(STREAMDECK_XL_PID)
            .unwrap()
            .blueprint()
            .controls
            .len(),
        32
    );
}
