/**
 * Browser Manager
 *
 * 브라우저 상태 및 생명주기 관리
 * - 시나리오 실행 시 브라우저 시작
 * - 완료 시 브라우저 유지 + 알림
 * - 새 시나리오 시작 시 기존 브라우저 종료 후 새로 시작
 *
 * 환경에 따라 클라이언트 자동 선택:
 * - Tauri (Standalone): TauriMCPClient (IPC → Rust McpBrowserManager → 로컬 Playwright)
 * - Web / Tauri (Connected): ApiRouteMCPClient (HTTP → Next.js API Route → 서버 Playwright)
 */

import { isTauri } from '@/app/_common/api/core/platform';
import type { IMCPClient, BrowserState, MCPStartOptions, MCPToolResult } from './interfaces/IMCPClient';

export interface ExecutionContext {
    scenarioId: string;
    executionId: string;
    scenarioName: string;
    variables?: Record<string, any>;
    excelData?: Record<string, any[]>; // { alias: rows[] }
}

/**
 * MCP Client with scenario execution helpers
 * IMCPClient + setExecutionContext, setCompleted 등
 */
type MCPClientWithHelpers = IMCPClient & {
    setExecutionContext(scenarioId: string, executionId: string): void;
    setCompleted(): void;
    setWaitingConfirmation(): void;
    setError(message: string): void;
    getCurrentState(): BrowserState;
};

class BrowserManager {
    private static instance: BrowserManager | null = null;
    private client: MCPClientWithHelpers | null = null;
    private clientInitPromise: Promise<MCPClientWithHelpers> | null = null;
    private listeners: Set<(state: BrowserState) => void> = new Set();
    private currentContext: ExecutionContext | null = null;

    private constructor() {
        // 클라이언트는 lazy 초기화 (async)
    }

    static getInstance(): BrowserManager {
        if (!BrowserManager.instance) {
            BrowserManager.instance = new BrowserManager();
        }
        return BrowserManager.instance;
    }

    /**
     * 환경에 따라 MCP 클라이언트 선택 (lazy singleton)
     */
    private async getClient(): Promise<MCPClientWithHelpers> {
        if (this.client) return this.client;

        // Prevent multiple concurrent initializations
        if (this.clientInitPromise) return this.clientInitPromise;

        this.clientInitPromise = (async () => {
            if (isTauri()) {
                console.log('[BrowserManager] Using TauriMCPClient (local Playwright)');
                const { TauriMCPClient } = await import('./clients/TauriMCPClient');
                this.client = TauriMCPClient.getInstance();
            } else {
                console.log('[BrowserManager] Using ApiRouteMCPClient (server Playwright)');
                const { ApiRouteMCPClient } = await import('./clients/ApiRouteMCPClient');
                this.client = ApiRouteMCPClient.getInstance();
            }

            // 클라이언트 상태 변경 구독
            this.client.onStateChange((state) => {
                this.notifyListeners(state);
            });

            return this.client;
        })();

        return this.clientInitPromise;
    }

    /**
     * 새 시나리오 실행을 위해 브라우저 시작
     * 기존 브라우저가 있으면 종료 후 새로 시작
     */
    async startForScenario(
        context: ExecutionContext,
        options?: MCPStartOptions
    ): Promise<{ success: boolean; error?: string }> {
        const client = await this.getClient();

        // 기존 브라우저 종료
        const currentState = client.getCurrentState();
        if (currentState.isRunning) {
            console.log('[BrowserManager] Closing existing browser...');
            await client.stop();
            // 종료 대기
            await new Promise((resolve) => setTimeout(resolve, 500));
        }

        this.currentContext = context;

        // 새 브라우저 시작 (headed 모드) 또는 호스트 브라우저 연결
        const result = await client.start({
            headless: options?.headless ?? false,
            viewport: options?.viewport ?? { width: 1920, height: 1080 },
            connectMode: options?.connectMode,
            cdpUrl: options?.cdpUrl,
        });

        if (result.success) {
            client.setExecutionContext(context.scenarioId, context.executionId);
        }

        return result;
    }

    /**
     * 시나리오 완료 처리
     * 브라우저는 유지하고 완료 알림 표시
     */
    async onScenarioComplete(success: boolean, message?: string): Promise<void> {
        const client = await this.getClient();

        const alertMessage = success
            ? message || '작업이 완료되었습니다.\n\n확인 후 브라우저를 닫거나 새 작업을 시작하세요.'
            : message || '작업 중 오류가 발생했습니다.\n\n브라우저에서 상태를 확인하세요.';

        try {
            // JavaScript alert로 완료 알림
            await this.evaluate(`alert(${JSON.stringify(alertMessage)})`);
        } catch (error) {
            console.warn('[BrowserManager] Failed to show completion alert:', error);
        }

        client.setCompleted();
    }

