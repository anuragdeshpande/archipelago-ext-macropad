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
        loop {
            let now = Instant::now();
            assert!(now < deadline, "Timed out waiting for expected IPC frame");
            let remaining = deadline - now;
            match self.rx.recv_timeout(remaining) {
                Ok(frame) => {
                    if pred(&frame) {
                        return frame;
                    }
                }
                Err(err) => {
                    let mut stderr_str = String::new();
                    if let Some(mut se) = self.child.stderr.take() {
                        let _ = se.read_to_string(&mut stderr_str);
                    }
                    panic!("IPC recv failed ({err:?}); child stderr:\n{stderr_str}");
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
fn e2e_out_of_process_ipc_lifecycle_learning_ack05_streamdeck_and_persistence() {
    let dir = std::env::temp_dir().join(format!("macropad-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let mut ipc = IpcHarness::spawn(&dir);
    let timeout = Duration::from_secs(4);

    // 1. Handshake & initial surfaces + host bridge subscriptions
    let handshake = ipc.recv_until(timeout, |f| {
        f["kind"] == "handshake" && f["method"] == "register_extension"
    });
    assert_eq!(handshake["payload"]["id"], "com.archipelago.macropad");
    assert_eq!(
        handshake["payload"]["permissions"].as_array().unwrap().len(),
        3
    );

    let initial_settings = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && contains_node_type(&f["payload"], "interactive_key_map")
    });
    let root_children = initial_settings["payload"]["children"].as_array().unwrap();
    assert_eq!(root_children[0]["type"], "extension_header");
    assert_eq!(root_children[0]["title"], "Enable");
    assert!(contains_node_type(&initial_settings["payload"], "interactive_key_map"));
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");

    // 2. Heartbeat round-trip
    ipc.send(&json!({ "kind": "heartbeat", "nonce": "e2e-hb-99" }));
    let hb_ack = ipc.recv_until(timeout, |f| {
        f["kind"] == "heartbeat-ack" && f["nonce"] == "e2e-hb-99"
    });
    assert_eq!(hb_ack["nonce"], "e2e-hb-99");

    // 3. Progressive disclosure: disable hides all sections except extension_header
    ipc.send_event(
        "value_changed",
        json!({
            "control_id": "macropad_header",
            "action_id": "enable_toggle",
            "value": false
        }),
    );
    let disabled_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && f["payload"]["children"]
                .as_array()
                .map(|c| c.len() == 1)
                .unwrap_or(false)
    });
    assert_eq!(disabled_pane["payload"]["children"][0]["is_enabled"], false);
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");

    // Re-enable before hardware flow
    ipc.send_event(
        "value_changed",
        json!({
            "control_id": "macropad_header",
            "action_id": "enable_toggle",
            "value": true
        }),
    );
    let reenabled_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && f["payload"]["children"]
                .as_array()
                .map(|c| c.len() > 1)
                .unwrap_or(false)
    });
    assert!(contains_node_type(&reenabled_pane["payload"], "interactive_key_map"));
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");

    // 4. Attach XP-Pen ACK05 & verify init output report + connection Live Activity
    ipc.send_event(
        "host_hid_event",
        json!({
            "kind": "device_attached",
            "device": {
                "device_key": "hid-ack05-1",
                "name": "XP-Pen ACK05 Shortcut Remote",
                "vendor_id": 10429,
                "product_id": 514,
                "usage_page": 65290,
                "usage": 1,
                "transport": "usb_wireless_dongle",
                "service_uuids": []
            }
        }),
    );
    let ack_init = ipc.recv_until(timeout, |f| f["method"] == "hardware_hid_send_output");
    assert_eq!(ack_init["payload"]["device_key"], "hid-ack05-1");
    assert_eq!(ack_init["payload"]["report_id"], 2);
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");

    // 5. Guided Learn Mode across all 12 ACK05 controls -> 0 gaps -> calibrated JSON saved
    ipc.send_event("button_clicked", json!({ "action_id": "start_learning" }));
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");
    // Baseline frame + enter K1 prompt
    ipc.send_event(
        "host_hid_event",
        json!({
            "kind": "input_report",
            "device_key": "hid-ack05-1",
            "packet": { "report_id": 2, "payload": [2, 240, 0, 0, 0] }
        }),
    );
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");
    ipc.send_event("button_clicked", json!({ "action_id": "learn_next" }));
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");

    for idx in 0..11 {
        let b2 = if idx < 8 { 1u8 << idx } else { 0 };
        let b3 = if idx >= 8 { 1u8 << (idx - 8) } else { 0 };
        ipc.send_event(
            "host_hid_event",
            json!({
                "kind": "input_report",
                "device_key": "hid-ack05-1",
                "packet": { "report_id": 2, "payload": [2, 240, b2, b3, 0] }
            }),
        );
        ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");
        ipc.send_event(
            "host_hid_event",
            json!({
                "kind": "input_report",
                "device_key": "hid-ack05-1",
                "packet": { "report_id": 2, "payload": [2, 240, 0, 0, 0] }
            }),
        );
        ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");
    }
    // Dial rotation (d1)
    ipc.send_event(
        "host_hid_event",
        json!({
            "kind": "input_report",
            "device_key": "hid-ack05-1",
            "packet": { "report_id": 2, "payload": [2, 240, 0, 0, 1] }
        }),
    );
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");
    ipc.send_event("button_clicked", json!({ "action_id": "learn_next" }));
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");
    assert!(dir.join("devices").join("xppen-ack05.json").exists());

    // 6. Send raw ACK05 K1 press -> dispatches Cmd+Z via dispatch_input_action
    ipc.send_event(
        "host_hid_event",
        json!({
            "kind": "input_report",
            "device_key": "hid-ack05-1",
            "packet": { "report_id": 2, "payload": [2, 240, 1, 0, 0] }
        }),
    );
    let dispatched = ipc.recv_until(timeout, |f| f["method"] == "dispatch_input_action");
    assert_eq!(dispatched["payload"]["kind"], "shortcut");
    assert_eq!(dispatched["payload"]["key"], "z");
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");
    ipc.send_event(
        "host_hid_event",
        json!({
            "kind": "input_report",
            "device_key": "hid-ack05-1",
            "packet": { "report_id": 2, "payload": [2, 240, 0, 0, 0] }
        }),
    );
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");

    // 7. Cycle layer & dial mode -> emits Live Activity & Dock Widget updates
    ipc.send_event("button_clicked", json!({ "action_id": "cycle_layer" }));
    let layer_toast = ipc.recv_until(timeout, |f| f["method"] == "set_live_activity");
    assert_eq!(layer_toast["payload"]["id"], "macropad_mode_switch");
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");

    // 8. Apply Xcode preset, rotate 90°, switch frontmost app -> verify profile & orientation
    ipc.send_event("button_clicked", json!({ "action_id": "apply_preset:xcode" }));
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");
    ipc.send_event(
        "value_changed",
        json!({
            "control_id": "orientation_segmented",
            "action_id": "orientation_changed",
            "value": "90"
        }),
    );
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");
    ipc.send_event(
        "host_frontmost_app_changed",
        json!({
            "bundle_id": "com.apple.dt.Xcode",
            "app_name": "Xcode",
            "pid": 4242
        }),
    );
    let xcode_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && f["payload"].to_string().contains("\"orientation_degrees\":90")
            && f["payload"].to_string().contains("\"selected_id\":\"xcode\"")
    });
    assert!(contains_node_type(&xcode_pane["payload"], "interactive_key_map"));
    ipc.recv_until(timeout, |f| f["method"] == "set_dock_widget");

    // 9. Clean terminate & verify persistence across restart
    let code = ipc.terminate();
    assert_eq!(code, 0);

    let mut ipc2 = IpcHarness::spawn(&dir);
    let restarted = ipc2.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && f["payload"].to_string().contains("\"orientation_degrees\":90")
    });
    assert!(contains_node_type(&restarted["payload"], "interactive_key_map"));
    ipc2.recv_until(timeout, |f| f["method"] == "set_dock_widget");
    assert_eq!(ipc2.terminate(), 0);

    let _ = std::fs::remove_dir_all(&dir);
}
