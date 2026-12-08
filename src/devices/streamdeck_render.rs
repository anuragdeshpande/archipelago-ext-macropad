use jpeg_encoder::{ColorType, Encoder};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TileGlyph {
    None,
    Folder,
    Back,
}

/// Encodes a clean-room Stream Deck LCD key tile into a Baseline YCbCr JPEG, rotated 180° for hardware orientation.
pub fn render_key_tile_jpeg(
    size_px: u16,
    label: &str,
    key_number: usize,
    is_bound: bool,
    accent_rgb: [u8; 3],
) -> Vec<u8> {
    render_key_tile_with_glyph(size_px, label, key_number, is_bound, accent_rgb, TileGlyph::None)
}

/// Encodes a clean-room Stream Deck LCD key tile with optional folder or back-arrow glyph.
pub fn render_key_tile_with_glyph(
    size_px: u16,
    label: &str,
    key_number: usize,
    is_bound: bool,
    accent_rgb: [u8; 3],
    glyph: TileGlyph,
) -> Vec<u8> {
    let size = usize::from(size_px.max(32));
    let mut rgb = vec![0u8; size * size * 3];

    let bg = if is_bound { [0x14u8, 0x16, 0x1A] } else { [0x10u8, 0x11, 0x14] };
    let border = if is_bound { [0x2C, 0x30, 0x38] } else { [0x22, 0x24, 0x2A] };

    for y in 0..size {
        for x in 0..size {
            let color = if x == 0 || y == 0 || x + 1 == size || y + 1 == size {
                border
            } else if y <= 3 && is_bound {
                accent_rgb
            } else {
                bg
            };
            let idx = (y * size + x) * 3;
            rgb[idx..idx + 3].copy_from_slice(&color);
        }
    }

    match glyph {
        TileGlyph::Folder => {
            draw_folder_glyph(&mut rgb, size, size / 2 - 11, accent_rgb);
            let trimmed = label.trim();
            if !trimmed.is_empty() {
                draw_wrapped_text_at(&mut rgb, size, size / 2 + 6, trimmed, [0xF5, 0xF7, 0xFA]);
            }
        }
        TileGlyph::Back => {
            draw_back_glyph(&mut rgb, size, size / 2 - 11, accent_rgb);
            draw_centered_text(&mut rgb, size, size / 2 + 8, "BACK", [0xF5, 0xF7, 0xFA], 1);
        }
        TileGlyph::None => {
            let trimmed = label.trim();
            if is_bound && !trimmed.is_empty() {
                draw_wrapped_text_at(&mut rgb, size, 0, trimmed, [0xF5, 0xF7, 0xFA]);
            } else {
                draw_centered_text(&mut rgb, size, size / 2 - 4, &key_number.to_string(), [0x58, 0x5C, 0x66], 1);
            }
        }
    }

    // Stream Deck MK.2/v2/XL/Plus LCD panels are mounted upside-down; rotate 180° before JPEG encoding.
    let mut rotated = vec![0u8; rgb.len()];
    for y in 0..size {
        for x in 0..size {
            let src = ((size - 1 - y) * size + (size - 1 - x)) * 3;
            let dst = (y * size + x) * 3;
            rotated[dst..dst + 3].copy_from_slice(&rgb[src..src + 3]);
        }
    }

    let mut jpeg = Vec::with_capacity(4096);
    let encoder = Encoder::new(&mut jpeg, 85);
    let _ = encoder.encode(&rotated, size as u16, size as u16, ColorType::Rgb);
    jpeg
}

fn fill_rect(rgb: &mut [u8], size: usize, x0: usize, y0: usize, w: usize, h: usize, color: [u8; 3]) {
    for py in y0..y0.saturating_add(h).min(size) {
        for px in x0..x0.saturating_add(w).min(size) {
            let i = (py * size + px) * 3;
            rgb[i..i + 3].copy_from_slice(&color);
        }
    }
}

fn draw_folder_glyph(rgb: &mut [u8], size: usize, y0: usize, color: [u8; 3]) {
    let x0 = size / 2 - 11;
    fill_rect(rgb, size, x0, y0, 9, 3, color);
    fill_rect(rgb, size, x0, y0 + 3, 22, 12, color);
}

fn draw_back_glyph(rgb: &mut [u8], size: usize, y0: usize, color: [u8; 3]) {
    let cx = size / 2;
    fill_rect(rgb, size, cx - 7, y0 + 5, 14, 3, color);
    fill_rect(rgb, size, cx - 9, y0 + 4, 4, 5, color);
    fill_rect(rgb, size, cx - 5, y0 + 2, 4, 9, color);
}

fn draw_wrapped_text_at(rgb: &mut [u8], size: usize, forced_y: usize, text: &str, color: [u8; 3]) {
    let words: Vec<&str> = text.split_whitespace().collect();
    let max_chars = ((size.saturating_sub(10)) / 6).max(4);
    let mut lines: Vec<String> = Vec::new();
    for word in words {
        if let Some(last) = lines.last_mut() {
            if last.len() + 1 + word.len() <= max_chars {
                last.push(' ');
                last.push_str(word);
                continue;
            }
        }
        if lines.len() >= 2 {
            break;
        }
        let truncated: String = word.chars().take(max_chars).collect();
        lines.push(truncated);
    }
    if lines.is_empty() {
        lines.push(text.chars().take(max_chars).collect());
    }
    let scale = if forced_y == 0 && lines.iter().all(|l| l.len() * 12 <= size.saturating_sub(10)) && lines.len() == 1 { 2 } else { 1 };
    let line_h = 8 * scale;
    let total_h = lines.len() * line_h;
    let start_y = if forced_y > 0 { forced_y } else { size.saturating_sub(total_h) / 2 };
    for (i, line) in lines.iter().enumerate() {
        draw_centered_text(rgb, size, start_y + i * line_h, line, color, scale);
    }
}

fn draw_centered_text(rgb: &mut [u8], size: usize, y0: usize, text: &str, color: [u8; 3], scale: usize) {
    let chars: Vec<char> = text.chars().collect();
    let total_w = chars.len() * 6 * scale;
    let x0 = size.saturating_sub(total_w) / 2;
    for (idx, ch) in chars.into_iter().enumerate() {
        let gx = x0 + idx * 6 * scale;
        let glyph = glyph_5x7(ch);
        for (row, bits) in glyph.into_iter().enumerate() {
            for col in 0..5usize {
                if (bits >> (4 - col)) & 1 == 1 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            let px = gx + col * scale + sx;
                            let py = y0 + row * scale + sy;
                            if px < size && py < size {
                                let i = (py * size + px) * 3;
                                rgb[i..i + 3].copy_from_slice(&color);
                            }
                        }
                    }
                }
            }
        }
    }
}

fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch.to_ascii_uppercase() {
        'A' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' => [0x1E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1E],
        'E' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        'H' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'J' => [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0C],
        'K' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'Q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        'R' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        'T' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        'Z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
        '3' => [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        '+' => [0x00, 0x04, 0x04, 0x1F, 0x04, 0x04, 0x00],
        '-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        '/' => [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        ':' => [0x00, 0x0C, 0x0C, 0x00, 0x0C, 0x0C, 0x00],
        ' ' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
        _ => [0x0E, 0x11, 0x01, 0x06, 0x04, 0x00, 0x04],
    }
}
