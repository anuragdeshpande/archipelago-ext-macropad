use crate::model::{
    ControlDefinition, ControlGeometry, ControlKind, ControlShape, DeviceDefinition, TransportKind,
};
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

    pub fn list(&self) -> Vec<&DeviceDefinition> {
        let mut items: Vec<&DeviceDefinition> = self.devices.values().collect();
        items.sort_by(|a, b| a.name.cmp(&b.name));
        items
    }
}

/// Clean-room hardware blueprint for the XP-Pen ACK05 Wireless Shortcut Remote (0x28BD:0x0202).
///
/// Layout coordinates are normalized 0.0–1.0 on a landscape 780x359 grid.
pub fn ack05_blueprint() -> DeviceDefinition {
    let rect = |x: f64, y: f64, w: f64, h: f64| -> Option<ControlGeometry> {
        Some(ControlGeometry {
            x: x / 780.0,
            y: y / 359.0,
            width: w / 780.0,
            height: h / 359.0,
            shape: ControlShape::RoundedRect,
        })
    };

    let button = |id: &str, label: &str, x: f64, y: f64, w: f64, h: f64| ControlDefinition {
        id: id.to_string(),
        label: label.to_string(),
        kind: ControlKind::Button,
        has_display_lcd: false,
        geometry: rect(x, y, w, h),
        signature: None,
    };

    let controls = vec![
        button("k1", "K1", 337.0, 100.0, 52.0, 53.0),
        button("k2", "K2", 397.0, 100.0, 52.0, 53.0),
        button("k3", "K3", 456.0, 100.0, 52.0, 53.0),
        button("k4", "K4", 337.0, 161.0, 52.0, 53.0),
        button("k5", "K5", 397.0, 161.0, 52.0, 53.0),
        button("k6", "K6", 456.0, 161.0, 52.0, 53.0),
        button("k7", "K7 (Tall)", 516.0, 100.0, 52.0, 114.0),
        button("k8", "K8", 337.0, 222.0, 52.0, 53.0),
        button("k9", "K9 (Wide)", 397.0, 222.0, 111.0, 53.0),
        button("k10", "K10", 516.0, 222.0, 52.0, 53.0),
        button("k11", "Dial Center", 222.0, 111.0, 48.0, 48.0),
        ControlDefinition {
            id: "d1".to_string(),
            label: "Rotary Dial".to_string(),
            kind: ControlKind::RotaryEncoder,
            has_display_lcd: false,
            geometry: Some(ControlGeometry {
                x: 181.0 / 780.0,
                y: 70.0 / 359.0,
                width: 130.0 / 780.0,
                height: 130.0 / 359.0,
                shape: ControlShape::Ring,
            }),
            signature: None,
        },
    ];

    DeviceDefinition {
        id: "xppen-ack05".to_string(),
        name: "XP-Pen ACK05 Shortcut Remote".to_string(),
        vendor_id: 0x28BD,
        product_id: 0x0202,
        supported_transports: vec![
            TransportKind::UsbWirelessDongle,
            TransportKind::UsbHid,
            TransportKind::BluetoothLe,
        ],
        controls,
        supports_orientations: true,
    }
}

/// Clean-room hardware blueprint for the Elgato Stream Deck MK.2 (0x0FD9:0x0080).
pub fn streamdeck_mk2_blueprint() -> DeviceDefinition {
    let mut controls = Vec::with_capacity(15);
    for row in 0..3 {
        for col in 0..5 {
            let idx = row * 5 + col + 1;
            controls.push(ControlDefinition {
                id: format!("k{idx}"),
                label: format!("Key {idx}"),
                kind: ControlKind::Button,
                has_display_lcd: true,
                geometry: Some(ControlGeometry {
                    x: 0.08 + (col as f64) * 0.175,
                    y: 0.12 + (row as f64) * 0.27,
                    width: 0.14,
                    height: 0.21,
                    shape: ControlShape::RoundedRect,
                }),
                signature: None,
            });
        }
    }

    DeviceDefinition {
        id: "elgato-streamdeck-mk2".to_string(),
        name: "Elgato Stream Deck MK.2".to_string(),
        vendor_id: 0x0FD9,
        product_id: 0x0080,
        supported_transports: vec![TransportKind::UsbHid],
        controls,
        supports_orientations: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_contains_ack05_and_streamdeck_blueprints() {
        let registry = DeviceDescriptorRegistry::default();
        let ack05 = registry.get("xppen-ack05").expect("ack05 blueprint");
        assert_eq!(ack05.controls.len(), 12); // 10 buttons + dial center + rotary dial
        assert_eq!(ack05.vendor_id, 0x28BD);
        assert_eq!(ack05.product_id, 0x0202);

        let sd = registry
            .get("elgato-streamdeck-mk2")
            .expect("stream deck blueprint");
        assert_eq!(sd.controls.len(), 15);
        assert!(sd.controls.iter().all(|c| c.has_display_lcd));
    }
}
