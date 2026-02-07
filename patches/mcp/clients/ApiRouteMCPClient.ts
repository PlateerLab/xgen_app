/**
 * API Route MCP Client
 *
 * Next.js API Route를 통해 MCP 서버와 통신
 * 해수프로의 mcpController.py API 형식에 맞춤
 */

import type {
    IMCPClient,
    MCPToolResult,
    BrowserState,
    MCPStartOptions,
} from '../interfaces/IMCPClient';

export class ApiRouteMCPClient implements IMCPClient {
    private static instance: ApiRouteMCPClient | null = null;
    private stateListeners: Set<(state: BrowserState) => void> = new Set();
    private pollInterval: NodeJS.Timeout | null = null;
    private currentState: BrowserState = {
        isRunning: false,
        isConnected: false,
        status: 'idle',
    };
    private sessionId: string | null = null;

    private constructor() {}

    static getInstance(): ApiRouteMCPClient {
        if (!ApiRouteMCPClient.instance) {
            ApiRouteMCPClient.instance = new ApiRouteMCPClient();
        }
        return ApiRouteMCPClient.instance;
    }

    async start(options?: MCPStartOptions): Promise<{ success: boolean; error?: string }> {
        try {
            this.updateState({ status: 'starting' });

            // 해수프로의 API: POST /api/mcp/sessions
            const response = await fetch('/api/mcp/sessions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    server_type: 'node',
                    server_command: 'npx',
                    server_args: ['@playwright/mcp@latest', '--no-sandbox'],
                    session_name: options?.connectMode ? 'browser-connect-session' : 'browser-session',
                    metadata: {
                        headless: options?.headless ?? false,
                        viewport: options?.viewport ?? { width: 1920, height: 1080 },
                        connectMode: options?.connectMode ?? false,
                        cdpUrl: options?.cdpUrl,
                    },
                }),
            });

            const result = await response.json();

            if (result.success && result.session_id) {
                this.sessionId = result.session_id;
                this.updateState({
                    isRunning: true,
                    isConnected: true,
                    status: 'ready',
                    startedAt: new Date(),
                });
                this.startPolling();
                return { success: true };
            } else {
                this.updateState({
                    status: 'error',
                    errorMessage: result.error || 'Failed to create session',
                });
                return { success: false, error: result.error || 'Failed to create session' };
            }
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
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

            if (!this.sessionId) {
                return { success: true };
            }

            // 해수프로의 API: DELETE /api/mcp/sessions/{session_id}
            const response = await fetch(`/api/mcp/sessions/${this.sessionId}`, {
                method: 'DELETE',
            });

            const result = await response.json();

            this.sessionId = null;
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

            return { success: result.success ?? true, error: result.error };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            return { success: false, error: errorMessage };
        }
    }

    async callTool(toolName: string, args: Record<string, any>): Promise<MCPToolResult> {
        try {
            if (!this.sessionId) {
                return {
                    success: false,
                    error: 'MCP session not started. Call start() first.',
                };
            }

            // 해수프로의 API: POST /api/mcp/request
            const response = await fetch('/api/mcp/request', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    session_id: this.sessionId,
                    method: 'tools/call',
                    params: {
                        name: toolName,
                        arguments: args,
                    },
                }),
            });

            const result = await response.json();

            // Navigate 시 currentUrl 업데이트
            if (toolName === 'browser_navigate' && result.success) {
                this.updateState({ currentUrl: args.url });
            }

            return {
                success: result.success ?? false,
                content: result.content,
                data: result.data,
                error: result.error,
            };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            return { success: false, error: errorMessage };
        }
    }

    async getStatus(): Promise<BrowserState> {
        try {
            if (!this.sessionId) {
                return this.currentState;
            }

            // 해수프로의 API: GET /api/mcp/sessions/{session_id}
            const response = await fetch(`/api/mcp/sessions/${this.sessionId}`);
            const result = await response.json();

            if (result.success) {
                const newState: Partial<BrowserState> = {
                    isRunning: result.session?.status === 'running' || result.session?.status === 'ready',
                    isConnected: result.session?.status === 'ready',
                };

                if (!newState.isRunning) {
                    newState.status = 'idle';
                }

                this.updateState(newState);
            }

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
        // 즉시 현재 상태 전달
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
        }, 5000); // 5초마다 상태 확인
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

// 싱글톤 인스턴스 export
export const mcpClient = ApiRouteMCPClient.getInstance();
