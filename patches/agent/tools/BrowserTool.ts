'use client';

/**
 * Browser Tool
 *
 * 기존 browserManager를 래핑하여 에이전트 도구로 노출.
 * Playwright MCP를 통한 브라우저 제어.
 */

import type { ToolResult } from './ToolRegistry';
import { generateToolCallId } from './ToolRegistry';
import { validateBrowserUrl } from './SecurityPolicy';

// browserManager는 lazy import (Tauri 환경에서만 동작)
let _browserManager: any = null;

async function getBrowserManager() {
    if (!_browserManager) {
        const mod = await import('@/lib/mcp');
        _browserManager = mod.browserManager;
    }
    return _browserManager;
}

export async function browserStart(headless?: boolean): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    try {
        const bm = await getBrowserManager();
        const result = await bm.startForScenario({
            scenarioId: `agent_${Date.now()}`,
            executionId: `agent_exec_${Date.now()}`,
            scenarioName: 'Agent Browser Session',
        }, {
            headless: headless ?? false,
        });

        return {
            id, tool: 'browser_start',
            success: result.success,
            output: result.success
                ? 'Browser started successfully'
                : `Failed to start browser: ${result.error || 'Unknown error'}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'browser_start', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function browserNavigate(url: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    const validation = validateBrowserUrl(url);
    if (!validation.allowed) {
        return { id, tool: 'browser_navigate', success: false, output: validation.reason!, duration: Date.now() - start };
    }

    try {
        const bm = await getBrowserManager();

        // 브라우저가 실행 중이 아니면 자동 시작
        if (!bm.isRunning()) {
            const startResult = await browserStart(false);
            if (!startResult.success) {
                return { id, tool: 'browser_navigate', success: false, output: 'Failed to auto-start browser', duration: Date.now() - start };
            }
        }

        const result = await bm.navigate(url);
        return {
            id, tool: 'browser_navigate',
            success: result.success,
            output: result.success ? `Navigated to ${url}` : `Failed to navigate: ${result.error || 'Unknown error'}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'browser_navigate', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function browserClick(selector: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    try {
        const bm = await getBrowserManager();
        const result = await bm.click(selector);
        return {
            id, tool: 'browser_click',
            success: result.success,
            output: result.success ? `Clicked: ${selector}` : `Failed to click: ${result.error || 'Element not found'}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'browser_click', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function browserFill(selector: string, value: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    try {
        const bm = await getBrowserManager();
        const result = await bm.fill(selector, value);
        return {
            id, tool: 'browser_fill',
            success: result.success,
            output: result.success ? `Filled "${selector}" with "${value}"` : `Failed to fill: ${result.error || 'Element not found'}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'browser_fill', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function browserType(selector: string, value: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    try {
        const bm = await getBrowserManager();
        const result = await bm.type(selector, value);
        return {
            id, tool: 'browser_type',
            success: result.success,
            output: result.success ? `Typed "${value}" into "${selector}"` : `Failed to type: ${result.error || 'Element not found'}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'browser_type', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function browserScreenshot(): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    try {
        const bm = await getBrowserManager();
        const result = await bm.takeScreenshot();

        if (result.success && result.data) {
            return {
                id, tool: 'browser_screenshot',
                success: true,
                output: 'Screenshot captured',
                data: { type: 'image', base64: result.data },
                duration: Date.now() - start,
            };
        }

        return {
            id, tool: 'browser_screenshot', success: false,
            output: `Failed to take screenshot: ${result.error || 'No data'}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'browser_screenshot', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function browserEvaluate(expression: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    try {
        const bm = await getBrowserManager();
        const result = await bm.evaluate(expression);
        return {
            id, tool: 'browser_evaluate',
            success: result.success,
            output: result.success
                ? (typeof result.data === 'string' ? result.data : JSON.stringify(result.data))
                : `Failed: ${result.error || 'Unknown error'}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'browser_evaluate', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function browserPressKey(key: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    try {
        const bm = await getBrowserManager();
        const result = await bm.pressKey(key);
        return {
            id, tool: 'browser_press_key',
            success: result.success,
            output: result.success ? `Pressed key: ${key}` : `Failed to press key: ${result.error}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'browser_press_key', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function browserClose(): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    try {
        const bm = await getBrowserManager();
        const result = await bm.closeBrowser();
        _browserManager = null; // reset
        return {
            id, tool: 'browser_close',
            success: result.success,
            output: result.success ? 'Browser closed' : `Failed to close: ${result.error}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'browser_close', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}
