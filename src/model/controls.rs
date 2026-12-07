use serde::{Deserialize, Serialize};

/// Connection transport used by a macropad or shortcut controller.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportKind {
    UsbHid,
    UsbWirelessDongle,
    BluetoothLe,
}

/// Physical control category shared across macropads, dials, and touch decks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlKind {
    Button,
    RotaryEncoder,
    TouchSurface,
}

/// Normalized visual shape for rendering a control in SDUI device maps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlShape {
    RoundedRect,
    Circle,
    Ring,
    Strip,
}

/// Normalized 0.0–1.0 bounding box on a device layout canvas.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ControlGeometry {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub shape: ControlShape,
}

/// Raw HID or BLE GATT report signature extracted from a protocol spec or Learn Mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawSignalSignature {
    pub report_id: u8,
    pub byte_offset: usize,
    /// Bitmask for flag-based buttons; `0` when matching full byte value or signed delta.
    pub bitmask: u8,
    /// Expected active byte value (or positive delta indicator for encoders).
    pub expected_value: Option<u8>,
    /// Indicates whether this byte represents a signed relative delta (e.g., rotary wheel).
    pub is_signed_delta: bool,
}

/// Physical control descriptor belonging to a `DeviceDefinition`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ControlDefinition {
    pub id: String,
    pub label: String,
    pub kind: ControlKind,
    pub has_display_lcd: bool,
    pub geometry: Option<ControlGeometry>,
    pub signature: Option<RawSignalSignature>,
}

/// Complete physical hardware blueprint for a supported or user-learned macropad.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeviceDefinition {
    pub id: String,
    pub name: String,
    pub vendor_id: u16,
    pub product_id: u16,
    pub supported_transports: Vec<TransportKind>,
    pub controls: Vec<ControlDefinition>,
    pub supports_orientations: bool,
}

/// Normalized device-agnostic input event emitted by hardware drivers or learned decoders.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NormalizedInputEvent {
    ButtonDown { control_id: String },
    ButtonUp { control_id: String },
    EncoderTick { control_id: String, delta: i16 },
    TouchTap { control_id: String },
    TouchSlide { control_id: String, delta: i16 },
}

/// Live hardware status and battery telemetry reported to Archipelago surfaces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceTelemetry {
    pub device_id: String,
    pub device_name: String,
    pub connected: bool,
    pub transport: TransportKind,
    pub battery_percent: Option<u8>,
    pub is_charging: bool,
    pub firmware_version: Option<String>,
}
