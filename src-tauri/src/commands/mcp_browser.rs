//! MCP Browser Commands
//!
//! Tauri IPC commands for managing the Playwright MCP browser server.

use crate::services::{McpBrowserStartOptions, McpBrowserStatus};
use crate::state::AppState;
use std::sync::Arc;
use tauri::State;

/// Start the MCP browser server
#[tauri::command]
pub async fn mcp_browser_start(
    state: State<'_, Arc<AppState>>,
    options: Option<McpBrowserStartOptions>,
) -> Result<McpBrowserStatus, String> {
    log::info!("[mcp_browser_start] Starting MCP browser server...");

    let mut manager = state.mcp_browser.write().await;
    manager.start(options).await
}

/// Call an MCP browser tool
#[tauri::command]
pub async fn mcp_browser_call_tool(
    state: State<'_, Arc<AppState>>,
    tool_name: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let mut manager = state.mcp_browser.write().await;
    manager.call_tool(&tool_name, args).await
}

/// Stop the MCP browser server
#[tauri::command]
pub async fn mcp_browser_stop(
    state: State<'_, Arc<AppState>>,
) -> Result<(), String> {
    log::info!("[mcp_browser_stop] Stopping MCP browser server...");

    let mut manager = state.mcp_browser.write().await;
    manager.stop().await
}

/// Get MCP browser server status
#[tauri::command]
pub async fn mcp_browser_get_status(
    state: State<'_, Arc<AppState>>,
) -> Result<McpBrowserStatus, String> {
    let manager = state.mcp_browser.read().await;
    Ok(manager.get_status())
}
