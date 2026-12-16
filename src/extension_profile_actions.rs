use crate::engine::FolderFrame;
use crate::extension::{MacroPadState, SyncMask};
use crate::extension_ui_actions::{
    parse_media_command, parse_mouse_op, parse_shortcut_value, parse_system_op,
};
use crate::model::presets::default_dial_modes;
use crate::model::{
    ActionKind, AppProfile, ControlBinding, ControlKind, DeviceDefinition, FolderDefinition,
};
use serde_json::Value;
use std::collections::BTreeMap;

/// Parses `"prof:<profile_id>:<rest>"`.
pub fn parse_profile_scope(sub: &str) -> Option<(&str, &str)> {
    let rest = sub.strip_prefix("prof:")?;
    let (prof_id, tail) = rest.split_once(':')?;
    (!prof_id.is_empty() && !tail.is_empty()).then_some((prof_id, tail))
}

/// Parses `"ctrl:<ctrl_id>:<op>"` inside a profile sub-action.
pub fn parse_ctrl_scope(tail: &str) -> Option<(&str, &str)> {
    let rest = tail.strip_prefix("ctrl:")?;
    let (ctrl_id, op) = rest.split_once(':')?;
    (!ctrl_id.is_empty() && !op.is_empty()).then_some((ctrl_id, op))
}

