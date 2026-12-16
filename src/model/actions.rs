use crate::brains::{BunDeckEngineConfig, NativeFlowNode, VariableOperation};
use crate::devices::VirtualPadDefinition;
use crate::model::presets::default_clean_global_profile;
use crate::model::{ControlKind, DeviceDefinition};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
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
    FolderPagePrev,
    FolderPageNext,
    ToggleKeyMapOverlay,
    ToggleRadialRing,
    ToggleCheatSheet,
    DockWidget {
        widget_id: String,
        #[serde(default)]
        tab_id: Option<String>,
    },
    PluginAction {
        #[serde(default = "default_plugin_provider")]
        provider: String,
        action_type: String,
        #[serde(default)]
        parameters: Value,
    },
    Flow {
        #[serde(default)]
        steps: Vec<NativeFlowNode>,
    },
    VariableOp {
        name: String,
        operation: VariableOperation,
        #[serde(default)]
        value: Option<Value>,
    },
    Disabled,
}

fn default_plugin_provider() -> String {
    "bundeck".to_string()
}

/// One horizontal page of key bindings inside a macro-folder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FolderPage {
    #[serde(default)]
    pub bindings: Vec<ControlBinding>,
}

/// Nested button folder opened via `OpenFolder`, supporting multiple horizontal pages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FolderDefinition {
    pub id: String,
    pub name: String,
    pub pages: Vec<FolderPage>,
}

impl FolderDefinition {
    /// Creates a new folder containing a single page initialized with `bindings`.
    pub fn with_single_page(id: impl Into<String>, name: impl Into<String>, bindings: Vec<ControlBinding>) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            pages: vec![FolderPage { bindings }],
        }
    }

    pub fn page_count(&self) -> usize {
        self.pages.len().max(1)
    }

    pub fn page_bindings(&self, page_index: usize) -> &[ControlBinding] {
        self.pages
            .get(page_index)
            .map(|p| p.bindings.as_slice())
            .unwrap_or(&[])
    }

    pub fn page_bindings_mut(&mut self, page_index: usize) -> Option<&mut Vec<ControlBinding>> {
        self.pages.get_mut(page_index).map(|p| &mut p.bindings)
    }

    pub fn page_has_action(&self, page_index: usize, predicate: impl Fn(&ActionKind) -> bool) -> bool {
        self.page_bindings(page_index)
            .iter()
            .any(|b| predicate(&b.primary_action))
    }

    pub fn page_back_count(&self, page_index: usize) -> usize {
        self.page_bindings(page_index)
            .iter()
            .filter(|b| matches!(b.primary_action, ActionKind::FolderBack))
            .count()
    }

    /// Returns human-readable setup warnings when multi-page navigation keys are missing.
    pub fn missing_pagination_warnings(&self) -> Vec<String> {
        let mut warnings = Vec::new();
        for idx in 0..self.pages.len() {
            let page_num = idx + 1;
            if self.page_back_count(idx) == 0 {
                warnings.push(format!("Page {page_num} is missing a Folder Back key."));
            }
            if self.pages.len() > 1 {
                if idx > 0 && !self.page_has_action(idx, |a| matches!(a, ActionKind::FolderPagePrev)) {
                    warnings.push(format!(
                        "Page {page_num} needs a Previous Page key so you can scroll left."
                    ));
                }
                if idx + 1 < self.pages.len()
                    && !self.page_has_action(idx, |a| matches!(a, ActionKind::FolderPageNext))
                {
                    warnings.push(format!(
                        "Page {page_num} needs a Next Page key so you can scroll right."
                    ));
                }
            }
        }
        warnings
    }
}

impl<'de> Deserialize<'de> for FolderDefinition {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct RawFolder {
            id: String,
            name: String,
            #[serde(default)]
            pages: Option<Vec<FolderPage>>,
            #[serde(default)]
            bindings: Vec<ControlBinding>,
        }
        let raw = RawFolder::deserialize(deserializer)?;
        let mut pages = raw
            .pages
            .unwrap_or_else(|| vec![FolderPage { bindings: raw.bindings }]);
        if pages.is_empty() {
            pages.push(FolderPage::default());
        }
        Ok(FolderDefinition {
            id: raw.id,
            name: raw.name,
            pages,
        })
    }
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

