use crate::model::{DeviceDefinition, MacroPadConfig};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use thiserror::Error;

const ENV_CONFIG_DIR: &str = "ARCHIPELAGO_MACROPAD_CONFIG_DIR";
const EXTENSION_ID: &str = "com.archipelago.macropad";

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Configuration validation failed: {0}")]
    Validation(String),
}

/// Atomic JSON persistence store for `MacroPadConfig` and user-learned `DeviceDefinition`s.
#[derive(Debug, Clone)]
pub struct ConfigStore {
    root_dir: PathBuf,
}

impl ConfigStore {
    /// Resolves the storage directory from `ARCHIPELAGO_MACROPAD_CONFIG_DIR` or OS defaults.
    pub fn from_env_or_default() -> Self {
        if let Ok(custom) = std::env::var(ENV_CONFIG_DIR) {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                return Self {
                    root_dir: PathBuf::from(trimmed),
                };
            }
        }
        Self {
            root_dir: default_platform_storage_dir(),
        }
    }

    pub fn with_dir(root_dir: impl Into<PathBuf>) -> Self {
        Self {
            root_dir: root_dir.into(),
        }
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    pub fn config_path(&self) -> PathBuf {
        self.root_dir.join("config.json")
    }

    pub fn learned_devices_dir(&self) -> PathBuf {
        self.root_dir.join("devices")
    }

    pub fn load_config(&self) -> Result<MacroPadConfig, StorageError> {
        let path = self.config_path();
        if !path.exists() {
            return Ok(MacroPadConfig::default());
        }
        let raw = fs::read_to_string(path)?;
        parse_and_migrate_config(&raw)
    }

    pub fn save_config(&self, config: &MacroPadConfig) -> Result<(), StorageError> {
        let json = serde_json::to_string_pretty(config)?;
        atomic_write(&self.config_path(), json.as_bytes())
    }

    pub fn export_config_json(&self, config: &MacroPadConfig) -> Result<String, StorageError> {
        Ok(serde_json::to_string_pretty(config)?)
    }

    pub fn import_config_json(&self, raw_json: &str) -> Result<MacroPadConfig, StorageError> {
        let config = parse_and_migrate_config(raw_json)?;
        self.save_config(&config)?;
        Ok(config)
    }

    pub fn reset_to_defaults(&self) -> Result<MacroPadConfig, StorageError> {
        let defaults = MacroPadConfig::default();
        self.save_config(&defaults)?;
        Ok(defaults)
    }

    pub fn save_learned_device(&self, device: &DeviceDefinition) -> Result<PathBuf, StorageError> {
        device.validate().map_err(StorageError::Validation)?;
        let safe_id: String = device
            .id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        let path = self.learned_devices_dir().join(format!("{safe_id}.json"));
        let json = serde_json::to_string_pretty(device)?;
        atomic_write(&path, json.as_bytes())?;
        Ok(path)
    }

    pub fn load_learned_devices(&self) -> Result<Vec<DeviceDefinition>, StorageError> {
        let dir = self.learned_devices_dir();
        if !dir.exists() {
            return Ok(Vec::new());
        }
        let mut devices = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) == Some("json") {
                let raw = fs::read_to_string(&path)?;
                let device: DeviceDefinition = serde_json::from_str(&raw)?;
                if device.validate().is_ok() {
                    devices.push(device);
                }
            }
        }
        devices.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(devices)
    }
}

