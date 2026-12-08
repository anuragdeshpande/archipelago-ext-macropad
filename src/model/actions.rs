use crate::model::presets::default_clean_global_profile;
use crate::model::{ControlKind, DeviceDefinition};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

fn default_schema_version() -> u32 {
    2
}

fn default_true() -> bool {
    true
}

fn default_hold_threshold_ms() -> u64 {
    350
}

fn default_display_brightness() -> u8 {
    80
}

fn default_profile_id() -> String {
    "global".to_string()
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
    SwitchDialMode {
        target_mode_id: Option<String>,
    },
    OpenFolder {
        folder_id: String,
        name: String,
    },
    FolderBack,
    ToggleKeyMapOverlay,
    ToggleRadialRing,
    ToggleCheatSheet,
    DockWidget {
        widget_id: String,
        #[serde(default)]
        tab_id: Option<String>,
    },
    Disabled,
}

/// Nested button page opened when pressing an `OpenFolder` key (e.g. on Elgato Stream Deck).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FolderDefinition {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub bindings: Vec<ControlBinding>,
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

/// A switchable rotary/touch dial mode (e.g., W1–W4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DialModeDefinition {
    pub id: String,
    pub name: String,
    pub clockwise_action: ActionKind,
    pub counter_clockwise_action: ActionKind,
}

/// Global or per-application profile containing control bindings, dial modes, folders, and pad rotation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppProfile {
    pub id: String,
    pub name: String,
    /// `None` denotes the fallback Global profile.
    pub app_identifier: Option<String>,
    #[serde(default)]
    pub orientation_degrees: u16,
    #[serde(default)]
    pub active_dial_mode_id: String,
    #[serde(default)]
    pub bindings: Vec<ControlBinding>,
    #[serde(default)]
    pub dial_modes: Vec<DialModeDefinition>,
    #[serde(default)]
    pub folders: BTreeMap<String, FolderDefinition>,
}

/// Per-device configuration so multiple physical macropads run independently at the same time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_display_brightness")]
    pub display_brightness: u8,
    #[serde(default = "default_profile_id")]
    pub active_profile_id: String,
    #[serde(default)]
    pub profiles: Vec<AppProfile>,
}

impl DeviceConfig {
    pub fn clean(has_rotary: bool) -> Self {
        Self {
            enabled: true,
            display_brightness: default_display_brightness(),
            active_profile_id: default_profile_id(),
            profiles: vec![default_clean_global_profile(has_rotary)],
        }
    }

    pub fn clean_for_device(device: &DeviceDefinition) -> Self {
        let has_rotary = device.controls.iter().any(|c| c.kind == ControlKind::RotaryEncoder);
        Self::clean(has_rotary)
    }
}

impl Default for DeviceConfig {
    fn default() -> Self {
        Self::clean(false)
    }
}

/// Top-level extension configuration persisted to disk and synced to SDUI (`schema_version = 2`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacroPadConfig {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub show_all_labels: bool,
    #[serde(default = "default_true")]
    pub show_live_activity_toasts: bool,
    #[serde(default = "default_hold_threshold_ms")]
    pub hold_threshold_ms: u64,
    #[serde(default)]
    pub onboarding_completed: bool,
    #[serde(default = "default_overlay_popover_edge")]
    pub overlay_popover_edge: String,
    #[serde(default)]
    pub devices: BTreeMap<String, DeviceConfig>,
}

fn default_overlay_popover_edge() -> String {
    "top".into()
}

impl Default for MacroPadConfig {
    fn default() -> Self {
        Self {
            schema_version: default_schema_version(),
            enabled: true,
            show_all_labels: true,
            show_live_activity_toasts: true,
            hold_threshold_ms: default_hold_threshold_ms(),
            onboarding_completed: false,
            overlay_popover_edge: default_overlay_popover_edge(),
            devices: BTreeMap::new(),
        }
    }
}

impl MacroPadConfig {
    pub fn device_config(&self, device_id: &str) -> Option<&DeviceConfig> {
        self.devices.get(device_id)
    }

    pub fn ensure_device_config(&mut self, device: &DeviceDefinition) -> &mut DeviceConfig {
        self.devices
            .entry(device.id.clone())
            .or_insert_with(|| DeviceConfig::clean_for_device(device))
    }
}
