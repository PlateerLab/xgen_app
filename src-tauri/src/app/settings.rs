//! Persistent application settings.
//!
//! `settings.json` lives in the app config directory and is the single source
//! of truth for the saved mode / server URL / local-LLM config. Load it via
//! [`AppSettings::load`] / [`AppSettings::load_opt`] — do not parse the file
//! ad hoc elsewhere.

use std::fs;
use tauri::Manager;

use crate::error::{AppError, Result};

/// Persistent application settings.
#[derive(serde::Serialize, serde::Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    /// Last used server URL (for connected mode).
    pub server_url: Option<String>,
    /// Last used mode: "standalone" or "connected".
    #[serde(default)]
    pub last_mode: String,
    /// Local LLM settings (for using local llama.cpp, vLLM, etc.).
    #[serde(default)]
    pub local_llm: Option<LocalLlmSettings>,
}

/// Local LLM server settings.
#[derive(serde::Serialize, serde::Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmSettings {
    /// Whether to use the local LLM. Missing in legacy files → treated as true.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Local LLM endpoint URL (e.g., "http://localhost:8080").
    #[serde(default)]
    pub endpoint: String,
    /// Model name (optional, for display purposes).
    pub model_name: Option<String>,
}

fn default_true() -> bool {
    true
}

impl AppSettings {
    /// Create default settings.
    pub fn new() -> Self {
        Self {
            server_url: None,
            last_mode: "standalone".to_string(),
            local_llm: None,
        }
    }

    /// Path to `settings.json` inside the app config directory.
    pub fn config_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf> {
        let dir = app
            .path()
            .app_config_dir()
            .map_err(|e| AppError::Unknown(format!("Failed to get config dir: {}", e)))?;
        Ok(dir.join("settings.json"))
    }

    /// Load settings if the file exists; `None` when absent or unreadable.
    pub fn load_opt(app: &tauri::AppHandle) -> Option<Self> {
        let path = Self::config_path(app).ok()?;
        if !path.exists() {
            return None;
        }
        let content = fs::read_to_string(&path).ok()?;
        serde_json::from_str(&content).ok()
    }

    /// Load settings, falling back to defaults when absent or unreadable.
    pub fn load(app: &tauri::AppHandle) -> Self {
        Self::load_opt(app).unwrap_or_else(Self::new)
    }
}

/// Save application settings to the config file.
#[tauri::command]
pub async fn save_app_settings(app: tauri::AppHandle, settings: AppSettings) -> Result<()> {
    log::info!(
        "Saving app settings: mode={}, server_url={:?}",
        settings.last_mode,
        settings.server_url
    );

    let config_path = AppSettings::config_path(&app)?;
    if let Some(dir) = config_path.parent() {
        fs::create_dir_all(dir)
            .map_err(|e| AppError::Unknown(format!("Failed to create config dir: {}", e)))?;
    }

    let json = serde_json::to_string_pretty(&settings)
        .map_err(|e| AppError::Unknown(format!("Failed to serialize settings: {}", e)))?;
    fs::write(&config_path, json)
        .map_err(|e| AppError::Unknown(format!("Failed to write settings: {}", e)))?;

    log::info!("Settings saved to: {:?}", config_path);
    Ok(())
}

/// Load application settings from the config file.
#[tauri::command]
pub async fn load_app_settings(app: tauri::AppHandle) -> Result<AppSettings> {
    let settings = AppSettings::load(&app);
    log::info!(
        "Settings loaded: mode={}, server_url={:?}",
        settings.last_mode,
        settings.server_url
    );
    Ok(settings)
}

/// Check connection to a gateway server (for testing before saving).
#[tauri::command]
pub async fn test_gateway_connection(url: String) -> Result<ConnectionTestResult> {
    log::info!("Testing connection to: {}", url);

    let client = crate::shared::http::client();
    let health_url = format!("{}/health", url.trim_end_matches('/'));
    let start = std::time::Instant::now();

    match client
        .get(&health_url)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
    {
        Ok(resp) => {
            let elapsed = start.elapsed().as_millis() as u64;
            let success = resp.status().is_success();

            log::info!(
                "Connection test: {} ({}ms)",
                if success { "OK" } else { "Failed" },
                elapsed
            );

            Ok(ConnectionTestResult {
                success,
                response_time_ms: Some(elapsed),
                error: if success {
                    None
                } else {
                    Some(format!("HTTP {}", resp.status()))
                },
            })
        }
        Err(e) => {
            log::warn!("Connection test failed: {}", e);

            Ok(ConnectionTestResult {
                success: false,
                response_time_ms: None,
                error: Some(e.to_string()),
            })
        }
    }
}

/// Connection test result.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub success: bool,
    pub response_time_ms: Option<u64>,
    pub error: Option<String>,
}

/// Test connection to a local LLM server.
#[tauri::command]
pub async fn test_local_llm_connection(endpoint: String) -> Result<LocalLlmTestResult> {
    log::info!("Testing local LLM connection: {}", endpoint);

    let client = crate::shared::http::client();
    let timeout = std::time::Duration::from_secs(10);

    // Test health endpoint first.
    let health_url = format!("{}/health", endpoint.trim_end_matches('/'));
    let start = std::time::Instant::now();

    let health_ok = match client.get(&health_url).timeout(timeout).send().await {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    };

    // Try to get model info from the /v1/models endpoint.
    let models_url = format!("{}/v1/models", endpoint.trim_end_matches('/'));
    let model_info = match client.get(&models_url).timeout(timeout).send().await {
        Ok(resp) if resp.status().is_success() => resp.json::<serde_json::Value>().await.ok(),
        _ => None,
    };

    let elapsed = start.elapsed().as_millis() as u64;

    // Extract model name if available.
    let model_name = model_info
        .as_ref()
        .and_then(|v| v.get("data"))
        .and_then(|d| d.as_array())
        .and_then(|arr| arr.first())
        .and_then(|m| m.get("id"))
        .and_then(|id| id.as_str())
        .map(|s| s.to_string());

    let success = health_ok;

    log::info!(
        "Local LLM test: {} ({}ms), model: {:?}",
        if success { "OK" } else { "Failed" },
        elapsed,
        model_name
    );

    Ok(LocalLlmTestResult {
        success,
        response_time_ms: Some(elapsed),
        model_name,
        error: if success {
            None
        } else {
            Some("Failed to connect to local LLM server".to_string())
        },
    })
}

/// Local LLM connection test result.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmTestResult {
    pub success: bool,
    pub response_time_ms: Option<u64>,
    pub model_name: Option<String>,
    pub error: Option<String>,
}
