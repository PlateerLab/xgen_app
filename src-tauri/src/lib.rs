//! XGEN Desktop App
//!
//! A personalized AI workstation with local LLM inference and MCP support.
//!
//! ## Architecture (mistral.rs centric)
//! - LLM inference via mistral.rs (automatic GPU detection and device mapping)
//! - MCP client via mistralrs_mcp (connects to external MCP servers)
//! - Model management with local storage

pub mod commands;
pub mod error;
pub mod gpu;
pub mod tunnel;
pub mod proxy_server;
pub mod services;
pub mod state;

use commands::ProxyServerManager;
use state::AppState;
use std::sync::Arc;
use tauri::Manager;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

/// Default server URL for connected mode
const DEFAULT_SERVER_URL: &str = "https://xgen-backend-gateway.x2bee.io";

/// Auto-initialize app mode from environment variables or saved settings
/// Priority: ENV > saved settings > default (standalone)
async fn auto_init_app_mode(app: &tauri::AppHandle) -> Result<(), String> {
    use std::env;
    use std::fs;
    use tauri::Manager;

    // 1. Check environment variables first (highest priority)
    let env_mode = env::var("XGEN_APP_MODE").ok();
    let env_server_url = env::var("XGEN_SERVER_URL").ok();

    if let Some(mode) = &env_mode {
        log::info!("Using app mode from environment: XGEN_APP_MODE={}", mode);
    }

    // Determine final mode and server URL
    let (final_mode, final_server_url): (String, Option<String>) = if let Some(mode) = env_mode {
        // Environment variable takes priority
        let server_url = if mode == "connected" {
            Some(env_server_url.unwrap_or_else(|| DEFAULT_SERVER_URL.to_string()))
        } else {
            None
        };
        (mode, server_url)
    } else {
        // 2. Fall back to saved settings
        let config_dir = app
            .path()
            .app_config_dir()
            .map_err(|e| format!("Failed to get config dir: {}", e))?;

        let config_path = config_dir.join("settings.json");

        if config_path.exists() {
            let content = fs::read_to_string(&config_path)
                .map_err(|e| format!("Failed to read settings: {}", e))?;

            let settings: serde_json::Value = serde_json::from_str(&content)
                .map_err(|e| format!("Failed to parse settings: {}", e))?;

            let last_mode = settings.get("lastMode")
                .and_then(|m| m.as_str())
                .unwrap_or("standalone")
                .to_string();

            let server_url = settings.get("serverUrl")
                .and_then(|u| u.as_str())
                .map(|s| s.to_string())
                .or_else(|| {
                    if last_mode == "connected" {
                        Some(DEFAULT_SERVER_URL.to_string())
                    } else {
                        None
                    }
                });

            (last_mode, server_url)
        } else {
            // Remote WebView: 기본값 Connected (서버 인증 사용)
            // xgen.x2bee.com이 Next.js 프록시 역할하므로 Connected 모드로 동작
            log::info!("No settings file found, using default Connected mode");
            ("connected".to_string(), Some(DEFAULT_SERVER_URL.to_string()))
        }
    };

    // Apply the mode
    let state = app.state::<Arc<AppState>>();

    if final_mode == "connected" {
        let url = final_server_url.unwrap_or_else(|| DEFAULT_SERVER_URL.to_string());
        log::info!("Auto-initializing app mode: Connected to {}", url);

        let mut mode = state.app_mode.write().await;
        *mode = state::AppMode::Connected { server_url: url.clone() };

        let mut gateway = state.gateway_url.write().await;
        *gateway = Some(url);
    } else {
        log::info!("Auto-initializing app mode: Standalone");
        // Already default, but be explicit
        let mut mode = state.app_mode.write().await;
        *mode = state::AppMode::Standalone;
    }

    Ok(())
}

/// Auto-start proxy server and bore tunnel if local LLM is configured
async fn auto_start_tunnel(app: &tauri::AppHandle) -> Result<(), String> {
    use std::fs;
    use tauri::Manager;

    // Get config directory
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Failed to get config dir: {}", e))?;

    let config_path = config_dir.join("settings.json");

    // Check if settings file exists
    if !config_path.exists() {
        log::info!("No settings file found, skipping tunnel auto-start");
        return Ok(());
    }

    // Read and parse settings
    let content = fs::read_to_string(&config_path)
        .map_err(|e| format!("Failed to read settings: {}", e))?;

    let settings: serde_json::Value = serde_json::from_str(&content)
        .map_err(|e| format!("Failed to parse settings: {}", e))?;

    // Check if local LLM is configured
    let local_llm = settings.get("localLlm");
    let endpoint = local_llm
        .and_then(|llm| llm.get("endpoint"))
        .and_then(|e| e.as_str())
        .filter(|e| !e.is_empty());

    // Default to enabled if endpoint is set (enabled field may not exist)
    let enabled = local_llm
        .and_then(|llm| llm.get("enabled"))
        .and_then(|e| e.as_bool())
        .unwrap_or(true); // Default to true if endpoint exists

    if let Some(endpoint) = endpoint {
        if enabled {
            log::info!("Auto-starting tunnel for local LLM: {}", endpoint);

            let manager = app.state::<ProxyServerManager>();

            // Start proxy server and tunnel
            match manager.auto_start_with_tunnel(endpoint.to_string(), 19820).await {
                Ok(public_url) => {
                    log::info!("Tunnel auto-started: {}", public_url);
                }
                Err(e) => {
                    log::warn!("Failed to auto-start tunnel: {}", e);
                }
            }
        } else {
            log::info!("Local LLM configured but not enabled, skipping tunnel auto-start");
        }
    } else {
        log::info!("No local LLM endpoint configured, skipping tunnel auto-start");
    }

    Ok(())
}