impl MacroPadState {
    pub fn handle_profile_value(&mut self, dev_id: &str, prof_id: &str, tail: &str, value: &Value) -> SyncMask {
        let Some(dev_def) = self.device_definition_by_id(dev_id) else { return SyncMask::NONE; };
        if tail == "orientation_changed" {
            let deg = value.as_str().and_then(|s| s.parse::<u16>().ok()).or_else(|| value.as_u64().map(|n| n as u16));
            if let Some(d) = deg {
                let cfg = self.config.ensure_device_config(&dev_def);
                if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == prof_id) {
                    p.orientation_degrees = (d % 360) / 90 * 90;
                    return SyncMask::CONFIG_AND_SURFACES;
                }
            }
            return SyncMask::NONE;
        }
        if tail == "select_dial_mode" {
            if let Some(mid) = value.as_str() {
                let cfg = self.config.ensure_device_config(&dev_def);
                if let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == prof_id) {
                    if p.dial_modes.iter().any(|d| d.id == mid) {
                        p.active_dial_mode_id = mid.into();
                        return SyncMask::CONFIG_AND_SURFACES;
                    }
                }
            }
            return SyncMask::NONE;
        }

        let Some((ctrl_id, op)) = parse_ctrl_scope(tail) else { return SyncMask::NONE; };
        self.apply_ctrl_value(&dev_def, prof_id, ctrl_id, op, value)
    }

    pub fn handle_profile_shortcut(&mut self, dev_id: &str, prof_id: &str, ctrl_id: &str, op: &str, shortcut: &Value) -> SyncMask {
        let Some(dev_def) = self.device_definition_by_id(dev_id) else { return SyncMask::NONE; };
        let Some(action) = parse_shortcut_value(shortcut) else { return SyncMask::NONE; };
        match op {
            "primary_shortcut" => {
                if self.guard_last_back_key(dev_id, prof_id, ctrl_id, Some(&action)) {
                    return SyncMask::SURFACES;
                }
                self.mutate_profile_binding(&dev_def, prof_id, ctrl_id, |b, _| b.primary_action = action)
            }
            "hold_shortcut" => self.mutate_profile_binding(&dev_def, prof_id, ctrl_id, |b, _| {
                b.hold_action = (!matches!(action, ActionKind::Disabled)).then_some(action);
            }),
            "double_tap_shortcut" => self.mutate_profile_binding(&dev_def, prof_id, ctrl_id, |b, _| {
                b.double_tap_action = (!matches!(action, ActionKind::Disabled)).then_some(action);
            }),
            "dial_cw_shortcut" => self.mutate_dial_action(&dev_def, prof_id, true, action),
            "dial_ccw_shortcut" => self.mutate_dial_action(&dev_def, prof_id, false, action),
            _ => SyncMask::NONE,
        }
    }

    pub fn handle_profile_button(&mut self, dev_id: &str, prof_id: &str, tail: &str) -> SyncMask {
        let Some(dev_def) = self.device_definition_by_id(dev_id) else { return SyncMask::NONE; };
        let key = (dev_id.to_string(), prof_id.to_string());
        let notice_key = format!("{dev_id}:{prof_id}");
        if let Some(folder_id) = tail.strip_prefix("enter_folder:") {
            let exists = self.config.device_config(dev_id)
                .and_then(|c| c.profiles.iter().find(|p| p.id == prof_id))
                .is_some_and(|p| p.folders.contains_key(folder_id));
            if exists {
                self.folder_notices.remove(&notice_key);
                self.selected_controls.remove(dev_id);
                let stack = self.editor_folder_stacks.entry(key).or_default();
                if stack.last().map(|f| f.folder_id.as_str()) != Some(folder_id) {
                    stack.push(FolderFrame { folder_id: folder_id.to_string(), page_index: 0 });
                }
                self.sync_active_engine_folder(dev_id, prof_id);
                return SyncMask::LCD_AND_SURFACES;
            }
            return SyncMask::NONE;
        }
        if let Some(idx_str) = tail.strip_prefix("folder_select_page:") {
            if let Ok(idx) = idx_str.parse::<usize>() {
                return self.select_folder_page(dev_id, prof_id, idx);
            }
            return SyncMask::NONE;
        }
        if let Some(pair) = tail.strip_prefix("folder_reorder_page:") {
            if let Some((from_s, to_s)) = pair.split_once(':') {
                if let (Ok(from_idx), Ok(to_idx)) = (from_s.parse::<usize>(), to_s.parse::<usize>()) {
                    return self.reorder_folder_page(&dev_def, prof_id, from_idx, to_idx);
                }
            }
            return SyncMask::NONE;
        }
        match tail {
            "folder_up" => {
                self.folder_notices.remove(&notice_key);
                self.selected_controls.remove(dev_id);
                if let Some(stack) = self.editor_folder_stacks.get_mut(&key) {
                    stack.pop();
                }
                self.sync_active_engine_folder(dev_id, prof_id);
                SyncMask::LCD_AND_SURFACES
            }
            "folder_root" => {
                self.folder_notices.remove(&notice_key);
                self.selected_controls.remove(dev_id);
                self.editor_folder_stacks.remove(&key);
                self.sync_active_engine_folder(dev_id, prof_id);
                SyncMask::LCD_AND_SURFACES
            }
            "folder_page_prev" | "folder_page_next" => {
                self.folder_notices.remove(&notice_key);
                self.selected_controls.remove(dev_id);
                let delta: isize = if tail == "folder_page_prev" { -1 } else { 1 };
                let page_count = self.active_folder_page_count(dev_id, prof_id);
                if let Some(stack) = self.editor_folder_stacks.get_mut(&key) {
                    if let Some(top) = stack.last_mut() {
                        let max_idx = page_count.saturating_sub(1) as isize;
                        top.page_index = (top.page_index as isize + delta).clamp(0, max_idx) as usize;
                    }
                }
                self.sync_active_engine_folder(dev_id, prof_id);
                SyncMask::LCD_AND_SURFACES
            }
            "folder_add_page" => {
                self.selected_controls.remove(dev_id);
                self.add_folder_page(&dev_def, prof_id)
            }
            "folder_remove_page" => {
                self.selected_controls.remove(dev_id);
                self.remove_current_folder_page(&dev_def, prof_id)
            }
            "folder_auto_pagination" => self.auto_place_folder_pagination(&dev_def, prof_id),
            "activate" => {
                let cfg = self.config.ensure_device_config(&dev_def);
                if cfg.profiles.iter().any(|p| p.id == prof_id) {
                    cfg.active_profile_id = prof_id.into();
                    self.sync_active_engine_folder(dev_id, prof_id);
                    return SyncMask::ALL;
                }
                SyncMask::NONE
            }
            "delete" => {
                if prof_id == "global" { return SyncMask::NONE; }
                let cfg = self.config.ensure_device_config(&dev_def);
                cfg.profiles.retain(|p| p.id != prof_id);
                if cfg.active_profile_id == prof_id {
                    cfg.active_profile_id = "global".into();
                }
                self.folder_notices.remove(&notice_key);
                self.editor_folder_stacks.remove(&key);
                SyncMask::ALL
            }
            _ => {
                if let Some((ctrl_id, "clear_primary")) = parse_ctrl_scope(tail) {
                    if self.guard_last_back_key(dev_id, prof_id, ctrl_id, None) {
                        return SyncMask::SURFACES;
                    }
                    return self.mutate_profile_binding(&dev_def, prof_id, ctrl_id, |b, _| b.primary_action = ActionKind::Disabled);
                }
                SyncMask::NONE
            }
        }
    }

    pub fn add_application_profile(&mut self, dev_id: &str) -> SyncMask {
        let Some(dev_def) = self.device_definition_by_id(dev_id) else { return SyncMask::NONE; };
        let (draft_name, draft_bundle) = self.draft_new_profiles.get(dev_id).cloned().unwrap_or_default();
        let bundle = draft_bundle.trim().to_string();
        let name = if draft_name.trim().is_empty() {
            bundle.rsplit('.').next().filter(|s| !s.is_empty()).unwrap_or("Custom App").to_string()
        } else {
            draft_name.trim().to_string()
        };
        let has_rotary = dev_def.controls.iter().any(|c| c.kind == ControlKind::RotaryEncoder);
        let cfg = self.config.ensure_device_config(&dev_def);
        let mut idx = cfg.profiles.len() + 1;
        let slug_base: String = name.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_lowercase()).collect();
        let mut prof_id = if slug_base.is_empty() { format!("app_{idx}") } else { slug_base };
        while cfg.profiles.iter().any(|p| p.id == prof_id) {
            idx += 1;
            prof_id = format!("app_{idx}");
        }
        let target_app = if bundle.is_empty() { Some(name.clone()) } else { Some(bundle) };
        cfg.profiles.push(AppProfile {
            id: prof_id,
            name,
            app_identifier: target_app,
            orientation_degrees: 0,
            active_dial_mode_id: if has_rotary { "w1".into() } else { String::new() },
            bindings: Vec::new(),
            dial_modes: if has_rotary { default_dial_modes() } else { Vec::new() },
            folders: BTreeMap::new(),
        });
        self.draft_new_profiles.remove(dev_id);
        SyncMask::ALL
    }

    fn apply_ctrl_value(&mut self, dev_def: &DeviceDefinition, prof_id: &str, ctrl_id: &str, op: &str, value: &Value) -> SyncMask {
        if op == "label" {
            let trimmed = value.as_str().unwrap_or("").trim().to_string();
            return self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, _| {
                b.custom_label = (!trimmed.is_empty()).then_some(trimmed);
            });
        }
        if op == "icon" {
            let trimmed = value.as_str().unwrap_or("").trim().to_string();
            return self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, _| {
                b.custom_icon = (!trimmed.is_empty()).then_some(trimmed);
            });
        }
        if op == "folder_name" {
            let new_name = value.as_str().unwrap_or("").trim().to_string();
            return self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, folders| {
                if let ActionKind::OpenFolder { folder_id, name } = &mut b.primary_action {
                    *name = new_name.clone();
                    b.custom_label = (!new_name.is_empty()).then_some(new_name.clone());
                    if let Some(f) = folders.get_mut(folder_id) {
                        f.name = new_name.clone();
                    }
                }
            });
        }
        let Some((slot, field)) = split_prefix_field(op) else { return SyncMask::NONE; };
        let new_action: ActionKind = match (field, value.as_str()) {
            ("kind", Some("open_folder")) => {
                if self.guard_last_back_key(&dev_def.id, prof_id, ctrl_id, None) {
                    return SyncMask::SURFACES;
                }
                return self.bind_new_folder(dev_def, prof_id, ctrl_id);
            }
            ("kind", Some("folder_back")) => ActionKind::FolderBack,
            ("kind", Some("folder_page_prev")) => ActionKind::FolderPagePrev,
            ("kind", Some("folder_page_next")) => ActionKind::FolderPageNext,
            ("kind", Some("dock_widget")) => {
                let first = self.dock_widget_catalog.first();
                ActionKind::DockWidget {
                    widget_id: first.map(|w| w.widget_id.clone()).unwrap_or_else(|| "archipelago.perfMonitor".into()),
                    tab_id: first.and_then(|w| w.tabs.first().map(|t| t.id.clone())).or_else(|| Some("cpu".into())),
                }
            }
            ("kind", Some(kind_id)) => Self::default_action_for_kind(kind_id),
            ("media", Some(m)) => parse_media_command(m).map(|c| ActionKind::MediaControl { command: c }).unwrap_or(ActionKind::Disabled),
            ("mouse", Some(m)) => parse_mouse_op(m).map(|o| ActionKind::Mouse { operation: o }).unwrap_or(ActionKind::Disabled),
            ("system", Some(s)) => parse_system_op(s).map(|a| ActionKind::SystemAction { action: a }).unwrap_or(ActionKind::Disabled),
            ("dock_widget", Some(raw_wid)) => {
                let wid = raw_wid.trim().to_string();
                let catalog = self.dock_widget_catalog.clone();
                if self.guard_slot_back(&dev_def.id, prof_id, ctrl_id, slot, None) {
                    return SyncMask::SURFACES;
                }
                return self.mutate_slot_action(dev_def, prof_id, ctrl_id, slot, |a| {
                    update_dock_widget_selection(a, &wid, &catalog);
                });
            }
            ("dock_tab", Some(raw_tid)) => {
                let tid = raw_tid.trim().to_string();
                return self.mutate_slot_action(dev_def, prof_id, ctrl_id, slot, |a| {
                    update_dock_tab_selection(a, &tid);
                });
            }
            ("target", Some(raw)) => {
                let txt = raw.trim().to_string();
                return self.mutate_slot_action(dev_def, prof_id, ctrl_id, slot, |a| {
                    update_target_str(a, &txt);
                });
            }
            (field @ ("plugin_type" | "plugin_params" | "var_name" | "var_op" | "var_val" | "flow_json"), Some(raw)) => {
                let mut changed = false;
                let mask = self.mutate_slot_action(dev_def, prof_id, ctrl_id, slot, |a| {
                    changed = crate::extension_brains::apply_brains_slot_field(a, field, raw);
                });
                return if changed { mask } else { SyncMask::NONE };
            }
            _ => return SyncMask::NONE,
        };
        if self.guard_slot_back(&dev_def.id, prof_id, ctrl_id, slot, Some(&new_action)) {
            return SyncMask::SURFACES;
        }
        match slot {
            "primary" => self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, _| b.primary_action = new_action),
            "hold" => self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, _| {
                b.hold_action = (!matches!(new_action, ActionKind::Disabled)).then_some(new_action);
            }),
            "double_tap" => self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, _| {
                b.double_tap_action = (!matches!(new_action, ActionKind::Disabled)).then_some(new_action);
            }),
            "dial_cw" => self.mutate_dial_action(dev_def, prof_id, true, new_action),
            "dial_ccw" => self.mutate_dial_action(dev_def, prof_id, false, new_action),
            _ => SyncMask::NONE,
        }
    }

    fn bind_new_folder(&mut self, dev_def: &DeviceDefinition, prof_id: &str, ctrl_id: &str) -> SyncMask {
        let back_ctrl_id = dev_def.controls.last().map(|c| c.id.clone()).unwrap_or_else(|| "k1".into());
        let (folder_id, name) = {
            let cfg = self.config.ensure_device_config(dev_def);
            let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == prof_id) else { return SyncMask::NONE; };
            let mut n = p.folders.len() + 1;
            let mut folder_id = format!("folder_{n}");
            while p.folders.contains_key(&folder_id) {
                n += 1;
                folder_id = format!("folder_{n}");
            }
            let name = format!("Folder {n}");
            p.folders.insert(
                folder_id.clone(),
                FolderDefinition::with_single_page(
                    folder_id.clone(),
                    name.clone(),
                    vec![ControlBinding {
                        control_id: back_ctrl_id,
                        custom_label: Some("Back".into()),
                        custom_icon: None,
                        primary_action: ActionKind::FolderBack,
                        hold_action: None,
                        double_tap_action: None,
                    }],
                ),
            );
            (folder_id, name)
        };
        self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, _| {
            b.primary_action = ActionKind::OpenFolder { folder_id, name: name.clone() };
            if b.custom_label.is_none() { b.custom_label = Some(name); }
        })
    }

    fn mutate_profile_binding(
        &mut self,
        dev_def: &DeviceDefinition,
        prof_id: &str,
        ctrl_id: &str,
        mutator: impl FnOnce(&mut ControlBinding, &mut BTreeMap<String, FolderDefinition>),
    ) -> SyncMask {
        self.folder_notices.remove(&format!("{}:{prof_id}", dev_def.id));
        let top_frame = self
            .editor_folder_stacks
            .get(&(dev_def.id.clone(), prof_id.to_string()))
            .and_then(|s| s.last().cloned());
        let cfg = self.config.ensure_device_config(dev_def);
        let Some(profile) = cfg.profiles.iter_mut().find(|p| p.id == prof_id) else { return SyncMask::NONE; };
        let mut folders = std::mem::take(&mut profile.folders);
        let mut bindings = if let Some(ref frame) = top_frame {
            folders
                .get_mut(&frame.folder_id)
                .and_then(|f| f.page_bindings_mut(frame.page_index))
                .map(std::mem::take)
        } else {
            Some(std::mem::take(&mut profile.bindings))
        };
        if let Some(ref mut list) = bindings {
            if let Some(b) = list.iter_mut().find(|b| b.control_id == ctrl_id) {
                mutator(b, &mut folders);
            } else {
                let mut b = ControlBinding {
                    control_id: ctrl_id.into(),
                    custom_label: None,
                    custom_icon: None,
                    primary_action: ActionKind::Disabled,
                    hold_action: None,
                    double_tap_action: None,
                };
                mutator(&mut b, &mut folders);
                list.push(b);
            }
        }
        if let Some(list) = bindings {
            if let Some(ref frame) = top_frame {
                if let Some(f) = folders.get_mut(&frame.folder_id) {
                    if let Some(page) = f.pages.get_mut(frame.page_index) {
                        page.bindings = list;
                    }
                }
            } else {
                profile.bindings = list;
            }
        }
        profile.folders = folders;
        SyncMask::ALL
    }

    fn mutate_slot_action(
        &mut self,
        dev_def: &DeviceDefinition,
        prof_id: &str,
        ctrl_id: &str,
        slot: &str,
        updater: impl FnOnce(&mut ActionKind),
    ) -> SyncMask {
        match slot {
            "primary" => self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, _| updater(&mut b.primary_action)),
            "hold" => self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, _| {
                if let Some(ref mut h) = b.hold_action { updater(h); }
            }),
            "double_tap" => self.mutate_profile_binding(dev_def, prof_id, ctrl_id, |b, _| {
                if let Some(ref mut d) = b.double_tap_action { updater(d); }
            }),
            "dial_cw" | "dial_ccw" => {
                let cfg = self.config.ensure_device_config(dev_def);
                let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == prof_id) else { return SyncMask::NONE; };
                let mid = p.active_dial_mode_id.clone();
                if let Some(mode) = p.dial_modes.iter_mut().find(|m| m.id == mid) {
                    if slot == "dial_cw" { updater(&mut mode.clockwise_action); } else { updater(&mut mode.counter_clockwise_action); }
                    return SyncMask::ALL;
                }
                SyncMask::NONE
            }
            _ => SyncMask::NONE,
        }
    }

    fn mutate_dial_action(&mut self, dev_def: &DeviceDefinition, prof_id: &str, clockwise: bool, action: ActionKind) -> SyncMask {
        let cfg = self.config.ensure_device_config(dev_def);
        let Some(p) = cfg.profiles.iter_mut().find(|p| p.id == prof_id) else { return SyncMask::NONE; };
        let mid = p.active_dial_mode_id.clone();
        if let Some(mode) = p.dial_modes.iter_mut().find(|m| m.id == mid) {
            if clockwise { mode.clockwise_action = action; } else { mode.counter_clockwise_action = action; }
            return SyncMask::CONFIG_AND_SURFACES;
        }
        SyncMask::NONE
    }

}

