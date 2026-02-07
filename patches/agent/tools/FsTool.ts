'use client';

/**
 * FS Tool
 *
 * Tauri fs 플러그인을 통한 파일 시스템 조작.
 */

import type { ToolResult } from './ToolRegistry';
import { generateToolCallId } from './ToolRegistry';
import { validateFsPath } from './SecurityPolicy';

export async function fsRead(path: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    const validation = validateFsPath(path, 'read');
    if (!validation.allowed) {
        return { id, tool: 'fs_read', success: false, output: validation.reason!, duration: Date.now() - start };
    }

    try {
        const { readTextFile } = await import('@tauri-apps/plugin-fs');
        const content = await readTextFile(path);

        // 큰 파일은 잘라서 반환
        const maxLen = 50_000;
        const truncated = content.length > maxLen;
        const output = truncated
            ? content.substring(0, maxLen) + `\n... [truncated, total ${content.length} chars]`
            : content;

        return { id, tool: 'fs_read', success: true, output, duration: Date.now() - start };
    } catch (error) {
        return {
            id, tool: 'fs_read', success: false,
            output: `Error reading file: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function fsWrite(path: string, content: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    const validation = validateFsPath(path, 'write');
    if (!validation.allowed) {
        return { id, tool: 'fs_write', success: false, output: validation.reason!, duration: Date.now() - start };
    }

    try {
        const { writeTextFile } = await import('@tauri-apps/plugin-fs');
        await writeTextFile(path, content);
        return {
            id, tool: 'fs_write', success: true,
            output: `Written ${content.length} chars to ${path}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'fs_write', success: false,
            output: `Error writing file: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function fsList(path: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    const validation = validateFsPath(path, 'read');
    if (!validation.allowed) {
        return { id, tool: 'fs_list', success: false, output: validation.reason!, duration: Date.now() - start };
    }

    try {
        const { readDir } = await import('@tauri-apps/plugin-fs');
        const entries = await readDir(path);

        const lines = entries.map((entry) => {
            const typeIcon = entry.isDirectory ? 'd' : '-';
            return `${typeIcon} ${entry.name}`;
        });

        const output = lines.length > 0
            ? `${path}/\n${lines.join('\n')}\n(${lines.length} entries)`
            : `${path}/ (empty directory)`;

        return { id, tool: 'fs_list', success: true, output, duration: Date.now() - start };
    } catch (error) {
        return {
            id, tool: 'fs_list', success: false,
            output: `Error listing directory: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function fsExists(path: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    try {
        const { exists } = await import('@tauri-apps/plugin-fs');
        const result = await exists(path);
        return {
            id, tool: 'fs_exists', success: true,
            output: result ? `Exists: ${path}` : `Not found: ${path}`,
            data: { exists: result },
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'fs_exists', success: false,
            output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function fsMkdir(path: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    const validation = validateFsPath(path, 'write');
    if (!validation.allowed) {
        return { id, tool: 'fs_mkdir', success: false, output: validation.reason!, duration: Date.now() - start };
    }

    try {
        const { mkdir } = await import('@tauri-apps/plugin-fs');
        await mkdir(path, { recursive: true });
        return {
            id, tool: 'fs_mkdir', success: true,
            output: `Created directory: ${path}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'fs_mkdir', success: false,
            output: `Error creating directory: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}

export async function fsRemove(path: string): Promise<ToolResult> {
    const id = generateToolCallId();
    const start = Date.now();

    const validation = validateFsPath(path, 'delete');
    if (!validation.allowed) {
        return { id, tool: 'fs_remove', success: false, output: validation.reason!, duration: Date.now() - start };
    }

    try {
        const { remove } = await import('@tauri-apps/plugin-fs');
        await remove(path, { recursive: true });
        return {
            id, tool: 'fs_remove', success: true,
            output: `Removed: ${path}`,
            duration: Date.now() - start,
        };
    } catch (error) {
        return {
            id, tool: 'fs_remove', success: false,
            output: `Error removing: ${error instanceof Error ? error.message : String(error)}`,
            duration: Date.now() - start,
        };
    }
}
