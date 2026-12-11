use crate::devices::{
    decode_base64, is_virtual_device_id, next_virtual_pad_id, virtual_pad_blueprint,
    virtual_pad_preset_dimensions, VirtualPadDefinition,
};
use crate::extension::{MacroPadState, SyncMask};
use crate::model::{GlobalHotkeyBinding, PadNamePlacement};
use archipelago_sdk::traits::Context;
use serde_json::{json, Value};
use std::collections::HashSet;

impl MacroPadState {
    /// Creates a new unlimited Virtual Pad with default Top Center name placement.
    pub fn add_virtual_pad(&mut self, name_raw: &str, preset_raw: &str) -> SyncMask {
        let trimmed = name_raw.trim();
        let name = if trimmed.is_empty() {
            format!("Virtual Pad {}", self.config.virtual_pads.len() + 1)
        } else {
            trimmed.to_string()
        };
        let (rows, cols) = virtual_pad_preset_dimensions(preset_raw);
        let id = next_virtual_pad_id(&self.config.virtual_pads);
        let vpad = VirtualPadDefinition {
            id: id.clone(),
            name: name.clone(),
            rows,
            cols,
        };
        let bp = virtual_pad_blueprint(&vpad);
        self.config.virtual_pads.push(vpad);
        let cfg = self.config.ensure_device_config(&bp);
        cfg.custom_name = Some(name.clone());
        cfg.name_placement = PadNamePlacement::TopCenter;
        self.draft_virtual_pad.0.clear();
        self.log_trace(format!("VIRTUAL PAD created {id} ('{name}', {cols}x{rows})"));
        SyncMask::ALL
    }

    /// Duplicates an existing Virtual Pad and its profile/folder bindings (excluding duplicate global hotkeys).
    pub fn duplicate_virtual_pad(&mut self, dev_id: &str) -> SyncMask {
        if !is_virtual_device_id(dev_id) {
            return SyncMask::NONE;
        }
        let Some(orig) = self.config.virtual_pads.iter().find(|p| p.id == dev_id).cloned() else {
            return SyncMask::NONE;
        };
        let new_id = next_virtual_pad_id(&self.config.virtual_pads);
        let copy_name = format!("{} Copy", orig.name);
        let copy_def = VirtualPadDefinition {
            id: new_id.clone(),
            name: copy_name.clone(),
            rows: orig.rows,
            cols: orig.cols,
        };
        let mut copy_cfg = self
            .config
            .device_config(dev_id)
            .cloned()
            .unwrap_or_else(|| crate::model::DeviceConfig::clean_for_device(&virtual_pad_blueprint(&copy_def)));
        copy_cfg.toggle_hotkey = None;
        if let Some(ref custom) = copy_cfg.custom_name {
            copy_cfg.custom_name = Some(format!("{custom} Copy"));
        } else {
            copy_cfg.custom_name = Some(copy_name.clone());
        }
        self.config.virtual_pads.push(copy_def);
        self.config.devices.insert(new_id.clone(), copy_cfg);
        self.log_trace(format!("VIRTUAL PAD duplicated {dev_id} -> {new_id}"));
        SyncMask::ALL
    }

    /// Removes a Virtual Pad, clears its persisted config, and closes any open overlay for it.
    pub async fn delete_virtual_pad(&mut self, dev_id: &str, ctx: &Context) -> SyncMask {
        if !is_virtual_device_id(dev_id) {
            return SyncMask::NONE;
        }
        let before = self.config.virtual_pads.len();
        self.config.virtual_pads.retain(|p| p.id != dev_id);
        if self.config.virtual_pads.len() == before {
            return SyncMask::NONE;
        }
        self.config.devices.remove(dev_id);
        self.editor_folder_stacks.retain(|(d, _), _| d != dev_id);
        if self.active_overlay_device_id.as_deref() == Some(dev_id) {
            self.active_overlay_device_id = None;
            ctx.send_raw_event("clear_keymap_overlay", json!({})).await;
        }
        self.log_trace(format!("VIRTUAL PAD deleted {dev_id}"));
        SyncMask::ALL
    }

