'use client';

/**
 * Agent Service
 *
 * LLM ↔ Tool 에이전트 루프.
 * 사용자 메시지를 받아 LLM에 전달하고,
 * LLM이 도구 호출을 요청하면 실행 후 결과를 다시 전달.
 * 최종 답변이 나올 때까지 반복.
 */

import type { ToolCall, ToolResult } from './tools/ToolRegistry';
import { buildToolDescriptions, generateToolCallId } from './tools/ToolRegistry';
import { executeTool } from './tools/ToolExecutor';
import { isTauri } from '@/app/_common/api/core/platform';

// ─── Types ───

export interface AgentMessage {
    id: string;
    role: 'user' | 'assistant' | 'tool' | 'system';
    content: string;
    timestamp: Date;
    toolCalls?: ToolCall[];
    toolResults?: ToolResult[];
}

export interface AgentOptions {
    /** 로컬 LLM 사용 여부 (false면 원격 API) */
    useLocalLLM?: boolean;
    /** 최대 도구 호출 라운드 */
    maxToolRounds?: number;
    /** 모델 온도 */
    temperature?: number;
    /** 최대 토큰 */
    maxTokens?: number;
    /** 메시지 콜백 */
    onMessage?: (msg: AgentMessage) => void;
    /** 도구 호출 시작 콜백 */
    onToolCallStart?: (call: ToolCall) => void;
    /** 도구 호출 완료 콜백 */
    onToolCallEnd?: (call: ToolCall, result: ToolResult) => void;
    /** 에러 콜백 */
    onError?: (error: string) => void;
}

// ─── Constants ───

const TOOL_CALL_REGEX = /<tool_call>([\s\S]*?)<\/tool_call>/g;
const MAX_TOOL_ROUNDS = 10;

// ─── Agent Service ───

export class AgentService {
    private conversation: AgentMessage[] = [];
    private options: AgentOptions;
    private isProcessing = false;
    private abortController: AbortController | null = null;

    constructor(options: AgentOptions = {}) {
        this.options = {
            maxToolRounds: MAX_TOOL_ROUNDS,
            temperature: 0.3,
            maxTokens: 4096,
            ...options,
        };
    }

    /**
     * 사용자 메시지 전송 및 에이전트 응답 처리
     */
    async chat(userMessage: string): Promise<AgentMessage[]> {
        if (this.isProcessing) {
            throw new Error('Agent is already processing a request');
        }

        this.isProcessing = true;
        this.abortController = new AbortController();
        const newMessages: AgentMessage[] = [];

        try {
            // 사용자 메시지 추가
            const userMsg: AgentMessage = {
                id: `msg_${Date.now()}`,
                role: 'user',
                content: userMessage,
                timestamp: new Date(),
            };
            this.conversation.push(userMsg);
            newMessages.push(userMsg);
            this.options.onMessage?.(userMsg);

            // 에이전트 루프
            for (let round = 0; round < (this.options.maxToolRounds || MAX_TOOL_ROUNDS); round++) {
                if (this.abortController.signal.aborted) break;

                // 1. LLM 호출
                const llmResponse = await this.callLLM();

                // 2. 도구 호출 파싱
                const { text, toolCalls } = this.parseResponse(llmResponse);

                if (toolCalls.length === 0) {
                    // 최종 답변 — 도구 호출 없음
                    const assistantMsg: AgentMessage = {
                        id: `msg_${Date.now()}`,
                        role: 'assistant',
                        content: text,
                        timestamp: new Date(),
                    };
                    this.conversation.push(assistantMsg);
                    newMessages.push(assistantMsg);
                    this.options.onMessage?.(assistantMsg);
                    break;
                }

                // 도구 호출 포함 응답
                const assistantMsg: AgentMessage = {
                    id: `msg_${Date.now()}`,
                    role: 'assistant',
                    content: text,
                    timestamp: new Date(),
                    toolCalls,
                };
                this.conversation.push(assistantMsg);
                newMessages.push(assistantMsg);
                this.options.onMessage?.(assistantMsg);

                // 3. 도구 실행
                const results: ToolResult[] = [];
                for (const call of toolCalls) {
                    if (this.abortController.signal.aborted) break;

                    this.options.onToolCallStart?.(call);
                    const result = await executeTool(call);
                    results.push(result);
                    this.options.onToolCallEnd?.(call, result);
                }

                // 4. 도구 결과를 대화에 추가
                const toolMsg: AgentMessage = {
                    id: `msg_${Date.now()}_tool`,
                    role: 'tool',
                    content: results.map((r) =>
                        `[${r.tool}] ${r.success ? 'Success' : 'Failed'}: ${r.output}`
                    ).join('\n\n'),
                    timestamp: new Date(),
                    toolResults: results,
                };
                this.conversation.push(toolMsg);
                newMessages.push(toolMsg);
                this.options.onMessage?.(toolMsg);
            }
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            this.options.onError?.(errorMsg);

            const errMessage: AgentMessage = {
                id: `msg_${Date.now()}_err`,
                role: 'system',
                content: `Error: ${errorMsg}`,
                timestamp: new Date(),
            };
            newMessages.push(errMessage);
            this.options.onMessage?.(errMessage);
        } finally {
            this.isProcessing = false;
            this.abortController = null;
        }

        return newMessages;
    }

