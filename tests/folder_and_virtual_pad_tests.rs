use archipelago_macropad::devices::{
    ack05_blueprint, streamdeck_mk2_blueprint, ELGATO_VENDOR_ID, STREAMDECK_MK2_PID,
};
use archipelago_macropad::engine::{ActionEngine, EngineOutcome, FolderFrame};
use archipelago_macropad::extension::MacroPadState;
use archipelago_macropad::model::{
    ActionKind, ControlBinding, DeviceConfig, FolderDefinition, FolderPage, MediaCommand,
    NormalizedInputEvent, PadNamePlacement, TransportKind,
};
use archipelago_macropad::storage::ConfigStore;
use archipelago_macropad::transport::{HardwareDeviceInfo, HardwareTransportEvent};
use archipelago_macropad::ui::{build_overlay_spec_json, build_profile_key_map_node};
use serde_json::{json, Value};

#[test]
fn paginated_folders_preserve_parent_page_and_migrate_legacy_bindings() {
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
    double_tap_action: None,
    });
    dev_cfg.profiles[0].folders.insert("media".into(), FolderDefinition {
        id: "media".into(),
        name: "Media".into(),
        pages: vec![
            FolderPage {
                bindings: vec![
                    ControlBinding { control_id: "k14".into(), custom_label: Some("Next".into()), custom_icon: None, primary_action: ActionKind::FolderPageNext, hold_action: None, double_tap_action: None },
                    ControlBinding { control_id: "k15".into(), custom_label: Some("Back".into()), custom_icon: None, primary_action: ActionKind::FolderBack, hold_action: None, double_tap_action: None },
                ],
            },
            FolderPage {
                bindings: vec![
                    ControlBinding { control_id: "k13".into(), custom_label: Some("Prev".into()), custom_icon: None, primary_action: ActionKind::FolderPagePrev, hold_action: None, double_tap_action: None },
                    ControlBinding { control_id: "k2".into(), custom_label: Some("Audio".into()), custom_icon: None, primary_action: ActionKind::OpenFolder { folder_id: "audio".into(), name: "Audio".into() }, hold_action: None, double_tap_action: None },
                    ControlBinding { control_id: "k15".into(), custom_label: Some("Back".into()), custom_icon: None, primary_action: ActionKind::FolderBack, hold_action: None, double_tap_action: None },
                ],
            },
        ],
    });
    dev_cfg.profiles[0].folders.insert("audio".into(), FolderDefinition::with_single_page(
        "audio",
        "Audio",
        vec![
            ControlBinding { control_id: "k1".into(), custom_label: Some("Mute".into()), custom_icon: None, primary_action: ActionKind::MediaControl { command: MediaCommand::Mute }, hold_action: None, double_tap_action: None },
            ControlBinding { control_id: "k15".into(), custom_label: Some("Back".into()), custom_icon: None, primary_action: ActionKind::FolderBack, hold_action: None, double_tap_action: None },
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
