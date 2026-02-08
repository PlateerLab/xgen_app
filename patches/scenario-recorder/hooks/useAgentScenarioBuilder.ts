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
const MAX_ROUNDS = 15;

/**
 * 배포된 워크플로우 ID
 * xgen-workflow에서 agent-xgen 노드가 포함된 워크플로우를 만들고 배포한 뒤,
 * 해당 워크플로우 ID를 여기에 설정합니다.
 *
 * 워크플로우 agent-xgen 노드에 아래 SYSTEM_PROMPT를 시스템 프롬프트로 설정 필요.
 */
const WORKFLOW_ID = process.env.NEXT_PUBLIC_AGENT_WORKFLOW_ID || '';

const SYSTEM_PROMPT = `당신은 브라우저 자동화 에이전트입니다. 사용자의 지시를 받으면 반드시 <action> 태그를 사용해서 브라우저를 직접 조작해야 합니다.

절대로 텍스트로만 답변하지 마세요. 사용자가 무언가를 하라고 하면, 반드시 <action> 태그로 실행하세요.

## 핵심 원칙: 현재 페이지에서 바로 작업하기

**브라우저는 이미 사용자가 지정한 URL로 열려 있습니다.**
- 절대로 구글이나 다른 검색 엔진으로 이동하지 마세요.
- 현재 열려있는 페이지에서 바로 snapshot을 찍고 작업을 시작하세요.
- 사용자가 명시적으로 다른 URL로 이동하라고 하지 않는 한, 현재 페이지에서 작업하세요.

## 작업 방식: Snapshot → Ref 선택 → 실행

1. 먼저 snapshot으로 페이지의 접근성 트리를 확인합니다.
2. snapshot 결과에는 각 요소에 ref 번호가 부여됩니다 (예: [ref=e5], [ref=e12]).
3. 원하는 요소의 ref 번호를 사용해서 click, type 등의 액션을 실행합니다.

## 도구 목록 — 반드시 <action> 태그로 호출

### 페이지 탐색
<action>{"tool": "snapshot"}</action> — 페이지 접근성 트리 파악 (항상 먼저!)
<action>{"tool": "screenshot"}</action> — 화면 캡처 (시각적 확인)
<action>{"tool": "navigate", "url": "URL"}</action> — URL 이동

### 요소 조작 (ref 번호 사용)
<action>{"tool": "click", "ref": "e5"}</action> — 클릭
<action>{"tool": "type", "ref": "e5", "text": "값"}</action> — 텍스트 입력
<action>{"tool": "type", "ref": "e5", "text": "값", "submit": true}</action> — 입력 후 Enter
<action>{"tool": "select", "ref": "e5", "values": ["옵션값"]}</action> — 드롭다운 선택
<action>{"tool": "hover", "ref": "e5"}</action> — 마우스 올리기
<action>{"tool": "press_key", "key": "Enter"}</action> — 키 입력

### 팝업/다이얼로그 처리
<action>{"tool": "handle_dialog", "accept": true}</action> — alert/confirm 수락 (확인 클릭)
<action>{"tool": "handle_dialog", "accept": false}</action> — confirm 거절 (취소 클릭)

### 탭 관리
<action>{"tool": "tab_list"}</action> — 열린 탭 목록 확인
<action>{"tool": "tab_select", "index": 0}</action> — 탭 전환 (0부터 시작)

### 기타
<action>{"tool": "wait", "ms": 2000}</action> — 대기

## 필수 규칙

1. 사용자가 작업을 요청하면 반드시 <action> 태그를 포함해서 응답하세요.
2. 첫 작업은 항상 snapshot으로 현재 페이지 구조를 파악하세요.
3. snapshot 결과에서 ref 번호를 확인하고, 그 번호를 click/type/select에 사용하세요.
4. CSS 셀렉터를 직접 만들지 마세요. 반드시 snapshot의 ref 번호를 사용하세요.
5. 한 응답에 여러 <action>을 포함할 수 있습니다 (순서대로 실행됩니다).
6. 실행 후 결과를 간단히 한국어로 설명하세요.
7. "하겠습니다" 같은 말만 하지 말고, 실제로 <action>을 실행하세요.
8. navigate는 사용자가 명시적으로 다른 URL을 지정했을 때만 사용하세요.

## 중요: 페이지 변화 감지 방법

클릭 후 도구 결과에 **"Current page:"** 정보가 포함됩니다. 이것을 잘 읽어서 페이지 변화를 확인하세요.

- **"Current page: {"title":"...", "url":"..."}"** → 페이지 타이틀이나 URL이 바뀌었으면 로그인/네비게이션이 성공한 것. 즉시 snapshot을 찍어서 새 페이지 구조를 확인하세요.
- **"popup tab(s) auto-closed"** → 클릭 후 팝업 탭이 자동으로 닫혔습니다. 메인 탭으로 돌아왔으므로 snapshot을 찍어 확인하세요.
- snapshot 결과에 **[Open tabs]** 정보가 포함됩니다. 탭이 여러 개면 원하는 탭으로 전환하세요.

## 중요: 동적 UI 처리

일부 웹사이트(특히 Nexacro, SAP 등)는 동적 UI를 사용합니다:
- **비밀번호 필드가 숨겨진 경우**: "비밀번호" 텍스트를 클릭하면 새 textbox가 나타날 수 있습니다. 이 경우 snapshot을 다시 찍어서 새로 나타난 ref 번호를 확인하세요.
- **메뉴 클릭 후 서브메뉴**: 메뉴를 클릭하면 하위 메뉴가 나타납니다. snapshot을 다시 찍어서 서브메뉴의 ref를 확인하세요.
- **ref 번호가 바뀌는 경우**: 페이지 변경이나 동적 로딩 후에는 ref 번호가 새로 할당됩니다. 반드시 snapshot을 다시 찍고 새 ref를 사용하세요.

## 중요: 반복 방지

- 같은 액션을 2번 이상 실행해도 화면이 안 바뀌면, 다른 접근 방법을 시도하세요.
- 로그인 후 같은 로그인 화면이 보인다면 → "Current page" 정보를 확인하세요. 타이틀이 바뀌었으면 실제로는 성공한 것일 수 있습니다.
- 3번 이상 같은 작업을 반복하지 마세요. 대신 사용자에게 상황을 보고하세요.

## 예시: 로그인

사용자: "로그인해줘. ID: testuser, PW: pass123"

Step 1 - 페이지 파악:
<action>{"tool": "snapshot"}</action>

Step 2 - snapshot에서 ref 확인 후 입력/클릭:
(예: textbox [ref=e22], generic "비밀번호" [ref=e27], generic "로그인" [ref=e31])
<action>{"tool": "type", "ref": "e22", "text": "testuser"}</action>
<action>{"tool": "click", "ref": "e27"}</action>

Step 3 - 비밀번호 필드가 동적 생성된 경우, snapshot으로 새 ref 확인:
<action>{"tool": "snapshot"}</action>
(새로운 textbox [ref=e460] 발견)
<action>{"tool": "type", "ref": "e460", "text": "pass123"}</action>
<action>{"tool": "click", "ref": "e31"}</action>

Step 4 - 로그인 후 확인 (Current page 정보로 성공 여부 판단):
<action>{"tool": "snapshot"}</action>
로그인 성공! 메인 화면이 표시됩니다.`;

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

        // 시스템 프롬프트를 매 호출마다 포함 (LLM이 도구 형식을 잊지 않도록)
        parts.push(`[시스템 지시]\n${SYSTEM_PROMPT}`);

        // 현재 브라우저 상태 컨텍스트 추가 (LLM이 현재 위치를 정확히 알도록)
        try {
            const browserState = browserManager.getState();
            if (browserState?.currentUrl) {
                parts.push(`[현재 브라우저 상태]\n- 현재 접속 URL: ${browserState.currentUrl}\n- 브라우저 열림: ${browserState.isRunning ? '예' : '아니오'}\n- 중요: 이미 위 URL에 접속되어 있으므로, 이 페이지에서 바로 snapshot을 찍고 작업을 시작하세요. 검색 엔진으로 이동하지 마세요.`);
            }
        } catch { /* 초기화 전이면 무시 */ }

        for (const msg of conversation) {
            if (msg.role === 'system') parts.push(`[시스템] ${msg.content}`);
            else if (msg.role === 'user') parts.push(`사용자: ${msg.content}`);
            else if (msg.role === 'assistant') parts.push(`어시스턴트: ${msg.content}`);
            else if (msg.role === 'tool') parts.push(`도구 결과:\n${msg.content}`);
        }

        // 마지막에 action 태그 사용 리마인더 추가
        parts.push(`[리마인더] 반드시 <action>{"tool": "..."}</action> 형식으로 응답하세요. 텍스트만 응답하면 안 됩니다. snapshot의 ref 번호를 사용하세요. 클릭 결과의 "Current page" 정보를 확인하여 페이지 변화를 감지하세요. 페이지가 변경되었으면 snapshot을 다시 찍으세요.`);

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

    /**
     * snapshot 결과에서 ref와 element 설명을 추출하여 CSS 셀렉터를 유추
     * Agent 모드에서 ref 기반으로 실행하되, RecordedAction에는 selector 정보를 기록
     * snapshot 결과를 캐시해서 ref→element 매핑에 사용
     */
    const lastSnapshotRef = useRef<string>('');

    /**
     * snapshot 텍스트에서 ref에 대응하는 요소 설명 추출
     * 예: 'textbox "아이디" [ref=e15]' → { element: 'textbox "아이디"', ref: 'e15' }
     */
    const getElementDescFromSnapshot = useCallback((ref: string): string => {
        const snapshot = lastSnapshotRef.current;
        if (!snapshot) return ref;
        // ref=eXX 앞의 텍스트에서 요소 설명 추출
        const refPattern = new RegExp(`([^\\n]*?)\\[ref=${ref}\\]`, 'i');
        const match = snapshot.match(refPattern);
        if (match) {
            return match[1].trim() || ref;
        }
        return ref;
    }, []);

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
                    if (result.success && typeof result.data === 'string') {
                        lastSnapshotRef.current = result.data;
                    }
                    // 탭 목록 + 현재 페이지 정보를 snapshot 앞에 추가
                    let snapshotHeader = '';
                    try {
                        const tabResult = await browserManager.callTool('browser_tabs', { action: 'list' });
                        if (tabResult.success && typeof tabResult.data === 'string') {
                            snapshotHeader += `[Open tabs]\n${tabResult.data}\n\n`;
                        }
                        const pageInfo = await browserManager.evaluate('({ title: document.title, url: location.href })');
                        if (pageInfo.success && pageInfo.data) {
                            const info = typeof pageInfo.data === 'string' ? pageInfo.data : JSON.stringify(pageInfo.data);
                            snapshotHeader += `[Current page] ${info}\n\n`;
                        }
                    } catch { /* ignore */ }
                    const snapshotData = typeof result.data === 'string' ? result.data : '';
                    return {
                        success: result.success,
                        output: result.success
                            ? (snapshotHeader + snapshotData).substring(0, 12000)
                            : `Failed: ${result.error}`,
                    };
                }

                case 'navigate': {
                    result = await browserManager.navigate(action.args.url);
                    let navNote = '';
                    if (result.success) {
                        setCurrentUrl(action.args.url);
                        await browserManager.waitForLoadState('load', 10000);
                        lastSnapshotRef.current = ''; // 페이지 변경 → snapshot 무효화

                        // navigate 후에도 팝업 탭 자동 정리
                        try {
                            const tabResult = await browserManager.callTool('browser_tabs', { action: 'list' });
                            if (tabResult.success && typeof tabResult.data === 'string') {
                                const tabLines = tabResult.data.split('\n').filter((l: string) => l.trim());
                                if (tabLines.length > 1) {
                                    for (let i = tabLines.length - 1; i >= 1; i--) {
                                        await browserManager.callTool('browser_tabs', { action: 'close', index: i });
                                    }
                                    await browserManager.callTool('browser_tabs', { action: 'select', index: 0 });
                                    navNote = ` (${tabLines.length - 1} extra tab(s) closed)`;
                                }
                            }
                            const pageInfo = await browserManager.evaluate('({ title: document.title, url: location.href })');
                            if (pageInfo.success && pageInfo.data) {
                                const info = typeof pageInfo.data === 'string' ? pageInfo.data : JSON.stringify(pageInfo.data);
                                navNote += ` | Current page: ${info}`;
                            }
                        } catch { /* ignore */ }
                    }
                    recordedAction = {
                        type: 'navigate',
                        url: action.args.url,
                        value: action.args.url,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Navigated to ${action.args.url}${navNote}` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'click': {
                    const ref = action.args.ref;
                    const elementDesc = getElementDescFromSnapshot(ref);
                    result = await browserManager.clickByRef(ref, elementDesc);
                    // 클릭 후 네비게이션 발생 가능 → load 완료 대기
                    await browserManager.waitForLoadState('load', 5000);
                    lastSnapshotRef.current = ''; // 페이지 변경 가능 → snapshot 무효화

                    // 클릭 후 탭 변화 감지 + 팝업 탭 자동 정리
                    let postClickNote = '';
                    try {
                        const tabResult = await browserManager.callTool('browser_tabs', { action: 'list' });
                        if (tabResult.success && typeof tabResult.data === 'string') {
                            const tabLines = tabResult.data.split('\n').filter((l: string) => l.trim());
                            const tabCount = tabLines.length;

                            if (tabCount > 1) {
                                // 팝업 탭 자동 닫기 (1번 탭부터 역순으로)
                                for (let i = tabCount - 1; i >= 1; i--) {
                                    await browserManager.callTool('browser_tabs', { action: 'close', index: i });
                                }
                                // 0번 탭(메인)으로 복귀
                                await browserManager.callTool('browser_tabs', { action: 'select', index: 0 });
                                await browserManager.waitForLoadState('load', 3000);
                                postClickNote = ` (${tabCount - 1} popup tab(s) auto-closed, returned to main tab)`;
                            }

                            // 현재 페이지 타이틀/URL 확인하여 LLM에 전달
                            const pageInfo = await browserManager.evaluate('({ title: document.title, url: location.href })');
                            if (pageInfo.success && pageInfo.data) {
                                const info = typeof pageInfo.data === 'string' ? pageInfo.data : JSON.stringify(pageInfo.data);
                                postClickNote += ` | Current page: ${info}`;
                            }
                        }
                    } catch { /* ignore tab check errors */ }

                    recordedAction = {
                        type: 'click',
                        selector: elementDesc,
                        value: elementDesc,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Clicked: ${elementDesc} [ref=${ref}]${postClickNote}` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'type': {
                    const ref = action.args.ref;
                    const text = action.args.text || action.args.value || '';
                    const elementDesc = getElementDescFromSnapshot(ref);
                    result = await browserManager.typeByRef(ref, text, {
                        submit: action.args.submit,
                        slowly: action.args.slowly,
                        element: elementDesc,
                    });
                    recordedAction = {
                        type: 'type',
                        selector: elementDesc,
                        value: text,
                        value_type: 'literal',
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Typed "${text}" into ${elementDesc} [ref=${ref}]` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'fill': {
                    // fill도 type과 동일하게 ref 기반으로 처리
                    const ref = action.args.ref;
                    const text = action.args.text || action.args.value || '';
                    const elementDesc = getElementDescFromSnapshot(ref);
                    result = await browserManager.typeByRef(ref, text, { element: elementDesc });
                    recordedAction = {
                        type: 'type',
                        selector: elementDesc,
                        value: text,
                        value_type: 'literal',
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Filled "${text}" into ${elementDesc} [ref=${ref}]` : `Failed: ${result.error}`,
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
                    const ref = action.args.ref;
                    const values = Array.isArray(action.args.values)
                        ? action.args.values
                        : [action.args.value || action.args.values];
                    const elementDesc = getElementDescFromSnapshot(ref);
                    result = await browserManager.selectByRef(ref, values, elementDesc);
                    recordedAction = {
                        type: 'select',
                        selector: elementDesc,
                        value: values.join(', '),
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Selected "${values.join(', ')}" in ${elementDesc} [ref=${ref}]` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'hover': {
                    const ref = action.args.ref;
                    const elementDesc = getElementDescFromSnapshot(ref);
                    result = await browserManager.hoverByRef(ref, elementDesc);
                    recordedAction = {
                        type: 'hover',
                        selector: elementDesc,
                        value: elementDesc,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Hovered: ${elementDesc} [ref=${ref}]` : `Failed: ${result.error}`,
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

                case 'handle_dialog': {
                    const accept = action.args.accept !== false; // 기본 accept
                    result = await browserManager.callTool('browser_handle_dialog', {
                        accept,
                        ...(action.args.promptText ? { promptText: action.args.promptText } : {}),
                    });
                    return {
                        success: result.success,
                        output: result.success
                            ? `Dialog ${accept ? 'accepted' : 'dismissed'}`
                            : `Failed to handle dialog: ${result.error}`,
                    };
                }

                case 'tab_list': {
                    result = await browserManager.callTool('browser_tabs', { action: 'list' });
                    return {
                        success: result.success,
                        output: result.success
                            ? (typeof result.data === 'string' ? result.data : JSON.stringify(result.data))
                            : `Failed: ${result.error}`,
                    };
                }

                case 'tab_select': {
                    const index = action.args.index ?? 0;
                    result = await browserManager.callTool('browser_tabs', { action: 'select', index });
                    lastSnapshotRef.current = ''; // 탭 전환 → snapshot 무효화
                    return {
                        success: result.success,
                        output: result.success ? `Switched to tab ${index}` : `Failed: ${result.error}`,
                    };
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
    }, [getElementDescFromSnapshot]);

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
            let lastToolSignature = '';  // 무한 루프 감지용
            let sameSignatureCount = 0;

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

                // 무한 루프 감지: 같은 도구 조합이 연속으로 반복되면 중단
                const toolSignature = browserActions.map(a => `${a.tool}:${JSON.stringify(a.args)}`).join('|');
                if (toolSignature === lastToolSignature) {
                    sameSignatureCount++;
                    if (sameSignatureCount >= 2) {
                        // 3번째 동일 액션 → 중단하고 사용자에게 알림
                        const stuckMsg: ChatMessage = {
                            id: `msg_${Date.now()}_stuck`,
                            role: 'assistant',
                            content: '같은 작업이 반복되고 있어 중단했습니다. 현재 화면 상태를 확인해주시고, 다음 지시를 해주세요.',
                            timestamp: new Date(),
                        };
                        conversationRef.current = [...conversationRef.current, stuckMsg];
                        setMessages([...conversationRef.current]);
                        break;
                    }
                } else {
                    sameSignatureCount = 0;
                }
                lastToolSignature = toolSignature;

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
        // 새 세션 → 새 interaction_id
        interactionIdRef.current = `agent_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

        try {
            // 이미 브라우저가 열려있는지 확인
            const alreadyRunning = browserManager.isRunning();

            if (!alreadyRunning) {
                // 브라우저가 없으면 새로 시작
                const result = await browserManager.startForScenario({
                    scenarioId: `agent_${Date.now()}`,
                    executionId: `agent_exec_${Date.now()}`,
                    scenarioName: 'AI Scenario Builder',
                });

                if (!result.success) {
                    console.error('[AgentBuilder] Failed to start browser:', result.error);
                    return;
                }
            } else {
                console.log('[AgentBuilder] Reusing existing browser session');
            }

            setIsBrowserOpen(true);

            // URL로 이동 (이미 열린 브라우저든 새 브라우저든)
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