    /**
     * 브라우저 종료
     */
    async closeBrowser(): Promise<{ success: boolean; error?: string }> {
        const client = await this.getClient();
        this.currentContext = null;
        return client.stop();
    }

    /**
     * MCP 도구 호출
     */
    async callTool(toolName: string, args: Record<string, any>): Promise<MCPToolResult> {
        const client = await this.getClient();
        return client.callTool(toolName, args);
    }

    /**
     * 현재 상태 조회
     */
    getState(): BrowserState {
        if (!this.client) {
            return {
                isRunning: false,
                isConnected: false,
                status: 'idle',
            };
        }
        return this.client.getCurrentState();
    }

    /**
     * 현재 실행 컨텍스트
     */
    getExecutionContext(): ExecutionContext | null {
        return this.currentContext;
    }

    /**
     * 브라우저 실행 중 여부
     */
    isRunning(): boolean {
        if (!this.client) return false;
        return this.client.getCurrentState().isRunning;
    }

    /**
     * 상태 변경 리스너 등록
     */
    onStateChange(callback: (state: BrowserState) => void): () => void {
        this.listeners.add(callback);
        // 즉시 현재 상태 전달
        if (this.client) {
            callback(this.client.getCurrentState());
        } else {
            callback({
                isRunning: false,
                isConnected: false,
                status: 'idle',
            });
        }
        return () => {
            this.listeners.delete(callback);
        };
    }

    // ─── Ref 기반 메서드 (Agent 모드용 — Playwright MCP 네이티브) ───

    /**
     * Ref로 클릭 (접근성 트리 참조 번호 사용)
     * Agent 모드에서 snapshot → ref 선택 → clickByRef 흐름으로 사용
     */
    async clickByRef(ref: string, element?: string): Promise<MCPToolResult> {
        return this.callTool('browser_click', { ref, element: element || ref });
    }

    /**
     * Ref로 텍스트 입력
     * submit: true면 Enter도 같이 입력
     * slowly: true면 한 글자씩 입력 (key handler 트리거용)
     */
    async typeByRef(ref: string, text: string, options?: { submit?: boolean; slowly?: boolean; element?: string }): Promise<MCPToolResult> {
        return this.callTool('browser_type', {
            ref,
            text,
            element: options?.element || ref,
            ...(options?.submit ? { submit: true } : {}),
            ...(options?.slowly ? { slowly: true } : {}),
        });
    }

    /**
     * Ref로 호버
     */
    async hoverByRef(ref: string, element?: string): Promise<MCPToolResult> {
        return this.callTool('browser_hover', { ref, element: element || ref });
    }

    /**
     * Ref로 드롭다운 선택
     */
    async selectByRef(ref: string, values: string[], element?: string): Promise<MCPToolResult> {
        return this.callTool('browser_select_option', { ref, values, element: element || ref });
    }

    /**
     * 폼 필드 일괄 입력 (여러 필드를 한번에)
     */
    async fillFormByRef(fields: { ref: string; name: string; type: string; value: string }[]): Promise<MCPToolResult> {
        return this.callTool('browser_fill_form', { fields });
    }

    // ─── CSS 셀렉터 기반 메서드 (녹화/실행 모드용) ───

    /**
     * 셀렉터/값 문자열을 JS 싱글쿼트 리터럴용으로 이스케이프
     */
    private escapeForJS(str: string): string {
        return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    }

    /**
     * URL 이동
     */
    async navigate(url: string): Promise<MCPToolResult> {
        return this.callTool('browser_navigate', { url });
    }

    /**
     * 클릭
     */
    async click(selector: string): Promise<MCPToolResult> {
        // browser_click은 ref(접근성 트리 참조)가 필요하므로 CSS selector에는 run_code 사용
        const code = `async (page) => {
            await page.click('${this.escapeForJS(selector)}');
        }`;
        return this.callTool('browser_run_code', { code });
    }

    /**
     * 텍스트 입력 (fill)
     */
    async fill(selector: string, value: string): Promise<MCPToolResult> {
        const code = `async (page) => {
            const element = await page.locator('${this.escapeForJS(selector)}');
            await element.fill('${this.escapeForJS(value)}');
        }`;
        return this.callTool('browser_run_code', { code });
    }

    /**
     * 텍스트 입력 (type - 하나씩 입력)
     */
    async type(selector: string, value: string): Promise<MCPToolResult> {
        const code = `async (page) => {
            const element = await page.locator('${this.escapeForJS(selector)}');
            await element.type('${this.escapeForJS(value)}');
        }`;
        return this.callTool('browser_run_code', { code });
    }

