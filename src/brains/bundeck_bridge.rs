use crate::brains::http_client::request_json;
use crate::brains::types::{
    BunDeckEngineConfig, LiveTileState, PluginCatalogAction, PluginExecOutcome,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(8);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BunDeckEngineStatus {
    Cold,
    Running {
        port: u16,
        plugin_count: usize,
        action_count: usize,
    },
    Error(String),
}

#[derive(Debug, Deserialize)]
struct ReadyBanner {
    ready: bool,
    port: u16,
    #[serde(default)]
    plugins: usize,
    #[serde(default)]
    actions: usize,
}

#[derive(Debug, Deserialize)]
struct CatalogResponse {
    #[serde(default)]
    plugins: Vec<Value>,
    #[serde(default)]
    actions: Vec<PluginCatalogAction>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExecResponse {
    #[serde(default)]
    success: bool,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    duration: f64,
    #[serde(default)]
    tile_state: Option<RawTileState>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTileState {
    label: Option<String>,
    sublabel: Option<String>,
    badge: Option<String>,
    icon: Option<String>,
    accent_hex: Option<String>,
}

/// Manages the opt-in, lazily-started headless BunDeck engine subprocess over authenticated loopback HTTP.
pub struct BunDeckEngineManager {
    child: Option<Child>,
    port: u16,
    auth_token: String,
    plugin_count: usize,
    action_count: usize,
    cached_catalog: Vec<PluginCatalogAction>,
    last_activity_ms: u64,
    last_error: Option<String>,
    spawn_count: u64,
    cache_hits: u64,
    cache_misses: u64,
}

impl Default for BunDeckEngineManager {
    fn default() -> Self {
        Self::new()
    }
}

impl BunDeckEngineManager {
    pub fn new() -> Self {
        Self {
            child: None,
            port: 0,
            auth_token: String::new(),
            plugin_count: 0,
            action_count: 0,
            cached_catalog: Vec::new(),
            last_activity_ms: 0,
            last_error: None,
            spawn_count: 0,
            cache_hits: 0,
            cache_misses: 0,
        }
    }

    pub fn is_running(&mut self) -> bool {
        let Some(child) = self.child.as_mut() else {
            return false;
        };
        match child.try_wait() {
            Ok(None) => true,
            _ => {
                self.child = None;
                self.port = 0;
                false
            }
        }
    }

    pub fn status(&mut self) -> BunDeckEngineStatus {
        if self.is_running() {
            BunDeckEngineStatus::Running {
                port: self.port,
                plugin_count: self.plugin_count,
                action_count: self.action_count,
            }
        } else if let Some(ref err) = self.last_error {
            BunDeckEngineStatus::Error(err.clone())
        } else {
            BunDeckEngineStatus::Cold
        }
    }

    pub fn status_snapshot(&self) -> (bool, usize, usize, Option<&str>) {
        (
            self.child.is_some() && self.port > 0,
            self.plugin_count,
            self.action_count,
            self.last_error.as_deref(),
        )
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn spawn_count(&self) -> u64 {
        self.spawn_count
    }

    pub fn cache_hits(&self) -> u64 {
        self.cache_hits
    }

    pub fn cache_misses(&self) -> u64 {
        self.cache_misses
    }

    pub fn cached_actions(&self) -> &[PluginCatalogAction] {
        &self.cached_catalog
    }

    pub fn set_cached_actions_for_test(&mut self, actions: Vec<PluginCatalogAction>) {
        self.cached_catalog = actions;
    }

    pub fn clear_error(&mut self) {
        self.last_error = None;
    }

    pub fn resolve_engine_dir() -> Option<PathBuf> {
        let mut candidates = Vec::new();
        if let Ok(env_dir) = std::env::var("BUNDECK_ENGINE_DIR") {
            let p = PathBuf::from(env_dir.trim());
            if !p.as_os_str().is_empty() {
                candidates.push(p);
            }
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(parent) = exe.parent() {
                candidates.push(parent.join("bundeck-engine"));
                candidates.push(parent.join("../Resources/bundeck-engine"));
            }
        }
        candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("bundeck-engine"));
        candidates.push(PathBuf::from("bundeck-engine"));

        candidates
            .into_iter()
            .find(|dir| dir.join("headless-server.ts").is_file())
    }

    pub fn resolve_bun_binary(override_path: Option<&str>) -> Option<PathBuf> {
        if let Some(custom) = override_path.map(str::trim).filter(|s| !s.is_empty()) {
            let p = PathBuf::from(custom);
            if p.is_file() {
                return Some(p);
            }
        }
        if let Ok(env_bin) = std::env::var("BUNDECK_BUN_BIN") {
            let p = PathBuf::from(env_bin.trim());
            if p.is_file() {
                return Some(p);
            }
        }
        let exe_name = if cfg!(windows) { "bun.exe" } else { "bun" };
        if let Ok(path_var) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let candidate = dir.join(exe_name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        let mut fallbacks = Vec::new();
        #[cfg(not(windows))]
        {
            fallbacks.push(PathBuf::from("/opt/homebrew/bin/bun"));
            fallbacks.push(PathBuf::from("/usr/local/bin/bun"));
            if let Ok(home) = std::env::var("HOME") {
                fallbacks.push(PathBuf::from(home).join(".bun/bin/bun"));
            }
        }
        #[cfg(windows)]
        {
            if let Ok(home) = std::env::var("USERPROFILE") {
                fallbacks.push(PathBuf::from(home).join(".bun/bin/bun.exe"));
            }
        }
        fallbacks.into_iter().find(|p| p.is_file())
    }

    pub async fn ensure_started(
        &mut self,
        data_dir: &Path,
        cfg: &BunDeckEngineConfig,
    ) -> Result<u16, String> {
        if !cfg.enabled {
            return Err("BunDeck Plugin Engine is disabled".into());
        }
        if self.is_running() && self.port > 0 {
            return Ok(self.port);
        }

        let engine_dir = Self::resolve_engine_dir().ok_or_else(|| {
            let msg = "bundeck-engine/headless-server.ts not found".to_string();
            self.last_error = Some(msg.clone());
            msg
        })?;
        let bun_bin = Self::resolve_bun_binary(cfg.bun_binary_override.as_deref()).ok_or_else(|| {
            let msg = "Bun runtime ('bun') was not found on PATH".to_string();
            self.last_error = Some(msg.clone());
            msg
        })?;

        let bundeck_data = data_dir.join("bundeck-data");
        std::fs::create_dir_all(&bundeck_data)
            .map_err(|e| format!("create {}: {e}", bundeck_data.display()))?;

        let token = generate_auth_token();
        let entry = engine_dir.join("headless-server.ts");
        let idle_ms = cfg.idle_shutdown_secs.saturating_mul(1000);

        let mut cmd = Command::new(&bun_bin);
        cmd.arg("run")
            .arg(&entry)
            .current_dir(&engine_dir)
            .env("BUNDECK_AUTH_TOKEN", &token)
            .env("BUNDECK_DATA_DIR", &bundeck_data)
            .env("BUNDECK_PORT", "0")
            .env("BUNDECK_PARENT_PID", std::process::id().to_string())
            .env("BUNDECK_IDLE_TIMEOUT_MS", idle_ms.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|e| {
            let msg = format!("spawn {}: {e}", bun_bin.display());
            self.last_error = Some(msg.clone());
            msg
        })?;

        let stdout = child.stdout.take().ok_or_else(|| "missing child stdout".to_string())?;
        let ready = tokio::time::timeout(STARTUP_TIMEOUT, read_ready_banner(stdout))
            .await
            .map_err(|_| "BunDeck headless engine startup timed out".to_string())
            .and_then(|res| res);

        match ready {
            Ok(banner) if banner.ready && banner.port > 0 => {
                self.child = Some(child);
                self.port = banner.port;
                self.auth_token = token;
                self.plugin_count = banner.plugins;
                self.action_count = banner.actions;
                self.last_error = None;
                self.last_activity_ms = now_ms();
                self.spawn_count += 1;
                Ok(self.port)
            }
            Ok(_) | Err(_) => {
                let _ = child.kill().await;
                let msg = ready
                    .err()
                    .unwrap_or_else(|| "invalid BunDeck readiness banner".into());
                self.last_error = Some(msg.clone());
                Err(msg)
            }
        }
    }

    pub async fn catalog(
        &mut self,
        data_dir: &Path,
        cfg: &BunDeckEngineConfig,
        force_refresh: bool,
    ) -> Result<Vec<PluginCatalogAction>, String> {
        if !force_refresh && !self.cached_catalog.is_empty() {
            self.cache_hits += 1;
            return Ok(self.cached_catalog.clone());
        }
        self.cache_misses += 1;
        let port = self.ensure_started(data_dir, cfg).await?;
        let (status, resp): (u16, CatalogResponse) = request_json(
            port,
            "GET",
            "/api/v1/catalog",
            &self.auth_token,
            None,
            REQUEST_TIMEOUT,
        )
        .await?;
        if status != 200 {
            return Err(format!("catalog returned HTTP {status}"));
        }
        self.plugin_count = resp.plugins.len();
        self.action_count = resp.actions.len();
        self.cached_catalog = resp.actions.clone();
        self.last_activity_ms = now_ms();
        Ok(resp.actions)
    }

    pub async fn execute_action(
        &mut self,
        data_dir: &Path,
        cfg: &BunDeckEngineConfig,
        action_type: &str,
        parameters: &Value,
        context: &Value,
    ) -> Result<PluginExecOutcome, String> {
        let port = self.ensure_started(data_dir, cfg).await?;
        let body = json!({
            "action": {
                "type": action_type,
                "parameters": parameters,
            },
            "context": context,
        });
        let (status, raw): (u16, RawExecResponse) = request_json(
            port,
            "POST",
            "/api/v1/actions/execute",
            &self.auth_token,
            Some(&body),
            REQUEST_TIMEOUT,
        )
        .await?;
        self.last_activity_ms = now_ms();
        if status >= 400 && raw.error.is_none() {
            return Err(format!("execute_action returned HTTP {status}"));
        }
        let stamp = self.last_activity_ms;
        let tile_state = raw.tile_state.map(|t| LiveTileState {
            label: t.label,
            sublabel: t.sublabel,
            badge: t.badge,
            icon: t.icon,
            accent_hex: t.accent_hex,
            updated_at_ms: stamp,
        });
        Ok(PluginExecOutcome {
            success: raw.success,
            result: raw.result,
            error: raw.error,
            duration: raw.duration,
            tile_state,
        })
    }

    pub async fn maybe_idle_shutdown(&mut self, current_ms: u64, idle_secs: u64) -> bool {
        if idle_secs == 0 || !self.is_running() {
            return false;
        }
        if current_ms.saturating_sub(self.last_activity_ms) >= idle_secs.saturating_mul(1000) {
            self.shutdown().await;
            return true;
        }
        false
    }

    pub async fn shutdown(&mut self) {
        if self.is_running() && self.port > 0 {
            let _: Result<(u16, Value), _> = request_json(
                self.port,
                "POST",
                "/api/v1/admin/shutdown",
                &self.auth_token,
                Some(&json!({})),
                Duration::from_millis(600),
            )
            .await;
        }
        if let Some(mut child) = self.child.take() {
            if !matches!(child.try_wait(), Ok(Some(_))) {
                let _ = child.kill().await;
            }
        }
        self.port = 0;
        self.auth_token.clear();
    }
}

impl Drop for BunDeckEngineManager {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
    }
}

async fn read_ready_banner(stdout: tokio::process::ChildStdout) -> Result<ReadyBanner, String> {
    let mut reader = BufReader::new(stdout).lines();
    while let Some(line) = reader
        .next_line()
        .await
        .map_err(|e| format!("read engine stdout: {e}"))?
    {
        let trimmed = line.trim();
        if trimmed.starts_with('{') {
            if let Ok(banner) = serde_json::from_str::<ReadyBanner>(trimmed) {
                if banner.ready {
                    return Ok(banner);
                }
            }
        }
    }
    Err("BunDeck headless engine exited before signaling ready".into())
}

fn generate_auth_token() -> String {
    let seq = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut entropy = [0u8; 16];
    #[cfg(unix)]
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut entropy);
    }
    let hex: String = entropy.iter().map(|b| format!("{b:02x}")).collect();
    format!("{hex}{nanos:x}{seq:x}")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
