use archipelago_macropad::brains::{
    interpolate_template, BunDeckEngineConfig, BunDeckEngineManager, LiveTileState, NativeFlowNode,
    NativeFlowRunner, VariableOperation, VariableStore, MAX_FLOW_REPEAT, MAX_FLOW_STEPS,
};
use archipelago_macropad::devices::{
    ack05_blueprint, streamdeck_mk2_blueprint, DeviceDriver, StreamDeckDriver,
};
use archipelago_macropad::engine::{ActionEngine, EngineOutcome};
use archipelago_macropad::extension::MacroPadState;
use archipelago_macropad::model::{
    ActionKind, ControlBinding, DeviceConfig, NormalizedInputEvent,
};
use archipelago_macropad::storage::ConfigStore;
use serde_json::json;
use std::collections::HashMap;
use std::time::Instant;

#[test]
fn native_flow_variables_interpolation_and_safety_bounds() {
    let mut store = VariableStore::default();
    assert_eq!(
        store.apply("scene", VariableOperation::Set, Some(json!("Intro"))),
        Some(json!("Intro"))
    );
    assert_eq!(
        store.apply("count", VariableOperation::Increment, Some(json!(3))),
        Some(json!(3))
    );
    assert_eq!(
        interpolate_template("Scene={{scene}} #{{count}} {{unknown}}", &store),
        "Scene=Intro #3 {{unknown}}"
    );

    let nodes = vec![
        NativeFlowNode::ToggleVar { name: "live".into() },
        NativeFlowNode::IfVarEquals {
            name: "live".into(),
            expected: json!(true),
            then_steps: vec![NativeFlowNode::Action {
                action: Box::new(ActionKind::PluginAction {
                    provider: "bundeck".into(),
                    action_type: "http.http".into(),
                    parameters: json!({ "url": "http://127.0.0.1/{{scene}}" }),
                }),
            }],
            else_steps: vec![],
        },
        NativeFlowNode::Repeat {
            count: (MAX_FLOW_REPEAT as u32) + 50,
            steps: vec![NativeFlowNode::DelayMs { ms: 1 }],
        },
    ];

    let out = NativeFlowRunner::execute(&nodes, &mut store, 1000);
    assert!(out.truncated, "exceeding MAX_FLOW_STEPS/MAX_FLOW_REPEAT must truncate cleanly");
    assert!(out.steps_executed <= MAX_FLOW_STEPS);
    assert_eq!(out.dispatches.len(), 1);
    assert_eq!(
        out.dispatches[0],
        ActionKind::PluginAction {
            provider: "bundeck".into(),
            action_type: "http.http".into(),
            parameters: json!({ "url": "http://127.0.0.1/Intro" }),
        }
    );
    assert_eq!(out.tile_updates[0].badge.as_deref(), Some("ON"));

    // Performance budget: 100 native flow evaluations must finish in < 50ms
    let fast_nodes = vec![
        NativeFlowNode::ToggleVar { name: "fast".into() },
        NativeFlowNode::IfVarEquals {
            name: "fast".into(),
            expected: json!(true),
            then_steps: vec![NativeFlowNode::DelayMs { ms: 5 }],
            else_steps: vec![NativeFlowNode::SetVar { name: "n".into(), value: json!(1) }],
        },
    ];
    let t0 = Instant::now();
    for i in 0..100u64 {
        let _ = NativeFlowRunner::execute(&fast_nodes, &mut store, i);
    }
    assert!(
        t0.elapsed().as_millis() < 50,
        "100 native flows took {:?} (> 50ms budget)",
        t0.elapsed()
    );
}

