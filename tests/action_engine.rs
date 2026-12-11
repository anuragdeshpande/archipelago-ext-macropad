use archipelago_macropad::devices::{ack05_blueprint, streamdeck_mk2_blueprint};
use archipelago_macropad::engine::{ActionEngine, EngineOutcome, FolderFrame};
use archipelago_macropad::model::{
    preset_profile_for_device, ActionKind, ControlBinding, DeviceConfig, FolderPage, MacroPadConfig,
    MediaCommand, NormalizedInputEvent, PadNamePlacement,
};
use archipelago_macropad::storage::ConfigStore;

#[test]
fn new_device_configs_start_clean_with_zero_demo_shortcuts() {
    let mk2_cfg = DeviceConfig::clean_for_device(&streamdeck_mk2_blueprint());
    assert!(mk2_cfg.enabled);
    assert_eq!(mk2_cfg.profiles.len(), 1);
    assert!(mk2_cfg.profiles[0].dial_modes.is_empty());
    assert!(mk2_cfg.profiles[0].bindings.is_empty());

    let ack_cfg = DeviceConfig::clean_for_device(&ack05_blueprint());
    assert!(!ack_cfg.profiles[0].dial_modes.is_empty());
    assert!(ack_cfg.profiles[0].bindings.is_empty());
}

#[test]
fn tap_vs_hold_threshold_and_zero_latency_dispatch() {
    let mut cfg = MacroPadConfig::default();
    cfg.hold_threshold_ms = 350;
    let mut dev_cfg = DeviceConfig::clean_for_device(&ack05_blueprint());
    dev_cfg.profiles[0].bindings = vec![
        ControlBinding {
            control_id: "k1".into(),
            custom_label: Some("Undo".into()),
            custom_icon: None,
            primary_action: ActionKind::Shortcut {
                key: "z".into(),
                modifiers: vec!["command".into()],
            },
            hold_action: None,
        },
        ControlBinding {
            control_id: "k6".into(),
            custom_label: Some("Play/Mute".into()),
            custom_icon: None,
            primary_action: ActionKind::MediaControl { command: MediaCommand::PlayPause },
            hold_action: Some(ActionKind::MediaControl { command: MediaCommand::Mute }),
        },
    ];

    let mut engine = ActionEngine::new();

    // K1 has no hold_action -> fires immediately on ButtonDown
    let k1_down = engine.handle_event(
        &NormalizedInputEvent::ButtonDown { control_id: "k1".into() },
        1000,
        cfg.enabled,
        cfg.hold_threshold_ms,
        &mut dev_cfg,
    );
    assert_eq!(
        k1_down,
        vec![EngineOutcome::DispatchAction(ActionKind::Shortcut {
            key: "z".into(),
            modifiers: vec!["command".into()],
        })]
    );

    // K6 has primary=PlayPause, hold=Mute -> waits on ButtonDown
    let k6_down = engine.handle_event(
        &NormalizedInputEvent::ButtonDown { control_id: "k6".into() },
        2000,
        cfg.enabled,
        cfg.hold_threshold_ms,
        &mut dev_cfg,
    );
    assert!(k6_down.is_empty());

    // Released early (120ms < 350ms) -> fires PlayPause
    let k6_tap = engine.handle_event(
        &NormalizedInputEvent::ButtonUp { control_id: "k6".into() },
        2120,
        cfg.enabled,
        cfg.hold_threshold_ms,
        &mut dev_cfg,
    );
    assert_eq!(
        k6_tap,
        vec![EngineOutcome::DispatchAction(ActionKind::MediaControl {
            command: MediaCommand::PlayPause
        })]
    );

    // Held past threshold (3000 + 400 >= 350) -> poll_holds fires Mute once; subsequent ButtonUp is a no-op
    engine.handle_event(
        &NormalizedInputEvent::ButtonDown { control_id: "k6".into() },
        3000,
        cfg.enabled,
        cfg.hold_threshold_ms,
        &mut dev_cfg,
    );
    let polled = engine.poll_holds(3400, cfg.enabled, cfg.hold_threshold_ms, &mut dev_cfg);
    assert_eq!(
        polled,
        vec![EngineOutcome::DispatchAction(ActionKind::MediaControl {
            command: MediaCommand::Mute
        })]
    );
    let late_up = engine.handle_event(
        &NormalizedInputEvent::ButtonUp { control_id: "k6".into() },
        3450,
        cfg.enabled,
        cfg.hold_threshold_ms,
        &mut dev_cfg,
    );
    assert!(late_up.is_empty());
}

