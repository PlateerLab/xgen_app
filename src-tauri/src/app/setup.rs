//! Application startup tasks — invoked from the Tauri `setup` hook.

use std::sync::Arc;
use tauri::Manager;

use crate::app::settings::AppSettings;
use crate::app::state::{AppMode, AppState};
use crate::proxy::ProxyServerManager;

/// Initialize the app mode from saved settings, falling back to environment
/// defaults when no settings file exists yet (first run).
pub async fn init_app_mode(app: &tauri::AppHandle) {
    let state = app.state::<Arc<AppState>>();

    match AppSettings::load_opt(app) {
        // First run — no settings file. Fall back to env vars (default: Connected).
        None => {
            let default_url = std::env::var("XGEN_SERVER_URL")
                .unwrap_or_else(|_| "https://xgen.x2bee.com".to_string());
            let default_mode =
                std::env::var("XGEN_APP_MODE").unwrap_or_else(|_| "connected".to_string());

            if default_mode == "connected" {
                log::info!("No settings file — using connected mode: {}", default_url);
                *state.app_mode.write().await =
                    AppMode::Connected { server_url: default_url.clone() };
                *state.gateway_url.write().await = Some(default_url);
            } else {
                log::info!("No settings file — using Standalone mode");
            }
        }
        // Settings file present — honor the saved mode.
        Some(settings) => {
            if settings.last_mode == "connected" {
                match settings.server_url {
                    Some(url) => {
                        log::info!("Auto-init app mode: Connected to {}", url);
                        *state.app_mode.write().await =
                            AppMode::Connected { server_url: url.clone() };
                        *state.gateway_url.write().await = Some(url);
                    }
                    None => log::warn!(
                        "Connected mode saved but no server URL — using Standalone"
                    ),
                }
            } else {
                log::info!("Auto-init app mode: Standalone");
            }
        }
    }
}

/// Start the local-LLM proxy + bore tunnel if the saved settings configure one.
///
/// Must run *after* [`init_app_mode`] — the tunnel decision depends on the
/// resolved configuration.
pub async fn start_tunnel_if_configured(app: &tauri::AppHandle) {
    let Some(settings) = AppSettings::load_opt(app) else {
        log::info!("No settings file — skipping tunnel auto-start");
        return;
    };
    let Some(local) = settings.local_llm else {
        log::info!("No local LLM configured — skipping tunnel auto-start");
        return;
    };
    if local.endpoint.is_empty() {
        log::info!("No local LLM endpoint — skipping tunnel auto-start");
        return;
    }
    if !local.enabled {
        log::info!("Local LLM configured but not enabled — skipping tunnel auto-start");
        return;
    }

    log::info!("Auto-starting tunnel for local LLM: {}", local.endpoint);
    let manager = app.state::<ProxyServerManager>();
    match manager.auto_start_with_tunnel(local.endpoint.clone(), 19820).await {
        Ok(public_url) => log::info!("Tunnel auto-started: {}", public_url),
        Err(e) => log::warn!("Failed to auto-start tunnel: {}", e),
    }
}
