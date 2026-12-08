use crate::model::{
    ActionKind, AppProfile, ControlBinding, DeviceDefinition, DialModeDefinition, LayerDefinition,
    MediaCommand, MouseOperation,
};
use std::collections::{BTreeMap, HashSet};

enum Spec {
    Key(&'static str, &'static [&'static str]),
    Layer,
    Dial,
}

impl Spec {
    fn to_action(&self) -> ActionKind {
        match self {
            Spec::Key(k, mods) => ActionKind::Shortcut {
                key: (*k).into(),
                modifiers: mods.iter().map(|s| (*s).into()).collect(),
            },
            Spec::Layer => ActionKind::SwitchLayer { target_layer_id: None },
            Spec::Dial => ActionKind::SwitchDialMode { target_mode_id: None },
        }
    }
}

fn layer(id: &str, name: &str, rows: &[(&str, &str, Spec)]) -> LayerDefinition {
    LayerDefinition {
        id: id.into(),
        name: name.into(),
        enabled: true,
        bindings: rows
            .iter()
            .map(|(cid, label, primary)| ControlBinding {
                control_id: (*cid).into(),
                custom_label: Some((*label).into()),
                primary_action: primary.to_action(),
                hold_action: None,
            })
            .collect(),
    }
}

fn shortcut(key: &str, mods: &[&str]) -> ActionKind {
    ActionKind::Shortcut {
        key: key.into(),
        modifiers: mods.iter().map(|s| (*s).into()).collect(),
    }
}

/// Default dial modes for devices featuring a `RotaryEncoder` (`W1`–`W4`).
pub fn default_dial_modes() -> Vec<DialModeDefinition> {
    [
        ("w1", "Zoom", shortcut("=", &["command"]), shortcut("-", &["command"])),
        ("w2", "Scroll", ActionKind::Mouse { operation: MouseOperation::ScrollDown }, ActionKind::Mouse { operation: MouseOperation::ScrollUp }),
        ("w3", "Volume", ActionKind::MediaControl { command: MediaCommand::VolumeUp }, ActionKind::MediaControl { command: MediaCommand::VolumeDown }),
        ("w4", "Brush Size", shortcut("]", &[]), shortcut("[", &[])),
    ]
    .into_iter()
    .map(|(id, name, clockwise_action, counter_clockwise_action)| DialModeDefinition {
        id: id.into(),
        name: name.into(),
        clockwise_action,
        counter_clockwise_action,
    })
    .collect()
}

/// Clean default Global profile starting with unassigned keys (`g1`–`g4`, zero demo shortcuts).
pub fn default_clean_global_profile(has_rotary: bool) -> AppProfile {
    AppProfile {
        id: "global".into(),
        name: "Global".into(),
        app_identifier: None,
        active_layer_id: "g1".into(),
        active_dial_mode_id: if has_rotary { "w1".into() } else { String::new() },
        layers: vec![
            layer("g1", "Bank 1", &[]),
            layer("g2", "Bank 2", &[]),
            layer("g3", "Bank 3", &[]),
            layer("g4", "Bank 4", &[]),
        ],
        dial_modes: if has_rotary { default_dial_modes() } else { Vec::new() },
        folders: BTreeMap::new(),
    }
}

/// Builds an optional application preset profile filtered to the given device's real controls.
pub fn preset_profile_for_device(preset_id: &str, device: &DeviceDefinition) -> Option<AppProfile> {
    let valid_ids: HashSet<&str> = device.controls.iter().map(|c| c.id.as_str()).collect();
    let has_rotary = device.controls.iter().any(|c| c.kind == crate::model::ControlKind::RotaryEncoder);

    let (id, name, app_id, dial, rows): (&str, &str, &str, &str, &[(&str, &str, Spec)]) = match preset_id {
        "xcode" => ("xcode", "Xcode", "com.apple.dt.Xcode", "w2", &[
            ("k1", "Build", Spec::Key("b", &["command"])),
            ("k2", "Run", Spec::Key("r", &["command"])),
            ("k3", "Test", Spec::Key("u", &["command"])),
            ("k4", "Clean", Spec::Key("k", &["command", "shift"])),
            ("k5", "Open Quickly", Spec::Key("o", &["command", "shift"])),
            ("k6", "Step Over", Spec::Key("f6", &[])),
            ("k7", "Continue", Spec::Key("y", &["command", "control"])),
            ("k8", "Comment", Spec::Key("/", &["command"])),
            ("k10", "Next Bank", Spec::Layer),
            ("k11", "Dial Mode", Spec::Dial),
        ]),
        "finder" => ("finder", "Finder", "com.apple.finder", "w2", &[
            ("k1", "New Folder", Spec::Key("n", &["command", "shift"])),
            ("k2", "Get Info", Spec::Key("i", &["command"])),
            ("k3", "Duplicate", Spec::Key("d", &["command"])),
            ("k4", "Quick Look", Spec::Key("space", &[])),
            ("k5", "Trash", Spec::Key("backspace", &["command"])),
            ("k6", "Go Back", Spec::Key("[", &["command"])),
            ("k7", "Go Forward", Spec::Key("]", &["command"])),
            ("k10", "Next Bank", Spec::Layer),
            ("k11", "Dial Mode", Spec::Dial),
        ]),
        "browser" => ("browser", "Safari", "com.apple.Safari", "w2", &[
            ("k1", "New Tab", Spec::Key("t", &["command"])),
            ("k2", "Close Tab", Spec::Key("w", &["command"])),
            ("k3", "Reopen Tab", Spec::Key("t", &["command", "shift"])),
            ("k4", "Reload", Spec::Key("r", &["command"])),
            ("k5", "Prev Tab", Spec::Key("[", &["command", "shift"])),
            ("k6", "Next Tab", Spec::Key("]", &["command", "shift"])),
            ("k7", "Back", Spec::Key("[", &["command"])),
            ("k8", "Forward", Spec::Key("]", &["command"])),
            ("k10", "Next Bank", Spec::Layer),
            ("k11", "Dial Mode", Spec::Dial),
        ]),
        "creative" => ("creative", "Creative Suite", "com.adobe.Photoshop", "w4", &[
            ("k1", "Undo", Spec::Key("z", &["command"])),
            ("k2", "Redo", Spec::Key("z", &["command", "shift"])),
            ("k3", "Brush", Spec::Key("b", &[])),
            ("k4", "Eraser", Spec::Key("e", &[])),
            ("k5", "Lasso", Spec::Key("l", &[])),
            ("k6", "Hand", Spec::Key("h", &[])),
            ("k7", "Fit Screen", Spec::Key("0", &["command"])),
            ("k8", "Deselect", Spec::Key("d", &["command"])),
            ("k10", "Next Bank", Spec::Layer),
            ("k11", "Dial Mode", Spec::Dial),
        ]),
        _ => return None,
    };

    let filtered: Vec<(&str, &str, Spec)> = rows
        .iter()
        .filter(|(cid, _, spec)| {
            valid_ids.contains(cid) && (has_rotary || !matches!(spec, Spec::Dial))
        })
        .map(|(cid, lbl, spec)| (*cid, *lbl, match spec {
            Spec::Key(k, m) => Spec::Key(k, m),
            Spec::Layer => Spec::Layer,
            Spec::Dial => Spec::Dial,
        }))
        .collect();

    Some(AppProfile {
        id: id.into(),
        name: name.into(),
        app_identifier: Some(app_id.into()),
        active_layer_id: "g1".into(),
        active_dial_mode_id: if has_rotary { dial.into() } else { String::new() },
        layers: vec![layer("g1", "Bank 1", &filtered), layer("g2", "Bank 2", &[])],
        dial_modes: if has_rotary { default_dial_modes() } else { Vec::new() },
        folders: BTreeMap::new(),
    })
}
