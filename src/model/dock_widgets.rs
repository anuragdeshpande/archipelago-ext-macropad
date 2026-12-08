use serde::{Deserialize, Serialize};

/// Selectable tab or sub-tab inside an Archipelago Dock Widget.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DockWidgetTabDescriptor {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_tab_id: Option<String>,
}

/// Catalog descriptor for any Dock Widget published by the Archipelago host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DockWidgetKeyDescriptor {
    pub widget_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extension_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_name: Option<String>,
    #[serde(default)]
    pub tabs: Vec<DockWidgetTabDescriptor>,
}

/// Live preview snapshot published continuously for a mapped Dock Widget or specific tab.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DockWidgetKeyTileSnapshot {
    pub widget_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub value_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metric_fraction: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sparkline: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_name: Option<String>,
    #[serde(default)]
    pub is_expanded: bool,
    #[serde(default)]
    pub is_active_tab: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_size_px: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_rgb_b64: Option<String>,
}

/// Canonical preview lookup key `(widget_id, normalized_tab_id)`.
pub fn preview_cache_key(widget_id: &str, tab_id: Option<&str>) -> (String, Option<String>) {
    let cleaned = tab_id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    (widget_id.to_string(), cleaned)
}

/// Built-in fallback catalog before the first live `host_dock_widgets_catalog` push arrives.
pub fn default_dock_widget_catalog() -> Vec<DockWidgetKeyDescriptor> {
    vec![
        DockWidgetKeyDescriptor {
            widget_id: "archipelago.perfMonitor".into(),
            title: "System Monitor".into(),
            extension_id: None,
            symbol_name: Some("cpu".into()),
            tabs: vec![
                DockWidgetTabDescriptor { id: "overview".into(), title: "All".into(), subtitle: Some("System summary".into()), symbol_name: Some("gauge.with.dots.needle.33percent".into()), accent_hex: Some("#34C759".into()), action_id: None, parent_tab_id: None },
                DockWidgetTabDescriptor { id: "cpu".into(), title: "CPU".into(), subtitle: Some("Total CPU load".into()), symbol_name: Some("cpu".into()), accent_hex: Some("#38BDF8".into()), action_id: None, parent_tab_id: None },
                DockWidgetTabDescriptor { id: "ram".into(), title: "RAM".into(), subtitle: Some("Memory footprint".into()), symbol_name: Some("memorychip".into()), accent_hex: Some("#A855F7".into()), action_id: None, parent_tab_id: None },
                DockWidgetTabDescriptor { id: "gpu".into(), title: "GPU".into(), subtitle: Some("Metal GPU load".into()), symbol_name: Some("display".into()), accent_hex: Some("#F59E0B".into()), action_id: None, parent_tab_id: None },
                DockWidgetTabDescriptor { id: "power".into(), title: "Power".into(), subtitle: Some("Energy impact".into()), symbol_name: Some("bolt.fill".into()), accent_hex: Some("#10B981".into()), action_id: None, parent_tab_id: None },
            ],
        },
        DockWidgetKeyDescriptor {
            widget_id: "archipelago.status".into(),
            title: "Archipelago Dock".into(),
            extension_id: None,
            symbol_name: Some("sparkles".into()),
            tabs: Vec::new(),
        },
    ]
}
