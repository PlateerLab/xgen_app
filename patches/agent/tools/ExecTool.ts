'use client';

/**
 * Exec Tool
 *
 * Tauri shell 플러그인을 통한 셸 명령 실행.
 * PTY 미지원 — stdout/stderr 캡처 후 반환.
 */

import type { ToolResult } from './ToolRegistry';
import { generateToolCallId } from './ToolRegistry';
import { validateExecCommand } from './SecurityPolicy';

const DEFAULT_TIMEOUT = 30_000; // 30s

export async function execCommand(
    command: string,
    cwd?: string,
    timeout?: number,
): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    // 보안 검증
    const validation = validateExecCommand(command);
    if (!validation.allowed) {
        return {
            id,
            tool: 'exec',
            success: false,
            output: validation.reason || 'Command blocked by security policy',
            duration: Date.now() - start,
        };
    }

    try {
        const { Command } = await import('@tauri-apps/plugin-shell');

        const cmd = Command.create('sh', ['-c', command], {
            cwd: cwd || undefined,
        });

        // 타임아웃 포함 실행
        const timeoutMs = (timeout || 30) * 1000;

        const output = await Promise.race([
            cmd.execute(),
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error(`Command timed out after ${timeout || 30}s`)), timeoutMs),
            ),
        ]);

        const stdout = output.stdout?.trim() || '';
        const stderr = output.stderr?.trim() || '';
        const exitCode = output.code;

        let outputText = stdout;
        if (stderr) {
            outputText += (outputText ? '\n' : '') + `[stderr] ${stderr}`;
        }
        if (exitCode !== 0) {
            outputText += `\n[exit code: ${exitCode}]`;
        }

        return {
            id,
            tool: 'exec',
            success: exitCode === 0,
            output: outputText || '(no output)',
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id,
            tool: 'exec',
            success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}