#[test]
fn multi_gesture_tap_hold_double_tap_and_rotary_brains_dispatch() {
    let bp = ack05_blueprint();
    let mut dev_cfg = DeviceConfig::clean_for_device(&bp);
    dev_cfg.profiles[0].bindings = vec![ControlBinding {
        control_id: "k1".into(),
        custom_label: Some("Multi".into()),
        custom_icon: None,
        primary_action: ActionKind::VariableOp {
            name: "tap".into(),
            operation: VariableOperation::Toggle,
            value: None,
        },
        hold_action: Some(ActionKind::PluginAction {
            provider: "bundeck".into(),
            action_type: "obs.stream".into(),
            parameters: json!({ "action": "toggle" }),
        }),
        double_tap_action: Some(ActionKind::PluginAction {
            provider: "bundeck".into(),
            action_type: "obs.record".into(),
            parameters: json!({ "action": "toggle" }),
        }),
    }];
    dev_cfg.profiles[0].dial_modes[0].clockwise_action = ActionKind::VariableOp {
        name: "gain".into(),
        operation: VariableOperation::Increment,
        value: Some(json!(1)),
    };

    let mut engine = ActionEngine::new();

    // Single tap waits for double-tap window then fires primary_action
    assert!(engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k1".into() }, 100, true, 350, &mut dev_cfg).is_empty());
    assert!(engine.handle_event(&NormalizedInputEvent::ButtonUp { control_id: "k1".into() }, 160, true, 350, &mut dev_cfg).is_empty());
    assert!(engine.has_pending_timers());
    let single = engine.poll_holds(500, true, 350, &mut dev_cfg);
    assert_eq!(single.len(), 1);
    assert!(matches!(&single[0], EngineOutcome::DispatchAction(ActionKind::VariableOp { name, .. }) if name == "tap"));
    assert!(!engine.has_pending_timers());

    // Double tap inside window fires double_tap_action immediately on second ButtonUp
    engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k1".into() }, 1000, true, 350, &mut dev_cfg);
    engine.handle_event(&NormalizedInputEvent::ButtonUp { control_id: "k1".into() }, 1050, true, 350, &mut dev_cfg);
    engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k1".into() }, 1120, true, 350, &mut dev_cfg);
    let dbl = engine.handle_event(&NormalizedInputEvent::ButtonUp { control_id: "k1".into() }, 1180, true, 350, &mut dev_cfg);
    assert_eq!(dbl.len(), 1);
    assert!(matches!(&dbl[0], EngineOutcome::DispatchAction(ActionKind::PluginAction { action_type, .. }) if action_type == "obs.record"));
    assert!(!engine.has_pending_timers());

    // Rotary CW ticks map directly to VariableOp
    let dial = engine.handle_event(&NormalizedInputEvent::EncoderTick { control_id: "dial".into(), delta: 2 }, 1300, true, 350, &mut dev_cfg);
    assert_eq!(dial.len(), 2);
}

#[tokio::test]
async fn bundeck_zero_spawn_idle_lazy_start_cache_and_dirty_lcd_budget() {
    let dir = std::env::temp_dir().join(format!("macropad-brains-perf-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    // 1. Zero-spawn idle invariant: default MacroPadState spawns 0 BunDeck processes
    let state = MacroPadState::new(ConfigStore::with_dir(&dir));
    assert!(!state.config.bundeck.enabled);
    assert_eq!(state.brains.spawn_count(), 0);

    // 2. Lazy-start, catalog caching (>=90% hit ratio), real plugin execution, and clean teardown
    let mut mgr = BunDeckEngineManager::new();
    let disabled_cfg = BunDeckEngineConfig::default();
    assert!(mgr.ensure_started(&dir, &disabled_cfg).await.is_err());
    assert_eq!(mgr.spawn_count(), 0);

    let enabled_cfg = BunDeckEngineConfig {
        enabled: true,
        idle_shutdown_secs: 300,
        bun_binary_override: None,
    };
    let cat1 = mgr.catalog(&dir, &enabled_cfg, false).await.expect("catalog");
    assert!(cat1.len() > 100);
    assert_eq!(mgr.spawn_count(), 1);
    for _ in 0..19 {
        let cached = mgr.catalog(&dir, &enabled_cfg, false).await.expect("cached catalog");
        assert_eq!(cached.len(), cat1.len());
    }
    let hit_ratio = mgr.cache_hits() as f64 / (mgr.cache_hits() + mgr.cache_misses()) as f64;
    assert!(hit_ratio >= 0.90, "expected >=90% cache hit ratio, got {hit_ratio}");

    let exec = mgr
        .execute_action(&dir, &enabled_cfg, "utility.random-value", &json!({ "min": 1, "max": 5 }), &json!({}))
        .await
        .expect("execute random-value");
    assert!(exec.success);

    // Idle shutdown when elapsed >= idle_secs
    assert!(mgr.maybe_idle_shutdown(u64::MAX / 2, 60).await);
    assert!(!mgr.is_running());

    // 3. Dirty-only LCD diffing across 15 Stream Deck MK.2 slots
    let drv = StreamDeckDriver::default();
    let bp = streamdeck_mk2_blueprint();
    let bindings = vec![ControlBinding {
        control_id: "k1".into(),
        custom_label: Some("OBS".into()),
        custom_icon: None,
        primary_action: ActionKind::PluginAction {
            provider: "bundeck".into(),
            action_type: "obs.stream".into(),
            parameters: json!({}),
        },
        hold_action: None,
        double_tap_action: None,
    }];
    let initial = drv.render_lcd_jpegs_with_live_state(&bindings, &bp, &HashMap::new(), &HashMap::new(), 0, &HashMap::new());
    let mut live_states = HashMap::new();
    live_states.insert(
        format!("{}:k1", bp.id),
        LiveTileState {
            badge: Some("LIVE".into()),
            accent_hex: Some("#22C55E".into()),
            ..Default::default()
        },
    );
    let updated = drv.render_lcd_jpegs_with_live_state(&bindings, &bp, &HashMap::new(), &HashMap::new(), 0, &live_states);
    let changed_slots: Vec<usize> = initial
        .iter()
        .zip(updated.iter())
        .filter(|((_, a), (_, b))| a != b)
        .map(|((idx, _), _)| *idx)
        .collect();
    assert_eq!(changed_slots, vec![0], "only slot 0 should re-encode when only k1 LiveTileState changes");

    let _ = std::fs::remove_dir_all(&dir);
}
