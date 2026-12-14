use crate::model::{DeviceDefinition, TransportKind};
use crate::transport::{HardwareDeviceInfo, HardwareTransportCommand, HardwareTransportEvent};
use std::collections::HashMap;

/// Result of attaching a device while deduplicating multiple HID/BLE endpoints of one physical controller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachOutcome {
    Inserted,
    Replaced(String),
    IgnoredDuplicate,
}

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

    pub fn select_device(&mut self, device_key: &str) -> bool {
        if self.attached.contains_key(device_key) {
            self.active_device_key = Some(device_key.to_string());
            true
        } else {
            false
        }
    }

    pub fn battery_for(&self, device_key: &str) -> Option<(u8, bool)> {
        self.last_battery_by_key.get(device_key).copied()
    }

    pub fn set_battery(&mut self, device_key: &str, percent: u8, is_charging: bool) {
        self.last_battery_by_key
            .insert(device_key.to_string(), (percent.min(100), is_charging));
    }

    /// Inserts or upgrades an attached physical device, deduplicating multi-collection HID/BLE entries.
    pub fn attach_or_replace(&mut self, device: &HardwareDeviceInfo) -> AttachOutcome {
        let norm_name = normalize_ble_name(&device.name);
        let duplicate_key = self
            .attached
            .iter()
            .find(|(k, existing)| {
                *k != &device.device_key && is_same_physical_device(existing, device, &norm_name)
            })
            .map(|(k, _)| k.clone());

        let mut outcome = AttachOutcome::Inserted;
        if let Some(existing_key) = duplicate_key {
            if let Some(existing) = self.attached.get(&existing_key) {
                if device_priority(device) < device_priority(existing) {
                    return AttachOutcome::IgnoredDuplicate;
                }
            }
            self.attached.remove(&existing_key);
            if !self.last_battery_by_key.contains_key(&device.device_key) {
                if let Some(bat) = self.last_battery_by_key.get(&existing_key).copied() {
                    self.last_battery_by_key.insert(device.device_key.clone(), bat);
                }
            }
            if self.active_device_key.as_deref() == Some(existing_key.as_str()) {
                self.active_device_key = Some(device.device_key.clone());
            }
            outcome = AttachOutcome::Replaced(existing_key);
        }

        if device.transport == TransportKind::BluetoothLe {
            self.discovered_ble
                .insert(device.device_key.clone(), device.clone());
        }
        self.attached
            .insert(device.device_key.clone(), device.clone());
        if self.active_device_key.is_none() {
            self.active_device_key = Some(device.device_key.clone());
        }
        outcome
    }

    /// Processes an inbound transport event and updates connection state.
    pub fn handle_event(&mut self, event: &HardwareTransportEvent) {
        match event {
            HardwareTransportEvent::DeviceAttached { device } => {
                let _ = self.attach_or_replace(device);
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
            HardwareTransportEvent::BleReady { .. }
            | HardwareTransportEvent::InputReport { .. }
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

fn is_same_physical_device(
    existing: &HardwareDeviceInfo,
    incoming: &HardwareDeviceInfo,
    incoming_norm_name: &str,
) -> bool {
    if existing.transport == incoming.transport
        && existing.vendor_id != 0
        && existing.vendor_id == incoming.vendor_id
        && existing.product_id == incoming.product_id
    {
        return true;
    }
    let existing_norm = normalize_ble_name(&existing.name);
    existing.transport == TransportKind::BluetoothLe
        && incoming.transport == TransportKind::BluetoothLe
        && !incoming_norm_name.is_empty()
        && existing_norm == incoming_norm_name
}

fn device_priority(info: &HardwareDeviceInfo) -> u8 {
    if info.usage_page == Some(0xFF0A)
        || (info.transport == TransportKind::BluetoothLe && info.device_key.starts_with("ble-"))
    {
        5
    } else if info.vendor_id != 0 && info.usage_page == Some(0x000C) {
        3
    } else if info.vendor_id != 0 {
        2
    } else if info.usage_page.is_some() {
        1
    } else {
        0
    }
}