/// Binding attached to a single physical control, supporting tap, hold, and optional double-tap.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlBinding {
    pub control_id: String,
    pub custom_label: Option<String>,
    #[serde(default)]
    pub custom_icon: Option<String>,
    pub primary_action: ActionKind,
    pub hold_action: Option<ActionKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub double_tap_action: Option<ActionKind>,
}

/// Edge placement for an on-screen macropad overlay's custom pad name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PadNamePlacement {
    #[default]
    Hidden,
    TopCenter,
    BottomCenter,
    LeftCenter,
    RightCenter,
}

impl PadNamePlacement {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hidden => "hidden",
            Self::TopCenter => "top_center",
            Self::BottomCenter => "bottom_center",
            Self::LeftCenter => "left_center",
            Self::RightCenter => "right_center",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "top_center" => Self::TopCenter,
            "bottom_center" => Self::BottomCenter,
            "left_center" => Self::LeftCenter,
            "right_center" => Self::RightCenter,
            _ => Self::Hidden,
        }
    }
}

/// Host-registered global hotkey (`key_shortcut` bridge) for toggling a physical or virtual pad overlay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlobalHotkeyBinding {
    pub key_code: u16,
    #[serde(default)]
    pub modifiers_raw_value: u64,
    #[serde(default)]
    pub display_string: String,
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

/// Per-device configuration so multiple physical or virtual macropads run independently at the same time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_display_brightness")]
    pub display_brightness: u8,
    #[serde(default = "default_profile_id")]
    pub active_profile_id: String,
    #[serde(default)]
    pub custom_name: Option<String>,
    #[serde(default)]
    pub name_placement: PadNamePlacement,
    #[serde(default)]
    pub toggle_hotkey: Option<GlobalHotkeyBinding>,
    #[serde(default)]
    pub profiles: Vec<AppProfile>,
}

impl DeviceConfig {
    pub fn clean(has_rotary: bool) -> Self {
        Self {
            enabled: true,
            display_brightness: default_display_brightness(),
            active_profile_id: default_profile_id(),
            custom_name: None,
            name_placement: PadNamePlacement::Hidden,
            toggle_hotkey: None,
            profiles: vec![default_clean_global_profile(has_rotary)],
        }
    }

    pub fn clean_for_device(device: &DeviceDefinition) -> Self {
        let has_rotary = device.controls.iter().any(|c| c.kind == ControlKind::RotaryEncoder);
        let mut cfg = Self::clean(has_rotary);
        if crate::devices::is_virtual_device_id(&device.id) {
            cfg.custom_name = Some(device.name.clone());
            cfg.name_placement = PadNamePlacement::TopCenter;
        }
        cfg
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
    pub show_unconfigured_devices: bool,
    #[serde(default)]
    pub onboarding_completed: bool,
    #[serde(default)]
    pub virtual_pads: Vec<VirtualPadDefinition>,
    #[serde(default)]
    pub devices: BTreeMap<String, DeviceConfig>,
    #[serde(default)]
    pub bundeck: BunDeckEngineConfig,
    #[serde(default)]
    pub variables: BTreeMap<String, Value>,
}

impl Default for MacroPadConfig {
    fn default() -> Self {
        Self {
            schema_version: default_schema_version(),
            enabled: true,
            show_all_labels: true,
            show_live_activity_toasts: true,
            hold_threshold_ms: default_hold_threshold_ms(),
            show_unconfigured_devices: false,
            onboarding_completed: false,
            virtual_pads: Vec::new(),
            devices: BTreeMap::new(),
            bundeck: BunDeckEngineConfig::default(),
            variables: BTreeMap::new(),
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
