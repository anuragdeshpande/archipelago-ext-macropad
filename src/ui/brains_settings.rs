use crate::brains::{BunDeckEngineConfig, VariableOperation};
use crate::model::ActionKind;
use crate::ui::builders::{btn_group, btn_item, opt, picker, section, text_input, toggle};
use archipelago_sdk::sdui::{ButtonStyle, MetricRowNode, SDUINode, TextNode, TextStyle, Tone};

/// Builds the Automation & Plugin Engine card inside Settings (strictly progressive disclosure).
pub fn build_brains_section(
    cfg: &BunDeckEngineConfig,
    is_running: bool,
    plugin_count: usize,
    action_count: usize,
    last_error: Option<&str>,
    variable_count: usize,
) -> SDUINode {
    let mut children = vec![toggle(
        "bundeck_enabled_toggle",
        "Enable BunDeck Plugin Engine",
        Some("Opt-in, lazily-started headless automation & plugin layer (0 MB RAM when idle)."),
        Some("puzzlepiece.extension"),
        cfg.enabled,
        "bundeck_enabled",
        Some("Runs BunDeck's MIT-licensed plugin & flow runtime locally on loopback when needed."),
    )];

    if cfg.enabled {
        let (status_text, tone) = if let Some(err) = last_error {
            (format!("Error: {err}"), Some(Tone::Warning))
        } else if is_running {
            (
                format!("Running · {plugin_count} plugins · {action_count} actions"),
                Some(Tone::Success),
            )
        } else {
            ("Idle (0 MB · starts on first plugin action)".into(), None)
        };

        children.push(SDUINode::MetricRow(MetricRowNode {
            id: "bundeck_engine_status_metric".into(),
            label: "Engine Status".into(),
            value_text: Some(status_text),
            badge_text: Some(if is_running { "Active" } else { "Standby" }.into()),
            icon: Some("bolt.horizontal.circle".into()),
            tone,
            trailing_nodes: Vec::new(),
        }));

        let idle_opts = vec![
            opt("60", "1 minute", None, None, false),
            opt("300", "5 minutes", None, None, false),
            opt("900", "15 minutes", None, None, false),
            opt("0", "Never auto-sleep", None, None, false),
        ];
        children.push(picker(
            "bundeck_idle_secs_picker",
            "Idle Auto-Sleep",
            Some("Automatically shuts down the headless BunDeck worker after inactivity."),
            Some("moon.zzz"),
            &cfg.idle_shutdown_secs.to_string(),
            idle_opts,
            "bundeck_idle_secs",
            None,
        ));

        children.push(btn_group(
            "bundeck_actions_group",
            vec![btn_item(
                "bundeck_refresh_catalog_btn",
                "Refresh Plugin Catalog",
                Some("arrow.clockwise"),
                "bundeck_refresh_catalog",
                ButtonStyle::Default,
            )],
        ));

        if variable_count > 0 {
            children.push(SDUINode::Text(
                TextNode::new(
                    "bundeck_vars_summary",
                    format!("{variable_count} automation variable(s) active"),
                )
                .style(TextStyle::Secondary),
            ));
        }
    }

    section(
        "bundeck_brains_section",
        "Automation & Plugin Engine",
        Some("Connect keys, dials, and Virtual Pads to BunDeck plugins, Flows, and variables."),
        children,
    )
}

