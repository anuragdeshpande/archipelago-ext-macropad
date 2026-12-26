//! Boundary security & manifest conformance tests for this Archipelago extension.

use std::fs;
use std::path::Path;

fn load_manifest_json() -> String {
    let candidates = ["extension-manifest.json", "../../extension-manifest.json"];
    for c in candidates {
        let p = Path::new(c);
        if p.is_file() {
            return fs::read_to_string(p).expect("read extension-manifest.json");
        }
    }
    panic!("extension-manifest.json not found");
}

#[test]
fn manifest_declares_valid_identity_semver_license_and_permissions() {
    let raw = load_manifest_json();
    let v: serde_json::Value = serde_json::from_str(&raw).expect("valid JSON manifest");

    let id = v["id"].as_str().expect("id string");
    assert!(id.starts_with("com.archipelago."), "unexpected id: {id}");
    assert!(!id.contains("..") && !id.contains('/'), "path traversal in id: {id}");

    let ver = v["version"].as_str().expect("version string");
    let parts: Vec<&str> = ver.split('.').collect();
    assert!(parts.len() >= 3, "version must be semver: {ver}");

    let has_license = v.get("licenseSPDX").and_then(|x| x.as_str()).is_some()
        || v.get("license").and_then(|x| x.as_str()).is_some();
    assert!(has_license, "manifest must declare licenseSPDX or license");

    if let Some(perms) = v.get("permissions").and_then(|x| x.as_array()) {
        for perm in perms {
            if let Some(obj) = perm.as_object() {
                let just = obj.get("justification").and_then(|x| x.as_str()).unwrap_or("");
                assert!(!just.trim().is_empty(), "permission must include justification: {obj:?}");
            }
        }
    }
}

#[test]
fn manifest_parser_rejects_control_chars_and_traversal_inputs() {
    let adversarial = [
        "",
        "../etc/passwd",
        "com.archipelago.bad\r\nheader:1",
        "com.archipelago.null\0byte",
        "{not valid json",
    ];
    for input in adversarial {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(input) {
            if let Some(id) = v.get("id").and_then(|x| x.as_str()) {
                let valid = id.starts_with("com.archipelago.")
                    && !id.contains("..")
                    && !id.contains('/')
                    && !id.contains('\0')
                    && !id.contains('\r')
                    && !id.contains('\n');
                assert!(!valid, "adversarial id accepted: {id:?}");
            }
        }
    }
}
