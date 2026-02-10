//! MCP Browser Manager
//!
//! Manages Playwright MCP server subprocess for browser automation.
//! Communicates via JSON-RPC over stdin/stdout.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, Mutex};

/// MCP browser server status
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpBrowserStatus {
    pub running: bool,
    pub connected: bool,
    pub current_url: Option<String>,
    pub pid: Option<u32>,
}

impl Default for McpBrowserStatus {
    fn default() -> Self {
        Self {
            running: false,
            connected: false,
            current_url: None,
            pid: None,
        }
    }
}

/// Options for starting MCP browser server
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpBrowserStartOptions {
    pub headless: Option<bool>,
    pub viewport: Option<Viewport>,
    pub connect_mode: Option<bool>,
    pub cdp_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Viewport {
    pub width: u32,
    pub height: u32,
}

/// Pending request entry
struct PendingRequest {
    sender: oneshot::Sender<serde_json::Value>,
}

/// MCP Browser Manager
///
/// Spawns and manages a `@playwright/mcp` subprocess,
/// communicates via JSON-RPC over stdin/stdout.
pub struct McpBrowserManager {
    process: Option<Child>,
    stdin: Option<tokio::process::ChildStdin>,
    request_id: AtomicU64,
    pending: Arc<Mutex<HashMap<u64, PendingRequest>>>,
    initialized: bool,
    status: McpBrowserStatus,
    /// Handle to the stdout reader task
    reader_task: Option<tokio::task::JoinHandle<()>>,
}

impl McpBrowserManager {
    pub fn new() -> Self {
        Self {
            process: None,
            stdin: None,
            request_id: AtomicU64::new(0),
            pending: Arc::new(Mutex::new(HashMap::new())),
            initialized: false,
            status: McpBrowserStatus::default(),
            reader_task: None,
        }
    }

    /// Start the Playwright MCP server subprocess
    pub async fn start(
        &mut self,
        options: Option<McpBrowserStartOptions>,
    ) -> Result<McpBrowserStatus, String> {
        // If already running, stop first
        if self.process.is_some() {
            log::info!("[McpBrowser] Stopping existing process before restart...");
            self.stop().await?;
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }

        let opts = options.unwrap_or(McpBrowserStartOptions {
            headless: Some(false),
            viewport: Some(Viewport {
                width: 1920,
                height: 1080,
            }),
            connect_mode: None,
            cdp_url: None,
        });

        // Build command arguments
        let mut args: Vec<String> = vec![
            "@playwright/mcp@latest".to_string(),
            "--no-sandbox".to_string(),
        ];

        // CDP connection mode
        let connect_mode = opts.connect_mode.unwrap_or(false);
        if connect_mode {
            let cdp_url = opts
                .cdp_url
                .clone()
                .unwrap_or_else(|| "http://localhost:9222".to_string());
            args.push("--cdp-endpoint".to_string());
            args.push(cdp_url.clone());
            log::info!("[McpBrowser] Using CDP endpoint: {}", cdp_url);
        }

        // Headless mode (only when not using CDP)
        if opts.headless.unwrap_or(false) && !connect_mode {
            args.push("--headless".to_string());
        }

        log::info!("[McpBrowser] Starting with args: {:?}", args);

        // Resolve npx path — macOS GUI apps don't inherit shell PATH
        let npx_path = resolve_npx_path();
        log::info!("[McpBrowser] Using npx: {}", npx_path);

        // Build enriched PATH for subprocess (npx may need node in PATH)
        let enriched_path = build_enriched_path(&npx_path);
        log::info!("[McpBrowser] Subprocess PATH: {}", enriched_path);

        // Spawn process
        let mut child = Command::new(&npx_path)
            .args(&args)
            .env("PATH", &enriched_path)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| {
                format!(
                    "Failed to spawn npx @playwright/mcp. npx path: '{}', PATH: '{}'. Is Node.js installed? Error: {}",
                    npx_path, enriched_path, e
                )
            })?;

        let pid = child.id();
        log::info!("[McpBrowser] Process spawned with PID: {:?}", pid);

        // Take stdout and stdin
        let stdout = child
            .stdout
            .take()
            .ok_or("Failed to capture stdout".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or("Failed to capture stderr".to_string())?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or("Failed to capture stdin".to_string())?;

        // Shared state for initialization signal
        let init_signal = Arc::new(tokio::sync::Notify::new());
        let init_signal_clone = init_signal.clone();

        // Shared pending map
        let pending_clone = self.pending.clone();

        // Spawn stdout reader task
        let reader_task = tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();

            while let Ok(Some(line)) = reader.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }

                match serde_json::from_str::<serde_json::Value>(&line) {
                    Ok(response) => {
                        // Check for initialization response
                        if response
                            .get("result")
                            .and_then(|r| r.get("protocolVersion"))
                            .is_some()
                        {
                            log::info!(
                                "[McpBrowser] Server initialized: {}",
                                response.get("result").unwrap()
                            );
                            init_signal_clone.notify_one();
                            continue;
                        }

                        // Route response to pending request
                        if let Some(id) = response.get("id").and_then(|v| v.as_u64()) {
                            let mut pending = pending_clone.lock().await;
                            if let Some(req) = pending.remove(&id) {
                                if let Some(error) = response.get("error") {
                                    let msg = error
                                        .get("message")
                                        .and_then(|m| m.as_str())
                                        .unwrap_or("MCP Error");
                                    let _ = req.sender.send(serde_json::json!({
                                        "error": msg
                                    }));
                                } else if let Some(result) = response.get("result") {
                                    let _ = req.sender.send(result.clone());
                                } else {
                                    let _ = req.sender.send(serde_json::Value::Null);
                                }
                            }
                        }
                    }
                    Err(e) => {
                        log::warn!(
                            "[McpBrowser] Failed to parse response: {} (line: {})",
                            e,
                            &line[..line.len().min(200)]
                        );
                    }
                }
            }

            log::info!("[McpBrowser] Stdout reader ended (process terminated)");

            // Reject all pending requests
            let mut pending = pending_clone.lock().await;
            for (_, req) in pending.drain() {
                let _ = req.sender.send(serde_json::json!({
                    "error": "Process terminated"
                }));
            }
        });

        // Spawn stderr logger task
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if line.contains("error") || line.contains("Error") {
                    log::error!("[McpBrowser stderr] {}", line);
                } else {
                    log::debug!("[McpBrowser log] {}", line);
                }
            }
        });

        // Send JSON-RPC initialize request
        let init_id = self.request_id.fetch_add(1, Ordering::SeqCst) + 1;
        let init_request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {
                    "name": "xgen-desktop",
                    "version": "1.0.0"
                }
            }
        });

        let init_bytes = format!("{}\n", serde_json::to_string(&init_request).unwrap());
        stdin
            .write_all(init_bytes.as_bytes())
            .await
            .map_err(|e| format!("Failed to write initialize request: {}", e))?;
        stdin
            .flush()
            .await
            .map_err(|e| format!("Failed to flush stdin: {}", e))?;

        // Wait for initialization (max 10 seconds)
        let init_result = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            init_signal.notified(),
        )
        .await;

        if init_result.is_err() {
            log::error!("[McpBrowser] Initialization timeout");
            let _ = child.kill().await;
            return Err("MCP server initialization timeout (10s)".to_string());
        }

        self.initialized = true;

        // Set viewport if specified and not in connect mode
        if !connect_mode {
            if let Some(viewport) = &opts.viewport {
                if let Err(e) = send_tool_call(
                    &mut stdin,
                    &self.request_id,
                    &self.pending,
                    "browser_resize",
                    serde_json::json!({
                        "width": viewport.width,
                        "height": viewport.height
                    }),
                )
                .await
                {
                    log::warn!("[McpBrowser] Failed to set viewport: {}", e);
                    // Non-fatal, continue
                }
            }
        }

        // Store state
        self.stdin = Some(stdin);
        self.process = Some(child);
        self.reader_task = Some(reader_task);
        self.status = McpBrowserStatus {
            running: true,
            connected: true,
            current_url: None,
            pid,
        };

        log::info!("[McpBrowser] Server started successfully");
        Ok(self.status.clone())
    }

    /// Call an MCP tool
    pub async fn call_tool(
        &mut self,
        tool_name: &str,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        if !self.initialized {
            return Err("MCP server not initialized".to_string());
        }

        let stdin = self
            .stdin
            .as_mut()
            .ok_or("No stdin available".to_string())?;

        send_tool_call(
            stdin,
            &self.request_id,
            &self.pending,
            tool_name,
            args,
        )
        .await
    }

    /// Stop the MCP server
    pub async fn stop(&mut self) -> Result<(), String> {
        if self.process.is_none() {
            return Ok(());
        }

        log::info!("[McpBrowser] Stopping server...");

        // Reject all pending requests
        {
            let mut pending = self.pending.lock().await;
            for (_, req) in pending.drain() {
                let _ = req.sender.send(serde_json::json!({
                    "error": "MCP server stopped"
                }));
            }
        }

        // Drop stdin to signal EOF
        self.stdin.take();

        // Kill the process
        if let Some(mut child) = self.process.take() {
            // stdin was already dropped above, which signals EOF to the subprocess.
            // Wait up to 5 seconds for graceful exit via EOF.
            let exit_result = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                child.wait(),
            )
            .await;

            if exit_result.is_err() {
                log::warn!("[McpBrowser] Graceful shutdown timeout, force killing...");
                let _ = child.kill().await;
                let _ = child.wait().await;
            }
        }

        // Abort reader task
        if let Some(task) = self.reader_task.take() {
            task.abort();
        }

        // Reset state
        self.initialized = false;
        self.status = McpBrowserStatus::default();

        log::info!("[McpBrowser] Server stopped");
        Ok(())
    }

    /// Get current status
    pub fn get_status(&self) -> McpBrowserStatus {
        McpBrowserStatus {
            running: self.process.is_some() && self.initialized,
            connected: self.initialized,
            current_url: self.status.current_url.clone(),
            pid: self.process.as_ref().and_then(|p| p.id()),
        }
    }
}