#[test]
fn dial_cycling_and_per_app_profile_switching_with_rotation() {
    let bp = ack05_blueprint();
    let mut dev_cfg = DeviceConfig::clean_for_device(&bp);
    dev_cfg.profiles[0].orientation_degrees = 90;
    dev_cfg.profiles[0].bindings = vec![
        ControlBinding {
            control_id: "k11".into(),
            custom_label: Some("Dial Mode".into()),
            custom_icon: None,
            primary_action: ActionKind::SwitchDialMode { target_mode_id: None },
            hold_action: None,
        },
    ];
    let mut xcode = preset_profile_for_device("xcode", &bp).unwrap();
    xcode.orientation_degrees = 180;
    dev_cfg.profiles.push(xcode);

    let mut engine = ActionEngine::new();

    // K11 cycles dial mode W1 -> W2
    let switched_dial = engine.handle_event(
        &NormalizedInputEvent::ButtonDown { control_id: "k11".into() },
        150,
        true,
        350,
        &mut dev_cfg,
    );
    assert!(matches!(
        &switched_dial[0],
        EngineOutcome::DialModeSwitched { mode_id, .. } if mode_id == "w2"
    ));

    // Frontmost app switch to Xcode activates xcode profile with independent orientation (180°)
    assert!(engine.set_frontmost_app(Some("com.apple.dt.Xcode"), &mut dev_cfg));
    assert_eq!(dev_cfg.active_profile_id, "xcode");
    assert_eq!(dev_cfg.profiles.iter().find(|p| p.id == "xcode").unwrap().orientation_degrees, 180);
    assert_eq!(dev_cfg.profiles[0].orientation_degrees, 90);
    let build = engine.handle_event(
        &NormalizedInputEvent::ButtonDown { control_id: "k1".into() },
        200,
        true,
        350,
        &mut dev_cfg,
    );
    assert_eq!(
        build,
        vec![EngineOutcome::DispatchAction(ActionKind::Shortcut {
            key: "b".into(),
            modifiers: vec!["command".into()],
        })]
    );

    // Unknown app falls back to global
    assert!(engine.set_frontmost_app(Some("com.example.Unknown"), &mut dev_cfg));
    assert_eq!(dev_cfg.active_profile_id, "global");
}

