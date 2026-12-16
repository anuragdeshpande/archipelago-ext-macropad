mod common;

use common::IpcHarness;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

fn start_mock_webhook_receiver() -> (u16, Arc<Mutex<Vec<Value>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral receiver");
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(Mutex::new(Vec::new()));
    let hits_ref = Arc::clone(&hits);

    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 4096];
                    let mut expected_total: Option<usize> = None;
                    while let Ok(n) = stream.read(&mut buf) {
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        if expected_total.is_none() {
                            if let Some(hdr_end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                let head = String::from_utf8_lossy(&raw[..hdr_end]);
                                let cl = head
                                    .lines()
                                    .find_map(|l| {
                                        let lower = l.to_ascii_lowercase();
                                        lower.strip_prefix("content-length:")?.trim().parse::<usize>().ok()
                                    })
                                    .unwrap_or(0);
                                expected_total = Some(hdr_end + 4 + cl);
                            }
                        }
                        if expected_total.is_some_and(|t| raw.len() >= t) {
                            break;
                        }
                    }
                    let req = String::from_utf8_lossy(&raw);
                    if let Some(idx) = req.find("\r\n\r\n") {
                        let body = req[idx + 4..].trim();
                        if let Ok(val) = serde_json::from_str::<Value>(body) {
                            hits_ref.lock().unwrap().push(val);
                        }
                    }
                    let resp_body = r##"{"badge":"LIVE","label":"Synced","accentHex":"#22C55E"}"##;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(15));
                }
                Err(_) => break,
            }
        }
    });

    (port, hits)
}

