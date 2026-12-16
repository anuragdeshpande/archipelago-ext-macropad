use crate::model::ActionKind;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

fn default_idle_shutdown_secs() -> u64 {
    300
}

/// Runtime-neutral live visual feedback pushed back onto any hardware key, LCD tile, or overlay.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveTileState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sublabel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_hex: Option<String>,
    #[serde(default)]
    pub updated_at_ms: u64,
}

/// Operations on MacroPad's native in-memory & persisted `VariableStore`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VariableOperation {
    Set,
    Toggle,
    Increment,
    Delete,
}

/// Lightweight, device-agnostic native Flow AST executed directly in Rust (zero IPC overhead).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum NativeFlowNode {
    /// Dispatches any `ActionKind` (including `PluginAction` or host shortcut/media/app actions).
    Action {
        action: Box<crate::model::ActionKind>,
    },
    /// Inserts a bounded delay (clamped at 5,000ms) between steps.
    DelayMs { ms: u32 },
    /// Mutates a named variable in `VariableStore`.
    SetVar {
        name: String,
        value: Value,
    },
    /// Toggles a boolean variable in `VariableStore`.
    ToggleVar { name: String },
    /// Branches based on `variables[name] == expected`.
    IfVarEquals {
        name: String,
        expected: Value,
        #[serde(default)]
        then_steps: Vec<NativeFlowNode>,
        #[serde(default)]
        else_steps: Vec<NativeFlowNode>,
    },
    /// Repeats child steps up to a hard safety cap (`MAX_REPEAT = 100`).
    Repeat {
        count: u32,
        #[serde(default)]
        steps: Vec<NativeFlowNode>,
    },
    /// Runs child branches logically in sequence/parallel batch within one Flow execution.
    Parallel {
        #[serde(default)]
        branches: Vec<Vec<NativeFlowNode>>,
    },
}

/// Opt-in configuration for the folded headless BunDeck plugin & automation engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BunDeckEngineConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_idle_shutdown_secs")]
    pub idle_shutdown_secs: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bun_binary_override: Option<String>,
}

impl Default for BunDeckEngineConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            idle_shutdown_secs: default_idle_shutdown_secs(),
            bun_binary_override: None,
        }
    }
}

/// Cached catalog descriptor for one action exposed by the BunDeck plugin engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCatalogAction {
    #[serde(alias = "type")]
    pub action_type: String,
    pub plugin_id: String,
    pub plugin_name: String,
    pub action_id: String,
    pub name: String,
    pub category: String,
    #[serde(default)]
    pub description: String,
}

/// Outcome returned after executing a plugin action through the headless BunDeck bridge.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginExecOutcome {
    pub success: bool,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub duration: f64,
    #[serde(default)]
    pub tile_state: Option<LiveTileState>,
}

/// Resolves live tile feedback by `(device_id, control_id)` first, falling back to shared plugin/variable keys.
pub fn resolve_tile_state<'a>(
    states: &'a HashMap<String, LiveTileState>,
    device_id: &str,
    control_id: &str,
    action: &ActionKind,
) -> Option<&'a LiveTileState> {
    let ctrl_key = format!("{device_id}:{control_id}");
    states.get(&ctrl_key).or_else(|| match action {
        ActionKind::PluginAction { action_type, .. } => states.get(action_type),
        ActionKind::VariableOp { name, .. } => states.get(&format!("var:{name}")),
        _ => None,
    })
}
