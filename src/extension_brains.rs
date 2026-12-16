use crate::brains::{
    interpolate_json, LiveTileState, NativeFlowRunner,
};
use crate::engine::action_to_ipc;
use crate::extension::{MacroPadState, SyncMask};
use crate::model::ActionKind;
use archipelago_sdk::traits::Context;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn live_tile_control_key(dev_id: &str, ctrl_id: &str) -> String {
    format!("{dev_id}:{ctrl_id}")
}

impl MacroPadState {

    pub async fn handle_brains_value_changed(
        &mut self,
        action_id: &str,
        value: &Value,
        _ctx: &Context,
    ) -> Option<SyncMask> {
        match action_id {
            "bundeck_enabled" => {
                let enabled = value.as_bool()?;
                self.config.bundeck.enabled = enabled;
                self.brains.clear_error();
                if !enabled {
                    self.brains.shutdown().await;
                    self.log_trace("BUNDECK engine disabled and stopped");
                } else {
                    self.log_trace("BUNDECK engine enabled (lazy start ready)");
                }
                Some(SyncMask::CONFIG_AND_SURFACES)
            }
            "bundeck_idle_secs" => {
                let secs = value
                    .as_u64()
                    .or_else(|| value.as_str().and_then(|s| s.trim().parse::<u64>().ok()))?;
                self.config.bundeck.idle_shutdown_secs = secs.min(86_400);
                Some(SyncMask::CONFIG_AND_SURFACES)
            }
            _ => None,
        }
    }

    pub async fn handle_brains_button_clicked(&mut self, action_id: &str) -> Option<SyncMask> {
        if action_id != "bundeck_refresh_catalog" {
            return None;
        }
        if !self.config.bundeck.enabled {
            self.log_trace("BUNDECK refresh skipped (engine disabled)");
            return Some(SyncMask::SURFACES);
        }
        let dir = self.store.root_dir().to_path_buf();
        let cfg = self.config.bundeck.clone();
        match self.brains.catalog(&dir, &cfg, true).await {
            Ok(actions) => {
                self.log_trace(format!("BUNDECK catalog refreshed ({} actions)", actions.len()));
            }
            Err(err) => {
                self.log_trace(format!("ERR BUNDECK catalog: {err}"));
            }
        }
        Some(SyncMask::SURFACES)
    }

    pub async fn dispatch_brains_action(
        &mut self,
        dev_id: Option<&str>,
        ctrl_id: Option<&str>,
        action: ActionKind,
        ctx: &Context,
    ) -> SyncMask {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        match action {
            ActionKind::VariableOp { name, operation, value } => {
                let next = self.variables.apply(&name, operation, value);
                self.config.variables = self.variables.into_map();
                let badge = format_var_badge(next.as_ref());
                let tile = LiveTileState {
                    label: Some(name.clone()),
                    badge: Some(badge.clone()),
                    updated_at_ms: now_ms,
                    ..Default::default()
                };
                self.store_live_tile(dev_id, ctrl_id, Some(format!("var:{name}")), tile);
                self.log_trace(format!("VAR {name} -> {badge}"));
                SyncMask {
                    persist: true,
                    lcd: true,
                    surfaces: false,
                    overlay: self.active_overlay_device_id.is_some(),
                }
            }
            ActionKind::Flow { steps } => {
                let out = NativeFlowRunner::execute(&steps, &mut self.variables, now_ms);
                self.config.variables = self.variables.into_map();
                let mut mask = SyncMask {
                    persist: !out.var_changes.is_empty(),
                    lcd: !out.tile_updates.is_empty(),
                    surfaces: false,
                    overlay: !out.tile_updates.is_empty() && self.active_overlay_device_id.is_some(),
                };
                for tile in out.tile_updates {
                    self.store_live_tile(dev_id, ctrl_id, None, tile);
                }
                for step_action in out.dispatches {
                    match step_action {
                        ActionKind::PluginAction { .. } | ActionKind::VariableOp { .. } => {
                            let m = Box::pin(self.dispatch_brains_action(dev_id, ctrl_id, step_action, ctx)).await;
                            mask.persist |= m.persist;
                            mask.lcd |= m.lcd;
                            mask.surfaces |= m.surfaces;
                            mask.overlay |= m.overlay;
                        }
                        other => {
                            if let Some((method, payload)) = action_to_ipc(&other) {
                                ctx.send_raw_event(method, payload).await;
                            }
                        }
                    }
                }
                mask
            }
            ActionKind::PluginAction {
                provider,
                action_type,
                parameters,
            } => {
                if !self.config.bundeck.enabled {
                    self.log_trace(format!("BUNDECK disabled — skipped {action_type}"));
                    return SyncMask::NONE;
                }
                let resolved_params = interpolate_json(&parameters, &self.variables);
                let exec_ctx = json!({
                    "provider": provider,
                    "deviceId": dev_id,
                    "controlId": ctrl_id,
                    "source": "archipelago-macropad",
                });
                let dir = self.store.root_dir().to_path_buf();
                let cfg = self.config.bundeck.clone();
                match self
                    .brains
                    .execute_action(&dir, &cfg, &action_type, &resolved_params, &exec_ctx)
                    .await
                {
                    Ok(outcome) => {
                        self.log_trace(format!(
                            "PLUGIN {action_type} ok={} ({:.1}ms)",
                            outcome.success, outcome.duration
                        ));
                        if let Some(err) = outcome.error.as_deref() {
                            self.log_trace(format!("PLUGIN {action_type} err: {err}"));
                        }
                        if let Some(tile) = outcome.tile_state {
                            self.store_live_tile(dev_id, ctrl_id, Some(action_type), tile);
                            return SyncMask {
                                persist: false,
                                lcd: true,
                                surfaces: false,
                                overlay: self.active_overlay_device_id.is_some(),
                            };
                        }
                        SyncMask::NONE
                    }
                    Err(err) => {
                        self.log_trace(format!("ERR plugin {action_type}: {err}"));
                        SyncMask::SURFACES
                    }
                }
            }
            _ => SyncMask::NONE,
        }
    }