#[test]
fn atomic_storage_export_import_and_legacy_bank_migration() {
    let dir = std::env::temp_dir().join(format!("macropad-storage-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let store = ConfigStore::with_dir(&dir);

    let mut cfg = MacroPadConfig::default();
    cfg.hold_threshold_ms = 450;
    cfg.ensure_device_config(&ack05_blueprint()).profiles[0].orientation_degrees = 180;
    cfg.ensure_device_config(&streamdeck_mk2_blueprint()).display_brightness = 65;
    store.save_config(&cfg).expect("save config");

    let loaded = store.load_config().expect("load config");
    assert_eq!(loaded.device_config("xppen-ack05").unwrap().profiles[0].orientation_degrees, 180);
    assert_eq!(loaded.device_config("elgato-streamdeck-mk2").unwrap().display_brightness, 65);
    assert_eq!(loaded.hold_threshold_ms, 450);

    let exported = store.export_config_json(&loaded).expect("export");
    let imported = store.import_config_json(&exported).expect("import");
    assert_eq!(imported, loaded);

    // Legacy v2 config containing `layers` (Banks) + device-level `orientation_degrees` migrates cleanly
    let legacy_bank_json = r#"{
        "schema_version": 2,
        "enabled": true,
        "devices": {
            "xppen-ack05": {
                "enabled": true,
                "orientation_degrees": 90,
                "active_profile_id": "global",
                "profiles": [{
                    "id": "global",
                    "name": "Global",
                    "app_identifier": null,
                    "active_layer_id": "g2",
                    "active_dial_mode_id": "w2",
                    "layers": [
                        {"id": "g1", "name": "Bank 1", "enabled": true, "bindings": [
                            {"control_id": "k1", "custom_label": null, "primary_action": {"kind": "shortcut", "key": "a", "modifiers": ["command"]}, "hold_action": null},
                            {"control_id": "k10", "custom_label": null, "primary_action": {"kind": "switch_layer", "target_layer_id": null}, "hold_action": null}
                        ]},
                        {"id": "g2", "name": "Bank 2", "enabled": true, "bindings": [
                            {"control_id": "k11", "custom_label": null, "primary_action": {"kind": "toggle_key_map_overlay"}, "hold_action": null}
                        ]}
                    ],
                    "dial_modes": [],
                    "folders": {}
                }]
            }
        }
    }"#;
    let migrated = store.import_config_json(legacy_bank_json).expect("migrate banks");
    let ack_prof = &migrated.device_config("xppen-ack05").unwrap().profiles[0];
    assert_eq!(ack_prof.orientation_degrees, 90);
    assert!(ack_prof.bindings.iter().any(|b| b.control_id == "k11" && matches!(b.primary_action, ActionKind::ToggleKeyMapOverlay)));
    assert!(ack_prof.bindings.iter().any(|b| b.control_id == "k1" && matches!(b.primary_action, ActionKind::Shortcut { .. })));
    assert!(ack_prof.bindings.iter().any(|b| b.control_id == "k10" && matches!(b.primary_action, ActionKind::Disabled)));

    // Legacy v1 JSON migrates cleanly to schema_version 2 without fake profiles
    let v1_migrated = store.import_config_json(r#"{"schema_version":1,"enabled":false,"hold_threshold_ms":400}"#).expect("migrate v1");
    assert_eq!(v1_migrated.schema_version, 2);
    assert!(!v1_migrated.enabled);
    assert!(v1_migrated.devices.is_empty());

    let reset = store.reset_to_defaults().expect("reset");
    assert!(reset.devices.is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unlimited_nested_folders_and_app_name_profile_matching() {
    use archipelago_macropad::engine::active_bindings;
    use archipelago_macropad::model::FolderDefinition;

    let bp = streamdeck_mk2_blueprint();
    let mut dev_cfg = DeviceConfig::clean_for_device(&bp);
    {
        let root_profile = &mut dev_cfg.profiles[0];
        root_profile.bindings.push(ControlBinding {
            control_id: "k2".into(),
            custom_label: Some("Level 1".into()),
            custom_icon: None,
            primary_action: ActionKind::OpenFolder { folder_id: "f1".into(), name: "Level 1".into() },
            hold_action: None,
        });
        root_profile.folders.insert("f1".into(), FolderDefinition::with_single_page(
            "f1",
            "Level 1",
            vec![
                ControlBinding { control_id: "k1".into(), custom_label: Some("Back".into()), custom_icon: None, primary_action: ActionKind::FolderBack, hold_action: None },
                ControlBinding { control_id: "k3".into(), custom_label: Some("Level 2".into()), custom_icon: None, primary_action: ActionKind::OpenFolder { folder_id: "f2".into(), name: "Level 2".into() }, hold_action: None },
            ],
        ));
        root_profile.folders.insert("f2".into(), FolderDefinition::with_single_page(
            "f2",
            "Level 2",
            vec![
                ControlBinding { control_id: "k1".into(), custom_label: Some("Back".into()), custom_icon: None, primary_action: ActionKind::FolderBack, hold_action: None },
                ControlBinding { control_id: "k4".into(), custom_label: Some("Deep Mute".into()), custom_icon: None, primary_action: ActionKind::MediaControl { command: MediaCommand::Mute }, hold_action: None },
            ],
        ));
    }

    let mut engine = ActionEngine::new();
    let o1 = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k2".into() }, 10, true, 350, &mut dev_cfg);
    assert_eq!(o1, vec![EngineOutcome::FolderChanged { path: vec![FolderFrame { folder_id: "f1".into(), page_index: 0 }] }]);

    let o2 = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k3".into() }, 20, true, 350, &mut dev_cfg);
    assert_eq!(o2, vec![EngineOutcome::FolderChanged {
        path: vec![
            FolderFrame { folder_id: "f1".into(), page_index: 0 },
            FolderFrame { folder_id: "f2".into(), page_index: 0 },
        ],
    }]);
    assert_eq!(active_bindings(&dev_cfg, engine.folder_stack()).unwrap().len(), 2);

    let deep_fire = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k4".into() }, 30, true, 350, &mut dev_cfg);
    assert_eq!(deep_fire, vec![EngineOutcome::DispatchAction(ActionKind::MediaControl { command: MediaCommand::Mute })]);

    let pop1 = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k1".into() }, 40, true, 350, &mut dev_cfg);
    assert_eq!(pop1, vec![EngineOutcome::FolderChanged { path: vec![FolderFrame { folder_id: "f1".into(), page_index: 0 }] }]);
    let pop2 = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k1".into() }, 50, true, 350, &mut dev_cfg);
    assert_eq!(pop2, vec![EngineOutcome::FolderChanged { path: vec![] }]);
    assert!(engine.folder_stack().is_empty());

    // Matching by localized app_name works even if bundle_id is omitted
    dev_cfg.profiles.push(preset_profile_for_device("xcode", &ack05_blueprint()).unwrap());
    engine.enter_folder("f1");
    assert!(engine.set_frontmost_app_with_name(None, Some("Xcode"), &mut dev_cfg));
    assert_eq!(dev_cfg.active_profile_id, "xcode");
    assert!(engine.folder_stack().is_empty());
}

#[test]
fn toggle_overlay_and_ring_actions_work_via_button_and_touch_tap() {
    let bp = ack05_blueprint();
    let mut dev_cfg = DeviceConfig::clean_for_device(&bp);
    dev_cfg.profiles[0].bindings.push(ControlBinding {
        control_id: "dial_press".into(),
        custom_label: Some("Overlay".into()),
        custom_icon: None,
        primary_action: ActionKind::ToggleKeyMapOverlay,
        hold_action: Some(ActionKind::ToggleRadialRing),
    });

    let mut engine = ActionEngine::new();
    // Short press triggers ToggleKeyMapOverlay
    let d1 = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "dial_press".into() }, 100, true, 350, &mut dev_cfg);
    assert!(d1.is_empty());
    let u1 = engine.handle_event(&NormalizedInputEvent::ButtonUp { control_id: "dial_press".into() }, 180, true, 350, &mut dev_cfg);
    assert_eq!(u1, vec![EngineOutcome::ToggleKeyMapOverlay]);

    // Long hold triggers ToggleRadialRing
    let d2 = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "dial_press".into() }, 300, true, 350, &mut dev_cfg);
    assert!(d2.is_empty());
    let h2 = engine.poll_holds(700, true, 350, &mut dev_cfg);
    assert_eq!(h2, vec![EngineOutcome::ToggleRadialRing]);
    let u2 = engine.handle_event(&NormalizedInputEvent::ButtonUp { control_id: "dial_press".into() }, 720, true, 350, &mut dev_cfg);
    assert!(u2.is_empty());

    // Floating overlay TouchTap immediately invokes primary_action
    let tap = engine.handle_event(&NormalizedInputEvent::TouchTap { control_id: "dial_press".into() }, 800, true, 350, &mut dev_cfg);
    assert_eq!(tap, vec![EngineOutcome::ToggleKeyMapOverlay]);
}

