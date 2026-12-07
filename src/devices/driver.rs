use crate::model::{DeviceDefinition, LayerDefinition, NormalizedInputEvent, TransportKind};
use crate::transport::{HardwareDeviceInfo, HardwareTransportCommand};

/// Output produced by decoding a raw HID/BLE packet in a `DeviceDriver`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DriverDecodeOutput {
    pub events: Vec<NormalizedInputEvent>,
    pub battery_percent: Option<u8>,
    pub is_charging: Option<bool>,
}

/// Clean-room hardware driver interface shared by XP-Pen ACK05, Elgato Stream Deck,
/// and user-learned generic macropads.
pub trait DeviceDriver: Send + Sync {
    fn driver_id(&self) -> &'static str;
    fn matches(&self, info: &HardwareDeviceInfo) -> bool;
    fn blueprint(&self) -> DeviceDefinition;

    /// Commands needed to initialize the device after attach or sleep/wake recovery.
    fn init_commands(
        &self,
        _device_key: &str,
        _transport: TransportKind,
    ) -> Vec<HardwareTransportCommand> {
        Vec::new()
    }

    /// Decodes a raw packet from the device into normalized events and optional battery telemetry.
    fn decode_report(&mut self, report_id: u8, payload: &[u8]) -> DriverDecodeOutput;

    /// Returns currently depressed physical control IDs.
    fn active_control_ids(&self) -> Vec<String>;

    /// Applies user-calibrated signatures (from Learn Mode) onto this driver's active normalizer.
    fn apply_calibrated_definition(&mut self, _device: DeviceDefinition) {}

    /// Builds transport commands to set hardware LED/LCD brightness (`0..=100`).
    fn set_brightness_commands(
        &self,
        _device_key: &str,
        _percent: u8,
    ) -> Vec<HardwareTransportCommand> {
        Vec::new()
    }

    /// Builds transport commands to refresh per-key LCD graphics when layer/app switches.
    fn render_layer_commands(
        &self,
        _device_key: &str,
        _layer: &LayerDefinition,
        _device: &DeviceDefinition,
    ) -> Vec<HardwareTransportCommand> {
        Vec::new()
    }
}