    /**
     * 진행 중인 요청 중단
     */
    abort(): void {
        this.abortController?.abort();
    }

    /**
     * 대화 내역 초기화
     */
    reset(): void {
        this.conversation = [];
    }

    /**
     * 현재 대화 내역
     */
    getConversation(): AgentMessage[] {
        return [...this.conversation];
    }

    /**
     * 처리 중 여부
     */
    get processing(): boolean {
        return this.isProcessing;
    }

    // ─── Private ───

    private async callLLM(): Promise<string> {
        const prompt = this.buildPrompt();
        const systemPrompt = this.buildSystemPrompt();

        if (isTauri() && this.options.useLocalLLM !== false) {
            return this.callLocalLLM(prompt, systemPrompt);
        } else {
            return this.callRemoteLLM(prompt, systemPrompt);
        }
    }

    private async callLocalLLM(prompt: string, systemPrompt: string): Promise<string> {
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            const result = await invoke<string>('generate_sync', {
                prompt,
                systemPrompt,
                maxTokens: this.options.maxTokens,
                temperature: this.options.temperature,
            });
            return result;
        } catch (error) {
            throw new Error(`Local LLM error: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private async callRemoteLLM(prompt: string, systemPrompt: string): Promise<string> {
        // Connected 모드: xgen-gateway 또는 외부 LLM API 호출
        // 현재는 로컬 LLM과 동일한 invoke 사용, 추후 HTTP API로 전환
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            const result = await invoke<string>('generate_sync', {
                prompt,
                systemPrompt,
                maxTokens: this.options.maxTokens,
                temperature: this.options.temperature,
            });
            return result;
        } catch (error) {
            throw new Error(`Remote LLM error: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private buildSystemPrompt(): string {
        return `You are XGEN Agent, a powerful AI assistant running inside a Tauri desktop application.
You have access to the user's local machine through tools.

## Available Tools

${buildToolDescriptions()}

## How to Use Tools

When you need to use a tool, include a tool call in your response:
<tool_call>{"tool": "tool_name", "args": {"param1": "value1"}}</tool_call>

You can include multiple tool calls in a single response.
After tool results are returned, continue your analysis and use more tools if needed.
When you have enough information, provide your final answer without any tool calls.

## Guidelines

- Always explain what you're going to do before calling a tool
- Check if files/paths exist before reading or writing
- For browser automation, start the browser first, then navigate, then interact
- Show relevant parts of tool outputs in your explanation
- Be concise but thorough
- If a tool fails, try an alternative approach
- For shell commands, prefer safe, non-destructive operations`;
    }

    private buildPrompt(): string {
        const parts: string[] = [];

        for (const msg of this.conversation) {
            switch (msg.role) {
                case 'user':
                    parts.push(`User: ${msg.content}`);
                    break;
                case 'assistant':
                    parts.push(`Assistant: ${msg.content}`);
                    break;
                case 'tool':
                    parts.push(`Tool Results:\n${msg.content}`);
                    break;
                case 'system':
                    parts.push(`System: ${msg.content}`);
                    break;
            }
        }

        parts.push('Assistant:');
        return parts.join('\n\n');
    }

    private parseResponse(response: string): { text: string; toolCalls: ToolCall[] } {
        const toolCalls: ToolCall[] = [];
        let text = response;

        // <tool_call>...</tool_call> 파싱
        let match;
        while ((match = TOOL_CALL_REGEX.exec(response)) !== null) {
            try {
                const parsed = JSON.parse(match[1].trim());
                if (parsed.tool) {
                    toolCalls.push({
                        id: generateToolCallId(),
                        tool: parsed.tool,
                        args: parsed.args || {},
                    });
                }
            } catch {
                // JSON 파싱 실패 시 무시
                console.warn('[AgentService] Failed to parse tool call:', match[1]);
            }
        }

        // tool_call 태그 제거하여 텍스트만 추출
        text = response.replace(TOOL_CALL_REGEX, '').trim();

        // 정규식 lastIndex 리셋
        TOOL_CALL_REGEX.lastIndex = 0;

        return { text, toolCalls };
    }
}