fn split_prefix_field(op: &str) -> Option<(&str, &str)> {
    for prefix in ["double_tap_", "dial_ccw_", "dial_cw_", "primary_", "hold_"] {
        if let Some(field) = op.strip_prefix(prefix) {
            return Some((&prefix[..prefix.len() - 1], field));
        }
    }
    None
}

fn update_target_str(action: &mut ActionKind, val: &str) {
    match action {
        ActionKind::LaunchApp { app_identifier } => *app_identifier = val.to_string(),
        ActionKind::OpenUrl { url } => *url = val.to_string(),
        _ => {}
    }
}

fn update_dock_widget_selection(
    action: &mut ActionKind,
    widget_id: &str,
    catalog: &[crate::model::DockWidgetKeyDescriptor],
) {
    let default_tab = catalog
        .iter()
        .find(|w| w.widget_id == widget_id)
        .and_then(|w| w.tabs.first())
        .map(|t| t.id.clone());
    *action = ActionKind::DockWidget {
        widget_id: widget_id.to_string(),
        tab_id: default_tab,
    };
}

fn update_dock_tab_selection(action: &mut ActionKind, tab_raw: &str) {
    let cleaned = tab_raw.trim();
    let next_tab = (!cleaned.is_empty()).then(|| cleaned.to_string());
    if let ActionKind::DockWidget { tab_id, .. } = action {
        *tab_id = next_tab;
    }
}
