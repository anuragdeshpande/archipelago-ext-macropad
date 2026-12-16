use crate::model::{
    ActionKind, AppProfile, ControlBinding, DeviceConfig, DialModeDefinition, MediaCommand,
    NormalizedInputEvent,
};
use serde_json::{json, Value};
use std::collections::HashMap;

const MAX_ENCODER_STEPS_PER_PACKET: usize = 16;
pub const DEFAULT_DOUBLE_TAP_WINDOW_MS: u64 = 280;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderFrame {
    pub folder_id: String,
    pub page_index: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineOutcome {
    DispatchAction(ActionKind),
    DialModeSwitched { mode_id: String, mode_name: String },
    FolderChanged { path: Vec<FolderFrame> },
    ToggleKeyMapOverlay,
    ToggleRadialRing,
}

#[derive(Debug, Clone)]
struct PendingPress {
    pressed_at_ms: u64,
    hold_fired: bool,
    primary_action: ActionKind,
    hold_action: Option<ActionKind>,
    double_tap_action: Option<ActionKind>,
}

#[derive(Debug, Clone)]
struct PendingShortTap {
    released_at_ms: u64,
    action: ActionKind,
}

/// Per-device mapping engine resolving normalized events into actions, layers,
/// dual-function tap/hold/double-tap states, dial modes, nested folders, and per-app profiles.
#[derive(Debug, Default)]
pub struct ActionEngine {
    pending_presses: HashMap<String, PendingPress>,
    pending_short_taps: HashMap<String, PendingShortTap>,
    last_up_ms: HashMap<String, u64>,
    folder_stack: Vec<FolderFrame>,
}

impl ActionEngine {
    pub fn new() -> Self { Self::default() }
    pub fn pending_count(&self) -> usize { self.pending_presses.len() }
    pub fn has_pending_timers(&self) -> bool {
        !self.pending_presses.is_empty() || !self.pending_short_taps.is_empty()
    }
    pub fn folder_stack(&self) -> &[FolderFrame] { &self.folder_stack }

    pub fn current_folder_page(&self) -> usize {
        self.folder_stack.last().map(|f| f.page_index).unwrap_or(0)
    }

    pub fn enter_folder(&mut self, folder_id: impl Into<String>) {
        let id = folder_id.into();
        if !id.is_empty() && self.folder_stack.last().map(|f| f.folder_id.as_str()) != Some(id.as_str()) {
            self.folder_stack.push(FolderFrame { folder_id: id, page_index: 0 });
        }
    }

    pub fn set_folder_page(&mut self, page_index: usize, total_pages: usize) -> bool {
        let Some(top) = self.folder_stack.last_mut() else { return false; };
        let clamped = page_index.min(total_pages.saturating_sub(1));
        if top.page_index == clamped {
            return false;
        }
        top.page_index = clamped;
        true
    }

    pub fn shift_folder_page(&mut self, delta: isize, total_pages: usize) -> bool {
        let Some(top) = self.folder_stack.last_mut() else { return false; };
        let max_idx = total_pages.saturating_sub(1) as isize;
        let next = (top.page_index as isize + delta).clamp(0, max_idx) as usize;
        if top.page_index == next {
            return false;
        }
        top.page_index = next;
        true
    }

    pub fn pop_folder(&mut self) -> bool {
        self.folder_stack.pop().is_some()
    }

    pub fn reset_folders(&mut self) {
        self.folder_stack.clear();
    }

    /// Switches `dev_cfg.active_profile_id` to match `bundle_id` (falling back to `app_name`), or `"global"`.
    pub fn set_frontmost_app(&mut self, app_identifier: Option<&str>, dev_cfg: &mut DeviceConfig) -> bool {
        self.set_frontmost_app_with_name(app_identifier, None, dev_cfg)
    }

    pub fn set_frontmost_app_with_name(
        &mut self,
        bundle_id: Option<&str>,
        app_name: Option<&str>,
        dev_cfg: &mut DeviceConfig,
    ) -> bool {
        let b_norm = bundle_id.map(str::trim).filter(|s| !s.is_empty());
        let n_norm = app_name.map(str::trim).filter(|s| !s.is_empty());
        let target_id = dev_cfg.profiles.iter()
            .find(|p| {
                let Some(ref id) = p.app_identifier else { return false; };
                b_norm.is_some_and(|b| id.eq_ignore_ascii_case(b))
                    || n_norm.is_some_and(|n| id.eq_ignore_ascii_case(n) || p.name.eq_ignore_ascii_case(n))
            })
            .map(|p| p.id.clone())
            .unwrap_or_else(|| "global".into());

        if dev_cfg.active_profile_id == target_id || !dev_cfg.profiles.iter().any(|p| p.id == target_id) {
            return false;
        }
        dev_cfg.active_profile_id = target_id;
        self.pending_presses.clear();
        self.pending_short_taps.clear();
        self.last_up_ms.clear();
        self.folder_stack.clear();
        true
    }

    pub fn poll_holds(
        &mut self,
        now_ms: u64,
        global_enabled: bool,
        hold_threshold_ms: u64,
        dev_cfg: &mut DeviceConfig,
    ) -> Vec<EngineOutcome> {
        if !global_enabled || !dev_cfg.enabled {
            self.pending_presses.clear();
            self.pending_short_taps.clear();
            self.last_up_ms.clear();
            return Vec::new();
        }
        let due_holds: Vec<ActionKind> = self.pending_presses.values_mut()
            .filter(|p| {
                !p.hold_fired
                    && p.hold_action.is_some()
                    && now_ms.saturating_sub(p.pressed_at_ms) >= hold_threshold_ms
            })
            .filter_map(|p| {
                p.hold_fired = true;
                p.hold_action.clone()
            })
            .collect();

        let expired_tap_keys: Vec<String> = self.pending_short_taps
            .iter()
            .filter(|(_, t)| now_ms.saturating_sub(t.released_at_ms) >= DEFAULT_DOUBLE_TAP_WINDOW_MS)
            .map(|(k, _)| k.clone())
            .collect();
        let mut due_taps = Vec::with_capacity(expired_tap_keys.len());
        for k in expired_tap_keys {
            if let Some(t) = self.pending_short_taps.remove(&k) {
                due_taps.push(t.action);
            }
        }

        let mut outcomes = Vec::new();
        for action in due_holds.into_iter().chain(due_taps) {
            self.execute_action(action, dev_cfg, &mut outcomes);
        }
        outcomes
    }

    pub fn handle_event(
        &mut self,
        event: &NormalizedInputEvent,
        now_ms: u64,
        global_enabled: bool,
        hold_threshold_ms: u64,
        dev_cfg: &mut DeviceConfig,
    ) -> Vec<EngineOutcome> {
        if !global_enabled || !dev_cfg.enabled {
            self.pending_presses.clear();
            self.pending_short_taps.clear();
            self.last_up_ms.clear();
            return Vec::new();
        }
        let mut outcomes = Vec::new();
        match event {
            NormalizedInputEvent::ButtonDown { control_id } => {
                self.pending_short_taps.remove(control_id);
                if let Some(binding) = active_binding(dev_cfg, &self.folder_stack, control_id).cloned() {
                    if binding.hold_action.is_some() || binding.double_tap_action.is_some() {
                        self.pending_presses.insert(control_id.clone(), PendingPress {
                            pressed_at_ms: now_ms,
                            hold_fired: false,
                            primary_action: binding.primary_action,
                            hold_action: binding.hold_action,
                            double_tap_action: binding.double_tap_action,
                        });
                    } else {
                        self.execute_action(binding.primary_action, dev_cfg, &mut outcomes);
                    }
                }
            }
            NormalizedInputEvent::ButtonUp { control_id } => {
                if let Some(p) = self.pending_presses.remove(control_id) {
                    if !p.hold_fired {
                        if let Some(hold_action) = p.hold_action {
                            if now_ms.saturating_sub(p.pressed_at_ms) >= hold_threshold_ms {
                                self.last_up_ms.remove(control_id);
                                self.execute_action(hold_action, dev_cfg, &mut outcomes);
                                return outcomes;
                            }
                        }
                        if let Some(double_tap_action) = p.double_tap_action {
                            let prev_up = self.last_up_ms.get(control_id).copied();
                            if prev_up.is_some_and(|t| now_ms.saturating_sub(t) <= DEFAULT_DOUBLE_TAP_WINDOW_MS) {
                                self.last_up_ms.remove(control_id);
                                self.execute_action(double_tap_action, dev_cfg, &mut outcomes);
                            } else {
                                self.last_up_ms.insert(control_id.clone(), now_ms);
                                self.pending_short_taps.insert(control_id.clone(), PendingShortTap {
                                    released_at_ms: now_ms,
                                    action: p.primary_action,
                                });
                            }
                        } else {
                            self.execute_action(p.primary_action, dev_cfg, &mut outcomes);
                        }
                    }
                }
            }
            NormalizedInputEvent::EncoderTick { delta, .. } | NormalizedInputEvent::TouchSlide { delta, .. } => {
                if let (true, Some(mode)) = (*delta != 0, active_dial_mode(dev_cfg).cloned()) {
                    let action = if *delta > 0 { mode.clockwise_action } else { mode.counter_clockwise_action };
                    for _ in 0..(*delta).unsigned_abs().min(MAX_ENCODER_STEPS_PER_PACKET as u16) {
                        self.execute_action(action.clone(), dev_cfg, &mut outcomes);
                    }
                }
            }
            NormalizedInputEvent::TouchTap { control_id } => {
                if let Some(binding) = active_binding(dev_cfg, &self.folder_stack, control_id).cloned() {
                    self.execute_action(binding.primary_action, dev_cfg, &mut outcomes);
                }
            }
        }
        outcomes
    }

    fn execute_action(&mut self, action: ActionKind, dev_cfg: &mut DeviceConfig, outcomes: &mut Vec<EngineOutcome>) {
        match action {
            ActionKind::Disabled | ActionKind::ToggleCheatSheet => {}
            ActionKind::SwitchDialMode { target_mode_id } => {
                if let Some((mode_id, mode_name)) = switch_dial_mode(dev_cfg, target_mode_id.as_deref()) {
                    outcomes.push(EngineOutcome::DialModeSwitched { mode_id, mode_name });
                }
            }
            ActionKind::OpenFolder { folder_id, .. } => {
                let exists = active_profile(dev_cfg).is_some_and(|p| p.folders.contains_key(&folder_id));
                if exists {
                    self.enter_folder(folder_id);
                    outcomes.push(EngineOutcome::FolderChanged { path: self.folder_stack.clone() });
                }
            }
            ActionKind::FolderBack => {
                if self.pop_folder() {
                    outcomes.push(EngineOutcome::FolderChanged { path: self.folder_stack.clone() });
                }
            }
            ActionKind::FolderPagePrev | ActionKind::FolderPageNext => {
                let delta = if matches!(action, ActionKind::FolderPagePrev) { -1 } else { 1 };
                let page_count = self
                    .folder_stack
                    .last()
                    .and_then(|frame| {
                        active_profile(dev_cfg)
                            .and_then(|p| p.folders.get(&frame.folder_id))
                            .map(|f| f.page_count())
                    })
                    .unwrap_or(1);
                if self.shift_folder_page(delta, page_count) {
                    outcomes.push(EngineOutcome::FolderChanged { path: self.folder_stack.clone() });
                }
            }
            ActionKind::ToggleKeyMapOverlay => outcomes.push(EngineOutcome::ToggleKeyMapOverlay),
            ActionKind::ToggleRadialRing => outcomes.push(EngineOutcome::ToggleRadialRing),
            other => outcomes.push(EngineOutcome::DispatchAction(other)),
        }
    }
}

pub fn active_profile(dev_cfg: &DeviceConfig) -> Option<&AppProfile> {
    dev_cfg.profiles.iter().find(|p| p.id == dev_cfg.active_profile_id).or_else(|| dev_cfg.profiles.first())
}

pub fn active_profile_mut(dev_cfg: &mut DeviceConfig) -> Option<&mut AppProfile> {
    let idx = dev_cfg.profiles.iter().position(|p| p.id == dev_cfg.active_profile_id).unwrap_or(0);
    dev_cfg.profiles.get_mut(idx)
}

pub fn active_bindings_for_profile<'a>(
    profile: &'a AppProfile,
    folder_stack: &[FolderFrame],
) -> Option<&'a [ControlBinding]> {
    if let Some(frame) = folder_stack.last() {
        if let Some(folder) = profile.folders.get(&frame.folder_id) {
            return Some(folder.page_bindings(frame.page_index));
        }
    }
    Some(&profile.bindings)
}

