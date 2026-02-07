/**
 * Tauri MCP Client
 *
 * Tauri IPC를 통해 Rust McpBrowserManager와 통신하는 MCP 클라이언트
 * 데스크톱 앱에서 로컬 Playwright MCP 서버를 제어
 */

import type {
    IMCPClient,
    MCPToolResult,
    BrowserState,
    MCPStartOptions,
} from '../interfaces/IMCPClient';

export class TauriMCPClient implements IMCPClient {
    private static instance: TauriMCPClient | null = null;
    private stateListeners: Set<(state: BrowserState) => void> = new Set();
    private pollInterval: NodeJS.Timeout | null = null;
    private currentState: BrowserState = {
        isRunning: false,
        isConnected: false,
        status: 'idle',
    };

    private constructor() {}

    static getInstance(): TauriMCPClient {
        if (!TauriMCPClient.instance) {
            TauriMCPClient.instance = new TauriMCPClient();
        }
        return TauriMCPClient.instance;
    }

    async start(options?: MCPStartOptions): Promise<{ success: boolean; error?: string }> {
        try {
            this.updateState({ status: 'starting' });

            const { invoke } = await import('@tauri-apps/api/core');
            const result = await invoke<{
                running: boolean;
                connected: boolean;
                currentUrl: string | null;
                pid: number | null;
            }>('mcp_browser_start', {
                options: options ? {
                    headless: options.headless ?? false,
                    viewport: options.viewport ?? { width: 1920, height: 1080 },
                    connectMode: options.connectMode ?? false,
                    cdpUrl: options.cdpUrl,
                } : null,
            });

            this.updateState({
                isRunning: result.running,
                isConnected: result.connected,
                status: 'ready',
                startedAt: new Date(),
            });

            this.startPolling();
            return { success: true };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.updateState({
                status: 'error',
                errorMessage,
            });
            return { success: false, error: errorMessage };
        }
    }

    async stop(): Promise<{ success: boolean; error?: string }> {
        try {
            this.stopPolling();

            const { invoke } = await import('@tauri-apps/api/core');
            await invoke('mcp_browser_stop');

            this.updateState({
                isRunning: false,
                isConnected: false,
                status: 'idle',
                currentUrl: undefined,
                scenarioId: undefined,
                executionId: undefined,
                startedAt: undefined,
                errorMessage: undefined,
            });

            return { success: true };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            return { success: false, error: errorMessage };
        }
    }

    async callTool(toolName: string, args: Record<string, any>): Promise<MCPToolResult> {
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            const result = await invoke<MCPToolResult>('mcp_browser_call_tool', {
                toolName,
                args,
            });

            // Navigate 시 currentUrl 업데이트
            if (toolName === 'browser_navigate' && result.success) {
                this.updateState({ currentUrl: args.url });
            }

            return result;
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            return { success: false, error: errorMessage };
        }
    }

    async getStatus(): Promise<BrowserState> {
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            const status = await invoke<{
                running: boolean;
                connected: boolean;
                currentUrl: string | null;
                pid: number | null;
            }>('mcp_browser_get_status');

            const newState: Partial<BrowserState> = {
                isRunning: status.running,
                isConnected: status.connected,
                currentUrl: status.currentUrl || undefined,
            };

            if (!status.running) {
                newState.status = 'idle';
            }

            this.updateState(newState);
            return this.currentState;
        } catch {
            return this.currentState;
        }
    }

    async isConnected(): Promise<boolean> {
        const status = await this.getStatus();
        return status.isConnected;
    }

    onStateChange(callback: (state: BrowserState) => void): () => void {
        this.stateListeners.add(callback);
        callback(this.currentState);
        return () => {
            this.stateListeners.delete(callback);
        };
    }

    // Internal methods

    private updateState(partial: Partial<BrowserState>) {
        this.currentState = { ...this.currentState, ...partial };
        this.stateListeners.forEach((listener) => listener(this.currentState));
    }

    private startPolling() {
        if (this.pollInterval) return;

        this.pollInterval = setInterval(async () => {
            await this.getStatus();
        }, 5000);
    }

    private stopPolling() {
        if (this.pollInterval) {
            clearInterval(this.pollInterval);
            this.pollInterval = null;
        }
    }

    // Scenario execution helpers

    setExecutionContext(scenarioId: string, executionId: string) {
        this.updateState({
            scenarioId,
            executionId,
            status: 'executing',
        });
    }

    setCompleted() {
        this.updateState({
            status: 'completed',
        });
    }

    setWaitingConfirmation() {
        this.updateState({
            status: 'waiting_confirmation',
        });
    }

    setError(message: string) {
        this.updateState({
            status: 'error',
            errorMessage: message,
        });
    }

    getCurrentState(): BrowserState {
        return { ...this.currentState };
    }
}
