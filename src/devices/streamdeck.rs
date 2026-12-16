use crate::brains::{resolve_tile_state, LiveTileState};
use crate::devices::driver::{DeviceDriver, DriverDecodeOutput};
use crate::devices::streamdeck_render::{
    decode_base64, encode_rgb_tile_jpeg, parse_hex_rgb, render_dock_widget_fallback_jpeg,
    render_key_tile_jpeg, render_key_tile_with_glyph, TileGlyph,
};
use crate::model::{
    preview_cache_key, ActionKind, ControlBinding, ControlDefinition, ControlGeometry,
    ControlKind, ControlShape, DeviceDefinition, DockWidgetKeyTileSnapshot, PacketNormalizer,
    RawPacket, RawSignalSignature, TransportKind,
};
use crate::transport::{HardwareDeviceInfo, HardwareTransportCommand};
use crate::ui::short_action_label;
use std::collections::HashMap;

pub const ELGATO_VENDOR_ID: u16 = 0x0FD9;
pub const STREAMDECK_MK2_PID: u16 = 0x0080;
pub const STREAMDECK_V2_PID: u16 = 0x006D;
pub const STREAMDECK_MINI_PID: u16 = 0x0063;
pub const STREAMDECK_XL_PID: u16 = 0x006C;
pub const STREAMDECK_XL_V2_PID: u16 = 0x008F;
pub const STREAMDECK_PLUS_PID: u16 = 0x0084;

const MK2_PACKET_SIZE: usize = 1024;
const MK2_HEADER_SIZE: usize = 8;

/// Hardware geometry & protocol layout for a Stream Deck family model.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StreamDeckModelSpec {
    pub pid: u16,
    pub id: &'static str,
    pub name: &'static str,
    pub rows: usize,
    pub cols: usize,
    pub button_offset: usize,
    pub icon_size_px: u16,
    pub physical_width_mm: f64,
    pub physical_height_mm: f64,
}

pub fn streamdeck_spec_for_pid(pid: u16) -> Option<StreamDeckModelSpec> {
    let (id, name, rows, cols, button_offset, icon_size_px, physical_width_mm, physical_height_mm) = match pid {
        STREAMDECK_MK2_PID => ("elgato-streamdeck-mk2", "Elgato Stream Deck MK.2", 3, 5, 4, 72, 118.0, 84.0),
        STREAMDECK_V2_PID => ("elgato-streamdeck-v2", "Elgato Stream Deck (v2)", 3, 5, 4, 72, 118.0, 84.0),
        STREAMDECK_MINI_PID => ("elgato-streamdeck-mini", "Elgato Stream Deck Mini", 2, 3, 1, 80, 84.0, 60.0),
        STREAMDECK_XL_PID | STREAMDECK_XL_V2_PID => ("elgato-streamdeck-xl", "Elgato Stream Deck XL", 4, 8, 4, 96, 182.0, 112.0),
        STREAMDECK_PLUS_PID => ("elgato-streamdeck-plus", "Elgato Stream Deck +", 2, 4, 4, 120, 140.0, 138.0),
        _ => return None,
    };
    Some(StreamDeckModelSpec {
        pid, id, name, rows, cols, button_offset, icon_size_px, physical_width_mm, physical_height_mm,
    })
}

/// Builds a `DeviceDefinition` blueprint for any supported Stream Deck family PID.
pub fn streamdeck_blueprint_for(spec: StreamDeckModelSpec) -> DeviceDefinition {
    let col_step = 0.86 / (spec.cols.max(1) as f64);
    let row_step = 0.78 / (spec.rows.max(1) as f64);
    let key_w = (col_step * 0.80).min(0.24);
    let key_h = (row_step * 0.78).min(0.32);
    let gap_x_offset = (col_step - key_w) * 0.5;
    let gap_y_offset = (row_step - key_h) * 0.5;
    let mut controls = Vec::with_capacity(spec.rows * spec.cols);

    for row in 0..spec.rows {
        for col in 0..spec.cols {
            let idx = row * spec.cols + col;
            controls.push(ControlDefinition {
                id: format!("k{}", idx + 1),
                label: format!("Key {}", idx + 1),
                kind: ControlKind::Button,
                has_display_lcd: true,
                has_tactile_dot: false,
                geometry: Some(ControlGeometry {
                    x: 0.07 + (col as f64) * col_step + gap_x_offset,
                    y: 0.11 + (row as f64) * row_step + gap_y_offset,
                    width: key_w,
                    height: key_h,
                    shape: ControlShape::RoundedRect,
                }),
                signature: Some(RawSignalSignature {
                    report_id: 0x01,
                    byte_offset: spec.button_offset + idx,
                    bitmask: 0,
                    expected_value: Some(0x01),
                    is_signed_delta: false,
                }),
            });
        }
    }

    DeviceDefinition {
        id: spec.id.into(),
        name: spec.name.into(),
        vendor_id: ELGATO_VENDOR_ID,
        product_id: spec.pid,
        supported_transports: vec![TransportKind::UsbHid],
        controls,
        supports_orientations: false,
        physical_width_mm: Some(spec.physical_width_mm),
        physical_height_mm: Some(spec.physical_height_mm),
    }
}

