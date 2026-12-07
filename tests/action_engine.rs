use archipelago_macropad::engine::{ActionEngine, EngineOutcome};
use archipelago_macropad::model::{
    preset_profile, ActionKind, MacroPadConfig, MediaCommand, NormalizedInputEvent,
};
use archipelago_macropad::storage::ConfigStore;

#[test]
fn tap_vs_hold_threshold_and_zero_latency_dispatch() {
    let mut cfg = MacroPadConfig::default();
    cfg.hold_threshold_ms = 350;
    let mut engine = ActionEngine::new();

    // K1 has no hold_action -> fires immediately on ButtonDown
    let k1_down = engine.handle_event(
        &NormalizedInputEvent::ButtonDown {
            control_id: "k1".to_string(),
        },
        1000,
        &mut cfg,
    );
    assert_eq!(
        k1_down,
        vec![EngineOutcome::DispatchAction(ActionKind::Shortcut {
            key: "z".to_string(),
            modifiers: vec!["command".to_string()],
        })]
    );

    // K6 has primary=PlayPause, hold=Mute -> waits on ButtonDown
    let k6_down = engine.handle_event(
        &NormalizedInputEvent::ButtonDown {
            control_id: "k6".to_string(),
        },
        2000,
        &mut cfg,
    );
    assert!(k6_down.is_empty());

    // Released early (120ms < 350ms) -> fires PlayPause
    let k6_tap = engine.handle_event(
        &NormalizedInputEvent::ButtonUp {
            control_id: "k6".to_string(),
        },
        2120,
        &mut cfg,
    );
    assert_eq!(
        k6_tap,
        vec![EngineOutcome::DispatchAction(ActionKind::MediaControl {
            command: MediaCommand::PlayPause
        })]
    );

    // Held past threshold (2500 + 400 >= 350) -> poll_holds fires Mute once; subsequent ButtonUp is a no-op
    engine.handle_event(
        &NormalizedInputEvent::ButtonDown {
            control_id: "k6".to_string(),
        },
        3000,
        &mut cfg,
    );
    let polled = engine.poll_holds(3400, &mut cfg);
    assert_eq!(
        polled,
        vec![EngineOutcome::DispatchAction(ActionKind::MediaControl {
            command: MediaCommand::Mute
        })]
    );
    let late_up = engine.handle_event(
        &NormalizedInputEvent::ButtonUp {
            control_id: "k6".to_string(),
        },
        3450,
        &mut cfg,
    );
    assert!(late_up.is_empty());
}

#[test]
fn layer_dial_cycling_and_per_app_profile_switching() {
    let mut cfg = MacroPadConfig::default();
    cfg.profiles.push(preset_profile("xcode").unwrap());
    let mut engine = ActionEngine::new();

    // K10 switches layer G1 -> G2
    let switched_layer = engine.handle_event(
        &NormalizedInputEvent::ButtonDown {
            control_id: "k10".to_string(),
        },
        100,
        &mut cfg,
    );
    assert!(matches!(
        &switched_layer[0],
        EngineOutcome::LayerSwitched { layer_id, .. } if layer_id == "g2"
    ));

    // K11 cycles dial mode W1 -> W2
    let switched_dial = engine.handle_event(
        &NormalizedInputEvent::ButtonDown {
            control_id: "k11".to_string(),
        },
        150,
        &mut cfg,
    );
    assert!(matches!(
        &switched_dial[0],
        EngineOutcome::DialModeSwitched { mode_id, .. } if mode_id == "w2"
    ));

    // Frontmost app switch to Xcode activates xcode profile
    assert!(engine.set_frontmost_app(Some("com.apple.dt.Xcode"), &mut cfg));
    assert_eq!(cfg.active_profile_id, "xcode");
    let build = engine.handle_event(
        &NormalizedInputEvent::ButtonDown {
            control_id: "k1".to_string(),
        },
        200,
        &mut cfg,
    );
    assert_eq!(
        build,
        vec![EngineOutcome::DispatchAction(ActionKind::Shortcut {
            key: "b".to_string(),
            modifiers: vec!["command".to_string()],
        })]
    );

    // Unknown app falls back to global
    assert!(engine.set_frontmost_app(Some("com.example.Unknown"), &mut cfg));
    assert_eq!(cfg.active_profile_id, "global");
}

#[test]
fn atomic_storage_export_import_and_migration() {
    let dir = std::env::temp_dir().join(format!("macropad-storage-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let store = ConfigStore::with_dir(&dir);

    let mut cfg = MacroPadConfig::default();
    cfg.orientation_degrees = 180;
    cfg.hold_threshold_ms = 450;
    store.save_config(&cfg).expect("save config");

    let loaded = store.load_config().expect("load config");
    assert_eq!(loaded.orientation_degrees, 180);
    assert_eq!(loaded.hold_threshold_ms, 450);

    let exported = store.export_config_json(&loaded).expect("export");
    let imported = store.import_config_json(&exported).expect("import");
    assert_eq!(imported, loaded);

    let reset = store.reset_to_defaults().expect("reset");
    assert_eq!(reset.orientation_degrees, 0);
    let _ = std::fs::remove_dir_all(&dir);
}
