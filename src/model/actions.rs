use serde::{Deserialize, Serialize};

/// Standardized, cross-platform actions that can be bound to any macropad control.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ActionKind {
    Shortcut {
        key: String,
        #[serde(default)]
        modifiers: Vec<String>,
    },
    Macro {
        steps: Vec<MacroStep>,
    },
    Mouse {
        operation: MouseOperation,
    },
    MediaControl {
        command: MediaCommand,
    },
    SystemAction {
        action: SystemOperation,
    },
    LaunchApp {
        app_identifier: String,
    },
    OpenUrl {
        url: String,
    },
    SwitchLayer {
        target_layer_id: Option<String>,
    },
    SwitchDialMode {
        target_mode_id: Option<String>,
    },
    ToggleCheatSheet,
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacroStep {
    pub key: String,
    #[serde(default)]
    pub modifiers: Vec<String>,
    #[serde(default)]
    pub delay_ms: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MouseOperation {
    LeftClick,
    RightClick,
    MiddleClick,
    DoubleClick,
    ScrollUp,
    ScrollDown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaCommand {
    PlayPause,
    NextTrack,
    PreviousTrack,
    VolumeUp,
    VolumeDown,
    Mute,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemOperation {
    MissionControl,
    AppExpose,
    ShowDesktop,
    SwitchMonitor,
    DisplayBrightnessUp,
    DisplayBrightnessDown,
}

/// Binding attached to a single physical control, supporting optional dual-function tap/hold.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlBinding {
    pub control_id: String,
    pub custom_label: Option<String>,
    pub primary_action: ActionKind,
    pub hold_action: Option<ActionKind>,
}

/// A switchable key bank (e.g., G1–G4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayerDefinition {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub bindings: Vec<ControlBinding>,
}

/// A switchable rotary/touch dial mode (e.g., W1–W4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DialModeDefinition {
    pub id: String,
    pub name: String,
    pub clockwise_action: ActionKind,
    pub counter_clockwise_action: ActionKind,
}

/// Global or per-application profile containing key layers and dial modes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppProfile {
    pub id: String,
    pub name: String,
    /// `None` denotes the fallback Global profile.
    pub app_identifier: Option<String>,
    pub active_layer_id: String,
    pub active_dial_mode_id: String,
    pub layers: Vec<LayerDefinition>,
    pub dial_modes: Vec<DialModeDefinition>,
}

/// Top-level extension configuration persisted to disk and synced to SDUI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacroPadConfig {
    pub enabled: bool,
    pub orientation_degrees: u16,
    pub show_all_labels: bool,
    pub show_live_activity_toasts: bool,
    pub active_profile_id: String,
    pub profiles: Vec<AppProfile>,
}

impl Default for MacroPadConfig {
    fn default() -> Self {
        let default_layers = (1..=4)
            .map(|idx| LayerDefinition {
                id: format!("g{idx}"),
                name: format!("Group {idx}"),
                enabled: true,
                bindings: Vec::new(),
            })
            .collect();

        let default_dial_modes = vec![
            DialModeDefinition {
                id: "w1".to_string(),
                name: "Zoom".to_string(),
                clockwise_action: ActionKind::Shortcut {
                    key: "=".to_string(),
                    modifiers: vec!["command".to_string()],
                },
                counter_clockwise_action: ActionKind::Shortcut {
                    key: "-".to_string(),
                    modifiers: vec!["command".to_string()],
                },
            },
            DialModeDefinition {
                id: "w2".to_string(),
                name: "Scroll".to_string(),
                clockwise_action: ActionKind::Mouse {
                    operation: MouseOperation::ScrollDown,
                },
                counter_clockwise_action: ActionKind::Mouse {
                    operation: MouseOperation::ScrollUp,
                },
            },
            DialModeDefinition {
                id: "w3".to_string(),
                name: "Volume".to_string(),
                clockwise_action: ActionKind::MediaControl {
                    command: MediaCommand::VolumeUp,
                },
                counter_clockwise_action: ActionKind::MediaControl {
                    command: MediaCommand::VolumeDown,
                },
            },
            DialModeDefinition {
                id: "w4".to_string(),
                name: "Brush Size".to_string(),
                clockwise_action: ActionKind::Shortcut {
                    key: "]".to_string(),
                    modifiers: Vec::new(),
                },
                counter_clockwise_action: ActionKind::Shortcut {
                    key: "[".to_string(),
                    modifiers: Vec::new(),
                },
            },
        ];

        Self {
            enabled: true,
            orientation_degrees: 0,
            show_all_labels: true,
            show_live_activity_toasts: true,
            active_profile_id: "global".to_string(),
            profiles: vec![AppProfile {
                id: "global".to_string(),
                name: "Global".to_string(),
                app_identifier: None,
                active_layer_id: "g1".to_string(),
                active_dial_mode_id: "w1".to_string(),
                layers: default_layers,
                dial_modes: default_dial_modes,
            }],
        }
    }
}