    /**
     * Select 옵션 선택
     */
    async selectOption(selector: string, value: string): Promise<MCPToolResult> {
        const code = `async (page) => {
            await page.selectOption('${this.escapeForJS(selector)}', '${this.escapeForJS(value)}');
        }`;
        return this.callTool('browser_run_code', { code });
    }

    /**
     * 키 입력
     */
    async pressKey(key: string): Promise<MCPToolResult> {
        return this.callTool('browser_press_key', { key });
    }

    /**
     * 호버
     */
    async hover(selector: string): Promise<MCPToolResult> {
        const code = `async (page) => {
            await page.hover('${this.escapeForJS(selector)}');
        }`;
        return this.callTool('browser_run_code', { code });
    }

    /**
     * 스크롤
     */
    async scroll(x: number, y: number): Promise<MCPToolResult> {
        return this.evaluate(`window.scrollBy(${x}, ${y})`);
    }

    /**
     * 대기
     */
    async wait(ms: number): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, ms));
    }

    /**
     * 페이지 로드 상태 대기 (load, domcontentloaded, networkidle)
     */
    async waitForLoadState(state: string = 'load', timeout: number = 10000): Promise<MCPToolResult> {
        const code = `async (page) => {
            try {
                await page.waitForLoadState('${this.escapeForJS(state)}', { timeout: ${timeout} });
                return 'loaded';
            } catch (e) {
                return 'timeout';
            }
        }`;
        return this.callTool('browser_run_code', { code });
    }

    /**
     * 셀렉터가 나타날 때까지 대기 (최대 timeout ms)
     */
    async waitForSelector(selector: string, timeout: number = 10000): Promise<MCPToolResult> {
        const code = `async (page) => {
            try {
                await page.locator('${this.escapeForJS(selector)}').waitFor({ state: 'visible', timeout: ${timeout} });
                return 'found';
            } catch (e) {
                return 'timeout';
            }
        }`;
        return this.callTool('browser_run_code', { code });
    }

    /**
     * 접근성 스냅샷 (페이지 구조를 텍스트로 반환)
     */
    async snapshot(): Promise<MCPToolResult> {
        return this.callTool('browser_snapshot', {});
    }

    /**
     * 스크린샷 캡처
     */
    async takeScreenshot(): Promise<MCPToolResult> {
        return this.callTool('browser_take_screenshot', {});
    }

    /**
     * JavaScript 실행
     * Playwright MCP 0.0.64+는 `function` 파라미터를 요구 (arrow function 형태)
     * 응답 형식:
     *   ### Result\n<value>\n### Ran Playwright code\n```js\n...\n```\n### Page\n...
     * → "### Result" 섹션의 값만 추출 (다음 "###" 섹션 이전까지)
     */
    async evaluate(expression: string): Promise<MCPToolResult> {
        const result = await this.callTool('browser_evaluate', { function: `() => ${expression}` });
        if (result.success && typeof result.data === 'string') {
            // 1. ### Result 접두사 제거
            let cleaned = result.data.replace(/^###\s*Result\s*\n?/, '');
            // 2. 다음 ### 섹션(Ran Playwright code, Open tabs, Page 등) 이후 제거
            const nextSection = cleaned.indexOf('\n###');
            if (nextSection !== -1) {
                cleaned = cleaned.substring(0, nextSection);
            }
            cleaned = cleaned.trim();
            // 3. JSON 파싱 (Playwright MCP는 반환값을 JSON 직렬화)
            try { cleaned = JSON.parse(cleaned); } catch {}
            result.data = cleaned;
        }
        return result;
    }

    /**
     * Playwright 코드 직접 실행
     * evaluate()와 동일하게 ### Result 메타데이터 제거
     */
    async runCode(code: string): Promise<MCPToolResult> {
        const result = await this.callTool('browser_run_code', { code });
        if (result.success && typeof result.data === 'string') {
            let cleaned = result.data.replace(/^###\s*Result\s*\n?/, '');
            const nextSection = cleaned.indexOf('\n###');
            if (nextSection !== -1) {
                cleaned = cleaned.substring(0, nextSection);
            }
            cleaned = cleaned.trim();
            try { cleaned = JSON.parse(cleaned); } catch {}
            result.data = cleaned;
        }
        return result;
    }

    private notifyListeners(state: BrowserState): void {
        this.listeners.forEach((listener) => listener(state));
    }
}

// 싱글톤 인스턴스 export
export const browserManager = BrowserManager.getInstance();
export default BrowserManager;