    /// Updates or clears a device's global toggle hotkey (`overlay_toggle:<dev_id>`).
    pub fn handle_device_toggle_hotkey(&mut self, dev_id: &str, shortcut: &Value) -> SyncMask {
        let Some(dev_def) = self.device_definition_by_id(dev_id) else {
            return SyncMask::NONE;
        };
        let is_enabled = shortcut.get("is_enabled").or_else(|| shortcut.get("isEnabled")).and_then(Value::as_bool).unwrap_or(true);
        let key_code = shortcut.get("key_code").or_else(|| shortcut.get("keyCode")).and_then(Value::as_u64).unwrap_or(0) as u16;
        let modifiers = shortcut.get("modifiers_raw_value").or_else(|| shortcut.get("modifiersRawValue")).and_then(Value::as_u64).unwrap_or(0);
        let display = shortcut
            .get("display_string")
            .or_else(|| shortcut.get("displayString"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();

        let cfg = self.config.ensure_device_config(&dev_def);
        if !is_enabled || (key_code == 0 && display.is_empty()) {
            cfg.toggle_hotkey = None;
        } else {
            cfg.toggle_hotkey = Some(GlobalHotkeyBinding {
                key_code,
                modifiers_raw_value: modifiers,
                display_string: display,
            });
        }
        SyncMask::CONFIG_AND_SURFACES
    }

    pub fn collect_host_shortcuts(&self) -> Vec<Value> {
        if !self.config.enabled {
            return Vec::new();
        }
        self.config
            .devices
            .iter()
            .filter(|(_, cfg)| cfg.enabled)
            .filter_map(|(dev_id, cfg)| {
                let hk = cfg.toggle_hotkey.as_ref()?;
                Some(json!({
                    "action_id": format!("overlay_toggle:{dev_id}"),
                    "key_code": hk.key_code,
                    "modifiers_raw_value": hk.modifiers_raw_value,
                }))
            })
            .collect()
    }

    pub async fn sync_host_event_subscriptions(&self, ctx: &Context) {
        ctx.send_raw_event(
            "subscribe_host_events",
            json!({
                "events": ["frontmost_app", "dock_widgets", "key_shortcut"],
                "shortcuts": self.collect_host_shortcuts(),
            }),
        )
        .await;
    }

    pub async fn sync_icon_tile_requests(&self, ctx: &Context) {
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        for cfg in self.config.devices.values().filter(|d| d.enabled) {
            for prof in &cfg.profiles {
                let all_bindings = prof
                    .bindings
                    .iter()
                    .chain(prof.folders.values().flat_map(|f| f.pages.iter().flat_map(|p| p.bindings.iter())));
                for b in all_bindings {
                    let Some(icon_ref) = b.custom_icon.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    if seen.insert(icon_ref.to_string()) {
                        items.push(json!({ "icon_ref": icon_ref }));
                    }
                }
            }
        }
        if !items.is_empty() {
            ctx.send_raw_event("render_icon_tiles", json!({ "preview_size_px": 72, "items": items })).await;
        }
    }

    pub fn handle_host_icon_tiles_event(&mut self, payload: &Value) -> SyncMask {
        let Some(tiles) = payload.get("tiles").and_then(Value::as_array) else {
            return SyncMask::NONE;
        };
        let mut updated = false;
        for tile in tiles {
            let Some(icon_ref) = tile.get("icon_ref").and_then(Value::as_str) else { continue; };
            let Some(b64) = tile.get("rgb_b64").and_then(Value::as_str) else { continue; };
            if let Some(rgb) = decode_base64(b64) {
                self.custom_icon_tiles.insert(icon_ref.to_string(), rgb);
                updated = true;
            }
        }
        if updated { SyncMask::LCD } else { SyncMask::NONE }
    }
}
