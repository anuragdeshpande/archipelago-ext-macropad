use crate::model::{
    ActionKind, AppProfile, ControlBinding, DialModeDefinition, LayerDefinition, MacroPadConfig,
    MediaCommand, NormalizedInputEvent,
};
use serde_json::{json, Value};
use std::collections::HashMap;

const MAX_ENCODER_STEPS_PER_PACKET: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineOutcome {
    DispatchAction(ActionKind),
    LayerSwitched { layer_id: String, layer_name: String },
    DialModeSwitched { mode_id: String, mode_name: String },
    ToggleCheatSheet,
}

#[derive(Debug, Clone)]
struct PendingPress {
    pressed_at_ms: u64,
    hold_fired: bool,
    primary_action: ActionKind,
    hold_action: ActionKind,
}

/// Deterministic mapping engine resolving normalized events into actions, layers,
/// dual-function tap/hold states, dial modes, and per-app profiles.
#[derive(Debug, Default)]
pub struct ActionEngine {
    pending_presses: HashMap<String, PendingPress>,
}

impl ActionEngine {
    pub fn new() -> Self { Self::default() }
    pub fn pending_count(&self) -> usize { self.pending_presses.len() }

    /// Switches `config.active_profile_id` to match `app_identifier`, falling back to `"global"`.
    pub fn set_frontmost_app(&mut self, app_identifier: Option<&str>, config: &mut MacroPadConfig) -> bool {
        let target_id = app_identifier
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|app| {
                config.profiles.iter()
                    .find(|p| p.app_identifier.as_deref().is_some_and(|id| id.eq_ignore_ascii_case(app)))
                    .map(|p| p.id.clone())
            })
            .unwrap_or_else(|| "global".into());

        if config.active_profile_id == target_id || !config.profiles.iter().any(|p| p.id == target_id) {
            return false;
        }
        config.active_profile_id = target_id;
        self.pending_presses.clear();
        true
    }

    pub fn poll_holds(&mut self, now_ms: u64, config: &mut MacroPadConfig) -> Vec<EngineOutcome> {
        if !config.enabled {
            self.pending_presses.clear();
            return Vec::new();
        }
        let threshold = config.hold_threshold_ms;
        let due: Vec<_> = self.pending_presses.values_mut()
            .filter(|p| !p.hold_fired && now_ms.saturating_sub(p.pressed_at_ms) >= threshold)
            .map(|p| { p.hold_fired = true; p.hold_action.clone() })
            .collect();
        let mut outcomes = Vec::new();
        for action in due {
            self.execute_action(action, config, &mut outcomes);
        }
        outcomes
    }

    pub fn handle_event(&mut self, event: &NormalizedInputEvent, now_ms: u64, config: &mut MacroPadConfig) -> Vec<EngineOutcome> {
        if !config.enabled {
            self.pending_presses.clear();
            return Vec::new();
        }
        let mut outcomes = Vec::new();
        match event {
            NormalizedInputEvent::ButtonDown { control_id } => {
                if let Some(binding) = active_binding(config, control_id).cloned() {
                    if let Some(hold_action) = binding.hold_action {
                        self.pending_presses.insert(control_id.clone(), PendingPress {
                            pressed_at_ms: now_ms,
                            hold_fired: false,
                            primary_action: binding.primary_action,
                            hold_action,
                        });
                    } else {
                        self.execute_action(binding.primary_action, config, &mut outcomes);
                    }
                }
            }
            NormalizedInputEvent::ButtonUp { control_id } => {
                if let Some(p) = self.pending_presses.remove(control_id) {
                    if !p.hold_fired {
                        let action = if now_ms.saturating_sub(p.pressed_at_ms) >= config.hold_threshold_ms {
                            p.hold_action
                        } else {
                            p.primary_action
                        };
                        self.execute_action(action, config, &mut outcomes);
                    }
                }
            }
            NormalizedInputEvent::EncoderTick { delta, .. } | NormalizedInputEvent::TouchSlide { delta, .. } => {
                if let (true, Some(mode)) = (*delta != 0, active_dial_mode(config).cloned()) {
                    let action = if *delta > 0 { mode.clockwise_action } else { mode.counter_clockwise_action };
                    for _ in 0..(*delta).unsigned_abs().min(MAX_ENCODER_STEPS_PER_PACKET as u16) {
                        self.execute_action(action.clone(), config, &mut outcomes);
                    }
                }
            }
            NormalizedInputEvent::TouchTap { control_id } => {
                if let Some(binding) = active_binding(config, control_id).cloned() {
                    self.execute_action(binding.primary_action, config, &mut outcomes);
                }
            }
        }
        outcomes
    }

    fn execute_action(&self, action: ActionKind, config: &mut MacroPadConfig, outcomes: &mut Vec<EngineOutcome>) {
        match action {
            ActionKind::Disabled => {}
            ActionKind::ToggleCheatSheet => outcomes.push(EngineOutcome::ToggleCheatSheet),
            ActionKind::SwitchLayer { target_layer_id } => {
                if let Some((layer_id, layer_name)) = switch_layer(config, target_layer_id.as_deref()) {
                    outcomes.push(EngineOutcome::LayerSwitched { layer_id, layer_name });
                }
            }
            ActionKind::SwitchDialMode { target_mode_id } => {
                if let Some((mode_id, mode_name)) = switch_dial_mode(config, target_mode_id.as_deref()) {
                    outcomes.push(EngineOutcome::DialModeSwitched { mode_id, mode_name });
                }
            }
            other => outcomes.push(EngineOutcome::DispatchAction(other)),
        }
    }
}