impl Default for McpBrowserManager {
    fn default() -> Self {
        Self::new()
    }
}

// ============================================================================
// Standalone helper functions (avoid borrow checker issues with &mut self)
// ============================================================================

/// Send a JSON-RPC tool call and wait for response
async fn send_tool_call(
    stdin: &mut tokio::process::ChildStdin,
    request_id_counter: &AtomicU64,
    pending: &Arc<Mutex<HashMap<u64, PendingRequest>>>,
    tool_name: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let request_id = request_id_counter.fetch_add(1, Ordering::SeqCst) + 1;

    // Create oneshot channel for response
    let (tx, rx) = oneshot::channel();
    {
        let mut pending_map = pending.lock().await;
        pending_map.insert(request_id, PendingRequest { sender: tx });
    }

    // Build JSON-RPC request
    let rpc_request = serde_json::json!({
        "jsonrpc": "2.0",
        "id": request_id,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": args
        }
    });

    log::debug!(
        "[McpBrowser] Calling tool: {} args: {}",
        tool_name,
        serde_json::to_string(&args)
            .unwrap_or_default()
            .chars()
            .take(200)
            .collect::<String>()
    );

    // Send request
    let request_bytes = format!("{}\n", serde_json::to_string(&rpc_request).unwrap());
    stdin
        .write_all(request_bytes.as_bytes())
        .await
        .map_err(|e| format!("Failed to write request: {}", e))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("Failed to flush stdin: {}", e))?;

    // Wait for response with 60s timeout
    let result = tokio::time::timeout(std::time::Duration::from_secs(60), rx)
        .await
        .map_err(|_| {
            // Remove from pending on timeout
            let pending_clone = pending.clone();
            let rid = request_id;
            tokio::spawn(async move {
                pending_clone.lock().await.remove(&rid);
            });
            format!("MCP tool call timeout (60s): {}", tool_name)
        })?
        .map_err(|_| "Response channel closed".to_string())?;

    // Check for error in response
    if let Some(error) = result.get("error").and_then(|e| e.as_str()) {
        return Err(format!("MCP tool error: {}", error));
    }

    // Process result — extract content like the frontend does
    let processed = process_tool_result(&result, tool_name);

    log::debug!("[McpBrowser] Tool {} completed", tool_name);

    Ok(processed)
}

