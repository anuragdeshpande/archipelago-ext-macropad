use archipelago_macropad::devices::{ack05_blueprint, streamdeck_mk2_blueprint};
use archipelago_macropad::model::{
    ControlDefinition, ControlGeometry, ControlKind, ControlShape, DeviceDefinition,
    NormalizedInputEvent, PacketNormalizer, RawPacket, RawSignalSignature, TransportKind,
};

#[test]
fn device_definitions_round_trip_json_and_validate() {
    for dev in [ack05_blueprint(), streamdeck_mk2_blueprint()] {
        dev.validate().expect("valid blueprint");
        let json = serde_json::to_string_pretty(&dev).expect("serialize");
        let decoded: DeviceDefinition = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded.id, dev.id);
        assert_eq!(decoded.name, dev.name);
        assert_eq!(decoded.vendor_id, dev.vendor_id);
        assert_eq!(decoded.product_id, dev.product_id);
        assert_eq!(decoded.supported_transports, dev.supported_transports);
        assert_eq!(decoded.supports_orientations, dev.supports_orientations);
        assert_eq!(decoded.controls.len(), dev.controls.len());
        for (a, b) in decoded.controls.iter().zip(dev.controls.iter()) {
            assert_eq!(a.id, b.id);
            assert_eq!(a.label, b.label);
            assert_eq!(a.kind, b.kind);
            assert_eq!(a.has_display_lcd, b.has_display_lcd);
            assert_eq!(a.signature, b.signature);
            match (&a.geometry, &b.geometry) {
                (Some(ga), Some(gb)) => {
                    assert_eq!(ga.shape, gb.shape);
                    assert!((ga.x - gb.x).abs() < 1e-9);
                    assert!((ga.y - gb.y).abs() < 1e-9);
                    assert!((ga.width - gb.width).abs() < 1e-9);
                    assert!((ga.height - gb.height).abs() < 1e-9);
                }
                (None, None) => {}
                _ => panic!("geometry presence mismatch on {}", a.id),
            }
        }
        let reencoded = serde_json::to_string(&decoded).expect("reencode");
        let redecoded: DeviceDefinition = serde_json::from_str(&reencoded).expect("redecode");
        assert_eq!(redecoded, decoded);
    }
}

#[test]
fn geometry_rotates_across_all_four_orientations() {
    let g = ControlGeometry {
        x: 0.1,
        y: 0.2,
        width: 0.3,
        height: 0.4,
        shape: ControlShape::RoundedRect,
    };

    let r0 = g.rotated(0);
    assert!((r0.x - 0.1).abs() < 1e-9);
    assert!((r0.y - 0.2).abs() < 1e-9);

    let r90 = g.rotated(90);
    assert!((r90.x - 0.4).abs() < 1e-9); // 1.0 - (0.2 + 0.4)
    assert!((r90.y - 0.1).abs() < 1e-9);
    assert!((r90.width - 0.4).abs() < 1e-9);
    assert!((r90.height - 0.3).abs() < 1e-9);

    let r180 = g.rotated(180);
    assert!((r180.x - 0.6).abs() < 1e-9);
    assert!((r180.y - 0.4).abs() < 1e-9);

    let r270 = g.rotated(270);
    assert!((r270.x - 0.2).abs() < 1e-9);
    assert!((r270.y - 0.6).abs() < 1e-9);
}

#[test]
fn validation_rejects_duplicate_ids_and_out_of_bounds_geometry() {
    let mut dev = ack05_blueprint();
    dev.controls[1].id = dev.controls[0].id.clone();
    assert!(dev.validate().is_err());

    let mut dev2 = ack05_blueprint();
    dev2.controls[0].geometry.as_mut().unwrap().x = 1.5;
    assert!(dev2.validate().is_err());
}