/// Clean-room hardware blueprint for the Elgato Stream Deck MK.2 (0x0FD9:0x0080).
pub fn streamdeck_mk2_blueprint() -> DeviceDefinition {
    streamdeck_blueprint_for(streamdeck_spec_for_pid(STREAMDECK_MK2_PID).expect("mk2 spec"))
}

/// Clean-room Elgato Stream Deck driver supporting MK.2 and sibling VID `0x0FD9` models.
#[derive(Debug, Clone)]
pub struct StreamDeckDriver {
    spec: StreamDeckModelSpec,
    normalizer: PacketNormalizer,
}

impl Default for StreamDeckDriver {
    fn default() -> Self {
        Self::for_pid(STREAMDECK_MK2_PID).expect("mk2 driver")
    }
}

impl StreamDeckDriver {
    pub fn for_pid(pid: u16) -> Option<Self> {
        let spec = streamdeck_spec_for_pid(pid)?;
        Some(Self { spec, normalizer: PacketNormalizer::new(streamdeck_blueprint_for(spec)) })
    }

    /// Encodes a clean-room 72x72 Baseline YCbCr JPEG (rotated 180° for Stream Deck MK.2 LCD orientation).
    pub fn render_key_jpeg(label: &str, accent_rgb: [u8; 3]) -> Vec<u8> {
        render_key_tile_jpeg(72, label, 1, !label.trim().is_empty(), accent_rgb)
    }

    /// Encodes a clean-room key tile sized for this hardware model's LCD pixels.
    pub fn render_key_jpeg_for_slot(&self, label: &str, key_number: usize, is_bound: bool, accent_rgb: [u8; 3]) -> Vec<u8> {
        render_key_tile_jpeg(self.spec.icon_size_px, label, key_number, is_bound, accent_rgb)
    }

    /// Splits an encoded key image into 1024-byte HID output reports (`report_id 0x02`).
    pub fn packetize_mk2_image(key_index: u8, image_bytes: &[u8]) -> Vec<Vec<u8>> {
        let max_chunk = MK2_PACKET_SIZE - MK2_HEADER_SIZE;
        let total_chunks = image_bytes.len().max(1).div_ceil(max_chunk);
        (0..total_chunks)
            .map(|page| {
                let start = page * max_chunk;
                let end = ((page + 1) * max_chunk).min(image_bytes.len());
                let chunk = if start < image_bytes.len() { &image_bytes[start..end] } else { &[] };
                let mut pkt = vec![0u8; MK2_PACKET_SIZE];
                pkt[0] = 0x02;
                pkt[1] = 0x07;
                pkt[2] = key_index;
                pkt[3] = u8::from(page + 1 == total_chunks);
                pkt[4..6].copy_from_slice(&(chunk.len() as u16).to_le_bytes());
                pkt[6..8].copy_from_slice(&(page as u16).to_le_bytes());
                pkt[MK2_HEADER_SIZE..MK2_HEADER_SIZE + chunk.len()].copy_from_slice(chunk);
                pkt
            })
            .collect()
    }
}

