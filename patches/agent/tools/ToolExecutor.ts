'use client';

/**
 * Tool Executor
 *
 * 도구 호출을 적절한 핸들러로 라우팅하는 통합 실행기.
 */

import type { ToolCall, ToolResult } from './ToolRegistry';
import { generateToolCallId } from './ToolRegistry';
import { execCommand } from './ExecTool';
import { fsRead, fsWrite, fsList, fsExists, fsMkdir, fsRemove } from './FsTool';
import {
    browserStart,
    browserNavigate,
    browserClick,
    browserFill,
    browserType,
    browserScreenshot,
    browserEvaluate,
    browserPressKey,
    browserClose,
} from './BrowserTool';

/**
 * 도구 호출 실행
 */
export async function executeTool(call: ToolCall): Promise<ToolResult> {
    const start = Date.now();

    try {
        switch (call.tool) {
            // Exec
            case 'exec':
                return await execCommand(call.args.command, call.args.cwd, call.args.timeout);

            // FS
            case 'fs_read':
                return await fsRead(call.args.path);
            case 'fs_write':
                return await fsWrite(call.args.path, call.args.content);
            case 'fs_list':
                return await fsList(call.args.path);
            case 'fs_exists':
                return await fsExists(call.args.path);
            case 'fs_mkdir':
                return await fsMkdir(call.args.path);
            case 'fs_remove':
                return await fsRemove(call.args.path);

            // Browser
            case 'browser_start':
                return await browserStart(call.args.headless);
            case 'browser_navigate':
                return await browserNavigate(call.args.url);
            case 'browser_click':
                return await browserClick(call.args.selector);
            case 'browser_fill':
                return await browserFill(call.args.selector, call.args.value);
            case 'browser_type':
                return await browserType(call.args.selector, call.args.value);
            case 'browser_screenshot':
                return await browserScreenshot();
            case 'browser_evaluate':
                return await browserEvaluate(call.args.expression);
            case 'browser_press_key':
                return await browserPressKey(call.args.key);
            case 'browser_close':
                return await browserClose();

            default:
                return {
                    id: call.id || generateToolCallId(),
                    tool: call.tool,
                    success: false,
                    output: `Unknown tool: "${call.tool}". Available tools: exec, fs_read, fs_write, fs_list, fs_exists, fs_mkdir, fs_remove, browser_start, browser_navigate, browser_click, browser_fill, browser_type, browser_screenshot, browser_evaluate, browser_press_key, browser_close`,
                    duration: Date.now() - start,
                };
        }
    } catch (error) {
        return {
            id: call.id || generateToolCallId(),
            tool: call.tool,
            success: false,
            output: `Unexpected error executing ${call.tool}: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}