/// Builds SDUI configuration fields for `PluginAction`, `Flow`, and `VariableOp` bindings.
pub fn build_brains_action_config_nodes(
    scope_prefix: &str,
    action: &ActionKind,
) -> Vec<SDUINode> {
    let mut nodes = Vec::new();
    match action {
        ActionKind::PluginAction { action_type, parameters, .. } => {
            let presets = [
                ("http.http", "HTTP Request (http.http)"),
                ("obs.scene", "OBS Switch Scene (obs.scene)"),
                ("obs.stream", "OBS Toggle Stream (obs.stream)"),
                ("obs.record", "OBS Toggle Record (obs.record)"),
                ("homeassistant.entity", "Home Assistant Entity (homeassistant.entity)"),
                ("spotify.playback", "Spotify Playback (spotify.playback)"),
                ("timer.start", "Timer / Pomodoro Start (timer.start)"),
                ("shell.shell", "Shell Command (shell.shell)"),
                ("utility.delay", "Utility Delay (utility.delay)"),
            ];
            let mut opts: Vec<_> = presets
                .iter()
                .map(|(id, lbl)| opt(*id, *lbl, None, Some("puzzlepiece.extension"), false))
                .collect();
            if !presets.iter().any(|(id, _)| *id == action_type) && !action_type.is_empty() {
                opts.insert(0, opt(action_type, action_type, None, Some("puzzlepiece.extension"), false));
            }
            nodes.push(picker(
                &format!("{scope_prefix}_plugin_preset_picker"),
                "BunDeck Plugin Preset",
                None,
                Some("puzzlepiece.extension"),
                action_type,
                opts,
                &format!("{scope_prefix}_plugin_type"),
                None,
            ));
            nodes.push(text_input(
                &format!("{scope_prefix}_plugin_type_input"),
                "Plugin Action ID",
                action_type,
                Some("e.g. obs.scene, http.http, homeassistant.entity"),
                false,
                &format!("{scope_prefix}_plugin_type"),
                true,
            ));
            let params_str = serde_json::to_string(parameters).unwrap_or_else(|_| "{}".into());
            nodes.push(text_input(
                &format!("{scope_prefix}_plugin_params_input"),
                "Parameters (JSON)",
                &params_str,
                Some("{\"url\": \"http://127.0.0.1/...\"}"),
                false,
                &format!("{scope_prefix}_plugin_params"),
                true,
            ));
        }
        ActionKind::VariableOp { name, operation, value } => {
            nodes.push(text_input(
                &format!("{scope_prefix}_var_name_input"),
                "Variable Name",
                name,
                Some("e.g. micMuted"),
                false,
                &format!("{scope_prefix}_var_name"),
                true,
            ));
            let op_id = match operation {
                VariableOperation::Set => "set",
                VariableOperation::Toggle => "toggle",
                VariableOperation::Increment => "increment",
                VariableOperation::Delete => "delete",
            };
            let op_opts = [
                ("toggle", "Toggle Boolean"),
                ("set", "Set Value"),
                ("increment", "Increment Number"),
                ("delete", "Delete Variable"),
            ]
            .into_iter()
            .map(|(id, lbl)| opt(id, lbl, None, None, false))
            .collect();
            nodes.push(picker(
                &format!("{scope_prefix}_var_op_picker"),
                "Variable Operation",
                None,
                Some("curlybraces"),
                op_id,
                op_opts,
                &format!("{scope_prefix}_var_op"),
                None,
            ));
            if matches!(operation, VariableOperation::Set | VariableOperation::Increment) {
                let val_str = value.as_ref().map(|v| v.to_string()).unwrap_or_default();
                nodes.push(text_input(
                    &format!("{scope_prefix}_var_val_input"),
                    "Value (JSON or Text)",
                    &val_str,
                    Some("1 or \"live\""),
                    false,
                    &format!("{scope_prefix}_var_val"),
                    true,
                ));
            }
        }
        ActionKind::Flow { steps } => {
            let flow_json = serde_json::to_string(steps).unwrap_or_else(|_| "[]".into());
            nodes.push(text_input(
                &format!("{scope_prefix}_flow_json_input"),
                "Flow Steps (JSON)",
                &flow_json,
                Some("[{\"kind\":\"toggle_var\",\"name\":\"deckToggle\"}]"),
                false,
                &format!("{scope_prefix}_flow_json"),
                true,
            ));
        }
        _ => {}
    }
    nodes
}
