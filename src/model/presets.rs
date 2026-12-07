use crate::model::{
    ActionKind, AppProfile, ControlBinding, DialModeDefinition, LayerDefinition, MediaCommand,
    MouseOperation, SystemOperation,
};

enum Spec {
    Key(&'static str, &'static [&'static str]),
    Media(MediaCommand),
    Sys(SystemOperation),
    Cheat,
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
            Spec::Media(c) => ActionKind::MediaControl { command: *c },
            Spec::Sys(a) => ActionKind::SystemAction { action: *a },
            Spec::Cheat => ActionKind::ToggleCheatSheet,
            Spec::Layer => ActionKind::SwitchLayer { target_layer_id: None },
            Spec::Dial => ActionKind::SwitchDialMode { target_mode_id: None },
        }
    }
}

fn layer(id: &str, name: &str, rows: &[(&str, &str, Spec, Option<Spec>)]) -> LayerDefinition {
    LayerDefinition {
        id: id.into(),
        name: name.into(),
        enabled: true,
        bindings: rows
            .iter()
            .map(|(cid, label, primary, hold)| ControlBinding {
                control_id: (*cid).into(),
                custom_label: Some((*label).into()),
                primary_action: primary.to_action(),
                hold_action: hold.as_ref().map(Spec::to_action),
            })
            .collect(),
    }
}

fn shortcut(key: &str, mods: &[&str]) -> ActionKind {
    ActionKind::Shortcut { key: key.into(), modifiers: mods.iter().map(|s| (*s).into()).collect() }
}

/// Default dial modes shared by presets (`W1`–`W4`).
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

/// Default Global profile with practical G1–G4 bindings across 11 buttons (`k1`–`k11`).
pub fn default_global_profile() -> AppProfile {
    use MediaCommand::*;
    let g1 = layer("g1", "Group 1", &[
        ("k1", "Undo", Spec::Key("z", &["command"]), None),
        ("k2", "Redo", Spec::Key("z", &["command", "shift"]), None),
        ("k3", "Copy", Spec::Key("c", &["command"]), None),
        ("k4", "Paste", Spec::Key("v", &["command"]), None),
        ("k5", "Save", Spec::Key("s", &["command"]), None),
        ("k6", "Play/Pause", Spec::Media(PlayPause), Some(Spec::Media(Mute))),
        ("k7", "Mission Control", Spec::Sys(SystemOperation::MissionControl), None),
        ("k8", "Find", Spec::Key("f", &["command"]), None),
        ("k9", "Cheat Sheet", Spec::Cheat, None),
        ("k10", "Next Bank", Spec::Layer, None),
        ("k11", "Dial Mode", Spec::Dial, None),
    ]);
    let g2 = layer("g2", "Group 2 (Media)", &[
        ("k1", "Prev Track", Spec::Media(PreviousTrack), None),
        ("k2", "Play/Pause", Spec::Media(PlayPause), None),
        ("k3", "Next Track", Spec::Media(NextTrack), None),
        ("k4", "Vol Down", Spec::Media(VolumeDown), None),
        ("k5", "Mute", Spec::Media(Mute), None),
        ("k6", "Vol Up", Spec::Media(VolumeUp), None),
        ("k10", "Next Bank", Spec::Layer, None),
        ("k11", "Dial Mode", Spec::Dial, None),
    ]);
    AppProfile {
        id: "global".into(),
        name: "Global".into(),
        app_identifier: None,
        active_layer_id: "g1".into(),
        active_dial_mode_id: "w1".into(),
        layers: vec![g1, g2, layer("g3", "Group 3", &[]), layer("g4", "Group 4", &[])],
        dial_modes: default_dial_modes(),
    }
}

/// Builds a quick-start application preset profile (`"xcode"`, `"finder"`, `"browser"`, or `"creative"`).
pub fn preset_profile(preset_id: &str) -> Option<AppProfile> {
    let (id, name, app_id, dial, rows): (&str, &str, &str, &str, &[(&str, &str, Spec, Option<Spec>)]) = match preset_id {
        "xcode" => ("xcode", "Xcode", "com.apple.dt.Xcode", "w2", &[
            ("k1", "Build", Spec::Key("b", &["command"]), None),
            ("k2", "Run", Spec::Key("r", &["command"]), None),
            ("k3", "Test", Spec::Key("u", &["command"]), None),
            ("k4", "Clean", Spec::Key("k", &["command", "shift"]), None),
            ("k5", "Open Quickly", Spec::Key("o", &["command", "shift"]), None),
            ("k6", "Step Over", Spec::Key("f6", &[]), None),
            ("k7", "Continue", Spec::Key("y", &["command", "control"]), None),
            ("k8", "Comment", Spec::Key("/", &["command"]), None),
            ("k10", "Next Bank", Spec::Layer, None),
            ("k11", "Dial Mode", Spec::Dial, None),
        ]),
        "finder" => ("finder", "Finder", "com.apple.finder", "w2", &[
            ("k1", "New Folder", Spec::Key("n", &["command", "shift"]), None),
            ("k2", "Get Info", Spec::Key("i", &["command"]), None),
            ("k3", "Duplicate", Spec::Key("d", &["command"]), None),
            ("k4", "Quick Look", Spec::Key("space", &[]), None),
            ("k5", "Trash", Spec::Key("backspace", &["command"]), None),
            ("k6", "Go Back", Spec::Key("[", &["command"]), None),
            ("k7", "Go Forward", Spec::Key("]", &["command"]), None),
            ("k10", "Next Bank", Spec::Layer, None),
            ("k11", "Dial Mode", Spec::Dial, None),
        ]),
        "browser" => ("browser", "Browser (Safari)", "com.apple.Safari", "w2", &[
            ("k1", "New Tab", Spec::Key("t", &["command"]), None),
            ("k2", "Close Tab", Spec::Key("w", &["command"]), None),
            ("k3", "Reopen Tab", Spec::Key("t", &["command", "shift"]), None),
            ("k4", "Reload", Spec::Key("r", &["command"]), None),
            ("k5", "Prev Tab", Spec::Key("[", &["command", "shift"]), None),
            ("k6", "Next Tab", Spec::Key("]", &["command", "shift"]), None),
            ("k7", "Back", Spec::Key("[", &["command"]), None),
            ("k8", "Forward", Spec::Key("]", &["command"]), None),
            ("k10", "Next Bank", Spec::Layer, None),
            ("k11", "Dial Mode", Spec::Dial, None),
        ]),
        "creative" => ("creative", "Creative Suite", "com.adobe.Photoshop", "w4", &[
            ("k1", "Undo", Spec::Key("z", &["command"]), None),
            ("k2", "Redo", Spec::Key("z", &["command", "shift"]), None),
            ("k3", "Brush", Spec::Key("b", &[]), None),
            ("k4", "Eraser", Spec::Key("e", &[]), None),
            ("k5", "Lasso", Spec::Key("l", &[]), None),
            ("k6", "Hand", Spec::Key("h", &[]), None),
            ("k7", "Fit Screen", Spec::Key("0", &["command"]), None),
            ("k8", "Deselect", Spec::Key("d", &["command"]), None),
            ("k10", "Next Bank", Spec::Layer, None),
            ("k11", "Dial Mode", Spec::Dial, None),
        ]),
        _ => return None,
    };

    Some(AppProfile {
        id: id.into(),
        name: name.into(),
        app_identifier: Some(app_id.into()),
        active_layer_id: "g1".into(),
        active_dial_mode_id: dial.into(),
        layers: vec![layer("g1", "Group 1", rows), layer("g2", "Group 2", &[])],
        dial_modes: default_dial_modes(),
    })
}
