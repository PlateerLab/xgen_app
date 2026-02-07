'use client';

/**
 * Tool Registry
 *
 * 에이전트가 사용할 수 있는 도구 정의 및 JSON Schema.
 * LLM system prompt에 포함되어 function calling을 유도.
 */

// ─── Types ───

export interface ToolDefinition {
    name: string;
    description: string;
    parameters: Record<string, ToolParameter>;
    required?: string[];
    category: 'exec' | 'fs' | 'browser';
}

export interface ToolParameter {
    type: 'string' | 'number' | 'boolean' | 'object' | 'array';
    description: string;
    enum?: string[];
    default?: any;
}

export interface ToolCall {
    id: string;
    tool: string;
    args: Record<string, any>;
}

export interface ToolResult {
    id: string;
    tool: string;
    success: boolean;
    output: string;
    data?: any; // structured data (screenshot base64, etc.)
    duration?: number; // ms
}

// ─── Tool Definitions ───

export const TOOL_DEFINITIONS: ToolDefinition[] = [
    // === Exec Tools ===
    {
        name: 'exec',
        description: 'Execute a shell command and return stdout/stderr. Use for running scripts, installing packages, checking system info, etc.',
        parameters: {
            command: { type: 'string', description: 'Shell command to execute' },
            cwd: { type: 'string', description: 'Working directory (optional)' },
            timeout: { type: 'number', description: 'Timeout in seconds (default: 30)', default: 30 },
        },
        required: ['command'],
        category: 'exec',
    },

    // === FS Tools ===
    {
        name: 'fs_read',
        description: 'Read the text content of a file. Returns the full file content as string.',
        parameters: {
            path: { type: 'string', description: 'Absolute file path to read' },
        },
        required: ['path'],
        category: 'fs',
    },
    {
        name: 'fs_write',
        description: 'Write text content to a file. Creates the file if it does not exist, overwrites if it does.',
        parameters: {
            path: { type: 'string', description: 'Absolute file path to write' },
            content: { type: 'string', description: 'Text content to write' },
        },
        required: ['path', 'content'],
        category: 'fs',
    },
    {
        name: 'fs_list',
        description: 'List files and directories in a given path. Returns name, type (file/directory), and size.',
        parameters: {
            path: { type: 'string', description: 'Absolute directory path to list' },
        },
        required: ['path'],
        category: 'fs',
    },
    {
        name: 'fs_exists',
        description: 'Check if a file or directory exists at the given path.',
        parameters: {
            path: { type: 'string', description: 'Absolute path to check' },
        },
        required: ['path'],
        category: 'fs',
    },
    {
        name: 'fs_mkdir',
        description: 'Create a directory (and parent directories if needed).',
        parameters: {
            path: { type: 'string', description: 'Absolute directory path to create' },
        },
        required: ['path'],
        category: 'fs',
    },
    {
        name: 'fs_remove',
        description: 'Delete a file or directory.',
        parameters: {
            path: { type: 'string', description: 'Absolute path to delete' },
        },
        required: ['path'],
        category: 'fs',
    },

    // === Browser Tools ===
    {
        name: 'browser_start',
        description: 'Start a Playwright browser instance. Must be called before other browser actions.',
        parameters: {
            headless: { type: 'boolean', description: 'Run in headless mode (default: false)', default: false },
        },
        required: [],
        category: 'browser',
    },
    {
        name: 'browser_navigate',
        description: 'Navigate the browser to a URL.',
        parameters: {
            url: { type: 'string', description: 'URL to navigate to' },
        },
        required: ['url'],
        category: 'browser',
    },
    {
        name: 'browser_click',
        description: 'Click an element on the page by CSS selector.',
        parameters: {
            selector: { type: 'string', description: 'CSS selector of the element to click' },
        },
        required: ['selector'],
        category: 'browser',
    },
    {
        name: 'browser_fill',
        description: 'Fill an input field with text.',
        parameters: {
            selector: { type: 'string', description: 'CSS selector of the input element' },
            value: { type: 'string', description: 'Text value to fill' },
        },
        required: ['selector', 'value'],
        category: 'browser',
    },
    {
        name: 'browser_type',
        description: 'Type text into an element character by character (simulates real typing).',
        parameters: {
            selector: { type: 'string', description: 'CSS selector of the input element' },
            value: { type: 'string', description: 'Text to type' },
        },
        required: ['selector', 'value'],
        category: 'browser',
    },
    {
        name: 'browser_screenshot',
        description: 'Take a screenshot of the current page. Returns base64 image data.',
        parameters: {},
        required: [],
        category: 'browser',
    },
    {
        name: 'browser_evaluate',
        description: 'Execute JavaScript code in the browser page context.',
        parameters: {
            expression: { type: 'string', description: 'JavaScript expression to evaluate' },
        },
        required: ['expression'],
        category: 'browser',
    },
    {
        name: 'browser_press_key',
        description: 'Press a keyboard key (e.g., Enter, Tab, Escape).',
        parameters: {
            key: { type: 'string', description: 'Key name (e.g., "Enter", "Tab", "Escape", "ArrowDown")' },
        },
        required: ['key'],
        category: 'browser',
    },
    {
        name: 'browser_close',
        description: 'Close the browser instance.',
        parameters: {},
        required: [],
        category: 'browser',
    },
];

// ─── Helpers ───

export function getToolDefinitions(): ToolDefinition[] {
    return TOOL_DEFINITIONS;
}

export function getToolByName(name: string): ToolDefinition | undefined {
    return TOOL_DEFINITIONS.find((t) => t.name === name);
}

export function getToolsByCategory(category: string): ToolDefinition[] {
    return TOOL_DEFINITIONS.filter((t) => t.category === category);
}

/**
 * LLM system prompt에 포함할 도구 설명 텍스트 생성
 */
export function buildToolDescriptions(): string {
    const lines: string[] = [];

    for (const tool of TOOL_DEFINITIONS) {
        lines.push(`### ${tool.name}`);
        lines.push(tool.description);

        const params = Object.entries(tool.parameters);
        if (params.length > 0) {
            lines.push('Parameters:');
            for (const [name, param] of params) {
                const required = tool.required?.includes(name) ? '(required)' : '(optional)';
                lines.push(`  - ${name}: ${param.type} ${required} — ${param.description}`);
            }
        } else {
            lines.push('Parameters: none');
        }

        lines.push('');
    }

    return lines.join('\n');
}

/**
 * 도구 호출 ID 생성
 */
export function generateToolCallId(): string {
    return `tc_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
}
