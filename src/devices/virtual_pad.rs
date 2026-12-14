use crate::model::{
    ControlDefinition, ControlGeometry, ControlKind, ControlShape, DeviceDefinition, TransportKind,
};
use serde::{Deserialize, Serialize};

fn default_grid_cols() -> u8 {
    4
}

fn default_grid_rows() -> u8 {
    3
}

/// User-created software-only virtual macropad backed by the host on-screen overlay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VirtualPadDefinition {
    pub id: String,
    pub name: String,
    #[serde(default = "default_grid_rows")]
    pub rows: u8,
    #[serde(default = "default_grid_cols")]
    pub cols: u8,
}

/// Returns true when `device_id` identifies a user-created Virtual Pad rather than physical USB/BLE hardware.
pub fn is_virtual_device_id(device_id: &str) -> bool {
    device_id.starts_with("virtual-")
}

/// Maps a grid preset identifier (`"3x3"`, `"4x3"`, `"5x3"`, `"5x4"`, or `"<cols>x<rows>"`) to `(rows, cols)`.
pub fn virtual_pad_preset_dimensions(preset: &str) -> (u8, u8) {
    match preset.trim().to_ascii_lowercase().as_str() {
        "3x3" => (3, 3),
        "4x3" => (3, 4),
        "5x3" => (3, 5),
        "5x4" => (4, 5),
        other => {
            if let Some((c_str, r_str)) = other.split_once('x') {
                if let (Ok(cols), Ok(rows)) = (c_str.trim().parse::<u8>(), r_str.trim().parse::<u8>())
                {
                    return (rows.clamp(1, 6), cols.clamp(1, 8));
                }
            }
            (3, 4)
        }
    }
}

/// Generates a unique `virtual-<n>` device identifier not present in `existing`.
pub fn next_virtual_pad_id(existing: &[VirtualPadDefinition]) -> String {
    let mut n = 1usize;
    loop {
        let candidate = format!("virtual-{n}");
        if !existing.iter().any(|p| p.id == candidate) {
            return candidate;
        }
        n += 1;
    }
}

/// Builds a `DeviceDefinition` blueprint for a Virtual Pad with `rows * cols` LCD-capable keys.
pub fn virtual_pad_blueprint(def: &VirtualPadDefinition) -> DeviceDefinition {
    let rows = def.rows.clamp(1, 6) as usize;
    let cols = def.cols.clamp(1, 8) as usize;

    let margin_x = 0.07;
    let margin_y = 0.11;
    let span_x = 0.86;
    let span_y = 0.78;
    let col_step = span_x / (cols.max(1) as f64);
    let row_step = span_y / (rows.max(1) as f64);
    let key_w = (col_step * 0.80).min(0.24);
    let key_h = (row_step * 0.78).min(0.32);
    let gap_x_offset = (col_step - key_w) * 0.5;
    let gap_y_offset = (row_step - key_h) * 0.5;

    let mut controls = Vec::with_capacity(rows * cols);
    for row in 0..rows {
        for col in 0..cols {
            let idx = row * cols + col;
            controls.push(ControlDefinition {
                id: format!("k{}", idx + 1),
                label: format!("Key {}", idx + 1),
                kind: ControlKind::Button,
                has_display_lcd: true,
                has_tactile_dot: false,
                geometry: Some(ControlGeometry {
                    x: margin_x + (col as f64) * col_step + gap_x_offset,
                    y: margin_y + (row as f64) * row_step + gap_y_offset,
                    width: key_w,
                    height: key_h,
                    shape: ControlShape::RoundedRect,
                }),
                signature: None,
            });
        }
    }

    DeviceDefinition {
        id: def.id.clone(),
        name: def.name.clone(),
        vendor_id: 0,
        product_id: 0,
        supported_transports: vec![TransportKind::UsbHid],
        controls,
        supports_orientations: true,
        physical_width_mm: Some(22.0 + (cols as f64) * 20.0),
        physical_height_mm: Some(20.0 + (rows as f64) * 20.0),
    }
}
