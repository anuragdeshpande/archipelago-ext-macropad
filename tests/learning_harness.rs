use archipelago_macropad::devices::ack05_blueprint;
use archipelago_macropad::learning::{diff_report, LearningPhase, LearningSession};
use archipelago_macropad::model::ControlKind;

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

    // Learn only first two controls -> expect 10 missing gaps.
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

    // Learn remaining 10 controls -> expect zero gaps.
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
    // Dial rotation (d1)
    session.advance_next();
    session
        .record_sample(0x02, &[0x02, 0xF0, 0x00, 0x00, 0x01])
        .expect("dial learned");

    assert_eq!(session.advance_next(), &LearningPhase::Completed);
    let full = session.audit_coverage(&ack05);
    assert!(!full.has_gaps());
    assert_eq!(full.verified_control_ids.len(), 12);
}
