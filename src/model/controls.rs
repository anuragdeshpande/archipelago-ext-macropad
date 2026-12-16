use serde::{Deserialize, Serialize};
use std::collections::HashSet;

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

impl ControlGeometry {
    /// Returns a copy of this geometry rotated clockwise by `orientation_degrees` (`0`, `90`, `180`, `270`).
    pub fn rotated(&self, orientation_degrees: u16) -> ControlGeometry {
        let normalized = (orientation_degrees % 360) / 90 * 90;
        let (x, y, width, height) = match normalized {
            90 => (
                1.0 - (self.y + self.height),
                self.x,
                self.height,
                self.width,
            ),
            180 => (
                1.0 - (self.x + self.width),
                1.0 - (self.y + self.height),
                self.width,
                self.height,
            ),
            270 => (
                self.y,
                1.0 - (self.x + self.width),
                self.height,
                self.width,
            ),
            _ => (self.x, self.y, self.width, self.height),
        };

        ControlGeometry {
            x: x.clamp(0.0, 1.0),
            y: y.clamp(0.0, 1.0),
            width: width.clamp(0.0, 1.0),
            height: height.clamp(0.0, 1.0),
            shape: self.shape,
        }
    }
}

/// Raw HID or BLE GATT packet passed into the normalization engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawPacket {
    pub report_id: u8,
    pub payload: Vec<u8>,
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
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_tactile_dot: bool,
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
    #[serde(default)]
    pub physical_width_mm: Option<f64>,
    #[serde(default)]
    pub physical_height_mm: Option<f64>,
}

impl DeviceDefinition {
    /// Validates structural invariants (non-empty identity, transports, unique control IDs, 0.0–1.0 geometry).
    pub fn validate(&self) -> Result<(), String> {
        if self.id.trim().is_empty() {
            return Err("device id must not be empty".to_string());
        }
        if self.name.trim().is_empty() {
            return Err("device name must not be empty".to_string());
        }
        if self.supported_transports.is_empty() {
            return Err("device must support at least one transport".to_string());
        }
        let mut seen = HashSet::new();
        for control in &self.controls {
            if control.id.trim().is_empty() {
                return Err("control id must not be empty".to_string());
            }
            if !seen.insert(control.id.as_str()) {
                return Err(format!("duplicate control id '{}'", control.id));
            }
            if let Some(geom) = &control.geometry {
                let values = [geom.x, geom.y, geom.width, geom.height];
                if values.iter().any(|v| !v.is_finite() || *v < 0.0 || *v > 1.0) {
                    return Err(format!(
                        "control '{}' geometry must be within 0.0..=1.0",
                        control.id
                    ));
                }
            }
        }
        Ok(())
    }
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

impl NormalizedInputEvent {
    pub fn control_id(&self) -> &str {
        match self {
            Self::ButtonDown { control_id }
            | Self::ButtonUp { control_id }
            | Self::EncoderTick { control_id, .. }
            | Self::TouchTap { control_id }
            | Self::TouchSlide { control_id, .. } => control_id,
        }
    }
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