pub fn active_profile(config: &MacroPadConfig) -> Option<&AppProfile> {
    config.profiles.iter().find(|p| p.id == config.active_profile_id).or_else(|| config.profiles.first())
}

pub fn active_profile_mut(config: &mut MacroPadConfig) -> Option<&mut AppProfile> {
    let idx = config.profiles.iter().position(|p| p.id == config.active_profile_id).unwrap_or(0);
    config.profiles.get_mut(idx)
}

pub fn active_layer(config: &MacroPadConfig) -> Option<&LayerDefinition> {
    let p = active_profile(config)?;
    p.layers.iter().find(|l| l.id == p.active_layer_id).or_else(|| p.layers.first())
}

fn active_binding<'a>(config: &'a MacroPadConfig, control_id: &str) -> Option<&'a ControlBinding> {
    active_layer(config)?.bindings.iter().find(|b| b.control_id == control_id)
}

fn active_dial_mode(config: &MacroPadConfig) -> Option<&DialModeDefinition> {
    let p = active_profile(config)?;
    p.dial_modes.iter().find(|d| d.id == p.active_dial_mode_id).or_else(|| p.dial_modes.first())
}

pub fn switch_layer(config: &mut MacroPadConfig, target_layer_id: Option<&str>) -> Option<(String, String)> {
    let profile = active_profile_mut(config)?;
    let enabled: Vec<usize> = profile.layers.iter().enumerate().filter(|(_, l)| l.enabled).map(|(i, _)| i).collect();
    if enabled.is_empty() { return None; }
    let next_idx = if let Some(tid) = target_layer_id {
        profile.layers.iter().position(|l| l.id == tid && l.enabled)?
    } else {
        let cur = enabled.iter().position(|&i| profile.layers[i].id == profile.active_layer_id).unwrap_or(0);
        enabled[(cur + 1) % enabled.len()]
    };
    profile.active_layer_id = profile.layers[next_idx].id.clone();
    Some((profile.layers[next_idx].id.clone(), profile.layers[next_idx].name.clone()))
}

pub fn switch_dial_mode(config: &mut MacroPadConfig, target_mode_id: Option<&str>) -> Option<(String, String)> {
    let profile = active_profile_mut(config)?;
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
        ActionKind::SwitchLayer { .. } | ActionKind::SwitchDialMode { .. } | ActionKind::ToggleCheatSheet | ActionKind::Disabled => return None,
    })
}
