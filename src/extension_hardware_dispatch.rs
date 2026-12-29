use crate::engine::EngineOutcome;
use crate::extension::{MacroPadState, SyncMask};
use crate::ui::{build_dial_mode_live_activity, build_low_battery_live_activity};
use archipelago_sdk::traits::Context;
use serde_json::json;

impl MacroPadState {
    pub async fn dispatch_outcome(&mut self, outcome: EngineOutcome, ctx: &Context) -> SyncMask {
        self.dispatch_outcome_for_device(None, outcome, ctx).await
    }

    pub async fn dispatch_outcome_for_device(
        &mut self,
        dev_id: Option<&str>,
        outcome: EngineOutcome,
        ctx: &Context,
    ) -> SyncMask {
        self.dispatch_outcome_with_control(dev_id, None, outcome, ctx).await
    }

    pub async fn dispatch_outcome_with_control(
        &mut self,
        dev_id: Option<&str>,
        ctrl_id: Option<&str>,
        outcome: EngineOutcome,
        ctx: &Context,
    ) -> SyncMask {
        match outcome {
            EngineOutcome::DispatchAction(action) => {
                if matches!(
                    action,
                    crate::model::ActionKind::PluginAction { .. }
                        | crate::model::ActionKind::Flow { .. }
                        | crate::model::ActionKind::VariableOp { .. }
                ) {
                    return self.dispatch_brains_action(dev_id, ctrl_id, action, ctx).await;
                }
                self.log_trace(format!("ACTION {action:?}"));
                if let Some((method, payload)) = crate::engine::action_to_ipc(&action) {
                    ctx.send_raw_event(method, payload).await;
                }
                SyncMask::NONE
            }
            EngineOutcome::DialModeSwitched { mode_id, mode_name } => {
                if self.config.show_live_activity_toasts {
                    ctx.update_live_activity(build_dial_mode_live_activity(&mode_id, &mode_name)).await;
                }
                SyncMask::CONFIG_AND_SURFACES
            }
            EngineOutcome::FolderChanged { path } => {
                self.log_trace(format!("FOLDER -> {path:?}"));
                SyncMask::LCD_AND_SURFACES
            }
            EngineOutcome::ToggleKeyMapOverlay => {
                if let Some(id) = dev_id {
                    self.toggle_overlay_for_device(id, ctx).await
                } else {
                    SyncMask::NONE
                }
            }
            EngineOutcome::ToggleRadialRing => {
                self.log_trace("RING toggle_radial_ring");
                ctx.send_raw_event("toggle_radial_ring", json!({})).await;
                SyncMask::NONE
            }
        }
    }

    pub(crate) async fn update_battery(
        &mut self,
        device_key: &str,
        percent: u8,
        is_charging: bool,
        ctx: &Context,
    ) -> bool {
        let clamped = percent.min(100);
        let prev = self.transports.battery_for(device_key);
        let changed = prev != Some((clamped, is_charging));
        self.transports.set_battery(device_key, clamped, is_charging);
        self.battery_poll_attempts.remove(device_key);
        if changed {
            self.log_trace(format!("BATTERY [{device_key}] {clamped}% charging={is_charging}"));
        }
        if let Some(t) = self.telemetry_by_key.get_mut(device_key) {
            t.battery_percent = Some(clamped);
            t.is_charging = is_charging;
            if clamped <= 15 && !is_charging && self.low_battery_alerted.insert(device_key.into()) {
                ctx.update_live_activity(build_low_battery_live_activity(&t.device_name, clamped)).await;
            } else if clamped > 20 || is_charging {
                self.low_battery_alerted.remove(device_key);
            }
        }
        changed
    }
}