/// Resolve the full path to `npx`.
///
/// macOS GUI apps (`/Applications/*.app`) don't inherit the user's shell PATH,
/// so `Command::new("npx")` fails. This function checks common Node.js
/// install locations to find `npx`.
fn resolve_npx_path() -> String {
    use std::path::PathBuf;

    // 1. Check if npx is already on the current PATH (works in dev mode)
    if let Ok(output) = std::process::Command::new("which")
        .arg("npx")
        .output()
    {
        if output.status.success() {
            let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !path.is_empty() {
                return path;
            }
        }
    }

    // 2. Common Node.js install paths on macOS
    let home = std::env::var("HOME").unwrap_or_else(|_| "/Users".to_string());
    let candidates: Vec<PathBuf> = vec![
        // Homebrew (Apple Silicon)
        PathBuf::from("/opt/homebrew/bin/npx"),
        // Homebrew (Intel)
        PathBuf::from("/usr/local/bin/npx"),
        // nvm (default version)
        PathBuf::from(format!("{}/.nvm/versions/node", home)),
        // fnm
        PathBuf::from(format!("{}/.local/share/fnm/aliases/default/bin/npx", home)),
        // Volta
        PathBuf::from(format!("{}/.volta/bin/npx", home)),
        // n (tj/n)
        PathBuf::from("/usr/local/n/bin/npx"),
        // asdf
        PathBuf::from(format!("{}/.asdf/shims/npx", home)),
    ];

    for candidate in &candidates {
        // For nvm, we need to find the latest version directory
        if candidate.to_string_lossy().ends_with("versions/node") {
            if candidate.exists() {
                // Find latest installed node version
                if let Ok(entries) = std::fs::read_dir(candidate) {
                    let mut versions: Vec<PathBuf> = entries
                        .filter_map(|e| e.ok())
                        .map(|e| e.path())
                        .filter(|p| p.is_dir())
                        .collect();
                    versions.sort();
                    if let Some(latest) = versions.last() {
                        let npx = latest.join("bin/npx");
                        if npx.exists() {
                            return npx.to_string_lossy().to_string();
                        }
                    }
                }
            }
            continue;
        }

        if candidate.exists() {
            return candidate.to_string_lossy().to_string();
        }
    }

    // Fallback: just use "npx" and hope it's on PATH
    log::warn!("[McpBrowser] Could not find npx in common locations, falling back to 'npx'");
    "npx".to_string()
}