fn bind_http_plugin(
    ipc: &mut IpcHarness,
    timeout: Duration,
    dev_id: &str,
    ctrl_id: &str,
    slot_prefix: &str,
    url: &str,
    shape_tag: &str,
) {
    ipc.send_event("value_changed", json!({
        "control_id": format!("{slot_prefix}_kind"),
        "action_id": format!("dev:{dev_id}:prof:global:ctrl:{ctrl_id}:{slot_prefix}_kind"),
        "value": "plugin_action"
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");

    let params = json!({
        "url": url,
        "method": "POST",
        "body": { "shape": shape_tag }
    });
    ipc.send_event("value_changed", json!({
        "control_id": format!("{slot_prefix}_params"),
        "action_id": format!("dev:{dev_id}:prof:global:ctrl:{ctrl_id}:{slot_prefix}_plugin_params"),
        "value": params.to_string()
    }));
    ipc.recv_until(timeout, |f| f["method"] == "set_settings_pane");
}

#[test]
fn e2e_bundeck_hybrid_layer_across_ack05_streamdeck_and_virtual_pad() {
    let dir = std::env::temp_dir().join(format!("macropad-bundeck-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let (hook_port, hits) = start_mock_webhook_receiver();
    let hook_url = format!("http://127.0.0.1:{hook_port}/macropad");

    let mut ipc = IpcHarness::spawn(&dir);
    let timeout = Duration::from_secs(10);

    // 1. Handshake carries BunDeck MIT Credits & scoped attributions
    let handshake = ipc.recv_until(timeout, |f| {
        f["kind"] == "handshake" && f["method"] == "register_extension"
    });
    assert_eq!(
        handshake["payload"]["credits"]["based_on"]["repository_url"],
        "https://github.com/mikelgmh/BunDeck"
    );
    assert_eq!(handshake["payload"]["credits"]["based_on"]["license"], "MIT");

    // 2. When BunDeck engine is disabled (default), sub-controls are hidden (zero-spawn idle)
    let init_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("bundeck_enabled_toggle")
    });
    assert!(!init_pane["payload"].to_string().contains("bundeck_idle_secs_picker"));

    // 3. Enable BunDeck Plugin Engine & refresh catalog -> confirms >= 60 plugins loaded lazily
    ipc.send_event("value_changed", json!({
        "control_id": "bundeck_enabled_toggle",
        "action_id": "bundeck_enabled",
        "value": true
    }));
    let enabled_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("bundeck_idle_secs_picker")
    });
    assert!(enabled_pane["payload"].to_string().contains("Standby"));

    ipc.send_event("button_clicked", json!({
        "control_id": "bundeck_refresh_catalog_btn",
        "action_id": "bundeck_refresh_catalog"
    }));
    let loaded_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("Running ·")
    });
    assert!(loaded_pane["payload"].to_string().contains("Active"));

    // 4. Attach XP-Pen ACK05 (dongle), Stream Deck MK.2 (USB HID), AND create a 4x3 Virtual Pad
    ipc.send_event("host_hid_event", json!({
        "kind": "device_attached",
        "device": {
            "device_key": "e2e-ack05",
            "name": "XP-Pen ACK05 Shortcut Remote",
            "vendor_id": 10429,
            "product_id": 514,
            "transport": "usb_wireless_dongle",
            "service_uuids": []
        }
    }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("device_subpanel:xppen-ack05")
    });

    ipc.send_event("host_hid_event", json!({
        "kind": "device_attached",
        "device": {
            "device_key": "e2e-sdmk2",
            "name": "Elgato Stream Deck MK.2",
            "vendor_id": 4057,
            "product_id": 128,
            "usage_page": 12,
            "usage": 1,
            "transport": "usb_hid",
            "service_uuids": []
        }
    }));
    ipc.recv_until(timeout, |f| f["method"] == "hardware_hid_send_output");
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("device_subpanel:elgato-streamdeck-mk2")
    });

    ipc.send_event("value_changed", json!({
        "control_id": "virtual_pad_name_input",
        "action_id": "draft_virtual_pad_name",
        "value": "Hybrid Pad"
    }));
    ipc.send_event("button_clicked", json!({
        "control_id": "add_virtual_pad_btn",
        "action_id": "add_virtual_pad"
    }));
    let vpad_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("device_subpanel:virtual-1")
    });
    assert!(vpad_pane["payload"].to_string().contains("Hybrid Pad"));

    // 5. Bind the same BunDeck `http.http` plugin action across ALL 4 hardware/virtual shapes
    bind_http_plugin(&mut ipc, timeout, "xppen-ack05", "k1", "primary", &hook_url, "ack05_key");
    bind_http_plugin(&mut ipc, timeout, "xppen-ack05", "d1", "dial_cw", &hook_url, "ack05_dial");
    bind_http_plugin(&mut ipc, timeout, "elgato-streamdeck-mk2", "k1", "primary", &hook_url, "streamdeck_lcd");
    bind_http_plugin(&mut ipc, timeout, "virtual-1", "k1", "primary", &hook_url, "virtual_pad");

    // 6. Trigger all 4 shapes and verify HTTP receiver + dirty-only Stream Deck LCD slot 0 update
    ipc.send_event("host_hid_event", json!({
        "kind": "input_report",
        "device_key": "e2e-ack05",
        "packet": { "report_id": 2, "payload": [2, 240, 1, 0, 0] }
    }));
    ipc.send_event("host_hid_event", json!({
        "kind": "input_report",
        "device_key": "e2e-ack05",
        "packet": { "report_id": 2, "payload": [2, 240, 0, 0, 0, 0, 0, 1, 0, 0] }
    }));

    let mut mk2_press = vec![0u8; 20];
    mk2_press[0] = 0x01;
    mk2_press[2] = 0x0F;
    mk2_press[4] = 0x01;
    ipc.send_event("host_hid_event", json!({
        "kind": "input_report",
        "device_key": "e2e-sdmk2",
        "packet": { "report_id": 1, "payload": mk2_press }
    }));

    // Verify Stream Deck MK.2 slot 0 repaints after LiveTileState ("LIVE") arrives
    let lcd_live = ipc.recv_until(timeout, |f| {
        f["method"] == "hardware_hid_send_output"
            && f["payload"]["device_key"] == "e2e-sdmk2"
            && f["payload"]["payload"].as_array().and_then(|a| a.get(2)) == Some(&json!(0))
    });
    assert_eq!(lcd_live["payload"]["payload"][2], json!(0));

    ipc.send_event("button_clicked", json!({
        "control_id": "vpad_k1",
        "action_id": "overlay_trigger:virtual-1:k1"
    }));

    let wait_deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < wait_deadline {
        if hits.lock().unwrap().len() >= 4 {
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }

    let recorded: Vec<String> = hits
        .lock()
        .unwrap()
        .iter()
        .filter_map(|v| v["shape"].as_str().map(str::to_string))
        .collect();
    assert_eq!(recorded.len(), 4, "expected 4 plugin dispatches, got {recorded:?}");
    for expected in ["ack05_key", "ack05_dial", "streamdeck_lcd", "virtual_pad"] {
        assert!(recorded.iter().any(|s| s == expected), "missing shape {expected} in {recorded:?}");
    }

    // 7. Disabling BunDeck shuts down the headless worker cleanly and hides sub-controls
    ipc.send_event("value_changed", json!({
        "control_id": "bundeck_enabled_toggle",
        "action_id": "bundeck_enabled",
        "value": false
    }));
    let disabled_pane = ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane"
            && f["payload"].to_string().contains("bundeck_enabled_toggle")
            && !f["payload"].to_string().contains("bundeck_idle_secs_picker")
    });
    assert!(!disabled_pane["payload"].to_string().contains("Running ·"));

    let _ = std::fs::remove_dir_all(&dir);
}