pub fn active_bindings<'a>(
    dev_cfg: &'a DeviceConfig,
    folder_stack: &[FolderFrame],
) -> Option<&'a [ControlBinding]> {
    active_bindings_for_profile(active_profile(dev_cfg)?, folder_stack)
}

fn active_binding<'a>(
    dev_cfg: &'a DeviceConfig,
    folder_stack: &[FolderFrame],
    control_id: &str,
) -> Option<&'a ControlBinding> {
    active_bindings(dev_cfg, folder_stack)?.iter().find(|b| b.control_id == control_id)
}

fn active_dial_mode(dev_cfg: &DeviceConfig) -> Option<&DialModeDefinition> {
    let p = active_profile(dev_cfg)?;
    p.dial_modes.iter().find(|d| d.id == p.active_dial_mode_id).or_else(|| p.dial_modes.first())
}

pub fn switch_dial_mode(dev_cfg: &mut DeviceConfig, target_mode_id: Option<&str>) -> Option<(String, String)> {
    let profile = active_profile_mut(dev_cfg)?;
    if profile.dial_modes.is_empty() { return None; }
    let next_idx = if let Some(tid) = target_mode_id {
        profile.dial_modes.iter().position(|d| d.id == tid)?
    } else {
        let cur = profile.dial_modes.iter().position(|d| d.id == profile.active_dial_mode_id).unwrap_or(0);
        (cur + 1) % profile.dial_modes.len()
    };
    profile.active_dial_mode_id = profile.dial_modes[next_idx].id.clone();
    Some((profile.dial_modes[next_idx].id.clone(), profile.dial_modes[next_idx].name.clone()))
}

