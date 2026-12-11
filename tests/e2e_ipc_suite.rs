use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct IpcHarness {
    child: Child,
    stdin: ChildStdin,
    rx: mpsc::Receiver<Value>,
}

impl IpcHarness {
    fn spawn(config_dir: &PathBuf) -> Self {
        let bin = env!("CARGO_BIN_EXE_archipelago-macropad");
        let mut child = Command::new(bin)
            .env("ARCHIPELAGO_MACROPAD_CONFIG_DIR", config_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn archipelago-macropad binary");

        let stdin = child.stdin.take().expect("stdin");
        let mut stdout: ChildStdout = child.stdout.take().expect("stdout");
        let (tx, rx) = mpsc::channel();

        std::thread::spawn(move || {
            let mut len_buf = [0u8; 4];
            while stdout.read_exact(&mut len_buf).is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if stdout.read_exact(&mut body).is_err() {
                    break;
                }
                if let Ok(val) = serde_json::from_slice::<Value>(&body) {
                    if tx.send(val).is_err() {
                        break;
                    }
                }
            }
        });

        Self { child, stdin, rx }
    }

    fn send(&mut self, msg: &Value) {
        let bytes = serde_json::to_vec(msg).expect("serialize IPC frame");
        let len = (bytes.len() as u32).to_be_bytes();
        let mut frame = Vec::with_capacity(4 + bytes.len());
        frame.extend_from_slice(&len);
        frame.extend_from_slice(&bytes);
        self.stdin.write_all(&frame).expect("write frame");
        self.stdin.flush().expect("flush");
    }

    fn send_event(&mut self, method: &str, payload: Value) {
        self.send(&json!({
            "kind": "event",
            "method": method,
            "payload": payload,
        }));
    }

    fn recv_until<F>(&mut self, timeout: Duration, mut pred: F) -> Value
    where
        F: FnMut(&Value) -> bool,
    {
        let deadline = Instant::now() + timeout;
        let mut seen = Vec::new();
        loop {
            let now = Instant::now();
            if now >= deadline {
                let _ = self.child.kill();
                let _ = self.child.wait();
                panic!("Timed out waiting for expected IPC frame; seen methods={seen:?}");
            }
            let remaining = deadline - now;
            match self.rx.recv_timeout(remaining) {
                Ok(frame) => {
                    let method = frame.get("method").and_then(Value::as_str).unwrap_or("?");
                    seen.push(method.to_string());
                    if seen.len() > 8 {
                        seen.remove(0);
                    }
                    assert_ne!(
                        method,
                        "set_dock_widget",
                        "MacroPad must never emit set_dock_widget"
                    );
                    if pred(&frame) {
                        return frame;
                    }
                }
                Err(err) => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    let mut stderr_str = String::new();
                    if let Some(mut se) = self.child.stderr.take() {
                        let _ = se.read_to_string(&mut stderr_str);
                    }
                    panic!("IPC recv failed ({err:?}); seen={seen:?}; child stderr:\n{stderr_str}");
                }
            }
        }
    }

    fn terminate(mut self) -> i32 {
        self.send(&json!({ "kind": "terminate" }));
        let status = self.child.wait().expect("wait child");
        status.code().unwrap_or(-1)
    }
}

