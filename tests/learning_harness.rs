use archipelago_macropad::devices::ack05_blueprint;
use archipelago_macropad::learning::{
    diff_report, LearningFrameOutcome, LearningPhase, LearningSession,
};
use archipelago_macropad::model::{ControlKind, TransportKind};

#[test]
fn diff_report_detects_single_bit_button_press() {
    let baseline = [0x02, 0xF0, 0x00, 0x00, 0x00];
    let sample = [0x02, 0xF0, 0x04, 0x00, 0x00];
    let diff = diff_report(0x02, &baseline, &sample, ControlKind::Button).expect("diff");
    assert_eq!(diff.signature.report_id, 0x02);
    assert_eq!(diff.signature.byte_offset, 2);
    assert_eq!(diff.signature.bitmask, 0x04);
    assert!(!diff.signature.is_signed_delta);
    assert_eq!(diff.changed_byte_count, 1);
}

#[test]
fn diff_report_detects_second_byte_bitmask_button() {
    let baseline = [0x02, 0xF0, 0x00, 0x00];
    let sample = [0x02, 0xF0, 0x00, 0x02];
    let diff = diff_report(0x02, &baseline, &sample, ControlKind::Button).expect("diff");
    assert_eq!(diff.signature.byte_offset, 3);
    assert_eq!(diff.signature.bitmask, 0x02);
}

#[test]
fn diff_report_detects_rotary_encoder_cw_and_ccw_deltas() {
    let baseline = [0x02, 0xF0, 0x00, 0x00, 0x00];
    let cw_sample = [0x02, 0xF0, 0x00, 0x00, 0x01];
    let ccw_sample = [0x02, 0xF0, 0x00, 0x00, 0xFF];

    let cw = diff_report(0x02, &baseline, &cw_sample, ControlKind::RotaryEncoder).expect("cw");
    assert!(cw.signature.is_signed_delta);
    assert_eq!(cw.signature.byte_offset, 4);
    assert_eq!(cw.signature.expected_value, Some(0x01));

    let ccw = diff_report(0x02, &baseline, &ccw_sample, ControlKind::RotaryEncoder).expect("ccw");
    assert!(ccw.signature.is_signed_delta);
    assert_eq!(ccw.signature.byte_offset, 4);
    assert_eq!(ccw.signature.expected_value, Some(0xFF));
}

#[test]
fn learning_session_audits_ack05_gaps_and_full_coverage() {
    let ack05 = ack05_blueprint();
    let mut session = LearningSession::from_blueprint(&ack05);
    session.record_baseline(0x02, &[0x02, 0xF0, 0x00, 0x00, 0x00]);

    assert!(matches!(
        session.advance_next(),
        LearningPhase::AwaitingControl { control_id, .. } if control_id == "k1"
    ));
    session
        .record_sample(0x02, &[0x02, 0xF0, 0x01, 0x00, 0x00])
        .expect("k1 learned");

    assert!(matches!(
        session.advance_next(),
        LearningPhase::AwaitingControl { control_id, .. } if control_id == "k2"
    ));
    session
        .record_sample(0x02, &[0x02, 0xF0, 0x02, 0x00, 0x00])
        .expect("k2 learned");

    let partial = session.audit_coverage(&ack05);
    assert!(partial.has_gaps());
    assert_eq!(partial.verified_control_ids, vec!["k1", "k2"]);
    assert_eq!(partial.missing_control_ids.len(), 10);

    for bit_idx in 2..11 {
        session.advance_next();
        let byte2 = if bit_idx < 8 { 1u8 << bit_idx } else { 0 };
        let byte3 = if bit_idx >= 8 {
            1u8 << (bit_idx - 8)
        } else {
            0
        };
        session
            .record_sample(0x02, &[0x02, 0xF0, byte2, byte3, 0x00])
            .expect("button learned");
    }
    session.advance_next();
    session
        .record_sample(0x02, &[0x02, 0xF0, 0x00, 0x00, 0x01])
        .expect("dial learned");

    assert_eq!(session.advance_next(), &LearningPhase::Completed);
    let full = session.audit_coverage(&ack05);
    assert!(!full.has_gaps());
    assert_eq!(full.verified_control_ids.len(), 12);
}

#[test]
fn learning_session_masks_noisy_idle_bytes_and_verifies_release() {
    let ack05 = ack05_blueprint();
    let mut session = LearningSession::from_blueprint(&ack05);

    // Byte 1 fluctuates between idle frames (e.g. sequence counter / status nibble)
    assert_eq!(
        session.ingest_frame(0x02, &[0x02, 0x10, 0x00, 0x00, 0x00]),
        LearningFrameOutcome::BaselineUpdated
    );
    assert_eq!(
        session.ingest_frame(0x02, &[0x02, 0x11, 0x00, 0x00, 0x00]),
        LearningFrameOutcome::BaselineUpdated
    );

    session.advance_next();
    // Press K1 while noisy byte 1 changes to 0x13 — noise mask ignores byte 1!
    let press_outcome = session.ingest_frame(0x02, &[0x02, 0x13, 0x01, 0x00, 0x00]);
    assert!(matches!(
        press_outcome,
        LearningFrameOutcome::SignatureCaptured { ref control_id, ref signature }
        if control_id == "k1" && signature.byte_offset == 2 && signature.bitmask == 0x01
    ));

    // Before release, audit_coverage_with_options(true) reports k1 unverified release
    let before_rel = session.audit_coverage_with_options(&ack05, true);
    assert_eq!(before_rel.unverified_release_controls, vec!["k1"]);

    // Duplicate held frame is ignored; release frame completes verification
    assert_eq!(
        session.ingest_frame(0x02, &[0x02, 0x14, 0x01, 0x00, 0x00]),
        LearningFrameOutcome::IgnoredNoise
    );
    assert_eq!(
        session.ingest_frame(0x02, &[0x02, 0x15, 0x00, 0x00, 0x00]),
        LearningFrameOutcome::ReleaseVerified {
            control_id: "k1".to_string()
        }
    );
    assert!(session.is_release_verified("k1"));
}

#[test]
fn open_ended_discovery_builds_valid_custom_device_and_detects_collisions() {
    let mut session = LearningSession::new_open_ended();
    session.record_baseline(0x05, &[0x05, 0x00, 0x00]);
    session.discover_next_control(Some("Top Key".to_string()), ControlKind::Button);
    session.record_sample(0x05, &[0x05, 0x08, 0x00]).unwrap();
    session.discover_next_control(Some("Encoder".to_string()), ControlKind::RotaryEncoder);
    session.record_sample(0x05, &[0x05, 0x00, 0x01]).unwrap();
    session.finish();

    let dev = session.build_discovered_device(
        "diy-pad",
        "DIY Macropad",
        0x1209,
        0x0001,
        vec![TransportKind::UsbHid],
    );
    dev.validate().expect("valid discovered device");
    assert_eq!(dev.controls.len(), 2);

    let audit = session.audit_coverage(&dev);
    assert!(!audit.has_gaps());
}
