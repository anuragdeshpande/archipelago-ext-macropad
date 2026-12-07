use crate::model::presets::default_global_profile;
use serde::{Deserialize, Serialize};

fn default_schema_version() -> u32 {
    1
}

fn default_hold_threshold_ms() -> u64 {
    350
}

fn default_display_brightness() -> u8 {
    80
}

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
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub enabled: bool,
    pub orientation_degrees: u16,
    pub show_all_labels: bool,
    pub show_live_activity_toasts: bool,
    #[serde(default = "default_hold_threshold_ms")]
    pub hold_threshold_ms: u64,
    #[serde(default = "default_display_brightness")]
    pub display_brightness: u8,
    #[serde(default)]
    pub active_device_id: Option<String>,
    #[serde(default)]
    pub onboarding_completed: bool,
    pub active_profile_id: String,
    pub profiles: Vec<AppProfile>,
}

impl Default for MacroPadConfig {
    fn default() -> Self {
        Self {
            schema_version: default_schema_version(),
            enabled: true,
            orientation_degrees: 0,
            show_all_labels: true,
            show_live_activity_toasts: true,
            hold_threshold_ms: default_hold_threshold_ms(),
            display_brightness: default_display_brightness(),
            active_device_id: Some("xppen-ack05".to_string()),
            onboarding_completed: false,
            active_profile_id: "global".to_string(),
            profiles: vec![default_global_profile()],
        }
    }
}