#[test]
fn normalizer_handles_chords_value_buttons_encoders_and_touch() {
    let custom = DeviceDefinition {
        id: "custom-deck".to_string(),
        name: "Custom Deck".to_string(),
        vendor_id: 0x1234,
        product_id: 0x5678,
        supported_transports: vec![TransportKind::UsbHid],
        supports_orientations: false,
        physical_width_mm: None,
        physical_height_mm: None,
        controls: vec![
            ControlDefinition {
                id: "b1".to_string(),
                label: "B1".to_string(),
                kind: ControlKind::Button,
                has_display_lcd: false,
                has_tactile_dot: false,
                geometry: None,
                signature: Some(RawSignalSignature {
                    report_id: 0x01,
                    byte_offset: 1,
                    bitmask: 0x01,
                    expected_value: None,
                    is_signed_delta: false,
                }),
            },
            ControlDefinition {
                id: "b2".to_string(),
                label: "B2".to_string(),
                kind: ControlKind::Button,
                has_display_lcd: false,
                has_tactile_dot: false,
                geometry: None,
                signature: Some(RawSignalSignature {
                    report_id: 0x01,
                    byte_offset: 1,
                    bitmask: 0x02,
                    expected_value: None,
                    is_signed_delta: false,
                }),
            },
            ControlDefinition {
                id: "v1".to_string(),
                label: "Value Key".to_string(),
                kind: ControlKind::Button,
                has_display_lcd: false,
                has_tactile_dot: false,
                geometry: None,
                signature: Some(RawSignalSignature {
                    report_id: 0x01,
                    byte_offset: 2,
                    bitmask: 0,
                    expected_value: Some(0x2A),
                    is_signed_delta: false,
                }),
            },
            ControlDefinition {
                id: "dial".to_string(),
                label: "Dial".to_string(),
                kind: ControlKind::RotaryEncoder,
                has_display_lcd: false,
                has_tactile_dot: false,
                geometry: None,
                signature: Some(RawSignalSignature {
                    report_id: 0x01,
                    byte_offset: 3,
                    bitmask: 0,
                    expected_value: Some(0x01),
                    is_signed_delta: true,
                }),
            },
            ControlDefinition {
                id: "strip".to_string(),
                label: "Touch Strip".to_string(),
                kind: ControlKind::TouchSurface,
                has_display_lcd: false,
                has_tactile_dot: false,
                geometry: None,
                signature: Some(RawSignalSignature {
                    report_id: 0x01,
                    byte_offset: 4,
                    bitmask: 0,
                    expected_value: Some(0x01),
                    is_signed_delta: true,
                }),
            },
        ],
    };

    let mut norm = PacketNormalizer::new(custom);
    let chord_and_deltas = norm.normalize(&RawPacket {
        report_id: 0x01,
        payload: vec![0x01, 0x03, 0x2A, 0xFE, 0x02],
    });

    assert_eq!(
        chord_and_deltas,
        vec![
            NormalizedInputEvent::ButtonDown {
                control_id: "b1".to_string()
            },
            NormalizedInputEvent::ButtonDown {
                control_id: "b2".to_string()
            },
            NormalizedInputEvent::ButtonDown {
                control_id: "v1".to_string()
            },
            NormalizedInputEvent::EncoderTick {
                control_id: "dial".to_string(),
                delta: -2
            },
            NormalizedInputEvent::TouchSlide {
                control_id: "strip".to_string(),
                delta: 2
            },
        ]
    );
    assert_eq!(norm.active_control_ids(), vec!["b1", "b2", "v1"]);

    let released = norm.normalize(&RawPacket {
        report_id: 0x01,
        payload: vec![0x01, 0x02, 0x00, 0x00, 0x00],
    });
    assert_eq!(
        released,
        vec![
            NormalizedInputEvent::ButtonUp {
                control_id: "b1".to_string()
            },
            NormalizedInputEvent::ButtonUp {
                control_id: "v1".to_string()
            },
        ]
    );
    assert_eq!(norm.active_control_ids(), vec!["b2"]);
}