/// Build an enriched PATH that includes the directory containing `npx`
/// plus common tool directories. This ensures that `node`, `npm`, and
/// other tools that `npx` needs are also findable.
fn build_enriched_path(npx_path: &str) -> String {
    use std::path::Path;

    let current_path = std::env::var("PATH").unwrap_or_default();
    let mut dirs: Vec<String> = Vec::new();

    // Add the directory containing npx
    if let Some(parent) = Path::new(npx_path).parent() {
        let dir = parent.to_string_lossy().to_string();
        if !dir.is_empty() {
            dirs.push(dir);
        }
    }

    // Add common paths that might be missing in GUI app context
    let home = std::env::var("HOME").unwrap_or_default();
    let extra_paths = [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        &format!("{}/.nvm/versions/node", home), // will be resolved below
        &format!("{}/.volta/bin", home),
    ];

    for p in &extra_paths {
        if !current_path.contains(p) && Path::new(p).exists() {
            dirs.push(p.to_string());
        }
    }

    // Append existing PATH
    if !current_path.is_empty() {
        dirs.push(current_path);
    }

    dirs.join(":")
}

/// Process MCP tool result to match frontend format
fn process_tool_result(result: &serde_json::Value, tool_name: &str) -> serde_json::Value {
    if let Some(content) = result.get("content") {
        let contents = if content.is_array() {
            content.as_array().unwrap().clone()
        } else {
            vec![content.clone()]
        };

        let mut text_data: Option<serde_json::Value> = None;
        let mut image_data: Option<String> = None;

        if tool_name == "browser_take_screenshot" {
            log::debug!(
                "[McpBrowser] Screenshot response - content count: {}",
                contents.len()
            );
        }

        for item in &contents {
            let item_type = item.get("type").and_then(|t| t.as_str()).unwrap_or("");
            match item_type {
                "text" => {
                    text_data = item.get("text").cloned();
                }
                "image" => {
                    image_data = item.get("data").and_then(|d| d.as_str()).map(String::from);
                }
                _ => {
                    if text_data.is_none() {
                        text_data = Some(item.clone());
                    }
                }
            }
        }

        // Image takes priority (for screenshots etc.)
        let data = if let Some(img) = &image_data {
            serde_json::Value::String(img.clone())
        } else if let Some(text) = &text_data {
            text.clone()
        } else {
            result.clone()
        };

        let mut response = serde_json::json!({
            "success": true,
            "data": data
        });

        // Include both image and text if both exist
        if image_data.is_some() && text_data.is_some() {
            response["text"] = text_data.unwrap();
        }

        response
    } else {
        serde_json::json!({
            "success": true,
            "data": result
        })
    }
}