#[test]
fn dock_widget_action_serialization_dispatch_and_live_preview_state() {
    use archipelago_macropad::engine::action_to_ipc;
    use archipelago_macropad::extension::MacroPadState;
    use archipelago_macropad::storage::ConfigStore;
    use serde_json::json;

    let action = ActionKind::DockWidget {
        widget_id: "archipelago.perfMonitor".into(),
        tab_id: Some("cpu".into()),
    };
    let json_val = serde_json::to_value(&action).expect("serialize");
    let decoded: ActionKind = serde_json::from_value(json_val).expect("deserialize");
    assert_eq!(decoded, action);

    let (method, payload) = action_to_ipc(&action).expect("ipc");
    assert_eq!(method, "trigger_dock_widget_key");
    assert_eq!(payload["widget_id"], "archipelago.perfMonitor");
    assert_eq!(payload["tab_id"], "cpu");
    assert_eq!(payload["prefer_cursor_display"], true);

    let bp = streamdeck_mk2_blueprint();
    let dir = std::env::temp_dir().join(format!("macropad-dock-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut state = MacroPadState::new(ConfigStore::with_dir(&dir));
    {
        let dev_cfg = state.config.ensure_device_config(&bp);
        dev_cfg.profiles[0].bindings.push(ControlBinding {
            control_id: "k2".into(),
            custom_label: Some("CPU".into()),
            custom_icon: None,
            primary_action: action,
            hold_action: None,
        });
    }
    let subs = state.collect_dock_widget_subscription_keys();
    assert_eq!(subs.len(), 1);
    assert_eq!(subs[0]["widget_id"], "archipelago.perfMonitor");
    assert_eq!(subs[0]["tab_id"], "cpu");

    let rgb_sample = "AAAA".repeat(3888); // 72*72*3 = 15552 bytes base64-encoded length 20736
    let mask = state.handle_dock_widget_previews_event(&json!({
        "previews": [{
            "widget_id": "archipelago.perfMonitor",
            "tab_id": "cpu",
            "title": "CPU",
            "value_text": "38%",
            "is_expanded": true,
            "is_active_tab": true,
            "preview_size_px": 72,
            "preview_rgb_b64": rgb_sample
        }]
    }));
    assert!(mask.lcd);
    assert!(!mask.surfaces);
    assert_eq!(
        state.dock_widget_previews.get(&("archipelago.perfMonitor".into(), Some("cpu".into()))).unwrap().value_text,
        "38%"
    );

    let overlay = archipelago_macropad::ui::build_overlay_spec_json(
        &bp,
        state.config.device_config(&bp.id).unwrap(),
        &state.config.device_config(&bp.id).unwrap().profiles[0],
        &[],
        &[],
        None,
        None,
        350,
        &state.dock_widget_catalog,
        &state.dock_widget_previews,
    );
    let controls = overlay["key_map"]["controls"].as_array().expect("overlay controls");
    let k2 = controls.iter().find(|c| c["id"] == "k2").expect("k2 control");
    let k1 = controls.iter().find(|c| c["id"] == "k1").expect("k1 control");
    assert_eq!(k2["preview_rgb_b64"].as_str(), Some(rgb_sample.as_str()));
    assert_eq!(k2["preview_size_px"].as_u64(), Some(72));
    assert!(k1.get("preview_rgb_b64").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn paginated_folders_preserve_parent_page_and_migrate_legacy_bindings() {
    use archipelago_macropad::model::FolderDefinition;
    use serde_json::json;

    // 1. Legacy FolderDefinition JSON (`bindings` field) migrates cleanly into `pages[0].bindings`
    let legacy_json = json!({
        "id": "legacy_f",
        "name": "Legacy",
        "bindings": [{
            "control_id": "k1",
            "custom_label": "Back",
            "primary_action": { "kind": "folder_back" },
            "hold_action": null
        }]
    });
    let migrated: FolderDefinition = serde_json::from_value(legacy_json).expect("legacy migrate");
    assert_eq!(migrated.pages.len(), 1);
    assert_eq!(migrated.page_bindings(0).len(), 1);

    // 2. Multi-page folder + nested sub-folder remembers parent `(folder_id, page_index)`
    let bp = streamdeck_mk2_blueprint();
    let mut dev_cfg = DeviceConfig::clean_for_device(&bp);
    dev_cfg.profiles[0].bindings.push(ControlBinding {
        control_id: "k1".into(),
        custom_label: Some("Media".into()),
        custom_icon: None,
        primary_action: ActionKind::OpenFolder { folder_id: "media".into(), name: "Media".into() },
        hold_action: None,
    });
    dev_cfg.profiles[0].folders.insert("media".into(), FolderDefinition {
        id: "media".into(),
        name: "Media".into(),
        pages: vec![
            FolderPage {
                bindings: vec![
                    ControlBinding { control_id: "k14".into(), custom_label: Some("Next".into()), custom_icon: None, primary_action: ActionKind::FolderPageNext, hold_action: None },
                    ControlBinding { control_id: "k15".into(), custom_label: Some("Back".into()), custom_icon: None, primary_action: ActionKind::FolderBack, hold_action: None },
                ],
            },
            FolderPage {
                bindings: vec![
                    ControlBinding { control_id: "k13".into(), custom_label: Some("Prev".into()), custom_icon: None, primary_action: ActionKind::FolderPagePrev, hold_action: None },
                    ControlBinding { control_id: "k2".into(), custom_label: Some("Audio".into()), custom_icon: None, primary_action: ActionKind::OpenFolder { folder_id: "audio".into(), name: "Audio".into() }, hold_action: None },
                    ControlBinding { control_id: "k15".into(), custom_label: Some("Back".into()), custom_icon: None, primary_action: ActionKind::FolderBack, hold_action: None },
                ],
            },
        ],
    });
    dev_cfg.profiles[0].folders.insert("audio".into(), FolderDefinition::with_single_page(
        "audio",
        "Audio",
        vec![
            ControlBinding { control_id: "k1".into(), custom_label: Some("Mute".into()), custom_icon: None, primary_action: ActionKind::MediaControl { command: MediaCommand::Mute }, hold_action: None },
            ControlBinding { control_id: "k15".into(), custom_label: Some("Back".into()), custom_icon: None, primary_action: ActionKind::FolderBack, hold_action: None },
        ],
    ));

    let mut engine = ActionEngine::new();
    engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k1".into() }, 1, true, 350, &mut dev_cfg);
    assert_eq!(engine.folder_stack(), &[FolderFrame { folder_id: "media".into(), page_index: 0 }]);

    // Clamping on Page 1 Prev -> no change
    let prev_noop = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k13".into() }, 2, true, 350, &mut dev_cfg);
    assert!(prev_noop.is_empty());

    // Advance to Page 2
    let next = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k14".into() }, 3, true, 350, &mut dev_cfg);
    assert_eq!(next, vec![EngineOutcome::FolderChanged { path: vec![FolderFrame { folder_id: "media".into(), page_index: 1 }] }]);

    // Enter nested sub-folder "audio" from Page 2
    let sub = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k2".into() }, 4, true, 350, &mut dev_cfg);
    assert_eq!(sub, vec![EngineOutcome::FolderChanged {
        path: vec![
            FolderFrame { folder_id: "media".into(), page_index: 1 },
            FolderFrame { folder_id: "audio".into(), page_index: 0 },
        ],
    }]);

    // FolderBack pops "audio" and returns to Media AT PAGE 2 (`page_index: 1`)
    let back = engine.handle_event(&NormalizedInputEvent::ButtonDown { control_id: "k15".into() }, 5, true, 350, &mut dev_cfg);
    assert_eq!(back, vec![EngineOutcome::FolderChanged { path: vec![FolderFrame { folder_id: "media".into(), page_index: 1 }] }]);
}

#[test]
fn enforced_back_key_virtual_pads_edge_titles_and_custom_icons() {
    use archipelago_macropad::extension::MacroPadState;
    use archipelago_macropad::ui::build_overlay_spec_json;
    use serde_json::json;

    let dir = std::env::temp_dir().join(format!("macropad-vpad-folder-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut state = MacroPadState::new(ConfigStore::with_dir(&dir));

    // Create two unlimited virtual pads with zero physical devices attached
    state.add_virtual_pad("Studio Deck", "4x3");
    state.add_virtual_pad("Obs Switcher", "5x3");
    assert_eq!(state.config.virtual_pads.len(), 2);
    assert_eq!(state.device_definition_by_id("virtual-1").unwrap().controls.len(), 12);
    assert_eq!(state.device_definition_by_id("virtual-2").unwrap().controls.len(), 15);
    assert_eq!(state.ring_targets_snapshot().iter().filter(|r| r.id.starts_with("overlay_toggle:virtual-")).count(), 2);

    // Duplicate & delete check
    state.duplicate_virtual_pad("virtual-1");
    assert_eq!(state.config.virtual_pads.len(), 3);
    assert!(state.device_definition_by_id("virtual-3").is_some());

    // Bind new folder on virtual-1 k1 -> mandatory FolderBack auto-placed on last key (k12)
    let vdev = state.device_definition_by_id("virtual-1").unwrap();
    let _ = state.handle_profile_value("virtual-1", "global", "ctrl:k1:primary_kind", &json!("open_folder"));
    let _ = state.handle_profile_button("virtual-1", "global", "enter_folder:folder_1");

    // Attempt to remove/clear mandatory last FolderBack key k12 -> rejected with notice!
    let _ = state.handle_profile_button("virtual-1", "global", "ctrl:k12:clear_primary");
    assert!(state.folder_notices.contains_key("virtual-1:global"));
    let f1 = &state.config.device_config("virtual-1").unwrap().profiles[0].folders["folder_1"];
    assert_eq!(f1.page_back_count(0), 1);

    // Assign second FolderBack on k11, now clearing k12 succeeds
    let _ = state.handle_profile_value("virtual-1", "global", "ctrl:k11:primary_kind", &json!("folder_back"));
    let _ = state.handle_profile_button("virtual-1", "global", "ctrl:k12:clear_primary");
    assert_eq!(state.config.device_config("virtual-1").unwrap().profiles[0].folders["folder_1"].page_back_count(0), 1);

    // Custom name placement & custom icon & global toggle hotkey
    state.handle_device_toggle_hotkey("virtual-1", &json!({
        "key_code": 36,
        "modifiers_raw_value": 1572864,
        "display_string": "⌘⌥Return",
        "is_enabled": true
    }));
    assert_eq!(state.collect_host_shortcuts().len(), 1);
    {
        let cfg = state.config.devices.get_mut("virtual-1").unwrap();
        cfg.custom_name = Some("Studio Deck Live".into());
        cfg.name_placement = PadNamePlacement::LeftCenter;
    }
    let _ = state.handle_profile_button("virtual-1", "global", "folder_root");
    let _ = state.handle_profile_value("virtual-1", "global", "ctrl:k2:icon", &json!("iconpack://bootstrap/play-fill"));

    // Verify overlay spec reflects edge placement + custom_name + custom_icon + 4x3 physical geometry
    let dcfg = state.config.device_config("virtual-1").unwrap();
    let overlay = build_overlay_spec_json(
        &vdev,
        dcfg,
        &dcfg.profiles[0],
        &[],
        &[],
        None,
        None,
        350,
        &state.dock_widget_catalog,
        &state.dock_widget_previews,
    );
    assert_eq!(overlay["title"], "Studio Deck Live");
    assert_eq!(overlay["title_placement"], "left_center");
    let k2 = overlay["key_map"]["controls"].as_array().unwrap().iter().find(|c| c["id"] == "k2").unwrap();
    assert_eq!(k2["icon_name"], "iconpack://bootstrap/play-fill");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn folder_popover_dedup_sequential_numbering_double_click_and_page_reorder() {
    use archipelago_macropad::extension::MacroPadState;
    use archipelago_macropad::ui::build_profile_key_map_node;
    use serde_json::json;

    let dir = std::env::temp_dir().join(format!("macropad-folder-ux-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut state = MacroPadState::new(ConfigStore::with_dir(&dir));

    let mk2 = streamdeck_mk2_blueprint();
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k6:primary_kind", &json!("open_folder"));
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k6:folder_name", &json!("Media"));

    let cfg = state.config.device_config(&mk2.id).unwrap();
    let root_node = build_profile_key_map_node(
        &mk2,
        &cfg.profiles[0],
        &[],
        None,
        &[],
        None,
        None,
        0,
        true,
        350,
        &state.dock_widget_catalog,
        &state.dock_widget_previews,
    );
    let payload = &root_node["payload"];
    assert_eq!(payload["navigation_context_key"], "global:root");
    assert!(payload.get("pager").is_none());
    let ar = payload["aspect_ratio"].as_f64().expect("aspect_ratio");
    assert!((ar - (118.0 / 84.0)).abs() < 0.01, "expected physical aspect_ratio ~1.4048, got {ar}");

    let k6 = payload["controls"].as_array().unwrap().iter().find(|c| c["id"] == "k6").unwrap();
    assert_eq!(k6["label"], "Media");
    assert!(k6.get("sublabel").is_none());
    assert_eq!(k6["popover_title"], "Global · Key 6");
    assert_eq!(k6["double_click_action_id"], "dev:elgato-streamdeck-mk2:prof:global:enter_folder:folder_1");
    assert_eq!(k6["popover_clear_action_id"], "dev:elgato-streamdeck-mk2:prof:global:ctrl:k6:clear_primary");

    // Assigning a custom icon to a folder key preserves both custom icon and folder flag
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k6:icon", &json!("iconpack://bootstrap/music-note"));
    let cfg_icon = state.config.device_config(&mk2.id).unwrap();
    let icon_node = build_profile_key_map_node(
        &mk2, &cfg_icon.profiles[0], &[], None, &[], None, None, 0, true, 350,
        &state.dock_widget_catalog, &state.dock_widget_previews,
    );
    let k6_icon = icon_node["payload"]["controls"].as_array().unwrap().iter().find(|c| c["id"] == "k6").unwrap();
    assert_eq!(k6_icon["is_folder"], true);
    assert_eq!(k6_icon["icon_name"], "iconpack://bootstrap/music-note");

    // Clearing folder_name falls back to "Key 6" with no sublabel, then rename back to "Media"
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k6:folder_name", &json!(""));
    let cfg_cleared = state.config.device_config(&mk2.id).unwrap();
    let cleared_node = build_profile_key_map_node(
        &mk2, &cfg_cleared.profiles[0], &[], None, &[], None, None, 0, true, 350,
        &state.dock_widget_catalog, &state.dock_widget_previews,
    );
    let k6_cleared = cleared_node["payload"]["controls"].as_array().unwrap().iter().find(|c| c["id"] == "k6").unwrap();
    assert_eq!(k6_cleared["label"], "Key 6");
    assert!(k6_cleared.get("sublabel").is_none());
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k6:folder_name", &json!("Media"));

    // Inspect Single Press tab: exactly ONE text_input (Folder Name), ONE enter_folder button, and NO bottom clear button
    let single_nodes = k6["popover_tabs"][0]["nodes"].as_array().unwrap();
    let text_inputs: Vec<_> = single_nodes.iter().filter(|n| n["type"] == "text_input").collect();
    assert_eq!(text_inputs.len(), 1, "Expected 1 unified name input, found {}", text_inputs.len());
    assert_eq!(text_inputs[0]["label"], "Folder Name");
    let open_buttons: Vec<_> = single_nodes
        .iter()
        .filter(|n| n["type"] == "button" && n["action_id"].as_str().is_some_and(|a| a.contains("enter_folder:")))
        .collect();
    assert_eq!(open_buttons.len(), 1, "Expected 1 open folder button");
    let picker_pos = single_nodes.iter().position(|n| n["type"] == "picker").unwrap();
    let open_pos = single_nodes.iter().position(|n| n["type"] == "button" && n["action_id"].as_str().is_some_and(|a| a.contains("enter_folder:"))).unwrap();
    assert!(open_pos > picker_pos, "Open folder button must sit below Single Press Action picker");
    assert!(!single_nodes.iter().any(|n| n["type"] == "button_group"), "Clear Primary Action must be header icon, not bottom button group");

    // Enter folder, bind k1 on Page 1, add Page 2 & Page 3, bind k1 on Page 3, verify sequential numbering Key 16..30 and Key 31..45
    let _ = state.handle_profile_button(&mk2.id, "global", "enter_folder:folder_1");
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k1:primary_kind", &json!("media"));
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k1:label", &json!("Page1Play"));

    let _ = state.handle_profile_button(&mk2.id, "global", "folder_add_page");
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k1:label", &json!("Page2Cue"));

    let _ = state.handle_profile_button(&mk2.id, "global", "folder_add_page");
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k1:primary_kind", &json!("open_url"));
    let _ = state.handle_profile_value(&mk2.id, "global", "ctrl:k1:label", &json!("Page3Web"));

    let cfg2 = state.config.device_config(&mk2.id).unwrap();
    let stack3 = state.editor_folder_stacks[&(mk2.id.clone(), "global".into())].clone();
    assert_eq!(stack3[0].page_index, 2);
    let p3_node = build_profile_key_map_node(
        &mk2,
        &cfg2.profiles[0],
        &stack3,
        None,
        &[],
        None,
        None,
        0,
        true,
        350,
        &state.dock_widget_catalog,
        &state.dock_widget_previews,
    );
    assert_eq!(p3_node["payload"]["navigation_context_key"], "global:folder_1:p2");
    assert_eq!(p3_node["payload"]["pager"]["current_page"], 2);
    assert_eq!(p3_node["payload"]["pager"]["page_count"], 3);
    assert_eq!(p3_node["payload"]["pager"]["page_titles"], json!(["Page 1 (1–15)", "Page 2 (16–30)", "Page 3 (31–45)"]));
    let p3_k1 = p3_node["payload"]["controls"].as_array().unwrap().iter().find(|c| c["id"] == "k1").unwrap();
    let p3_k2 = p3_node["payload"]["controls"].as_array().unwrap().iter().find(|c| c["id"] == "k2").unwrap();
    let p3_k14 = p3_node["payload"]["controls"].as_array().unwrap().iter().find(|c| c["id"] == "k14").unwrap();
    let p3_k15 = p3_node["payload"]["controls"].as_array().unwrap().iter().find(|c| c["id"] == "k15").unwrap();
    assert_eq!(p3_k1["label"], "Page3Web");
    assert!(p3_k1.get("sublabel").is_none());
    assert_eq!(p3_k1["popover_title"], "Global · Key 31");
    assert_eq!(p3_k2["label"], "Key 32");
    assert_eq!(p3_k14["label"], "Key 44");
    assert_eq!(p3_k15["label"], "Back");
    assert_eq!(p3_k15["popover_title"], "Global · Key 45");

    // Drag-and-drop reorder Page 3 (index 2) to Page 1 (index 0)
    let _ = state.handle_profile_button(&mk2.id, "global", "folder_reorder_page:2:0");
    let stack_reordered = state.editor_folder_stacks[&(mk2.id.clone(), "global".into())].clone();
    assert_eq!(stack_reordered[0].page_index, 0);
    let cfg3 = state.config.device_config(&mk2.id).unwrap();
    let folder = &cfg3.profiles[0].folders["folder_1"];
    assert_eq!(folder.page_bindings(0).iter().find(|b| b.control_id == "k1").unwrap().custom_label.as_deref(), Some("Page3Web"));
    assert_eq!(folder.page_bindings(1).iter().find(|b| b.control_id == "k1").unwrap().custom_label.as_deref(), Some("Page1Play"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn unconfigured_paired_devices_hidden_by_default_and_neutral_when_shown() {
    use archipelago_macropad::devices::{ELGATO_VENDOR_ID, STREAMDECK_MK2_PID};
    use archipelago_macropad::extension::MacroPadState;
    use archipelago_macropad::model::TransportKind;
    use archipelago_macropad::transport::{HardwareDeviceInfo, HardwareTransportEvent};
    use serde_json::Value;

    fn find_by_id<'a>(node: &'a Value, target_id: &str) -> Option<&'a Value> {
        if node.get("id").and_then(Value::as_str) == Some(target_id) {
            return Some(node);
        }
        for key in ["children", "destination_nodes"] {
            if let Some(arr) = node.get(key).and_then(Value::as_array) {
                for child in arr {
                    if let Some(hit) = find_by_id(child, target_id) {
                        return Some(hit);
                    }
                }
            }
        }
        None
    }

    let dir = std::env::temp_dir().join(format!("macropad-unconfigured-filter-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut state = MacroPadState::new(ConfigStore::with_dir(&dir));
    assert!(!state.config.show_unconfigured_devices);

    // Attach 1 configured macropad (Stream Deck MK.2) and 1 unconfigured paired BLE device (NVIDIA SHIELD Remote).
    let mk2_info = HardwareDeviceInfo {
        device_key: "hid-0fd9-0080-1".into(),
        name: "Stream Deck MK.2".into(),
        vendor_id: ELGATO_VENDOR_ID,
        product_id: STREAMDECK_MK2_PID,
        usage_page: Some(0x0C),
        usage: Some(0x01),
        transport: TransportKind::UsbHid,
        service_uuids: vec![],
        firmware_version: None,
    };
    let shield_info = HardwareDeviceInfo {
        device_key: "ble-shield-1111".into(),
        name: "NVIDIA SHIELD Remote".into(),
        vendor_id: 0,
        product_id: 0,
        usage_page: None,
        usage: None,
        transport: TransportKind::BluetoothLe,
        service_uuids: vec!["1812".into()],
        firmware_version: None,
    };
    state.transports.handle_event(&HardwareTransportEvent::DeviceAttached { device: mk2_info });
    state.transports.handle_event(&HardwareTransportEvent::DeviceAttached { device: shield_info });

    // Default state: unconfigured paired device is hidden from device list & ring targets, and excluded from header count.
    let settings_default = state.render_settings_json();
    let header = find_by_id(&settings_default, "macropad_header").expect("header");
    assert_eq!(header["subtitle"], "Active — 1 connected device(s)");
    assert!(!settings_default.to_string().contains("NVIDIA SHIELD Remote"));
    assert!(find_by_id(&settings_default, "device_subpanel:ble-shield-1111").is_none());

    let toggle_default = find_by_id(&settings_default, "show_unconfigured_devices_toggle").expect("toggle");
    assert_eq!(toggle_default["is_on"], false);
    assert!(
        toggle_default["subtitle"]
            .as_str()
            .is_some_and(|s| s.contains("1 hidden")),
        "expected hidden count in subtitle: {toggle_default}"
    );
    assert!(
        !state
            .ring_targets_snapshot()
            .iter()
            .any(|t| t.title.contains("NVIDIA SHIELD")),
        "unconfigured paired device must not appear in ring targets"
    );

    // Enable show_unconfigured_devices: unconfigured device appears with neutral styling (no #0DFDCA tint).
    state.config.show_unconfigured_devices = true;
    let settings_shown = state.render_settings_json();
    let shield_row = find_by_id(&settings_shown, "device_subpanel:ble-shield-1111")
        .expect("NVIDIA SHIELD Remote row when toggle enabled");
    assert_eq!(shield_row["title"], "NVIDIA SHIELD Remote");
    assert_eq!(shield_row["badge_text"], "Unmapped");
    assert!(
        shield_row["subtitle"]
            .as_str()
            .is_some_and(|s| s.contains("Paired · Not configured")),
        "unexpected unconfigured subtitle: {shield_row}"
    );
    assert!(
        shield_row.get("tint_color").is_none_or(Value::is_null),
        "unconfigured device must NOT have green accent: {shield_row}"
    );

    let mk2_row = find_by_id(&settings_shown, "device_subpanel:elgato-streamdeck-mk2")
        .expect("Stream Deck MK.2 row");
    assert_eq!(mk2_row["badge_text"], "Active");
    assert_eq!(mk2_row["tint_color"], "#0DFDCA");

    let _ = std::fs::remove_dir_all(&dir);
}