fn parse_and_migrate_config(raw: &str) -> Result<MacroPadConfig, StorageError> {
    let mut root: serde_json::Value = serde_json::from_str(raw)?;
    let schema_ver = root.get("schema_version").and_then(|v| v.as_u64()).unwrap_or(0);
    if schema_ver < 2 {
        // v1 -> v2 migration drops old global demo profiles so each physical device initializes cleanly.
        if let Some(obj) = root.as_object_mut() {
            obj.insert("schema_version".into(), serde_json::json!(2));
            obj.insert("devices".into(), serde_json::json!({}));
        }
    } else if let Some(devices) = root.get_mut("devices").and_then(|d| d.as_object_mut()) {
        for dev in devices.values_mut() {
            let legacy_orient = dev.get("orientation_degrees").and_then(|v| v.as_u64()).unwrap_or(0);
            if let Some(profiles) = dev.get_mut("profiles").and_then(|p| p.as_array_mut()) {
                for prof in profiles.iter_mut() {
                    migrate_legacy_profile_json(prof, legacy_orient);
                }
            }
        }
    }

    let mut config: MacroPadConfig = serde_json::from_value(root)?;
    for dev_cfg in config.devices.values_mut() {
        if dev_cfg.profiles.is_empty() {
            dev_cfg.profiles.push(crate::model::presets::default_clean_global_profile(false));
        }
        if !dev_cfg.profiles.iter().any(|p| p.id == dev_cfg.active_profile_id) {
            dev_cfg.active_profile_id = dev_cfg.profiles[0].id.clone();
        }
        for p in &mut dev_cfg.profiles {
            p.orientation_degrees = (p.orientation_degrees % 360) / 90 * 90;
        }
        dev_cfg.display_brightness = dev_cfg.display_brightness.min(100);
    }
    if config.hold_threshold_ms < 100 {
        config.hold_threshold_ms = 100;
    }
    config.overlay_popover_edge = match config.overlay_popover_edge.trim().to_ascii_lowercase().as_str() {
        "bottom" => "bottom".into(),
        "left" => "left".into(),
        "right" => "right".into(),
        _ => "top".into(),
    };
    Ok(config)
}

fn migrate_legacy_profile_json(prof: &mut serde_json::Value, legacy_orient: u64) {
    let Some(obj) = prof.as_object_mut() else { return; };
    if !obj.contains_key("orientation_degrees") {
        obj.insert("orientation_degrees".into(), serde_json::json!(legacy_orient));
    }
    if !obj.contains_key("bindings") {
        let active_lid = obj.get("active_layer_id").and_then(|v| v.as_str()).unwrap_or("g1").to_string();
        let mut merged: Vec<serde_json::Value> = Vec::new();
        let mut seen_ids = std::collections::HashSet::new();
        if let Some(layers) = obj.get("layers").and_then(|v| v.as_array()) {
            let active = layers.iter().find(|l| l.get("id").and_then(|v| v.as_str()) == Some(active_lid.as_str()));
            for layer in active.into_iter().chain(layers.iter()) {
                if let Some(bindings) = layer.get("bindings").and_then(|v| v.as_array()) {
                    for b in bindings {
                        let cid = b.get("control_id").and_then(|v| v.as_str()).unwrap_or("");
                        let is_disabled = b.get("primary_action").and_then(|a| a.get("kind")).and_then(|k| k.as_str()) == Some("disabled");
                        if !cid.is_empty() && seen_ids.insert(cid.to_string()) && (!is_disabled || Some(layer) == active) {
                            merged.push(b.clone());
                        }
                    }
                }
            }
        }
        obj.insert("bindings".into(), serde_json::Value::Array(merged));
    }
    scrub_legacy_switch_layer(obj.get_mut("bindings"));
    if let Some(folders) = obj.get_mut("folders").and_then(|v| v.as_object_mut()) {
        for f in folders.values_mut() {
            scrub_legacy_switch_layer(f.get_mut("bindings"));
        }
    }
}

fn scrub_legacy_switch_layer(bindings_val: Option<&mut serde_json::Value>) {
    let Some(arr) = bindings_val.and_then(|v| v.as_array_mut()) else { return; };
    for b in arr {
        for slot in ["primary_action", "hold_action"] {
            if let Some(act) = b.get_mut(slot) {
                if act.get("kind").and_then(|k| k.as_str()) == Some("switch_layer") {
                    *act = serde_json::json!({ "kind": "disabled" });
                }
            }
        }
    }
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), StorageError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        ".{}.tmp.{}",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);
    {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    fs::rename(&tmp_path, path)?;
    Ok(())
}

fn default_platform_storage_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("Archipelago")
                .join("Extensions")
                .join(EXTENSION_ID);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata)
                .join("Archipelago")
                .join("Extensions")
                .join(EXTENSION_ID);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home)
            .join(".config")
            .join("archipelago")
            .join("extensions")
            .join(EXTENSION_ID);
    }
    PathBuf::from(".archipelago-macropad")
}