/// Main Tauri application entry point
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Load .env file: try multiple locations
    // 1. Executable directory (macOS: Contents/MacOS/.env)
    // 2. Resources directory (macOS: Contents/Resources/.env, via bundle.resources)
    // 3. Current working directory (개발 모드)
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let mut env_loaded = false;
    if let Some(ref dir) = exe_dir {
        // Try executable directory first
        let env_path = dir.join(".env");
        if env_path.exists() {
            if dotenvy::from_path(&env_path).is_ok() {
                env_loaded = true;
            }
        }
        // Try Resources directory (macOS bundle)
        if !env_loaded {
            let resources_env = dir.join("../Resources/.env");
            if resources_env.exists() {
                if dotenvy::from_path(&resources_env).is_ok() {
                    env_loaded = true;
                }
            }
        }
    }
    // Fallback: current working directory
    if !env_loaded {
        let _ = dotenvy::dotenv();
    }

    // Initialize application state
    let app_state = Arc::new(AppState::new());

    // Initialize proxy server manager
    let proxy_manager = ProxyServerManager::new();

    tauri::Builder::default()
        // Manage shared state
        .manage(app_state)
        .manage(proxy_manager)
        // Register plugins
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        // Setup hook
        .setup(|app| {
            // Initialize logging
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Debug)
                        .build(),
                )?;
            } else {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            log::info!("XGEN Desktop App starting...");
            log::info!("Version: {}", env!("CARGO_PKG_VERSION"));
            log::info!("Architecture: mistral.rs centric (GPU auto-detection, MCP client)");

            // System tray icon setup
            let show_i = MenuItem::with_id(app, "show", "열기", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "종료", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("XGEN")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                })
                .build(app)?;

            log::info!("System tray icon created");

            // Auto-start sidecars in background
            let app_handle = app.handle().clone();
            let state = app.state::<Arc<AppState>>().inner().clone();

            tauri::async_runtime::spawn(async move {
                log::info!("Starting auto-start sidecars...");

                let mut manager = state.sidecar_manager.write().await;
                let results = manager.start_auto_start_sidecars(&app_handle).await;

                let success_count = results.iter().filter(|r| r.is_ok()).count();
                let total = results.len();

                log::info!(
                    "Auto-start complete: {}/{} sidecars started successfully",
                    success_count,
                    total
                );
            });

            // Auto-initialize app mode from saved settings (must complete before window opens)
            let app_handle_mode = app.handle().clone();
            tauri::async_runtime::block_on(async move {
                if let Err(e) = auto_init_app_mode(&app_handle_mode).await {
                    log::warn!("Failed to auto-init app mode: {}", e);
                }
            });

            // Note: Auto-navigation removed for Remote WebView mode
            // The remote web app (https://xgen.x2bee.com) handles its own routing
            log::info!("WebView loaded. Routing handled by remote web app.");

            // Auto-start tunnel if local LLM is configured
            let app_handle_tunnel = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                // Small delay to ensure mode is initialized first
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                if let Err(e) = auto_start_tunnel(&app_handle_tunnel).await {
                    log::warn!("Failed to auto-start tunnel: {}", e);
                }
            });

            Ok(())
        })
        // Register all commands
        .invoke_handler(tauri::generate_handler![
            // Hardware Commands (system info, backend hints)
            commands::get_hardware_info,
            // Model Management Commands
            commands::list_models,
            commands::download_model,
            commands::delete_model,
            commands::get_models_dir,
            // LLM Commands (mistral.rs)
            commands::load_model,
            commands::get_model_status,
            commands::generate,
            commands::generate_sync,
            commands::stop_generation,
            commands::embed_text,
            commands::unload_model,
            // MCP Configuration Commands
            commands::list_mcp_servers,
            commands::add_mcp_server,
            commands::remove_mcp_server,
            commands::set_mcp_server_enabled,
            commands::get_enabled_mcp_count,
            commands::has_enabled_mcp_servers,
            // Mode Commands (legacy)
            commands::set_app_mode,
            commands::get_app_mode,
            commands::check_gateway_connection,
            // Sidecar Commands (xgen-workflow, etc.)
            commands::start_sidecar,
            commands::stop_sidecar,
            commands::stop_all_sidecars,
            commands::get_sidecar_status,
            commands::get_all_sidecar_status,
            commands::list_sidecars,
            commands::enable_service_mode,
            commands::enable_standalone_mode,
            commands::get_current_mode,
            // Settings Commands (persistent)
            commands::save_app_settings,
            commands::load_app_settings,
            commands::test_gateway_connection,
            commands::test_local_llm_connection,
            // Local LLM Proxy Commands
            commands::proxy_local_llm,
            commands::proxy_local_llm_stream,
            // Proxy Server Commands
            commands::start_proxy_server,
            commands::stop_proxy_server,
            commands::get_proxy_server_status,
            commands::update_proxy_endpoint,
            // Bore Tunnel Commands
            commands::start_tunnel,
            commands::stop_tunnel,
            commands::get_tunnel_status,
            // MCP Browser Commands (Playwright)
            commands::mcp_browser_start,
            commands::mcp_browser_call_tool,
            commands::mcp_browser_stop,
            commands::mcp_browser_get_status,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } = &event
            {
                if label == "main" {
                    api.prevent_close();
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.hide();
                    }
                }
            }
        });
}
