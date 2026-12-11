pub mod ack05;
pub mod driver;
pub mod streamdeck;
pub mod streamdeck_render;
pub mod virtual_pad;

pub use ack05::*;
pub use streamdeck::*;
pub use streamdeck_render::*;
pub use virtual_pad::*;

pub use ack05::{ack05_blueprint, Ack05Driver, ACK05_PRODUCT_ID, ACK05_VENDOR_ID};
pub use driver::{DeviceDriver, DriverDecodeOutput};
pub use streamdeck::{
    streamdeck_blueprint_for, streamdeck_mk2_blueprint, streamdeck_spec_for_pid,
    StreamDeckDriver, ELGATO_VENDOR_ID, STREAMDECK_MINI_PID, STREAMDECK_MK2_PID,
    STREAMDECK_XL_PID,
};

use crate::model::DeviceDefinition;
use crate::transport::HardwareDeviceInfo;
use std::collections::HashMap;

/// Registry of built-in clean-room device blueprints and user-learned devices.
#[derive(Debug, Clone)]
pub struct DeviceDescriptorRegistry {
    devices: HashMap<String, DeviceDefinition>,
}

impl Default for DeviceDescriptorRegistry {
    fn default() -> Self {
        let mut registry = Self {
            devices: HashMap::new(),
        };
        registry.register(ack05_blueprint());
        registry.register(streamdeck_mk2_blueprint());
        registry
    }
}

impl DeviceDescriptorRegistry {
    pub fn register(&mut self, device: DeviceDefinition) {
        self.devices.insert(device.id.clone(), device);
    }

    pub fn get(&self, id: &str) -> Option<&DeviceDefinition> {
        self.devices.get(id)
    }

    pub fn find_by_vid_pid(&self, vendor_id: u16, product_id: u16) -> Option<&DeviceDefinition> {
        if vendor_id == 0 && product_id == 0 {
            return None;
        }
        self.devices
            .values()
            .find(|d| d.vendor_id == vendor_id && d.product_id == product_id)
    }

    pub fn list(&self) -> Vec<&DeviceDefinition> {
        let mut items: Vec<&DeviceDefinition> = self.devices.values().collect();
        items.sort_by(|a, b| a.name.cmp(&b.name));
        items
    }

    pub fn all_cloned(&self) -> Vec<DeviceDefinition> {
        let mut items: Vec<DeviceDefinition> = self.devices.values().cloned().collect();
        items.sort_by(|a, b| a.name.cmp(&b.name));
        items
    }
}

/// Instantiates the matching clean-room `DeviceDriver` for an attached hardware device,
/// falling back to a generic learned-signature driver if a matching custom blueprint exists.
pub fn driver_for_device(
    info: &HardwareDeviceInfo,
    registry: &DeviceDescriptorRegistry,
) -> Option<Box<dyn DeviceDriver>> {
    let ack05 = Ack05Driver::new();
    if ack05.matches(info) {
        let mut drv = ack05;
        if let Some(calibrated) = registry.get("xppen-ack05") {
            drv.apply_calibrated_definition(calibrated.clone());
        }
        return Some(Box::new(drv));
    }

    if info.vendor_id == ELGATO_VENDOR_ID {
        if let Some(mut drv) = StreamDeckDriver::for_pid(info.product_id) {
            if let Some(calibrated) = registry.get(drv.driver_id()) {
                drv.apply_calibrated_definition(calibrated.clone());
            }
            return Some(Box::new(drv));
        }
    }

    if let Some(custom) = registry.find_by_vid_pid(info.vendor_id, info.product_id) {
        return Some(Box::new(GenericLearnedDriver::new(custom.clone())));
    }

    None
}

/// Generic signature-driven driver for any user-learned USB HID or BLE macropad.
#[derive(Debug, Clone)]
pub struct GenericLearnedDriver {
    normalizer: crate::model::PacketNormalizer,
}

impl GenericLearnedDriver {
    pub fn new(device: DeviceDefinition) -> Self {
        Self {
            normalizer: crate::model::PacketNormalizer::new(device),
        }
    }
}

impl DeviceDriver for GenericLearnedDriver {
    fn driver_id(&self) -> &'static str {
        "generic-learned"
    }

    fn matches(&self, info: &HardwareDeviceInfo) -> bool {
        let dev = self.normalizer.device();
        dev.vendor_id == info.vendor_id && dev.product_id == info.product_id
    }

    fn blueprint(&self) -> DeviceDefinition {
        self.normalizer.device().clone()
    }

    fn decode_report(&mut self, report_id: u8, payload: &[u8]) -> DriverDecodeOutput {
        let pkt = crate::model::RawPacket {
            report_id,
            payload: payload.to_vec(),
        };
        DriverDecodeOutput {
            events: self.normalizer.normalize(&pkt),
            battery_percent: None,
            is_charging: None,
        }
    }

    fn active_control_ids(&self) -> Vec<String> {
        self.normalizer.active_control_ids()
    }

    fn apply_calibrated_definition(&mut self, device: DeviceDefinition) {
        self.normalizer.set_device(device);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_contains_ack05_and_streamdeck_blueprints() {
        let registry = DeviceDescriptorRegistry::default();
        let ack05 = registry.get("xppen-ack05").expect("ack05 blueprint");
        assert_eq!(ack05.controls.len(), 12);
        assert_eq!(ack05.vendor_id, 0x28BD);
        assert_eq!(ack05.product_id, 0x0202);
        assert!(ack05.controls.iter().all(|c| c.signature.is_some()));

        let sd = registry
            .get("elgato-streamdeck-mk2")
            .expect("stream deck blueprint");
        assert_eq!(sd.controls.len(), 15);
        assert!(sd.controls.iter().all(|c| c.has_display_lcd));
        assert!(sd.controls.iter().all(|c| c.signature.is_some()));
    }
}
