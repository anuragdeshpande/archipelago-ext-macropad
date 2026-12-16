use crate::brains::types::{LiveTileState, NativeFlowNode, VariableOperation};
use crate::model::ActionKind;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub const MAX_FLOW_DEPTH: usize = 8;
pub const MAX_FLOW_REPEAT: usize = 100;
pub const MAX_FLOW_STEPS: usize = 64;

/// Thread-safe, serializable variable store supporting `{{name}}` template interpolation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VariableStore {
    vars: BTreeMap<String, Value>,
}

impl VariableStore {
    pub fn from_map(vars: BTreeMap<String, Value>) -> Self {
        Self { vars }
    }

    pub fn into_map(&self) -> BTreeMap<String, Value> {
        self.vars.clone()
    }

    pub fn get(&self, name: &str) -> Option<&Value> {
        self.vars.get(name.trim())
    }

    pub fn all(&self) -> &BTreeMap<String, Value> {
        &self.vars
    }

    pub fn apply(&mut self, name: &str, op: VariableOperation, value: Option<Value>) -> Option<Value> {
        let key = name.trim().to_string();
        if key.is_empty() {
            return None;
        }
        match op {
            VariableOperation::Set => {
                let v = value.unwrap_or(Value::Null);
                self.vars.insert(key, v.clone());
                Some(v)
            }
            VariableOperation::Toggle => {
                let next = !self.vars.get(&key).and_then(Value::as_bool).unwrap_or(false);
                let v = Value::Bool(next);
                self.vars.insert(key, v.clone());
                Some(v)
            }
            VariableOperation::Increment => {
                let step = value.as_ref().and_then(Value::as_i64).unwrap_or(1);
                let cur = self.vars.get(&key).and_then(Value::as_i64).unwrap_or(0);
                let v = json!(cur.saturating_add(step));
                self.vars.insert(key, v.clone());
                Some(v)
            }
            VariableOperation::Delete => {
                self.vars.remove(&key);
                None
            }
        }
    }
}

/// Replaces `{{var}}` placeholders in `input` using `store`; unknown tokens stay intact.
pub fn interpolate_template(input: &str, store: &VariableStore) -> String {
    if !input.contains("{{") {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let key = after[..end].trim();
        if let Some(val) = store.get(key) {
            match val {
                Value::String(s) => out.push_str(s),
                Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
                Value::Number(n) => out.push_str(&n.to_string()),
                Value::Null => {}
                other => out.push_str(&other.to_string()),
            }
        } else {
            out.push_str(&rest[start..start + 2 + end + 2]);
        }
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

pub fn interpolate_json(value: &Value, store: &VariableStore) -> Value {
    match value {
        Value::String(s) => Value::String(interpolate_template(s, store)),
        Value::Array(items) => Value::Array(items.iter().map(|v| interpolate_json(v, store)).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), interpolate_json(v, store)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Deterministic output produced by executing a native Rust `Flow`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FlowRunOutput {
    pub dispatches: Vec<ActionKind>,
    pub total_delay_ms: u64,
    pub var_changes: Vec<(String, Option<Value>)>,
    pub tile_updates: Vec<LiveTileState>,
    pub steps_executed: usize,
    pub truncated: bool,
}

/// Pure, bounded, sub-millisecond Rust Flow evaluator.
pub struct NativeFlowRunner;

impl NativeFlowRunner {
    pub fn execute(nodes: &[NativeFlowNode], store: &mut VariableStore, now_ms: u64) -> FlowRunOutput {
        let mut out = FlowRunOutput::default();
        Self::run_slice(nodes, store, now_ms, 0, &mut out);
        out
    }

    fn run_slice(
        nodes: &[NativeFlowNode],
        store: &mut VariableStore,
        now_ms: u64,
        depth: usize,
        out: &mut FlowRunOutput,
    ) {
        if depth >= MAX_FLOW_DEPTH || out.steps_executed >= MAX_FLOW_STEPS {
            out.truncated = true;
            return;
        }
        for node in nodes {
            if out.steps_executed >= MAX_FLOW_STEPS {
                out.truncated = true;
                return;
            }
            out.steps_executed += 1;
            match node {
                NativeFlowNode::Action { action } => {
                    out.dispatches.push(Self::interpolate_action(action, store));
                }
                NativeFlowNode::DelayMs { ms } => {
                    out.total_delay_ms = out.total_delay_ms.saturating_add(u64::from((*ms).min(5_000)));
                }
                NativeFlowNode::SetVar { name, value } => {
                    let resolved = interpolate_json(value, store);
                    let next = store.apply(name, VariableOperation::Set, Some(resolved));
                    out.var_changes.push((name.clone(), next));
                }
                NativeFlowNode::ToggleVar { name } => {
                    let next = store.apply(name, VariableOperation::Toggle, None);
                    let badge = next
                        .as_ref()
                        .and_then(Value::as_bool)
                        .map(|b| if b { "ON".to_string() } else { "OFF".to_string() });
                    out.var_changes.push((name.clone(), next));
                    out.tile_updates.push(LiveTileState {
                        label: Some(name.clone()),
                        badge,
                        updated_at_ms: now_ms,
                        ..Default::default()
                    });
                }
                NativeFlowNode::IfVarEquals {
                    name,
                    expected,
                    then_steps,
                    else_steps,
                } => {
                    let matches = store.get(name) == Some(expected);
                    let branch = if matches { then_steps } else { else_steps };
                    Self::run_slice(branch, store, now_ms, depth + 1, out);
                }
                NativeFlowNode::Repeat { count, steps } => {
                    let reps = (*count as usize).min(MAX_FLOW_REPEAT);
                    if (*count as usize) > MAX_FLOW_REPEAT {
                        out.truncated = true;
                    }
                    for _ in 0..reps {
                        if out.steps_executed >= MAX_FLOW_STEPS {
                            out.truncated = true;
                            return;
                        }
                        Self::run_slice(steps, store, now_ms, depth + 1, out);
                    }
                }
                NativeFlowNode::Parallel { branches } => {
                    for branch in branches {
                        if out.steps_executed >= MAX_FLOW_STEPS {
                            out.truncated = true;
                            return;
                        }
                        Self::run_slice(branch, store, now_ms, depth + 1, out);
                    }
                }
            }
        }
    }

    fn interpolate_action(action: &ActionKind, store: &VariableStore) -> ActionKind {
        match action {
            ActionKind::PluginAction {
                provider,
                action_type,
                parameters,
            } => ActionKind::PluginAction {
                provider: provider.clone(),
                action_type: action_type.clone(),
                parameters: interpolate_json(parameters, store),
            },
            ActionKind::OpenUrl { url } => ActionKind::OpenUrl {
                url: interpolate_template(url, store),
            },
            other => other.clone(),
        }
    }
}