impl DeviceDriver for StreamDeckDriver {
    fn driver_id(&self) -> &'static str {
        self.spec.id
    }

    fn matches(&self, info: &HardwareDeviceInfo) -> bool {
        info.vendor_id == ELGATO_VENDOR_ID && streamdeck_spec_for_pid(info.product_id).is_some()
    }

    fn blueprint(&self) -> DeviceDefinition {
        self.normalizer.device().clone()
    }

    fn init_commands(&self, device_key: &str, _transport: TransportKind) -> Vec<HardwareTransportCommand> {
        // MK.2 / XL / v2 / Plus exit the factory logo screen upon receiving Reset/Wake feature report [0x03, 0x02, ...].
        let mut reset_payload = vec![0u8; 32];
        reset_payload[..2].copy_from_slice(&[0x03, 0x02]);
        let mut cmds = vec![HardwareTransportCommand::SendHidFeatureReport {
            device_key: device_key.into(),
            report_id: 0x03,
            payload: reset_payload,
        }];
        cmds.extend(self.set_brightness_commands(device_key, 80));
        cmds
    }

    fn decode_report(&mut self, report_id: u8, payload: &[u8]) -> DriverDecodeOutput {
        // Support both raw macOS IOHIDDevice reports (byte 0 = report_id 0x01) and OS-stripped reports
        // where payload starts directly at [0x00, key_count, 0x00, key0..].
        let key_count = self.spec.rows * self.spec.cols;
        let normalized_payload = if report_id == 0x01
            && self.spec.button_offset == 4
            && payload.first().copied() != Some(0x01)
            && payload.get(1).copied() == Some(key_count as u8)
        {
            let mut full = Vec::with_capacity(payload.len() + 1);
            full.push(0x01);
            full.extend_from_slice(payload);
            full
        } else {
            payload.to_vec()
        };
        let packet = RawPacket { report_id, payload: normalized_payload };
        DriverDecodeOutput { events: self.normalizer.normalize(&packet), battery_percent: None, is_charging: None }
    }

    fn active_control_ids(&self) -> Vec<String> {
        self.normalizer.active_control_ids()
    }

    fn apply_calibrated_definition(&mut self, device: DeviceDefinition) {
        self.normalizer.set_device(device);
    }

    fn set_brightness_commands(&self, device_key: &str, percent: u8) -> Vec<HardwareTransportCommand> {
        let mut payload = vec![0u8; 32];
        payload[..3].copy_from_slice(&[0x03, 0x08, percent.min(100)]);
        vec![HardwareTransportCommand::SendHidFeatureReport {
            device_key: device_key.into(),
            report_id: 0x03,
            payload,
        }]
    }

    fn render_bindings_commands(
        &self,
        device_key: &str,
        bindings: &[ControlBinding],
        device: &DeviceDefinition,
    ) -> Vec<HardwareTransportCommand> {
        self.render_lcd_jpegs(bindings, device, &HashMap::new())
            .into_iter()
            .flat_map(|(slot_idx, jpeg)| self.encode_lcd_slot_commands(device_key, slot_idx, &jpeg))
            .collect()
    }

    fn render_lcd_jpegs(
        &self,
        bindings: &[ControlBinding],
        device: &DeviceDefinition,
        previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
    ) -> Vec<(usize, Vec<u8>)> {
        self.render_lcd_jpegs_with_icons(bindings, device, previews, &HashMap::new())
    }

    fn render_lcd_jpegs_with_icons(
        &self,
        bindings: &[ControlBinding],
        device: &DeviceDefinition,
        previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
        icon_tiles: &HashMap<String, Vec<u8>>,
    ) -> Vec<(usize, Vec<u8>)> {
        self.render_lcd_jpegs_with_context(bindings, device, previews, icon_tiles, 0)
    }

    fn render_lcd_jpegs_with_context(
        &self,
        bindings: &[ControlBinding],
        device: &DeviceDefinition,
        previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
        icon_tiles: &HashMap<String, Vec<u8>>,
        key_number_offset: usize,
    ) -> Vec<(usize, Vec<u8>)> {
        self.render_lcd_jpegs_with_live_state(
            bindings,
            device,
            previews,
            icon_tiles,
            key_number_offset,
            &HashMap::new(),
        )
    }

    fn render_lcd_jpegs_with_live_state(
        &self,
        bindings: &[ControlBinding],
        device: &DeviceDefinition,
        previews: &HashMap<(String, Option<String>), DockWidgetKeyTileSnapshot>,
        icon_tiles: &HashMap<String, Vec<u8>>,
        key_number_offset: usize,
        live_states: &HashMap<String, LiveTileState>,
    ) -> Vec<(usize, Vec<u8>)> {
        device
            .controls
            .iter()
            .enumerate()
            .filter(|(_, c)| c.has_display_lcd)
            .map(|(idx, ctrl)| {
                let active = bindings.iter().find(|b| b.control_id == ctrl.id);
                if let Some(binding) = active {
                    if let ActionKind::DockWidget { widget_id, tab_id } = &binding.primary_action {
                        let key = preview_cache_key(widget_id, tab_id.as_deref());
                        if let Some(tile) = previews.get(&key) {
                            if let Some(b64) = tile.preview_rgb_b64.as_deref() {
                                if let Some(rgb) = decode_base64(b64) {
                                    if let Some(jpeg) = encode_rgb_tile_jpeg(tile.preview_size_px.unwrap_or(self.spec.icon_size_px), &rgb) {
                                        return (idx, jpeg);
                                    }
                                }
                            }
                            let accent = parse_hex_rgb(tile.accent_hex.as_deref()).unwrap_or([0x0D, 0xFD, 0xCA]);
                            let jpeg = render_dock_widget_fallback_jpeg(
                                self.spec.icon_size_px,
                                binding.custom_label.as_deref().unwrap_or(&tile.title),
                                &tile.value_text,
                                tile.sparkline.as_deref().unwrap_or(&[]),
                                accent,
                                tile.is_active_tab,
                            );
                            return (idx, jpeg);
                        }
                        let title = binding.custom_label.as_deref()
                            .or(tab_id.as_deref())
                            .unwrap_or(widget_id);
                        return (
                            idx,
                            render_dock_widget_fallback_jpeg(
                                self.spec.icon_size_px,
                                title,
                                "...",
                                &[],
                                [0x38, 0xBD, 0xF8],
                                false,
                            ),
                        );
                    }
                    if let Some(icon_ref) = binding.custom_icon.as_deref().filter(|s| !s.trim().is_empty()) {
                        if let Some(rgb) = icon_tiles.get(icon_ref) {
                            if let Some(jpeg) = encode_rgb_tile_jpeg(self.spec.icon_size_px, rgb)
                                .or_else(|| encode_rgb_tile_jpeg(72, rgb))
                            {
                                return (idx, jpeg);
                            }
                        }
                    }
                }
                let (label, is_bound, accent, glyph) = match active {
                    Some(b) if matches!(b.primary_action, ActionKind::OpenFolder { .. }) => (
                        b.custom_label
                            .clone()
                            .unwrap_or_else(|| short_action_label(&b.primary_action)),
                        true,
                        [0xF5, 0xA6, 0x23],
                        TileGlyph::Folder,
                    ),
                    Some(b) if matches!(b.primary_action, ActionKind::FolderBack) => (
                        b.custom_label.clone().unwrap_or_else(|| "Back".into()),
                        true,
                        [0x5A, 0x9C, 0xF8],
                        TileGlyph::Back,
                    ),
                    Some(b) if matches!(b.primary_action, ActionKind::FolderPagePrev) => (
                        b.custom_label.clone().unwrap_or_else(|| "< Prev".into()),
                        true,
                        [0x5A, 0x9C, 0xF8],
                        TileGlyph::None,
                    ),
                    Some(b) if matches!(b.primary_action, ActionKind::FolderPageNext) => (
                        b.custom_label.clone().unwrap_or_else(|| "Next >".into()),
                        true,
                        [0x5A, 0x9C, 0xF8],
                        TileGlyph::None,
                    ),
                    Some(b) if !matches!(b.primary_action, ActionKind::Disabled) => {
                        let live = resolve_tile_state(live_states, &device.id, &ctrl.id, &b.primary_action);
                        let text = live
                            .and_then(|s| s.badge.as_deref().or(s.label.as_deref()))
                            .map(str::to_string)
                            .or_else(|| b.custom_label.clone())
                            .unwrap_or_else(|| short_action_label(&b.primary_action));
                        let accent = live
                            .and_then(|s| parse_hex_rgb(s.accent_hex.as_deref()))
                            .unwrap_or([0x0D, 0xFD, 0xCA]);
                        (text, true, accent, TileGlyph::None)
                    }
                    _ => (String::new(), false, [0x22, 0x24, 0x2A], TileGlyph::None),
                };
                let jpeg = render_key_tile_with_glyph(self.spec.icon_size_px, &label, key_number_offset + idx + 1, is_bound, accent, glyph);
                (idx, jpeg)
            })
            .collect()
    }

    fn encode_lcd_slot_commands(
        &self,
        device_key: &str,
        slot_idx: usize,
        jpeg: &[u8],
    ) -> Vec<HardwareTransportCommand> {
        Self::packetize_mk2_image(slot_idx as u8, jpeg)
            .into_iter()
            .map(move |payload| HardwareTransportCommand::SendHidOutputReport {
                device_key: device_key.into(),
                report_id: 0x02,
                payload,
            })
            .collect()
    }
}
