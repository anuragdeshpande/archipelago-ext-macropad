use crate::brains::LiveTileState;
use crate::model::{
    ControlBinding, DeviceDefinition, DockWidgetKeyTileSnapshot, NormalizedInputEvent, TransportKind,
};
use crate::transport::{HardwareDeviceInfo, HardwareTransportCommand};
use std::collections::HashMap;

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

    /// Periodic query commands to refresh hardware telemetry (such as vendor battery reports).
    fn battery_poll_commands(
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

    /// Optional active rotation direction (`"cw"` or `"ccw"`) for rotary encoder pulse feedback.
    fn active_dial_direction(&self) -> Option<&'static str> {
        None
    }

    /// Cumulative visual rotation angle in degrees synced 1:1 with physical dial turns.
    fn dial_rotation_degrees(&self) -> Option<f64> {
        None
    }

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

    /// Builds transport commands to refresh per-key LCD graphics from a flat binding slice (layer or folder).
    fn render_bindings_commands(
        &self,
        _device_key: &str,
        _bindings: &[ControlBinding],
        _device: &DeviceDefinition,
    ) -> Vec<HardwareTransportCommand> {
        Vec::new()
    }

    /// Renders `(slot_index, jpeg_bytes)` per LCD key using optional live Dock Widget previews.
    fn render_lcd_jpegs(
        &self,
        _bindings: &[ControlBinding],
        _device: &DeviceDefinition,
        _previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
    ) -> Vec<(usize, Vec<u8>)> {
        Vec::new()
    }

    /// Renders `(slot_index, jpeg_bytes)` per LCD key using optional Dock Widget previews and host-rasterized custom icon tiles.
    fn render_lcd_jpegs_with_icons(
        &self,
        bindings: &[ControlBinding],
        device: &DeviceDefinition,
        previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
        _icon_tiles: &HashMap<String, Vec<u8>>,
    ) -> Vec<(usize, Vec<u8>)> {
        self.render_lcd_jpegs(bindings, device, previews)
    }

    /// Renders `(slot_index, jpeg_bytes)` with explicit sequential key number offset (e.g. `15` on Page 2).
    fn render_lcd_jpegs_with_context(
        &self,
        bindings: &[ControlBinding],
        device: &DeviceDefinition,
        previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
        icon_tiles: &HashMap<String, Vec<u8>>,
        _key_number_offset: usize,
    ) -> Vec<(usize, Vec<u8>)> {
        self.render_lcd_jpegs_with_icons(bindings, device, previews, icon_tiles)
    }

    /// Renders `(slot_index, jpeg_bytes)` including live plugin/variable tile overrides.
    fn render_lcd_jpegs_with_live_state(
        &self,
        bindings: &[ControlBinding],
        device: &DeviceDefinition,
        previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
        icon_tiles: &HashMap<String, Vec<u8>>,
        key_number_offset: usize,
        _live_states: &HashMap<String, LiveTileState>,
    ) -> Vec<(usize, Vec<u8>)> {
        self.render_lcd_jpegs_with_context(bindings, device, previews, icon_tiles, key_number_offset)
    }

    /// Packetizes a single LCD slot's JPEG bytes into transport HID output commands.
    fn encode_lcd_slot_commands(
        &self,
        _device_key: &str,
        _slot_idx: usize,
        _jpeg: &[u8],
    ) -> Vec<HardwareTransportCommand> {
        Vec::new()
    }
}
