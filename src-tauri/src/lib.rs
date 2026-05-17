//! XGEN Desktop App
//!
//! A personalized AI workstation with proxy, tunnel, and sidecar support.

pub mod app;
pub mod cli;
pub mod error;
pub mod gpu;
pub mod llm;
pub mod model;
pub mod proxy;
pub mod shared;
pub mod sidecar;
pub mod tools;
pub mod xgen;

use app::AppState;
use proxy::ProxyServerManager;
use std::sync::Arc;
use tauri::Manager;

/// Main Tauri application entry point
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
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
            log::info!("Architecture: proxy + tunnel + sidecar");

            // Auto-start sidecars in the background
            let sidecar_handle = app.handle().clone();
            let state = app.state::<Arc<AppState>>().inner().clone();
            tauri::async_runtime::spawn(async move {
                log::info!("Starting auto-start sidecars...");
                let mut manager = state.sidecar_manager.write().await;
                let results = manager.start_auto_start_sidecars(&sidecar_handle).await;
                let ok = results.iter().filter(|r| r.is_ok()).count();
                log::info!("Auto-start complete: {}/{} sidecars started", ok, results.len());
            });

            // Initialize app mode, then start the tunnel if configured.
            // Sequential — the tunnel decision depends on the resolved mode.
            let setup_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                app::setup::init_app_mode(&setup_handle).await;
                app::setup::start_tunnel_if_configured(&setup_handle).await;
            });

            Ok(())
        })
        // Register all commands
        .invoke_handler(tauri::generate_handler![
            // Hardware
            gpu::commands::get_hardware_info,
            // Model management
            model::commands::list_models,
            model::commands::download_model,
            model::commands::delete_model,
            model::commands::get_models_dir,
            // Mode
            app::mode::set_app_mode,
            app::mode::get_app_mode,
            app::mode::check_gateway_connection,
            // Sidecar (xgen-workflow, etc.)
            sidecar::commands::start_sidecar,
            sidecar::commands::stop_sidecar,
            sidecar::commands::stop_all_sidecars,
            sidecar::commands::get_sidecar_status,
            sidecar::commands::get_all_sidecar_status,
            sidecar::commands::list_sidecars,
            sidecar::commands::enable_service_mode,
            sidecar::commands::enable_standalone_mode,
            sidecar::commands::get_current_mode,
            // Settings (persistent)
            app::settings::save_app_settings,
            app::settings::load_app_settings,
            app::settings::test_gateway_connection,
            app::settings::test_local_llm_connection,
            // Local LLM proxy
            proxy::commands::proxy_local_llm,
            proxy::commands::proxy_local_llm_stream,
            // Proxy server
            proxy::commands::start_proxy_server,
            proxy::commands::stop_proxy_server,
            proxy::commands::get_proxy_server_status,
            proxy::commands::update_proxy_endpoint,
            // Bore tunnel
            proxy::commands::start_tunnel,
            proxy::commands::stop_tunnel,
            proxy::commands::get_tunnel_status,
            // AI CLI
            cli::commands::open_cli_window,
            cli::commands::cli_send_message,
            cli::commands::cli_get_history,
            cli::commands::cli_clear_session,
            cli::commands::cli_set_token,
            cli::commands::cli_get_token,
            cli::commands::cli_get_session_info,
            cli::commands::cli_list_providers,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
