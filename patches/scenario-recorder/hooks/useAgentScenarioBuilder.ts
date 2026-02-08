'use client';

/**
 * AI 에이전트 시나리오 빌더 훅
 *
 * LLM과 대화하면서 Playwright MCP를 통해 브라우저를 제어하고,
 * 실행된 액션을 RecordedAction으로 기록하여 시나리오를 빌드합니다.
 *
 * LLM 호출:
 * - xgen-workflow의 워크플로우 실행 API 사용 (/api/workflow/execute/based_id/stream)
 * - agent-xgen 노드를 통해 LLM provider 추상화 (openai, anthropic, google, bedrock, vllm)
 * - SSE 스트리밍으로 응답 수신
 * - interaction_id로 멀티턴 대화 지원
 */

import { useState, useCallback, useRef } from 'react';
import { browserManager } from '@/lib/mcp';
import { apiClient } from '@/app/_common/api/helper/apiClient';
import { API_BASE_URL } from '@/app/config';
import type { RecordedAction } from '../types';

// ─── Types ───

export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: string;
    timestamp: Date;
    actions?: Partial<RecordedAction>[]; // 이 메시지에서 실행된 액션들
    isLoading?: boolean;
}

interface BrowserAction {
    tool: string;
    args: Record<string, any>;
}

interface ParsedResponse {
    text: string;
    actions: BrowserAction[];
}

export interface UseAgentScenarioBuilderOptions {
    workflowId?: string;
}

export interface UseAgentScenarioBuilderReturn {
    messages: ChatMessage[];
    actions: Partial<RecordedAction>[];
    isProcessing: boolean;
    isBrowserOpen: boolean;
    currentUrl: string | null;
    sendMessage: (message: string) => Promise<void>;
    startBrowser: (url: string) => Promise<void>;
    closeBrowser: () => Promise<void>;
    clearChat: () => void;
}

// ─── Constants ───

const ACTION_REGEX = /<action>([\s\S]*?)<\/action>/g;
const MAX_ROUNDS = 8;

/**
 * 배포된 워크플로우 ID
 * xgen-workflow에서 agent-xgen 노드가 포함된 워크플로우를 만들고 배포한 뒤,
 * 해당 워크플로우 ID를 여기에 설정합니다.
 *
 * 워크플로우 agent-xgen 노드에 아래 SYSTEM_PROMPT를 시스템 프롬프트로 설정 필요.
 */
const WORKFLOW_ID = process.env.NEXT_PUBLIC_AGENT_WORKFLOW_ID || '';

const SYSTEM_PROMPT = `당신은 XGEN 시나리오 빌더 에이전트입니다.
사용자의 지시에 따라 브라우저를 제어하고, 실행한 액션을 시나리오로 기록합니다.

## 사용 가능한 브라우저 도구

각 도구를 사용하려면 <action> 태그로 감싸세요:

<action>{"tool": "snapshot"}</action>
→ 현재 페이지의 접근성 트리를 가져옵니다. 페이지 구조를 파악할 때 먼저 사용하세요.

<action>{"tool": "navigate", "url": "https://example.com"}</action>
→ URL로 이동합니다.

<action>{"tool": "click", "selector": "#submit-btn"}</action>
→ CSS 셀렉터로 요소를 클릭합니다.

<action>{"tool": "fill", "selector": "#username", "value": "testuser"}</action>
→ 입력 필드에 값을 채웁니다.

<action>{"tool": "type", "selector": "#search", "value": "검색어"}</action>
→ 키보드로 한 글자씩 입력합니다.

<action>{"tool": "press_key", "key": "Enter"}</action>
→ 키보드 키를 누릅니다.

<action>{"tool": "select", "selector": "#dropdown", "value": "option1"}</action>
→ 드롭다운에서 옵션을 선택합니다.

<action>{"tool": "hover", "selector": ".menu-item"}</action>
→ 요소 위에 마우스를 올립니다.

<action>{"tool": "screenshot"}</action>
→ 현재 화면을 캡처합니다.

<action>{"tool": "wait", "ms": 2000}</action>
→ 밀리초 동안 대기합니다.

## 규칙

1. 먼저 snapshot으로 페이지 구조를 파악한 뒤 액션을 실행하세요.
2. 페이지 이동 후에는 반드시 snapshot을 다시 호출하세요.
3. 하나의 응답에 여러 액션을 포함할 수 있습니다.
4. 사용자에게 실행한 내용과 결과를 간단히 설명하세요.
5. 셀렉터는 #id > [name=...] > .class > CSS path 순서로 안정적인 것을 선택하세요.
6. 비밀번호 등 민감 정보는 사용자에게 확인 후 처리하세요.
7. 한국어로 대화하세요.`;