/// Converts a dispatchable `ActionKind` into an Archipelago host IPC `(method, payload)`.
pub fn action_to_ipc(action: &ActionKind) -> Option<(&'static str, Value)> {
    Some(match action {
        ActionKind::Shortcut { key, modifiers } => ("dispatch_input_action", json!({ "kind": "shortcut", "key": key, "modifiers": modifiers })),
        ActionKind::Macro { steps } => ("dispatch_input_action", json!({ "kind": "macro", "steps": steps })),
        ActionKind::Mouse { operation } => ("dispatch_input_action", json!({ "kind": "mouse", "operation": operation })),
        ActionKind::SystemAction { action } => ("dispatch_input_action", json!({ "kind": "system_action", "action": action })),
        ActionKind::MediaControl { command } => match command {
            MediaCommand::PlayPause => ("media_send_command", json!({ "command": "toggle_play_pause" })),
            MediaCommand::NextTrack => ("media_send_command", json!({ "command": "next_track" })),
            MediaCommand::PreviousTrack => ("media_send_command", json!({ "command": "previous_track" })),
            MediaCommand::VolumeUp => ("dispatch_input_action", json!({ "kind": "media_key", "command": "volume_up" })),
            MediaCommand::VolumeDown => ("dispatch_input_action", json!({ "kind": "media_key", "command": "volume_down" })),
            MediaCommand::Mute => ("dispatch_input_action", json!({ "kind": "media_key", "command": "mute" })),
        },
        ActionKind::LaunchApp { app_identifier } => ("launch_app", json!({ "app_identifier": app_identifier })),
        ActionKind::OpenUrl { url } => ("open_external_url", json!({ "url": url })),
        ActionKind::DockWidget { widget_id, tab_id } => (
            "trigger_dock_widget_key",
            json!({
                "widget_id": widget_id,
                "tab_id": tab_id,
                "prefer_cursor_display": true
            }),
        ),
        ActionKind::SwitchDialMode { .. }
        | ActionKind::OpenFolder { .. }
        | ActionKind::FolderBack
        | ActionKind::FolderPagePrev
        | ActionKind::FolderPageNext
        | ActionKind::ToggleKeyMapOverlay
        | ActionKind::ToggleRadialRing
        | ActionKind::ToggleCheatSheet
        | ActionKind::PluginAction { .. }
        | ActionKind::Flow { .. }
        | ActionKind::VariableOp { .. }
        | ActionKind::Disabled => return None,
    })
}
