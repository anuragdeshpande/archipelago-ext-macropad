mod common;

use common::IpcHarness;
use serde_json::json;
use std::time::Duration;

#[test]
fn closed_overlay_dial_scroll_burst_emits_25_scrolls_and_zero_settings_pane_syncs() {
    let dir = std::env::temp_dir().join(format!("macropad-scroll-budget-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let mut ipc = IpcHarness::spawn(&dir);
    let timeout = Duration::from_secs(4);
    ipc.recv_until(timeout, |f| f["method"] == "hardware_rescan");

    // Clean default config starts with global enabled=false; turn it on before dispatching dial actions.
    ipc.send_event("value_changed", json!({
        "control_id": "macropad_header",
        "action_id": "enable_toggle",
        "value": true
    }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("devices_empty_section")
    });

    ipc.send_event("host_hid_event", json!({
        "kind": "device_attached",
        "device": {
            "device_key": "hid-28bd-0202-011cb415-0001",
            "name": "Shortcut Remote",
            "vendor_id": 0x28BD,
            "product_id": 0x0202,
            "usage_page": 1,
            "usage": 6,
            "transport": "bluetooth_le",
            "service_uuids": []
        }
    }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("xppen-ack05")
    });

    // Cycle dial mode once: w1 (Zoom) -> w2 (Scroll), and drain through trailing set_ring_targets.
    ipc.send_event("button_clicked", json!({ "action_id": "dev:xppen-ack05:cycle_dial_mode" }));
    ipc.recv_until(timeout, |f| {
        f["method"] == "set_settings_pane" && f["payload"].to_string().contains("Scroll")
    });
    ipc.recv_until(timeout, |f| f["method"] == "set_ring_targets");

    // Send 25 rapid CW dial detents with overlay CLOSED, followed by one explicit settings-sync barrier.
    for _ in 0..25 {
        ipc.send_event("host_hid_event", json!({
            "kind": "input_report",
            "device_key": "hid-28bd-0202-011cb415-0001",
            "packet": { "report_id": 2, "payload": [2, 0xF0, 0, 0, 0, 0, 0, 0x01, 0, 0] }
        }));
    }
    ipc.send_event("button_clicked", json!({ "action_id": "clear_diagnostics" }));

    let mut scroll_dispatches = 0usize;
    let mut settings_during_burst = 0usize;
    let mut seen_methods = Vec::new();
    ipc.recv_until(timeout, |f| {
        let method = f["method"].as_str().unwrap_or("<none>");
        seen_methods.push(format!(
            "{method}:{}:{}:{}",
            f["payload"]["kind"].as_str().unwrap_or(""),
            f["payload"]["operation"].as_str().unwrap_or(""),
            f["payload"]["key"].as_str().unwrap_or("")
        ));
        if method == "dispatch_input_action"
            && f["payload"]["kind"] == "mouse"
            && f["payload"]["operation"] == "scroll_down"
        {
            scroll_dispatches += 1;
        } else if method == "set_settings_pane" {
            settings_during_burst += 1;
            return true;
        }
        false
    });

    assert_eq!(
        settings_during_burst, 1,
        "Only the trailing clear_diagnostics barrier should emit set_settings_pane; seen={seen_methods:?}"
    );
    assert_eq!(
        scroll_dispatches, 25,
        "All 25 closed-overlay CW dial detents must flush 1:1 as scroll_down dispatch_input_action frames; seen={seen_methods:?}"
    );

    assert_eq!(ipc.terminate(), 0);
    let _ = std::fs::remove_dir_all(&dir);
}