    fn store_live_tile(
        &mut self,
        dev_id: Option<&str>,
        ctrl_id: Option<&str>,
        fallback_key: Option<String>,
        tile: LiveTileState,
    ) {
        if let (Some(d), Some(c)) = (dev_id, ctrl_id) {
            self.live_tile_states.insert(live_tile_control_key(d, c), tile.clone());
        }
        if let Some(fk) = fallback_key {
            self.live_tile_states.insert(fk, tile);
        }
    }
}

/// Updates a `PluginAction`, `VariableOp`, or `Flow` slot field from an SDUI input event.
pub fn apply_brains_slot_field(action: &mut ActionKind, field: &str, raw: &str) -> bool {
    match field {
        "plugin_type" => {
            if let ActionKind::PluginAction { action_type, .. } = action {
                *action_type = raw.trim().to_string();
                return true;
            }
        }
        "plugin_params" => {
            let parsed = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| Value::String(raw.into()));
            if let ActionKind::PluginAction { parameters, .. } = action {
                *parameters = parsed;
                return true;
            }
        }
        "var_name" => {
            if let ActionKind::VariableOp { name, .. } = action {
                *name = raw.trim().to_string();
                return true;
            }
        }
        "var_op" => {
            let next_op = match raw.trim() {
                "set" => crate::brains::VariableOperation::Set,
                "increment" => crate::brains::VariableOperation::Increment,
                "delete" => crate::brains::VariableOperation::Delete,
                _ => crate::brains::VariableOperation::Toggle,
            };
            if let ActionKind::VariableOp { operation, .. } = action {
                *operation = next_op;
                return true;
            }
        }
        "var_val" => {
            let parsed = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| Value::String(raw.into()));
            if let ActionKind::VariableOp { value, .. } = action {
                *value = Some(parsed);
                return true;
            }
        }
        "flow_json" => {
            if let Ok(parsed) = serde_json::from_str::<Vec<crate::brains::NativeFlowNode>>(raw) {
                if let ActionKind::Flow { steps } = action {
                    *steps = parsed;
                    return true;
                }
            }
        }
        _ => {}
    }
    false
}

fn format_var_badge(v: Option<&Value>) -> String {
    match v {
        Some(Value::Bool(true)) => "ON".into(),
        Some(Value::Bool(false)) => "OFF".into(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::String(s)) => s.chars().take(12).collect(),
        _ => "—".into(),
    }
}