impl Drop for IpcHarness {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn contains_node_type(node: &Value, target: &str) -> bool {
    if node.get("type").and_then(Value::as_str) == Some(target) {
        return true;
    }
    for key in ["children", "destination_nodes"] {
        if let Some(arr) = node.get(key).and_then(Value::as_array) {
            if arr.iter().any(|c| contains_node_type(c, target)) {
                return true;
            }
        }
    }
    false
}

#[test]
fn e2e_out_of_process_multi_device_subpanels_streamdeck_init_clean_defaults_and_no_dock() {
    let dir = std::env::temp_dir().join(format!("macropad-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let mut ipc = IpcHarness::spawn(&dir);
    let timeout = Duration::from_secs(4);

    // 1. Handshake confirms no dock_widget surface & clean State 1 disconnected pane
    let handshake = ipc.recv_until(timeout, |f| {
        f["kind"] == "handshake" && f["method"] == "register_extension"
    });
    assert_eq!(handshake["payload"]["id"], "com.archipelago.macropad");
    assert_eq!(handshake["payload"]["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(handshake["payload"]["permissions"].as_array().unwrap().len(), 3);
    assert!(!handshake["payload"]["surfaces"].to_string().contains("dock_widget"));

    ipc.recv_until(timeout, |f| f["method"] == "hardware_rescan");

    let initial_settings = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && f["payload"]["children"].as_array().map(|c| c.len() > 1).unwrap_or(false)
    });
    assert_eq!(initial_settings["payload"]["children"][0]["type"], "extension_header");
    assert!(!contains_node_type(&initial_settings["payload"], "interactive_key_map"));
    assert!(initial_settings["payload"].to_string().contains("scan_devices"));

    // 2. Heartbeat round-trip
    ipc.send(&json!({ "kind": "heartbeat", "nonce": "e2e-hb-99" }));
    let hb_ack = ipc.recv_until(timeout, |f| f["kind"] == "heartbeat-ack" && f["nonce"] == "e2e-hb-99");
    assert_eq!(hb_ack["nonce"], "e2e-hb-99");

    // 3. Progressive disclosure: disable hides all dependent sections
    ipc.send_event("value_changed", json!({
        "control_id": "macropad_header",
        "action_id": "enable_toggle",
        "value": false
    }));
    let disabled_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && f["payload"]["children"].as_array().map(|c| c.len() == 1).unwrap_or(false)
    });
    assert_eq!(disabled_pane["payload"]["children"][0]["is_enabled"], false);

    ipc.send_event("value_changed", json!({
        "control_id": "macropad_header",
        "action_id": "enable_toggle",
        "value": true
    }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("devices_empty_section")
    });

    // 4. Attach Stream Deck MK.2 (USB HID) -> verify Reset/Wake [03,02], Brightness [03,08], 15 JPEG packets, & clean unassigned subpanel
    ipc.send_event("host_hid_event", json!({
        "kind": "device_attached",
        "device": {
            "device_key": "hid-0fd9-0080-00114000-000c",
            "name": "Stream Deck MK.2",
            "vendor_id": 4057,
            "product_id": 128,
            "usage_page": 12,
            "usage": 1,
            "transport": "usb_hid",
            "service_uuids": []
        }
    }));
    let reset_wake = ipc.recv_until(timeout, |f| {
        f["method"] == "hardware_hid_send_feature"
            && f["payload"]["payload"].as_array().map(|a| a.get(1) == Some(&json!(2))).unwrap_or(false)
    });
    assert_eq!(reset_wake["payload"]["device_key"], "hid-0fd9-0080-00114000-000c");

    ipc.recv_until(timeout, |f| {
        f["method"] == "hardware_hid_send_feature"
            && f["payload"]["payload"].as_array().map(|a| a.get(1) == Some(&json!(8))).unwrap_or(false)
    });

    // Receive real Baseline JPEG output packet (SOI FF D8 -> [255, 216] inside header+8)
    let first_lcd = ipc.recv_until(timeout, |f| f["method"] == "hardware_hid_send_output");
    let lcd_bytes = first_lcd["payload"]["payload"].as_array().unwrap();
    assert_eq!(lcd_bytes.len(), 1024);
    assert_eq!(lcd_bytes[8], json!(0xFF));
    assert_eq!(lcd_bytes[9], json!(0xD8));

    let sd_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && contains_node_type(&f["payload"], "navigation_link")
            && contains_node_type(&f["payload"], "interactive_key_map")
    });
    let sd_str = sd_pane["payload"].to_string();
    assert!(sd_str.contains("device_subpanel:elgato-streamdeck-mk2"));
    assert!(sd_str.contains("profile_subpanel:elgato-streamdeck-mk2:global"));
    assert!(sd_str.contains("device_calibration:elgato-streamdeck-mk2"));
    assert!(sd_str.contains("popover_tabs"));
    assert!(sd_str.contains("Single Press"));
    assert!(sd_str.contains("Dual Function"));
    assert!(sd_str.contains("\"chassis_style\":\"lcd_deck\""));
    assert!(!sd_str.contains("Cheat Sheet"));

    // 5. Simultaneously attach XP-Pen ACK05 via BLE GATT (`ble-`) + `ble_ready` -> emits `02 B0 04` to FFE0/0001!
    ipc.send_event("host_ble_event", json!({
        "kind": "device_attached",
        "device": {
            "device_key": "ble-ack05-uuid",
            "name": "Shortcut Remote",
            "vendor_id": 0,
            "product_id": 0,
            "transport": "bluetooth_le",
            "service_uuids": ["FFE0", "180F"]
        }
    }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "hardware_ble_write"
            && f["payload"]["service_uuid"] == "FFE0"
            && f["payload"]["payload"].as_array().map(|a| a.get(1) == Some(&json!(0xB0))).unwrap_or(false)
    });
    let dual_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && f["payload"].to_string().contains("device_subpanel:elgato-streamdeck-mk2")
            && f["payload"].to_string().contains("device_subpanel:xppen-ack05")
    });
    assert!(dual_pane["payload"].to_string().contains("\"chassis_style\":\"matte_remote\""));
    assert!(!dual_pane["payload"].to_string().contains("attached_device_picker"));

    ipc.send_event("host_ble_event", json!({
        "kind": "ble_ready",
        "device_key": "ble-ack05-uuid",
        "service_uuids": ["FFE0", "180F"]
    }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "hardware_ble_write"
            && f["payload"]["service_uuid"] == "FFE0"
    });

    // 6. Bind Stream Deck MK.2 Key 1 to Cmd+B via scoped profile/popover action, & K2 to an OpenFolder -> navigate into & back out of folder!
    ipc.send_event("value_changed", json!({
        "control_id": "primary_kind",
        "action_id": "dev:elgato-streamdeck-mk2:prof:global:ctrl:k1:primary_kind",
        "value": "shortcut"
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
    ipc.send_event("shortcut_changed", json!({
        "control_id": "primary_shortcut",
        "action_id": "dev:elgato-streamdeck-mk2:prof:global:ctrl:k1:primary_shortcut",
        "shortcut": { "display_string": "⌘B" }
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
    ipc.send_event("value_changed", json!({
        "control_id": "folder_kind",
        "action_id": "dev:elgato-streamdeck-mk2:prof:global:ctrl:k2:primary_kind",
        "value": "open_folder"
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");

    let mut mk2_press = vec![0u8; 20];
    mk2_press[0] = 0x01;
    mk2_press[2] = 0x0F;
    mk2_press[4] = 0x01; // Key 1 down -> Cmd+B
    ipc.send_event("host_hid_event", json!({
        "kind": "input_report",
        "device_key": "hid-0fd9-0080-00114000-000c",
        "packet": { "report_id": 1, "payload": mk2_press }
    }));
    let dispatched = ipc.recv_until(timeout, |f| f["method"] == "dispatch_input_action");
    assert_eq!(dispatched["payload"]["kind"], "shortcut");
    assert_eq!(dispatched["payload"]["key"], "b");
    assert_eq!(dispatched["payload"]["modifiers"], json!(["command"]));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");

    // Release K1, then press K2 -> enters folder_1 and updates Stream Deck LCDs + visual breadcrumb, then press K1 (auto Back) -> returns to root!
    mk2_press[4] = 0x00;
    ipc.send_event("host_hid_event", json!({
        "kind": "input_report",
        "device_key": "hid-0fd9-0080-00114000-000c",
        "packet": { "report_id": 1, "payload": mk2_press }
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");

    mk2_press[5] = 0x01; // Key 2 down -> enter folder_1
    ipc.send_event("host_hid_event", json!({
        "kind": "input_report",
        "device_key": "hid-0fd9-0080-00114000-000c",
        "packet": { "report_id": 1, "payload": mk2_press }
    }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("Root / Folder 1")
    });
    mk2_press[5] = 0x00;
    ipc.send_event("host_hid_event", json!({
        "kind": "input_report",
        "device_key": "hid-0fd9-0080-00114000-000c",
        "packet": { "report_id": 1, "payload": mk2_press }
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");

    mk2_press[18] = 0x01; // Key 15 (auto FolderBack on last slot) -> exits back to Root
    ipc.send_event("host_hid_event", json!({
        "kind": "input_report",
        "device_key": "hid-0fd9-0080-00114000-000c",
        "packet": { "report_id": 1, "payload": mk2_press }
    }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && !f["payload"].to_string().contains("Root / Folder 1")
    });

    // 7. Create a custom Xcode profile via UI actions + switch frontmost app -> ACK05 dispatches Cmd+B & byte-7 wheel!
    ipc.send_event("value_changed", json!({
        "control_id": "tpl",
        "action_id": "dev:xppen-ack05:pick_app_profile_template",
        "value": "com.apple.dt.Xcode"
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
    ipc.send_event("button_clicked", json!({ "action_id": "dev:xppen-ack05:add_app_profile" }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("profile_subpanel:xppen-ack05:xcode")
    });
    ipc.send_event("shortcut_changed", json!({
        "control_id": "xcode_k1",
        "action_id": "dev:xppen-ack05:prof:xcode:ctrl:k1:primary_shortcut",
        "shortcut": { "display_string": "⌘B" }
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
    ipc.send_event("value_changed", json!({
        "control_id": "orientation",
        "action_id": "dev:xppen-ack05:prof:xcode:orientation_changed",
        "value": "90"
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
    ipc.send_event("host_frontmost_app_changed", json!({
        "bundle_id": "com.apple.dt.Xcode",
        "app_name": "Xcode",
        "pid": 4242
    }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("\"id\":\"profile_subpanel:xppen-ack05:xcode\"")
    });

    // Press K1 & rotate byte-7 wheel (0x01) on BLE ACK05 -> dispatches Cmd+B + wheel CW action!
    ipc.send_event("host_ble_event", json!({
        "kind": "input_report",
        "device_key": "ble-ack05-uuid",
        "packet": { "report_id": 2, "payload": [2, 240, 1, 0, 0, 0, 0, 1, 0, 0] }
    }));
    let ack_dispatch = ipc.recv_until(timeout, |f| f["method"] == "dispatch_input_action");
    assert_eq!(ack_dispatch["payload"]["key"], "b");
    let ack_wheel_dispatch = ipc.recv_until(timeout, |f| f["method"] == "dispatch_input_action");
    assert_eq!(ack_wheel_dispatch["payload"]["kind"], "shortcut");
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");

    // 8. Scoped calibration keeps `device_subpanel:xppen-ack05` and `device_calibration:xppen-ack05` intact AND embeds live 3D calibration keymap
    ipc.send_event("button_clicked", json!({ "action_id": "dev:xppen-ack05:start_learning" }));
    let cal_started = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("learn_baseline_btn")
    });
    assert!(cal_started["payload"].to_string().contains("device_subpanel:xppen-ack05"));
    assert!(cal_started["payload"].to_string().contains("device_calibration:xppen-ack05"));
    assert!(cal_started["payload"].to_string().contains("macropad_calibration_keymap:xppen-ack05"));

    ipc.send_event("host_ble_event", json!({
        "kind": "input_report",
        "device_key": "ble-ack05-uuid",
        "packet": { "report_id": 2, "payload": [2, 240, 0, 0, 0, 0, 0, 0, 0, 0] }
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
    ipc.send_event("button_clicked", json!({ "action_id": "learn_next" }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");

    for idx in 0..11 {
        let b2 = if idx < 8 { 1u8 << idx } else { 0 };
        let b3 = if idx >= 8 { 1u8 << (idx - 8) } else { 0 };
        ipc.send_event("host_ble_event", json!({
            "kind": "input_report",
            "device_key": "ble-ack05-uuid",
            "packet": { "report_id": 2, "payload": [2, 240, b2, b3, 0, 0, 0, 0, 0, 0] }
        }));
        let cal_press = ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
        if idx == 0 {
            let s = cal_press["payload"].to_string();
            assert!(s.contains("macropad_calibration_keymap:xppen-ack05"));
            assert!(s.contains("\"is_active\":true"));
        }
        ipc.send_event("host_ble_event", json!({
            "kind": "input_report",
            "device_key": "ble-ack05-uuid",
            "packet": { "report_id": 2, "payload": [2, 240, 0, 0, 0, 0, 0, 0, 0, 0] }
        }));
        ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
    }
    ipc.send_event("host_ble_event", json!({
        "kind": "input_report",
        "device_key": "ble-ack05-uuid",
        "packet": { "report_id": 2, "payload": [2, 240, 0, 0, 0, 0, 0, 1, 0, 0] }
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
    ipc.send_event("button_clicked", json!({ "action_id": "learn_next" }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("learn_start_btn")
    });
    assert!(dir.join("devices").join("xppen-ack05.json").exists());

    // 8b. Floating 3D KeyMap overlay (using active Xcode profile) + nested folder trigger/back
    ipc.send_event("value_changed", json!({
        "control_id": "ack05_k2_kind",
        "action_id": "dev:xppen-ack05:prof:xcode:ctrl:k2:primary_kind",
        "value": "open_folder"
    }));
    ipc.recv_until(timeout, |f| {
        let s = f["payload"].to_string();
        f["method"] == "set_settings_pane" && s.contains("macropad_interactive_key_map:xppen-ack05:xcode") && s.contains("folder.fill")
    });

    ipc.send_event("button_clicked", json!({ "action_id": "overlay_toggle:xppen-ack05" }));
    let overlay_open = ipc.recv_until(timeout, |f| f["method"] == "set_keymap_overlay");
    assert_eq!(overlay_open["payload"]["id"], "macropad_overlay:xppen-ack05");
    assert_eq!(overlay_open["payload"]["subtitle"], "com.apple.dt.Xcode");
    assert_eq!(overlay_open["payload"]["dismiss_action_id"], "overlay_dismiss:xppen-ack05");
    assert_eq!(overlay_open["payload"]["physical_width_mm"], json!(127.55));
    assert_eq!(overlay_open["payload"]["physical_height_mm"], json!(70.49));
    assert_eq!(overlay_open["payload"]["breadcrumb"], json!(["Xcode"]));
    assert_eq!(overlay_open["payload"]["can_go_back"], false);

    ipc.send_event("button_clicked", json!({ "action_id": "overlay_trigger:xppen-ack05:k2" }));
    let overlay_folder = ipc.recv_until(timeout, |f| {
        f["method"] == "set_keymap_overlay" && f["payload"]["can_go_back"] == json!(true)
    });
    assert_eq!(overlay_folder["payload"]["back_action_id"], "overlay_back:xppen-ack05");

    ipc.send_event("button_clicked", json!({ "action_id": "overlay_back:xppen-ack05" }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_keymap_overlay" && f["payload"]["can_go_back"] == json!(false)
    });

    ipc.send_event("button_clicked", json!({ "action_id": "overlay_dismiss:xppen-ack05" }));
    ipc.recv_until(timeout, |f| f["method"] == "clear_keymap_overlay");

    // 9. Clean terminate & verify offline preview retains persisted 90° orientation per device
    assert_eq!(ipc.terminate(), 0);

    let mut ipc2 = IpcHarness::spawn(&dir);
    let restarted = ipc2.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("devices_empty_section")
    });
    assert!(!contains_node_type(&restarted["payload"], "interactive_key_map"));

    ipc2.send_event("button_clicked", json!({ "action_id": "toggle_offline_preview" }));
    let previewed = ipc2.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && f["payload"].to_string().contains("\"orientation_degrees\":90")
            && contains_node_type(&f["payload"], "interactive_key_map")
    });
    assert!(!previewed["payload"].to_string().contains("Key Bank"));
    assert!(previewed["payload"].to_string().contains("device_subpanel:elgato-streamdeck-mk2"));

    // 10. Create Virtual Pad -> bind custom icon + paginated folder -> verify overlay + ring targets over IPC
    ipc2.send_event("value_changed", json!({
        "control_id": "virtual_pad_name_input",
        "action_id": "draft_virtual_pad_name",
        "value": "Deck Virtual"
    }));
    ipc2.send_event("value_changed", json!({
        "control_id": "virtual_pad_preset_picker",
        "action_id": "draft_virtual_pad_preset",
        "value": "4x3"
    }));
    ipc2.send_event("button_clicked", json!({ "action_id": "add_virtual_pad" }));
    ipc2.recv_until(timeout, |f| {
        f["method"] == "set_ring_targets" && f["payload"].to_string().contains("overlay_toggle:virtual-1")
    });

    ipc2.send_event("value_changed", json!({
        "control_id": "k2_icon",
        "action_id": "dev:virtual-1:prof:global:ctrl:k2:icon",
        "value": "iconpack://bootstrap/music-note-beamed"
    }));
    ipc2.recv_until(timeout, |f| {
        f["method"] == "render_icon_tiles" && f["payload"].to_string().contains("iconpack://bootstrap/music-note-beamed")
    });

    ipc2.send_event("button_clicked", json!({ "action_id": "overlay_toggle:virtual-1" }));
    let vpad_overlay = ipc2.recv_until(timeout, |f| {
        f["method"] == "set_keymap_overlay" && f["payload"]["id"] == "macropad_overlay:virtual-1"
    });
    assert_eq!(vpad_overlay["payload"]["title"], "Deck Virtual");
    assert_eq!(vpad_overlay["payload"]["title_placement"], "top_center");

    assert_eq!(ipc2.terminate(), 0);

    let _ = std::fs::remove_dir_all(&dir);
}
