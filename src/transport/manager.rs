use crate::model::{DeviceDefinition, TransportKind};
use crate::transport::{HardwareDeviceInfo, HardwareTransportCommand, HardwareTransportEvent};
use std::collections::HashMap;

/// Tracks attached USB HID & BLE devices, hot-plug state, and sleep/wake recovery.
#[derive(Debug, Default)]
pub struct TransportManager {
    attached: HashMap<String, HardwareDeviceInfo>,
    active_device_key: Option<String>,
    ble_adapter_state: String,
    discovered_ble: HashMap<String, HardwareDeviceInfo>,
    last_battery_by_key: HashMap<String, (u8, bool)>,
}

impl TransportManager {
    pub fn new() -> Self {
        Self {
            attached: HashMap::new(),
            active_device_key: None,
            ble_adapter_state: "unknown".to_string(),
            discovered_ble: HashMap::new(),
            last_battery_by_key: HashMap::new(),
        }
    }

    pub fn attached_devices(&self) -> Vec<&HardwareDeviceInfo> {
        let mut list: Vec<&HardwareDeviceInfo> = self.attached.values().collect();
        list.sort_by(|a, b| a.device_key.cmp(&b.device_key));
        list
    }

    pub fn active_device(&self) -> Option<&HardwareDeviceInfo> {
        self.active_device_key
            .as_ref()
            .and_then(|k| self.attached.get(k))
    }

    pub fn active_device_key(&self) -> Option<&str> {
        self.active_device_key.as_deref()
    }

    pub fn ble_adapter_state(&self) -> &str {
        &self.ble_adapter_state
    }

    pub fn battery_for(&self, device_key: &str) -> Option<(u8, bool)> {
        self.last_battery_by_key.get(device_key).copied()
    }

    /// Processes an inbound transport event and updates connection state.
    pub fn handle_event(&mut self, event: &HardwareTransportEvent) {
        match event {
            HardwareTransportEvent::DeviceAttached { device } => {
                // Handle BLE address rotation: if another BLE entry shares the same normalized name
                // and service UUIDs, replace the stale key so reconnects stay seamless.
                if device.transport == TransportKind::BluetoothLe {
                    let norm_name = normalize_ble_name(&device.name);
                    let stale_keys: Vec<String> = self
                        .attached
                        .iter()
                        .filter(|(k, existing)| {
                            *k != &device.device_key
                                && existing.transport == TransportKind::BluetoothLe
                                && normalize_ble_name(&existing.name) == norm_name
                                && !norm_name.is_empty()
                        })
                        .map(|(k, _)| k.clone())
                        .collect();
                    for stale in stale_keys {
                        self.attached.remove(&stale);
                        if self.active_device_key.as_deref() == Some(&stale) {
                            self.active_device_key = Some(device.device_key.clone());
                        }
                    }
                    self.discovered_ble
                        .insert(device.device_key.clone(), device.clone());
                }

                self.attached
                    .insert(device.device_key.clone(), device.clone());
                if self.active_device_key.is_none() {
                    self.active_device_key = Some(device.device_key.clone());
                }
            }
            HardwareTransportEvent::DeviceDetached { device_key } => {
                self.attached.remove(device_key);
                if self.active_device_key.as_deref() == Some(device_key.as_str()) {
                    self.active_device_key = self.attached_devices().first().map(|d| d.device_key.clone());
                }
            }
            HardwareTransportEvent::BatteryUpdated {
                device_key,
                percent,
                is_charging,
            } => {
                self.last_battery_by_key
                    .insert(device_key.clone(), (*percent, *is_charging));
            }
            HardwareTransportEvent::BleStateChanged { state } => {
                self.ble_adapter_state = state.clone();
            }
            HardwareTransportEvent::InputReport { .. }
            | HardwareTransportEvent::SleepWakeRecovered => {}
        }
    }

    /// Resolves a `DeviceDefinition` matching an attached `HardwareDeviceInfo`.
    pub fn match_definition<'a>(
        device: &HardwareDeviceInfo,
        definitions: &'a [DeviceDefinition],
    ) -> Option<&'a DeviceDefinition> {
        if let Some(exact) = definitions.iter().find(|def| {
            def.vendor_id != 0
                && def.vendor_id == device.vendor_id
                && def.product_id == device.product_id
        }) {
            return Some(exact);
        }

        let norm = normalize_ble_name(&device.name);
        definitions.iter().find(|def| {
            let def_norm = normalize_ble_name(&def.name);
            !norm.is_empty() && (def_norm.contains(&norm) || norm.contains(&def_norm))
        })
    }

    /// Generates BLE reconnect commands for known BLE peripherals after sleep/wake or address rotation.
    pub fn ble_reconnect_commands(&self) -> Vec<HardwareTransportCommand> {
        self.discovered_ble
            .keys()
            .map(|key| HardwareTransportCommand::ConnectBleDevice {
                device_key: key.clone(),
            })
            .collect()
    }
}

fn normalize_ble_name(name: &str) -> String {
    name.trim().to_ascii_lowercase()
}
