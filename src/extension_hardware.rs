use crate::devices::driver_for_device;
use crate::engine::{active_layer, EngineOutcome};
use crate::extension::{MacroPadState, SyncMask};
use crate::learning::{LearningFrameOutcome, LearningPhase};
use crate::model::DeviceTelemetry;
use crate::transport::{parse_host_event, HardwareTransportEvent};
use crate::ui::{
    build_connection_live_activity, build_dial_mode_live_activity, build_layer_live_activity,
    build_low_battery_live_activity,
};
use archipelago_sdk::traits::Context;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

impl MacroPadState {
    pub async fn sync_device_lcd_layer(&self, ctx: &Context) {
        let Some(layer) = active_layer(&self.config) else { return; };
        for (key, drv) in &self.drivers {
            let cmds = drv.render_layer_commands(key, layer, &drv.blueprint());
            if !cmds.is_empty() {
                self.send_transport_commands(&cmds, ctx).await;
            }
        }
    }

    pub async fn handle_hardware_event(&mut self, event_name: &str, payload: &Value, ctx: &Context) -> SyncMask {
        let Some(hw_event) = parse_host_event(event_name, payload) else {
            return SyncMask::NONE;
        };
        self.transports.handle_event(&hw_event);

        match hw_event {
            HardwareTransportEvent::DeviceAttached { device } => {
                self.log_trace(format!("ATTACH {} ({:04X}:{:04X}) via {:?}", device.name, device.vendor_id, device.product_id, device.transport));
                if let Some(drv) = driver_for_device(&device, &self.registry) {
                    let bp = drv.blueprint();
                    let init_cmds = drv.init_commands(&device.device_key, device.transport);
                    self.config.active_device_id = Some(bp.id);
                    self.telemetry = Some(DeviceTelemetry {
                        device_id: self.config.active_device_id.clone().unwrap_or_default(),
                        device_name: device.name.clone(),
                        connected: true,
                        transport: device.transport,
                        battery_percent: None,
                        is_charging: false,
                        firmware_version: device.firmware_version,
                    });
                    self.send_transport_commands(&init_cmds, ctx).await;
                    self.drivers.insert(device.device_key, drv);
                    if self.config.show_live_activity_toasts {
                        ctx.update_live_activity(build_connection_live_activity(&device.name, true)).await;
                    }
                }
                SyncMask { persist: false, lcd: true, surfaces: true }
            }
            HardwareTransportEvent::DeviceDetached { device_key } => {
                let name = self.telemetry.as_ref().map(|t| t.device_name.clone()).unwrap_or_else(|| device_key.clone());
                self.drivers.remove(&device_key);
                self.low_battery_alerted.remove(&device_key);
                self.log_trace(format!("DETACH {device_key}"));
                if self.transports.attached_devices().is_empty() {
                    if let Some(t) = &mut self.telemetry { t.connected = false; }
                }
                if self.config.show_live_activity_toasts {
                    ctx.update_live_activity(build_connection_live_activity(&name, false)).await;
                }
                SyncMask::SURFACES
            }
            HardwareTransportEvent::BatteryUpdated { device_key, percent, is_charging } => {
                self.update_battery(&device_key, percent, is_charging, ctx).await;
                SyncMask::SURFACES
            }
            HardwareTransportEvent::SleepWakeRecovered => {
                self.log_trace("WAKE sleep_wake_recovered");
                let attached = self.transports.attached_devices();
                for (key, drv) in &self.drivers {
                    if let Some(info) = attached.iter().find(|d| d.device_key == *key) {
                        self.send_transport_commands(&drv.init_commands(key, info.transport), ctx).await;
                    }
                }
                self.send_transport_commands(&self.transports.ble_reconnect_commands(), ctx).await;
                SyncMask::NONE
            }
            HardwareTransportEvent::InputReport { device_key, packet } => {
                self.handle_input_report(&device_key, packet.report_id, &packet.payload, ctx).await
            }
            HardwareTransportEvent::BleStateChanged { state } => {
                self.log_trace(format!("BLE state -> {state}"));
                SyncMask::NONE
            }
        }
    }

    async fn handle_input_report(&mut self, device_key: &str, report_id: u8, payload: &[u8], ctx: &Context) -> SyncMask {
        let hex = payload.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" ");
        self.log_trace(format!("HID/BLE [{device_key}] id=0x{report_id:02X} [{hex}]"));

        if matches!(self.learning.phase(), LearningPhase::CapturingBaseline | LearningPhase::AwaitingControl { .. }) {
            let outcome = self.learning.ingest_frame(report_id, payload);
            self.log_trace(format!("LEARN -> {outcome:?}"));
            if matches!(outcome, LearningFrameOutcome::ReleaseVerified { .. }) {
                self.learning.advance_next();
                if matches!(self.learning.phase(), LearningPhase::Completed) {
                    self.finalize_learned_device();
                }
            }
            return SyncMask::SURFACES;
        }

        let Some(decoded) = self.drivers.get_mut(device_key).map(|d| d.decode_report(report_id, payload)) else {
            return SyncMask::NONE;
        };

        if let Some(bat) = decoded.battery_percent {
            self.update_battery(device_key, bat, decoded.is_charging.unwrap_or(false), ctx).await;
        }

        let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        let mut mask = if decoded.events.is_empty() { SyncMask::NONE } else { SyncMask::SURFACES };
        for norm_ev in &decoded.events {
            self.log_trace(format!("EVENT {norm_ev:?}"));
            for outcome in self.engine.handle_event(norm_ev, now_ms, &mut self.config) {
                let m = self.dispatch_outcome(outcome, ctx).await;
                mask.persist |= m.persist;
                mask.lcd |= m.lcd;
                mask.surfaces |= m.surfaces;
            }
        }
        mask
    }

    pub async fn dispatch_outcome(&mut self, outcome: EngineOutcome, ctx: &Context) -> SyncMask {
        match outcome {
            EngineOutcome::DispatchAction(action) => {
                self.log_trace(format!("ACTION {action:?}"));
                if let Some((method, payload)) = crate::engine::action_to_ipc(&action) {
                    ctx.send_raw_event(method, payload).await;
                }
                SyncMask::NONE
            }
            EngineOutcome::LayerSwitched { layer_id, layer_name } => {
                if self.config.show_live_activity_toasts {
                    ctx.update_live_activity(build_layer_live_activity(&layer_id, &layer_name)).await;
                }
                SyncMask::ALL
            }
            EngineOutcome::DialModeSwitched { mode_id, mode_name } => {
                if self.config.show_live_activity_toasts {
                    ctx.update_live_activity(build_dial_mode_live_activity(&mode_id, &mode_name)).await;
                }
                SyncMask::CONFIG_AND_SURFACES
            }
            EngineOutcome::ToggleCheatSheet => {
                ctx.expand_dock_widget().await;
                SyncMask::NONE
            }
        }
    }

    async fn update_battery(&mut self, device_key: &str, percent: u8, is_charging: bool, ctx: &Context) {
        if let Some(t) = &mut self.telemetry {
            t.battery_percent = Some(percent);
            t.is_charging = is_charging;
            if percent <= 15 && !is_charging && self.low_battery_alerted.insert(device_key.into()) {
                ctx.update_live_activity(build_low_battery_live_activity(&t.device_name, percent)).await;
            } else if percent > 20 || is_charging {
                self.low_battery_alerted.remove(device_key);
            }
        }
    }
}