// ─── Hook ───

export function useAgentScenarioBuilder(options?: UseAgentScenarioBuilderOptions): UseAgentScenarioBuilderReturn {
    const resolvedWorkflowId = options?.workflowId || WORKFLOW_ID;
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [actions, setActions] = useState<Partial<RecordedAction>[]>([]);
    const [isProcessing, setIsProcessing] = useState(false);
    const [isBrowserOpen, setIsBrowserOpen] = useState(false);
    const [currentUrl, setCurrentUrl] = useState<string | null>(null);

    const conversationRef = useRef<ChatMessage[]>([]);
    const abortRef = useRef<AbortController | null>(null);
    const interactionIdRef = useRef<string>(
        `agent_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
    );

    // ─── LLM 호출 (워크플로우 실행 API + SSE 스트리밍) ───

    const callLLM = useCallback(async (conversation: ChatMessage[]): Promise<string> => {
        // 대화를 input_data로 변환
        const parts: string[] = [];

        // 첫 호출 시 시스템 프롬프트 포함 (워크플로우에 미설정 시 폴백)
        const nonSystemMsgs = conversation.filter(m => m.role !== 'system');
        if (nonSystemMsgs.length <= 1) {
            parts.push(`[시스템 지시]\n${SYSTEM_PROMPT}`);
        }

        for (const msg of conversation) {
            if (msg.role === 'system') continue;
            if (msg.role === 'user') parts.push(`사용자: ${msg.content}`);
            else if (msg.role === 'assistant') parts.push(`어시스턴트: ${msg.content}`);
            else if (msg.role === 'tool') parts.push(`도구 결과:\n${msg.content}`);
        }
        const input_data = parts.join('\n\n');

        try {
            const response = await apiClient(
                `${API_BASE_URL}/api/workflow/execute/based_id/stream`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        workflow_id: resolvedWorkflowId,
                        workflow_name: 'AI Scenario Builder',
                        input_data,
                        interaction_id: interactionIdRef.current,
                    }),
                }
            );

            if (!response.ok) {
                const errText = await response.text().catch(() => '');
                throw new Error(`Workflow API error ${response.status}: ${errText}`);
            }

            // SSE 스트림 파싱
            const reader = response.body?.getReader();
            if (!reader) throw new Error('No response body stream');

            const decoder = new TextDecoder();
            let accumulated = '';
            let buffer = '';

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || ''; // 미완성 라인 보존

                for (const line of lines) {
                    // SSE 형식: "data: {...}" 또는 "event: ...\ndata: {...}"
                    if (!line.startsWith('data: ')) continue;
                    const jsonStr = line.slice(6).trim();
                    if (!jsonStr) continue;

                    try {
                        const event = JSON.parse(jsonStr);
                        if (event.type === 'data' && event.content) {
                            accumulated += event.content;
                        } else if (event.type === 'end') {
                            return accumulated;
                        } else if (event.type === 'error') {
                            throw new Error(
                                event.detail || event.message || 'Workflow execution error'
                            );
                        }
                        // log, node_status, tool 이벤트는 무시
                    } catch (e) {
                        if (e instanceof SyntaxError) continue; // 비-JSON 라인 무시
                        throw e;
                    }
                }
            }

            // 스트림 종료 시 end 이벤트 없이 끝난 경우
            return accumulated;
        } catch (error) {
            throw new Error(
                `LLM 호출 실패: ${error instanceof Error ? error.message : String(error)}`
            );
        }
    }, [resolvedWorkflowId]);

    // ─── 브라우저 액션 실행 ───

    const executeBrowserAction = useCallback(async (action: BrowserAction): Promise<{
        success: boolean;
        output: string;
        recordedAction?: Partial<RecordedAction>;
    }> => {
        const timestamp = new Date().toISOString();
        let result: any;
        let recordedAction: Partial<RecordedAction> | undefined;

        try {
            switch (action.tool) {
                case 'snapshot': {
                    result = await browserManager.snapshot();
                    return {
                        success: result.success,
                        output: result.success
                            ? (typeof result.data === 'string' ? result.data.substring(0, 3000) : 'Snapshot captured')
                            : `Failed: ${result.error}`,
                    };
                }

                case 'navigate': {
                    result = await browserManager.navigate(action.args.url);
                    if (result.success) {
                        setCurrentUrl(action.args.url);
                        await browserManager.waitForLoadState('load', 10000);
                    }
                    recordedAction = {
                        type: 'navigate',
                        url: action.args.url,
                        value: action.args.url,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Navigated to ${action.args.url}` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'click': {
                    await browserManager.waitForSelector(action.args.selector, 5000);
                    result = await browserManager.click(action.args.selector);
                    // 클릭 후 네비게이션 발생 가능 → load 완료 대기
                    await browserManager.waitForLoadState('load', 5000);
                    recordedAction = {
                        type: 'click',
                        selector: action.args.selector,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Clicked: ${action.args.selector}` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'fill': {
                    await browserManager.waitForSelector(action.args.selector, 5000);
                    result = await browserManager.fill(action.args.selector, action.args.value);
                    recordedAction = {
                        type: 'type',
                        selector: action.args.selector,
                        value: action.args.value,
                        value_type: 'literal',
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Filled "${action.args.selector}"` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'type': {
                    await browserManager.waitForSelector(action.args.selector, 5000);
                    result = await browserManager.type(action.args.selector, action.args.value);
                    recordedAction = {
                        type: 'type',
                        selector: action.args.selector,
                        value: action.args.value,
                        value_type: 'literal',
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Typed into "${action.args.selector}"` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'press_key': {
                    result = await browserManager.pressKey(action.args.key);
                    recordedAction = {
                        type: 'press_key',
                        value: action.args.key,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Pressed: ${action.args.key}` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'select': {
                    await browserManager.waitForSelector(action.args.selector, 5000);
                    result = await browserManager.selectOption(action.args.selector, action.args.value);
                    recordedAction = {
                        type: 'select',
                        selector: action.args.selector,
                        value: action.args.value,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Selected "${action.args.value}"` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'hover': {
                    await browserManager.waitForSelector(action.args.selector, 5000);
                    result = await browserManager.hover(action.args.selector);
                    recordedAction = {
                        type: 'hover',
                        selector: action.args.selector,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Hovered: ${action.args.selector}` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'screenshot': {
                    result = await browserManager.takeScreenshot();
                    return {
                        success: result.success,
                        output: result.success ? 'Screenshot captured' : `Failed: ${result.error}`,
                    };
                }

                case 'wait': {
                    const ms = action.args.ms || 1000;
                    await browserManager.wait(ms);
                    recordedAction = {
                        type: 'wait',
                        value: String(ms),
                        timestamp,
                    };
                    return { success: true, output: `Waited ${ms}ms`, recordedAction };
                }

                default:
                    return { success: false, output: `Unknown tool: ${action.tool}` };
            }
        } catch (error) {
            return {
                success: false,
                output: `Error: ${error instanceof Error ? error.message : String(error)}`,
            };
        }
    }, []);

    // ─── LLM 응답 파싱 ───

    const parseResponse = useCallback((response: string): ParsedResponse => {
        const browserActions: BrowserAction[] = [];
        let text = response;

        let match;
        while ((match = ACTION_REGEX.exec(response)) !== null) {
            try {
                const parsed = JSON.parse(match[1].trim());
                if (parsed.tool) {
                    browserActions.push({
                        tool: parsed.tool,
                        args: { ...parsed },
                    });
                    // tool 키 제거
                    delete browserActions[browserActions.length - 1].args.tool;
                }
            } catch {
                console.warn('[AgentBuilder] Failed to parse action:', match[1]);
            }
        }

        text = response.replace(ACTION_REGEX, '').trim();
        ACTION_REGEX.lastIndex = 0;

        return { text, actions: browserActions };
    }, []);

    // ─── 메시지 전송 (에이전트 루프) ───

    const sendMessage = useCallback(async (userMessage: string) => {
        if (isProcessing) return;

        setIsProcessing(true);
        abortRef.current = new AbortController();

        // 사용자 메시지 추가
        const userMsg: ChatMessage = {
            id: `msg_${Date.now()}`,
            role: 'user',
            content: userMessage,
            timestamp: new Date(),
        };
        const updatedConversation = [...conversationRef.current, userMsg];
        conversationRef.current = updatedConversation;
        setMessages([...updatedConversation]);

        // 로딩 메시지
        const loadingMsg: ChatMessage = {
            id: `msg_${Date.now()}_loading`,
            role: 'assistant',
            content: '',
            timestamp: new Date(),
            isLoading: true,
        };
        setMessages([...updatedConversation, loadingMsg]);

        try {
            for (let round = 0; round < MAX_ROUNDS; round++) {
                // 1. LLM 호출
                const llmResponse = await callLLM(conversationRef.current);

                // 2. 응답 파싱
                const { text, actions: browserActions } = parseResponse(llmResponse);

                if (browserActions.length === 0) {
                    // 최종 답변 — 도구 호출 없음
                    const assistantMsg: ChatMessage = {
                        id: `msg_${Date.now()}_${round}`,
                        role: 'assistant',
                        content: text,
                        timestamp: new Date(),
                    };
                    conversationRef.current = [...conversationRef.current, assistantMsg];
                    setMessages([...conversationRef.current]);
                    break;
                }

                // 3. 브라우저 액션 실행
                const toolOutputs: string[] = [];
                const roundActions: Partial<RecordedAction>[] = [];

                for (const action of browserActions) {
                    const result = await executeBrowserAction(action);
                    toolOutputs.push(`[${action.tool}] ${result.output}`);

                    if (result.recordedAction) {
                        const recorded: Partial<RecordedAction> = {
                            ...result.recordedAction,
                            action_id: `action_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                            selector_alternatives: [],
                            wait_after: 0,
                            only_if_confirmed: false,
                            in_loop: false,
                        };
                        roundActions.push(recorded);
                        setActions(prev => [...prev, recorded]);
                    }
                }

                // 어시스턴트 메시지 (텍스트 + 실행된 액션)
                const assistantMsg: ChatMessage = {
                    id: `msg_${Date.now()}_${round}`,
                    role: 'assistant',
                    content: text || '(액션 실행 중...)',
                    timestamp: new Date(),
                    actions: roundActions,
                };
                conversationRef.current = [...conversationRef.current, assistantMsg];

                // 4. 도구 결과를 대화에 추가
                const toolMsg: ChatMessage = {
                    id: `msg_${Date.now()}_tool_${round}`,
                    role: 'tool',
                    content: toolOutputs.join('\n'),
                    timestamp: new Date(),
                };
                conversationRef.current = [...conversationRef.current, toolMsg];
                setMessages([...conversationRef.current]);
            }
        } catch (error) {
            const errorMsg: ChatMessage = {
                id: `msg_${Date.now()}_err`,
                role: 'system',
                content: `오류: ${error instanceof Error ? error.message : String(error)}`,
                timestamp: new Date(),
            };
            conversationRef.current = [...conversationRef.current, errorMsg];
            setMessages([...conversationRef.current]);
        } finally {
            setIsProcessing(false);
            // 로딩 메시지 제거
            setMessages(prev => prev.filter(m => !m.isLoading));
        }
    }, [isProcessing, callLLM, parseResponse, executeBrowserAction]);

    // ─── 브라우저 시작 ───

    const startBrowser = useCallback(async (url: string) => {
        // 새 브라우저 세션 → 새 interaction_id
        interactionIdRef.current = `agent_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

        try {
            const result = await browserManager.startForScenario({
                scenarioId: `agent_${Date.now()}`,
                executionId: `agent_exec_${Date.now()}`,
                scenarioName: 'AI Scenario Builder',
            });

            if (result.success) {
                setIsBrowserOpen(true);
                await browserManager.navigate(url);
                setCurrentUrl(url);
                await browserManager.waitForLoadState('load', 10000);

                // 시작 navigate 액션 기록
                const navAction: Partial<RecordedAction> = {
                    action_id: `action_${Date.now()}_nav`,
                    type: 'navigate',
                    url,
                    value: url,
                    value_type: 'literal',
                    timestamp: new Date().toISOString(),
                    selector: '',
                    selector_alternatives: [],
                    wait_after: 0,
                    only_if_confirmed: false,
                    in_loop: false,
                };
                setActions(prev => [...prev, navAction]);

                // 시스템 메시지
                const sysMsg: ChatMessage = {
                    id: `msg_${Date.now()}_sys`,
                    role: 'system',
                    content: `브라우저가 열렸습니다: ${url}\n원하는 작업을 설명해주세요.`,
                    timestamp: new Date(),
                };
                conversationRef.current = [sysMsg];
                setMessages([sysMsg]);
            }
        } catch (error) {
            console.error('[AgentBuilder] Failed to start browser:', error);
        }
    }, []);

    // ─── 브라우저 닫기 ───

    const closeBrowser = useCallback(async () => {
        try {
            await browserManager.closeBrowser();
        } catch (e) {
            console.warn('[AgentBuilder] Close error:', e);
        }
        setIsBrowserOpen(false);
        setCurrentUrl(null);
    }, []);

    // ─── 초기화 ───

    const clearChat = useCallback(() => {
        conversationRef.current = [];
        setMessages([]);
        setActions([]);
        // 새 세션을 위해 interaction_id 재생성
        interactionIdRef.current = `agent_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    }, []);

    return {
        messages,
        actions,
        isProcessing,
        isBrowserOpen,
        currentUrl,
        sendMessage,
        startBrowser,
        closeBrowser,
        clearChat,
    };
}
