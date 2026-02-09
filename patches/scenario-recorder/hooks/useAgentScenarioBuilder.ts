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
import { listTableDataFiles } from '@/app/_common/api/workflow/tableDataFilesAPI';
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
    isValidating: boolean;
    isBrowserOpen: boolean;
    currentUrl: string | null;
    isWaitingForHuman: boolean;
    currentRound: number;
    maxRounds: number;
    sendMessage: (message: string) => Promise<void>;
    queueMessage: (message: string) => void;
    startBrowser: (url: string) => Promise<void>;
    closeBrowser: () => Promise<void>;
    clearChat: () => void;
    cleanupActions: () => void;
    validateActions: () => Promise<void>;
    convertToExcelLoop: (excelColumns?: string[]) => Promise<void>;
    isConvertingLoop: boolean;
    resumeFromHuman: (additionalMessage?: string) => Promise<void>;
    stopProcessing: () => void;
    pauseProcessing: () => void;
}

// ─── Constants ───

const ACTION_REGEX = /<action>([\s\S]*?)<\/action>/g;
const MAX_ROUNDS = 50;
const NEED_HELP_MARKER = '[NEED_HELP]';

// ─── Human-in-the-loop: 경량 캡처 스크립트 ───
// 사용자가 수동 조작할 때 click/input/change/Enter를 감지하여 기록
const HUMAN_CAPTURE_SCRIPT = `(function() {
    if (window.__XGEN_HUMAN_CAP) return 'already';
    var C = {
        actions: [],
        genSel: function(el) {
            if (el.dataset && el.dataset.testid) return '[data-testid="' + el.dataset.testid + '"]';
            var aria = el.getAttribute('aria-label');
            if (aria) {
                var s = el.tagName.toLowerCase() + '[aria-label="' + aria.replace(/"/g, '\\\\\\"') + '"]';
                try { if (document.querySelectorAll(s).length === 1) return s; } catch(e) {}
            }
            if (el.id) return '#' + CSS.escape(el.id);
            if (el.name) return el.tagName.toLowerCase() + '[name="' + el.name + '"]';
            var path = [], cur = el;
            while (cur && cur.nodeType === 1 && cur.tagName !== 'HTML') {
                var seg = cur.tagName.toLowerCase();
                if (cur.id) { path.unshift('#' + CSS.escape(cur.id)); break; }
                var sib = cur, nth = 1;
                while (sib = sib.previousElementSibling) { if (sib.tagName === cur.tagName) nth++; }
                if (nth > 1) seg += ':nth-of-type(' + nth + ')';
                path.unshift(seg);
                cur = cur.parentNode;
                if (path.length > 5) break;
            }
            return path.join(' > ');
        }
    };
    document.addEventListener('click', function(e) {
        var t = e.target;
        if (!t || t.tagName === 'HTML' || t.tagName === 'BODY') return;
        C.actions.push({ type: 'click', selector: C.genSel(t), text: (t.textContent||'').trim().substring(0,50), ts: Date.now() });
    }, true);
    document.addEventListener('input', function(e) {
        var t = e.target;
        if (!t || ['INPUT','TEXTAREA','SELECT'].indexOf(t.tagName) === -1) return;
        C.actions.push({ type: 'input', selector: C.genSel(t), value: t.value, ts: Date.now() });
    }, true);
    document.addEventListener('change', function(e) {
        var t = e.target;
        if (!t) return;
        if (t.tagName === 'SELECT') {
            C.actions.push({ type: 'select', selector: C.genSel(t), value: t.value, ts: Date.now() });
        }
    }, true);
    document.addEventListener('keydown', function(e) {
        if (e.key === 'Enter') {
            var t = e.target;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) {
                C.actions.push({ type: 'keypress', selector: C.genSel(t), value: 'Enter', ts: Date.now() });
            }
        }
    }, true);
    window.__XGEN_HUMAN_CAP = C;
    return 'ok';
})()`;

/**
 * 배포된 워크플로우 ID
 * xgen-workflow에서 agent-xgen 노드가 포함된 워크플로우를 만들고 배포한 뒤,
 * 해당 워크플로우 ID를 여기에 설정합니다.
 *
 * 워크플로우 agent-xgen 노드에 아래 SYSTEM_PROMPT를 시스템 프롬프트로 설정 필요.
 */
const WORKFLOW_ID = process.env.NEXT_PUBLIC_AGENT_WORKFLOW_ID || '';

// 전체 시스템 프롬프트 — 첫 라운드에만 사용
const SYSTEM_PROMPT_FULL = `당신은 브라우저 자동화 에이전트입니다. 반드시 <action> 태그로 브라우저를 직접 조작하세요.

**절대로 텍스트로만 답변하지 마세요.** 반드시 <action> 태그로 실행하세요.
- 작업 상태를 1~2문장으로 짧게 보고하고, 다음 <action>을 실행하세요.

## 작업 방식: Snapshot → Ref → 실행
1. snapshot으로 접근성 트리 확인 → 각 요소에 ref 번호 부여됨 (예: [ref=e5])
2. ref 번호로 click, type 등 실행. CSS 셀렉터 직접 만들지 마세요.
3. 한 응답에 여러 <action> 가능 (순서대로 실행됨).

## 도구 목록

### 페이지 탐색
<action>{"tool": "snapshot"}</action> — 전체 접근성 트리 (항상 먼저!)
<action>{"tool": "focused_snapshot", "selector": "CSS선택자"}</action> — 특정 영역만
<action>{"tool": "navigate", "url": "URL"}</action> — URL 이동

### 요소 조작 (ref 번호)
<action>{"tool": "click", "ref": "e5"}</action> — 클릭
<action>{"tool": "type", "ref": "e5", "text": "값"}</action> — 입력
<action>{"tool": "type", "ref": "e5", "text": "값", "submit": true}</action> — 입력 후 Enter
<action>{"tool": "select", "ref": "e5", "values": ["옵션값"]}</action> — 드롭다운
<action>{"tool": "hover", "ref": "e5"}</action> — 마우스 올리기
<action>{"tool": "press_key", "key": "Enter"}</action> — 키 입력

### 팝업/탭
<action>{"tool": "handle_dialog", "accept": true}</action> — alert 확인
<action>{"tool": "close_extra_tabs"}</action> — 팝업 탭 닫고 메인 탭 복귀
<action>{"tool": "tab_list"}</action> — 탭 목록
<action>{"tool": "tab_select", "index": 0}</action> — 탭 전환

### 기타
<action>{"tool": "wait", "ms": 2000}</action> — 대기
<action>{"tool": "file_upload", "description": "설명"}</action> — 파일 업로드

## 필수 규칙
1. 반드시 <action> 태그 포함. 텍스트만 답하지 마세요.
2. 첫 작업은 항상 snapshot. ref 번호 확인 후 사용.
3. 현재 페이지에서 작업 — 검색엔진 이동 금지.
4. 클릭/입력 후 화면 변화 확인하려면 snapshot 다시 찍기.
5. 같은 작업 3회 반복 금지. 안 되면 다른 방법 시도.
6. 결과는 1~2문장만. 보고서 쓰지 마세요.
7. **사용자가 요청한 전체 작업이 완료될 때까지 계속 진행하세요.** 한 단계만 완료하고 멈추지 마세요.
8. 작업 중간에 텍스트로만 상태 보고를 하지 마세요. 항상 다음 <action>을 포함하세요.

## 동적 UI (Nexacro, SAP 등)
- 좌측 메뉴 트리가 snapshot 대부분 차지 → focused_snapshot으로 작업 영역만
- iframe 내 콘텐츠 → focused_snapshot("iframe")
- 비밀번호 필드 숨김: 텍스트 클릭 → 새 textbox 나타남 → snapshot 다시
- ref 번호는 페이지 변경 후 새로 할당됨 → 반드시 snapshot 다시

## 검색 선택 필드
textbox 옆 돋보기 버튼(img "btn_popup*") 있으면:
- 직접 type+Enter 금지 → textbox 입력 후 옆 검색 버튼 클릭 → 팝업에서 선택
- 코드 입력+Enter는 발주처/거래처 같은 고유코드 필드에서만 동작

## 팝업/오버레이
클릭 실패 시: press_key Escape → 안 되면 snapshot으로 닫기 버튼 찾기

## 도움 요청
진행 불가 시 (CAPTCHA, OTP 등):
[NEED_HELP] 이유 설명

## 예시: 로그인
<action>{"tool": "snapshot"}</action>
(ref 확인 후)
<action>{"tool": "type", "ref": "e22", "text": "testuser"}</action>
<action>{"tool": "click", "ref": "e27"}</action>
(비밀번호 동적 생성 시 snapshot 다시)
<action>{"tool": "snapshot"}</action>
<action>{"tool": "type", "ref": "e460", "text": "pass123"}</action>
<action>{"tool": "click", "ref": "e31"}</action>`;

// 축약 시스템 프롬프트 — 2라운드 이후 사용 (~97% 축소)
const SYSTEM_PROMPT_COMPACT = `브라우저 자동화 에이전트. 반드시 <action> 태그로 도구 호출.
도구: snapshot, click(ref), type(ref,text), select(ref,values), press_key(key), navigate(url), handle_dialog(accept), close_extra_tabs, tab_list, tab_select(index), hover(ref), wait(ms), focused_snapshot(selector), file_upload(description)
규칙: snapshot의 ref 번호 사용. 텍스트만 답하지 말고 <action> 실행. 같은 작업 3회 반복 금지. 검색엔진 이동 금지. 검색 필드는 돋보기 버튼 클릭. [NEED_HELP]로 도움 요청.`;

// ─── Hook ───

export function useAgentScenarioBuilder(options?: UseAgentScenarioBuilderOptions): UseAgentScenarioBuilderReturn {
    const resolvedWorkflowId = options?.workflowId || WORKFLOW_ID;
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [actions, setActions] = useState<Partial<RecordedAction>[]>([]);
    const [isProcessing, setIsProcessing] = useState(false);
    const [isValidating, setIsValidating] = useState(false);
    const [isConvertingLoop, setIsConvertingLoop] = useState(false);
    const [isBrowserOpen, setIsBrowserOpen] = useState(false);
    const [currentUrl, setCurrentUrl] = useState<string | null>(null);
    const [currentRound, setCurrentRound] = useState(0);
    const queuedMessageRef = useRef<string | null>(null);

    const conversationRef = useRef<ChatMessage[]>([]);
    const abortRef = useRef<AbortController | null>(null);
    const stopRef = useRef<'stop' | 'pause' | false>(false);
    const interactionIdRef = useRef<string>(
        `agent_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
    );

    // ─── Human-in-the-loop state ───
    const [isWaitingForHuman, setIsWaitingForHuman] = useState(false);
    const humanResumeRef = useRef<{ resolve: (msg?: string) => void } | null>(null);
    const humanActionsRef = useRef<Partial<RecordedAction>[]>([]);
    const capturePollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

    // ─── Human-in-the-loop: 캡처 스크립트 주입/수집/폴링 ───

    const injectHumanCaptureScript = useCallback(async () => {
        try {
            await browserManager.evaluate(HUMAN_CAPTURE_SCRIPT);
        } catch (e) {
            console.warn('[AgentBuilder] Failed to inject human capture script:', e);
        }
    }, []);

    const collectHumanActions = useCallback(async () => {
        try {
            const result = await browserManager.evaluate(`(function() {
                if (!window.__XGEN_HUMAN_CAP) return '[]';
                var actions = window.__XGEN_HUMAN_CAP.actions.splice(0);
                return JSON.stringify(actions);
            })()`);
            if (result.success && result.data) {
                const raw = typeof result.data === 'string' ? result.data : JSON.stringify(result.data);
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    for (const a of parsed) {
                        const recorded: Partial<RecordedAction> = {
                            action_id: `human_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
                            type: a.type === 'input' ? 'type' : a.type === 'keypress' ? 'press_key' : a.type,
                            selector: a.selector,
                            value: a.value || a.text || '',
                            timestamp: new Date(a.ts).toISOString(),
                            selector_alternatives: [],
                            wait_after: 0,
                        };
                        humanActionsRef.current.push(recorded);
                    }
                }
            }
        } catch {
            // 페이지 전환 시 스크립트 소멸 → 재주입
            await injectHumanCaptureScript();
        }
    }, [injectHumanCaptureScript]);

    const stopCapturePolling = useCallback(() => {
        if (capturePollingRef.current) {
            clearInterval(capturePollingRef.current);
            capturePollingRef.current = null;
        }
    }, []);

    const startCapturePolling = useCallback(() => {
        stopCapturePolling();
        capturePollingRef.current = setInterval(() => collectHumanActions(), 300);
    }, [stopCapturePolling, collectHumanActions]);

    // ─── Human-in-the-loop: 일시정지/재개 ───

    const pauseForHuman = useCallback(async (): Promise<string | undefined> => {
        setIsWaitingForHuman(true);
        humanActionsRef.current = [];

        await injectHumanCaptureScript();
        startCapturePolling();

        return new Promise<string | undefined>((resolve) => {
            humanResumeRef.current = { resolve };
        });
    }, [injectHumanCaptureScript, startCapturePolling]);

    const resumeFromHuman = useCallback(async (additionalMessage?: string) => {
        stopCapturePolling();
        try {
            // 타임아웃 3초: 브라우저 연결 불안정 시 hanging 방지
            await Promise.race([
                collectHumanActions(),
                new Promise(r => setTimeout(r, 3000)),
            ]);
        } catch (e) {
            console.warn('[AgentBuilder] collectHumanActions failed on resume:', e);
        }

        // 캡처된 액션을 시나리오에 기록
        const captured = [...humanActionsRef.current];
        if (captured.length > 0) {
            setActions(prev => [...prev, ...captured]);
        }

        setIsWaitingForHuman(false);
        humanResumeRef.current?.resolve(additionalMessage);
        humanResumeRef.current = null;
    }, [stopCapturePolling, collectHumanActions]);

    const buildResumeContext = useCallback((userMessage?: string): ChatMessage => {
        const captured = humanActionsRef.current;
        let content = '사용자가 수동 조작을 완료했습니다.\n';

        if (captured.length > 0) {
            content += '\n수행된 수동 작업:\n';
            for (const a of captured) {
                if (a.type === 'click') content += `- 클릭: ${a.selector}\n`;
                else if (a.type === 'type') content += `- 입력: "${a.value}" → ${a.selector}\n`;
                else if (a.type === 'select') content += `- 선택: "${a.value}" → ${a.selector}\n`;
                else if (a.type === 'navigate') content += `- 페이지 이동: ${a.url}\n`;
                else if (a.type === 'press_key') content += `- 키 입력: ${a.value}\n`;
            }
        }

        if (userMessage) {
            content += `\n사용자 추가 지시: ${userMessage}`;
        }

        content += '\n\n현재 페이지 상태를 확인하려면 snapshot을 실행하세요.';

        return {
            id: `msg_${Date.now()}_human_resume`,
            role: 'user',
            content,
            timestamp: new Date(),
        };
    }, []);

    // ─── LLM 호출 (워크플로우 실행 API + SSE 스트리밍) ───

    const callLLM = useCallback(async (conversation: ChatMessage[]): Promise<string> => {
        // input_data 크기 제한 (바이트가 아닌 문자 수 기준)
        // snapshot 원본을 보존하기 위해 충분히 큰 값 사용
        const MAX_INPUT_CHARS = 80000;

        // 대화를 input_data로 변환
        const parts: string[] = [];

        // 시스템 프롬프트: 첫 라운드는 전체, 이후는 축약 (~97% 절약)
        const isFirstRound = conversation.filter(m => m.role === 'tool').length === 0;
        if (isFirstRound) {
            parts.push(`[시스템 지시]\n${SYSTEM_PROMPT_FULL}`);
        } else {
            parts.push(`[시스템 지시]\n${SYSTEM_PROMPT_COMPACT}`);
        }

        // 현재 브라우저 상태 컨텍스트 추가 (LLM이 현재 위치를 정확히 알도록)
        try {
            const browserState = browserManager.getState();
            if (browserState?.currentUrl) {
                parts.push(`[현재 브라우저 상태]\n- 현재 접속 URL: ${browserState.currentUrl}\n- 브라우저 열림: ${browserState.isRunning ? '예' : '아니오'}\n- 중요: 이미 위 URL에 접속되어 있으므로, 이 페이지에서 바로 snapshot을 찍고 작업을 시작하세요. 검색 엔진으로 이동하지 마세요.`);
            }
        } catch { /* 초기화 전이면 무시 */ }

        // 대화 컨텍스트 슬라이딩 윈도우: 오래된 tool 결과 압축
        // 최근 2개 tool 메시지 전체 유지 (이전 snapshot ref 참조 가능), 이전 것은 요약
        const KEEP_FULL_TOOL_RESULTS = 2;
        const toolMsgIndices: number[] = [];
        for (let i = 0; i < conversation.length; i++) {
            if (conversation[i].role === 'tool') toolMsgIndices.push(i);
        }
        const oldToolIndices = new Set(toolMsgIndices.slice(0, -KEEP_FULL_TOOL_RESULTS));

        for (let i = 0; i < conversation.length; i++) {
            const msg = conversation[i];
            if (msg.role === 'system') {
                parts.push(`[시스템] ${msg.content}`);
            } else if (msg.role === 'user') {
                parts.push(`사용자: ${msg.content}`);
            } else if (msg.role === 'assistant') {
                // assistant 메시지 축약: 최근 2개만 전체 유지, 나머지는 500자
                const isRecent = i >= conversation.length - 3;
                let content = msg.content;
                if (!isRecent && content.length > 500) {
                    content = content.substring(0, 500) + '\n[... 이전 응답 축약 ...]';
                } else if (isRecent && content.length > 3000) {
                    // 최근이라도 3000자 초과 시 축약 (엑셀 데이터 테이블 등)
                    content = content.substring(0, 1500) + '\n[... 긴 응답 축약 ...]';
                }
                parts.push(`어시스턴트: ${content}`);
            } else if (msg.role === 'tool') {
                if (oldToolIndices.has(i)) {
                    // 오래된 tool 결과는 첫 3줄만 (스냅샷 전체 데이터 제거)
                    const lines = msg.content.split('\n');
                    const summary = lines.slice(0, 3).join('\n');
                    parts.push(`도구 결과 (요약):\n${summary}\n[... 이전 도구 결과 축약 ...]`);
                } else {
                    // 최근 tool 결과는 원본 전체 유지 (snapshot ref 보존)
                    parts.push(`도구 결과:\n${msg.content}`);
                }
            }
        }

        // 마지막에 action 태그 사용 리마인더 추가
        parts.push(`[리마인더] 반드시 <action>{"tool": "..."}</action> 형식으로 응답하세요. 텍스트만 응답하면 안 됩니다. snapshot의 ref 번호를 사용하세요. 클릭 결과의 "Current page" 정보를 확인하여 페이지 변화를 감지하세요. 페이지가 변경되었으면 snapshot을 다시 찍으세요. 작업이 남아있으면 반드시 <action> 태그를 포함하세요. 텍스트로만 답변하지 마세요.`);

        let input_data = parts.join('\n\n');

        // 크기 제한 초과 시 공격적 축약
        if (input_data.length > MAX_INPUT_CHARS) {
            console.warn(`[AgentBuilder] input_data too large (${input_data.length} chars), aggressive trimming...`);
            // 오래된 메시지부터 제거 (시스템 프롬프트 + 최근 메시지만 유지)
            const trimmedParts: string[] = [];
            // 시스템 프롬프트, 브라우저 상태 유지 (처음 2개)
            trimmedParts.push(parts[0]);
            if (parts.length > 1 && parts[1].startsWith('[현재 브라우저 상태]')) {
                trimmedParts.push(parts[1]);
            }
            // 최근 6개 메시지만 유지 + 리마인더
            const recentStart = Math.max(2, parts.length - 7);
            trimmedParts.push('\n[... 이전 대화 생략 (컨텍스트 크기 제한) ...]\n');
            for (let i = recentStart; i < parts.length; i++) {
                trimmedParts.push(parts[i]);
            }
            input_data = trimmedParts.join('\n\n');
            console.log(`[AgentBuilder] Trimmed input_data: ${input_data.length} chars`);
        }

        console.log(`[AgentBuilder] callLLM input_data size: ${input_data.length} chars (${conversation.length} messages)`);

        // fetch + 재시도 로직
        const doFetch = async (): Promise<Response> => {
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
            return response;
        };

        const MAX_RETRIES = 1;
        let lastError: Error | null = null;

        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            try {
                if (attempt > 0) {
                    console.log(`[AgentBuilder] Retrying LLM call (attempt ${attempt + 1})...`);
                    await new Promise(r => setTimeout(r, 2000)); // 2초 대기 후 재시도
                }

                const response = await doFetch();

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
                lastError = error instanceof Error ? error : new Error(String(error));
                const errMsg = lastError.message;
                // 네트워크 에러(Load failed, Failed to fetch)만 재시도
                const isNetworkError = errMsg.includes('Load failed') || errMsg.includes('Failed to fetch') || errMsg.includes('network');
                if (!isNetworkError || attempt >= MAX_RETRIES) {
                    throw new Error(`LLM 호출 실패: ${errMsg}`);
                }
                console.warn(`[AgentBuilder] Network error: ${errMsg}, will retry...`);
            }
        }

        throw new Error(`LLM 호출 실패: ${lastError?.message || 'Unknown error'}`);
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

    /**
     * Playwright ref로 실제 DOM 요소의 CSS 셀렉터 + 대안 셀렉터를 추출
     * browser_evaluate에 ref를 전달하면 해당 요소에 대해 JS 실행 가능
     */
    const getCssSelectorByRef = useCallback(async (ref: string, elementDesc: string): Promise<{
        selector: string;
        selector_alternatives: { selector: string; type: string; confidence: number }[];
        element_tag?: string;
        element_text?: string;
    }> => {
        try {
            const result = await browserManager.callTool('browser_evaluate', {
                ref,
                element: elementDesc,
                function: `(el) => {
                    var alts = [];
                    var primary = '';
                    var tag = el.tagName ? el.tagName.toLowerCase() : '';
                    var text = (el.textContent || '').trim().substring(0, 60);

                    // 1. data-testid (최우선)
                    if (el.dataset && el.dataset.testid) {
                        var s = '[data-testid="' + el.dataset.testid + '"]';
                        alts.push({ selector: s, type: 'testid', confidence: 1.0 });
                        if (!primary) primary = s;
                    }

                    // 2. id
                    if (el.id) {
                        var s = '#' + CSS.escape(el.id);
                        alts.push({ selector: s, type: 'id', confidence: 0.95 });
                        if (!primary) primary = s;
                    }

                    // 3. aria-label
                    var ariaLabel = el.getAttribute('aria-label');
                    if (ariaLabel) {
                        var s = tag + '[aria-label="' + ariaLabel.replace(/"/g, '\\\\"') + '"]';
                        alts.push({ selector: s, type: 'aria', confidence: 0.9 });
                        if (!primary) primary = s;
                    }

                    // 4. name attribute
                    if (el.name) {
                        var s = tag + '[name="' + el.name.replace(/"/g, '\\\\"') + '"]';
                        alts.push({ selector: s, type: 'name', confidence: 0.9 });
                        if (!primary) primary = s;
                    }

                    // 5. placeholder
                    var ph = el.getAttribute('placeholder');
                    if (ph) {
                        var s = tag + '[placeholder="' + ph.replace(/"/g, '\\\\"') + '"]';
                        alts.push({ selector: s, type: 'css', confidence: 0.8 });
                        if (!primary) primary = s;
                    }

                    // 6. type attribute (input만)
                    if (tag === 'input' && el.type) {
                        var s = 'input[type="' + el.type + '"]';
                        // type만으로는 유니크하지 않으므로 낮은 confidence
                        alts.push({ selector: s, type: 'css', confidence: 0.3 });
                    }

                    // 7. CSS path (fallback)
                    var path = '';
                    var cur = el;
                    for (var i = 0; i < 5 && cur && cur !== document.body && cur !== document.documentElement; i++) {
                        var part = cur.tagName ? cur.tagName.toLowerCase() : '';
                        if (cur.id) { path = '#' + CSS.escape(cur.id) + (path ? ' > ' + path : ''); break; }
                        if (cur.parentElement) {
                            var siblings = cur.parentElement.children;
                            var idx = 0;
                            for (var j = 0; j < siblings.length; j++) {
                                if (siblings[j].tagName === cur.tagName) idx++;
                                if (siblings[j] === cur) break;
                            }
                            if (idx > 1 || (cur.parentElement.querySelectorAll(':scope > ' + part).length > 1)) {
                                part += ':nth-of-type(' + idx + ')';
                            }
                        }
                        path = path ? part + ' > ' + path : part;
                        cur = cur.parentElement;
                    }
                    if (path) {
                        alts.push({ selector: path, type: 'css', confidence: 0.5 });
                        if (!primary) primary = path;
                    }

                    return JSON.stringify({ primary: primary, alts: alts, tag: tag, text: text });
                }`,
            });

            if (result.success && result.data) {
                const raw = typeof result.data === 'string' ? result.data : JSON.stringify(result.data);
                // ### Result / ### Open tabs 등 메타데이터 제거
                let cleaned = raw.replace(/^###\s*Result\s*\n?/, '');
                const nextSection = cleaned.indexOf('\n###');
                if (nextSection !== -1) cleaned = cleaned.substring(0, nextSection);
                cleaned = cleaned.trim();
                // JSON 문자열이 이중 인코딩된 경우 처리
                try { cleaned = JSON.parse(cleaned); } catch {}
                const parsed = typeof cleaned === 'string' ? JSON.parse(cleaned) : cleaned;
                return {
                    selector: parsed.primary || elementDesc,
                    selector_alternatives: parsed.alts || [],
                    element_tag: parsed.tag,
                    element_text: parsed.text,
                };
            }
        } catch (e) {
            console.warn('[AgentBuilder] getCssSelectorByRef failed:', e);
        }
        // fallback: elementDesc 그대로 사용
        return { selector: elementDesc, selector_alternatives: [] };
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
                    // Playwright MCP snapshot 원본에 이미 Open tabs/Page 메타데이터 포함
                    // 추가 MCP 호출 없이 그대로 반환 (Claude Code 동일)
                    const snapshotData = typeof result.data === 'string' ? result.data : '';
                    return {
                        success: result.success,
                        output: result.success ? snapshotData : `Failed: ${result.error}`,
                    };
                }

                case 'focused_snapshot': {
                    // 특정 영역만 집중 스냅샷 — 거대한 접근성 트리에서 작업 영역만 추출
                    const selector = action.args.selector || 'body';
                    try {
                        // evaluate로 해당 영역의 폼 요소 + 텍스트 추출
                        const focusedResult = await browserManager.evaluate(`(function() {
                            var root;
                            var sel = ${JSON.stringify(selector)};
                            if (sel === 'iframe' || sel.startsWith('iframe')) {
                                // iframe 내부 접근 시도
                                var iframes = document.querySelectorAll('iframe');
                                for (var fi = 0; fi < iframes.length; fi++) {
                                    try {
                                        var iframeDoc = iframes[fi].contentDocument || iframes[fi].contentWindow.document;
                                        if (iframeDoc && iframeDoc.body && iframeDoc.body.innerHTML.length > 100) {
                                            root = iframeDoc.body;
                                            break;
                                        }
                                    } catch(e) { /* cross-origin */ }
                                }
                                if (!root) return JSON.stringify({ error: 'iframe not accessible (cross-origin)' });
                            } else {
                                root = document.querySelector(sel);
                                if (!root) return JSON.stringify({ error: 'selector not found: ' + sel });
                            }
                            var items = [];
                            // 인터랙티브 요소
                            var inputs = root.querySelectorAll('input:not([type="hidden"]),textarea,select,button,[role="textbox"],[role="button"],[role="combobox"],[role="checkbox"],[role="radio"],[role="listbox"],[role="tab"],[role="menuitem"],a[href]');
                            for (var i = 0; i < inputs.length && i < 80; i++) {
                                var el = inputs[i];
                                var rect = el.getBoundingClientRect();
                                if (rect.width === 0 && rect.height === 0) continue;
                                items.push({
                                    tag: el.tagName.toLowerCase(),
                                    type: el.getAttribute('type') || '',
                                    role: el.getAttribute('role') || '',
                                    name: el.getAttribute('name') || '',
                                    id: el.id || '',
                                    placeholder: el.getAttribute('placeholder') || '',
                                    ariaLabel: el.getAttribute('aria-label') || '',
                                    text: (el.textContent || '').trim().substring(0, 60),
                                    value: (el.tagName === 'SELECT' ? (el.options && el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : '') : (el.value || '')).substring(0, 60),
                                    disabled: !!el.disabled,
                                    x: Math.round(rect.x), y: Math.round(rect.y),
                                    w: Math.round(rect.width), h: Math.round(rect.height)
                                });
                            }
                            // 텍스트/라벨 정보
                            var labels = [];
                            var labelEls = root.querySelectorAll('label,legend,h1,h2,h3,h4,th,[class*="title"],[class*="label"]');
                            for (var j = 0; j < labelEls.length && j < 30; j++) {
                                var lt = (labelEls[j].textContent || '').trim().substring(0, 80);
                                if (lt && labels.indexOf(lt) === -1) labels.push(lt);
                            }
                            return JSON.stringify({ selector: sel, elementCount: items.length, elements: items, labels: labels });
                        })()`);

                        if (!focusedResult.success) {
                            return { success: false, output: `focused_snapshot failed: ${focusedResult.error}` };
                        }

                        const raw = typeof focusedResult.data === 'string' ? focusedResult.data : JSON.stringify(focusedResult.data);
                        const parsed = JSON.parse(raw);

                        if (parsed.error) {
                            return { success: false, output: `focused_snapshot: ${parsed.error}. 다른 selector를 시도하거나 일반 snapshot을 사용하세요.` };
                        }

                        let output = `[Focused snapshot: "${selector}"] ${parsed.elementCount}개 인터랙티브 요소 발견\n`;
                        if (parsed.labels?.length) {
                            output += `\n라벨/제목: ${parsed.labels.join(' | ')}\n`;
                        }
                        output += '\n요소 목록:\n';
                        for (const el of parsed.elements) {
                            const label = el.ariaLabel || el.placeholder || el.name || el.id || el.text || el.type || el.tag;
                            const val = el.value ? ` [현재값: "${el.value}"]` : '';
                            const disabled = el.disabled ? ' (disabled)' : '';
                            output += `  - ${el.role || el.tag}${el.type ? `[${el.type}]` : ''}: "${label}"${val}${disabled} @ (${el.x},${el.y})\n`;
                        }
                        output += `\n⚠️ focused_snapshot은 ref 번호를 제공하지 않습니다. 요소의 위치와 이름을 확인한 후, 일반 snapshot에서 해당 ref를 찾거나, 이미 snapshot을 찍었다면 매칭되는 ref를 사용하세요.`;

                        return { success: true, output };
                    } catch (error) {
                        return { success: false, output: `focused_snapshot error: ${error instanceof Error ? error.message : String(error)}` };
                    }
                }

                case 'navigate': {
                    result = await browserManager.navigate(action.args.url);
                    if (result.success) {
                        setCurrentUrl(action.args.url);
                        // navigate는 전체 페이지 로드이므로 waitForLoadState 유지
                        await browserManager.waitForLoadState('load', 8000);
                        lastSnapshotRef.current = '';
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
                    const ref = action.args.ref;
                    const elementDesc = getElementDescFromSnapshot(ref);
                    // 클릭 전에 CSS 셀렉터 추출 (클릭 후 페이지 이동 시 ref 소실 가능)
                    const clickSel = await getCssSelectorByRef(ref, elementDesc);
                    result = await browserManager.clickByRef(ref, elementDesc);

                    if (!result.success) {
                        const errMsg = result.error || '';
                        let failureHint = '';
                        if (errMsg.includes('intercepts pointer events') || errMsg.includes('Timeout')) {
                            failureHint = '\n다른 요소가 겹쳐있을 수 있습니다. press_key Escape 또는 snapshot으로 확인하세요.';
                        }
                        return {
                            success: false,
                            output: `Failed to click ${elementDesc} [ref=${ref}]: ${errMsg}${failureHint}`,
                        };
                    }

                    lastSnapshotRef.current = '';

                    recordedAction = {
                        type: 'click',
                        selector: clickSel.selector,
                        selector_alternatives: clickSel.selector_alternatives as any,
                        value: elementDesc,
                        element_tag: clickSel.element_tag,
                        element_text: clickSel.element_text,
                        timestamp,
                    };
                    return {
                        success: true,
                        output: `Clicked: ${elementDesc} [ref=${ref}]`,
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
                    // CSS 셀렉터 추출
                    const typeSel = await getCssSelectorByRef(ref, elementDesc);
                    recordedAction = {
                        type: 'type',
                        selector: typeSel.selector,
                        selector_alternatives: typeSel.selector_alternatives as any,
                        value: text,
                        value_type: 'literal',
                        element_tag: typeSel.element_tag,
                        element_text: typeSel.element_text,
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
                    const fillSel = await getCssSelectorByRef(ref, elementDesc);
                    recordedAction = {
                        type: 'type',
                        selector: fillSel.selector,
                        selector_alternatives: fillSel.selector_alternatives as any,
                        value: text,
                        value_type: 'literal',
                        element_tag: fillSel.element_tag,
                        element_text: fillSel.element_text,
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
                    const selectSel = await getCssSelectorByRef(ref, elementDesc);
                    result = await browserManager.selectByRef(ref, values, elementDesc);
                    recordedAction = {
                        type: 'select',
                        selector: selectSel.selector,
                        selector_alternatives: selectSel.selector_alternatives as any,
                        value: values.join(', '),
                        element_tag: selectSel.element_tag,
                        element_text: selectSel.element_text,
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
                    const hoverSel = await getCssSelectorByRef(ref, elementDesc);
                    result = await browserManager.hoverByRef(ref, elementDesc);
                    recordedAction = {
                        type: 'hover',
                        selector: hoverSel.selector,
                        selector_alternatives: hoverSel.selector_alternatives as any,
                        value: elementDesc,
                        element_tag: hoverSel.element_tag,
                        element_text: hoverSel.element_text,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Hovered: ${elementDesc} [ref=${ref}]` : `Failed: ${result.error}`,
                        recordedAction,
                    };
                }

                case 'screenshot': {
                    // LLM은 이미지를 볼 수 없으므로, snapshot으로 자동 전환
                    // snapshot이 ref 번호를 포함하여 훨씬 유용
                    result = await browserManager.snapshot();
                    if (result.success && typeof result.data === 'string') {
                        lastSnapshotRef.current = result.data;
                    }
                    const screenshotData = typeof result.data === 'string' ? result.data : '';
                    return {
                        success: result.success,
                        output: result.success
                            ? `(screenshot → snapshot으로 전환됨)\n${screenshotData}`
                            : `Failed: ${result.error}`,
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

                case 'close_extra_tabs': {
                    // 팝업 탭 모두 닫고 메인 탭(0번) 복귀 — LLM이 명시적으로 호출
                    try {
                        const tabResult = await browserManager.callTool('browser_tabs', { action: 'list' });
                        if (tabResult.success && typeof tabResult.data === 'string') {
                            const tabLines = tabResult.data.split('\n').filter((l: string) => l.trim());
                            if (tabLines.length > 1) {
                                for (let i = tabLines.length - 1; i >= 1; i--) {
                                    await browserManager.callTool('browser_tabs', { action: 'close', index: i });
                                }
                                await browserManager.callTool('browser_tabs', { action: 'select', index: 0 });
                                lastSnapshotRef.current = '';
                                return { success: true, output: `Closed ${tabLines.length - 1} extra tab(s), returned to main tab` };
                            }
                            return { success: true, output: 'No extra tabs to close' };
                        }
                    } catch { /* ignore */ }
                    return { success: true, output: 'Tab check completed' };
                }

                case 'file_upload': {
                    const ref = action.args.ref;
                    const desc = action.args.description || '파일 선택';
                    let paths: string[];

                    try {
                        // eslint-disable-next-line @typescript-eslint/no-var-requires
                        const { open } = await (import('@tauri-apps/plugin-dialog' as any) as Promise<any>);
                        const selected = await open({
                            multiple: !!action.args.multiple,
                            title: desc,
                            filters: [
                                { name: 'All Files', extensions: ['*'] },
                                { name: 'Excel', extensions: ['xlsx', 'xls', 'csv'] },
                                { name: 'Documents', extensions: ['pdf', 'doc', 'docx'] },
                                { name: 'Images', extensions: ['png', 'jpg', 'jpeg'] },
                            ],
                        });
                        if (!selected) {
                            return { success: false, output: '사용자가 파일 선택을 취소했습니다.' };
                        }
                        paths = Array.isArray(selected) ? selected.map(f => typeof f === 'string' ? f : f.path) : [typeof selected === 'string' ? selected : selected.path];
                    } catch {
                        // Tauri 미사용 → NEED_HELP fallback
                        return {
                            success: true,
                            output: `${NEED_HELP_MARKER} 파일 업로드가 필요합니다. 파일 input을 직접 클릭하여 업로드해주세요. (${desc})`,
                        };
                    }

                    result = await browserManager.callTool('browser_file_upload', { paths });

                    const fileNames = paths.map(p => p.split('/').pop()).join(', ');
                    let fileUploadSelector = 'input[type="file"]';
                    let fileUploadAlts: any[] = [];
                    if (ref) {
                        const fuSel = await getCssSelectorByRef(ref, getElementDescFromSnapshot(ref));
                        fileUploadSelector = fuSel.selector;
                        fileUploadAlts = fuSel.selector_alternatives;
                    }
                    recordedAction = {
                        type: 'file_upload' as any,
                        selector: fileUploadSelector,
                        selector_alternatives: fileUploadAlts,
                        value: fileNames,
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `파일 업로드 완료: ${fileNames}` : `Failed: ${result.error}`,
                        recordedAction,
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
    }, [getElementDescFromSnapshot, getCssSelectorByRef]);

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

    // ─── 시나리오 정리 (실패/중복 액션 제거) ───

    const cleanupActions = useCallback(() => {
        setActions(prev => {
            if (prev.length === 0) return prev;
            const cleaned: Partial<RecordedAction>[] = [];

            for (let i = 0; i < prev.length; i++) {
                const action = prev[i];

                // 0. 탐색 전용 액션 제거 (시나리오 재생에 불필요)
                // snapshot, screenshot, focused_snapshot, tab_list, hover, wait는 UI 상태를 바꾸지 않음
                const exploratoryTypes = ['snapshot', 'screenshot', 'focused_snapshot', 'tab_list', 'hover'];
                if (exploratoryTypes.includes(action.type as string)) {
                    continue;
                }

                // 0.5. 짧은 wait 제거 (1초 이하는 불필요)
                if (action.type === 'wait' && action.value && parseInt(action.value) <= 1000) {
                    continue;
                }

                // 1. 연속 중복 navigate 제거 (마지막 것만 유지)
                if (action.type === 'navigate' && i + 1 < prev.length && prev[i + 1].type === 'navigate') {
                    continue;
                }

                // 2. 연속 동일 click 제거 (같은 selector에 대한 중복 클릭)
                if (action.type === 'click' && i + 1 < prev.length && prev[i + 1].type === 'click' &&
                    action.selector === prev[i + 1].selector) {
                    continue;
                }

                // 3. 빈 type 제거 (값이 없는 입력)
                if (action.type === 'type' && !action.value) {
                    continue;
                }

                // 4. 같은 필드에 연속 type → 마지막 값만 유지
                if (action.type === 'type' && i + 1 < prev.length && prev[i + 1].type === 'type' &&
                    action.selector === prev[i + 1].selector) {
                    continue;
                }

                // 5. press_key "Escape" 제거 (팝업 닫기용 — 시나리오 재생에 불필요)
                if (action.type === 'press_key' && action.value === 'Escape') {
                    continue;
                }

                cleaned.push(action);
            }

            console.log(`[AgentBuilder] Scenario cleanup: ${prev.length} → ${cleaned.length} actions`);
            return cleaned;
        });
    }, []);

    // ─── 실행 중 메시지 큐 ───

    const queueMessage = useCallback((msg: string) => {
        queuedMessageRef.current = msg;
    }, []);

    // ─── 메시지 전송 (에이전트 루프) ───

    const sendMessage = useCallback(async (userMessage: string) => {
        if (isProcessing) return;

        setIsProcessing(true);
        abortRef.current = new AbortController();
        stopRef.current = false;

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
            let textOnlyRetries = 0;   // 보고서 모드 재시도 카운터
            let totalRounds = 0;       // 전체 라운드 카운터 (pause 후에도 유지)

            // 외부 루프: MAX_ROUNDS 도달 후 human 응답 시 다시 시작
            outerLoop: while (true) {

            for (let round = 0; round < MAX_ROUNDS; round++, totalRounds++) {
                // 라운드 카운터 업데이트
                setCurrentRound(totalRounds + 1);

                // 큐에 대기 중인 사용자 메시지 주입
                if (queuedMessageRef.current) {
                    const injectedMsg: ChatMessage = {
                        id: `msg_${Date.now()}_inject`,
                        role: 'user',
                        content: queuedMessageRef.current,
                        timestamp: new Date(),
                    };
                    conversationRef.current = [...conversationRef.current, injectedMsg];
                    setMessages([...conversationRef.current]);
                    queuedMessageRef.current = null;
                }

                // 중지/일시정지 요청 확인
                if (stopRef.current === 'stop') {
                    const stopMsg: ChatMessage = {
                        id: `msg_${Date.now()}_stopped`,
                        role: 'system',
                        content: '처리가 중지되었습니다.',
                        timestamp: new Date(),
                    };
                    conversationRef.current = [...conversationRef.current, stopMsg];
                    setMessages([...conversationRef.current]);
                    break outerLoop;
                }
                if (stopRef.current === 'pause') {
                    stopRef.current = false;
                    const pauseMsg: ChatMessage = {
                        id: `msg_${Date.now()}_paused`,
                        role: 'assistant',
                        content: '일시정지되었습니다. 브라우저에서 직접 작업한 후 계속 버튼을 눌러주세요.',
                        timestamp: new Date(),
                    };
                    conversationRef.current = [...conversationRef.current, pauseMsg];
                    setMessages([...conversationRef.current]);

                    const userResponse = await pauseForHuman();
                    const resumeMsg = buildResumeContext(userResponse);
                    conversationRef.current = [...conversationRef.current, resumeMsg];
                    setMessages([...conversationRef.current]);
                    continue;
                }

                // 1. LLM 호출
                const llmResponse = await callLLM(conversationRef.current);

                // 2. 응답 파싱
                const { text, actions: browserActions } = parseResponse(llmResponse);

                if (browserActions.length === 0) {
                    // [NEED_HELP] 마커 감지 → 사용자 수동 조작 모드
                    if (text.includes(NEED_HELP_MARKER)) {
                        const helpText = text.replace(NEED_HELP_MARKER, '').trim();
                        const helpMsg: ChatMessage = {
                            id: `msg_${Date.now()}_help_${round}`,
                            role: 'assistant',
                            content: helpText || '도움이 필요합니다. 브라우저에서 직접 작업해주세요.',
                            timestamp: new Date(),
                        };
                        conversationRef.current = [...conversationRef.current, helpMsg];
                        setMessages([...conversationRef.current]);

                        // 일시정지: 사용자 수동 조작 대기
                        const userResponse = await pauseForHuman();

                        // 재개: 수동 액션 컨텍스트 + LLM 루프 continue
                        const resumeMsg = buildResumeContext(userResponse);
                        conversationRef.current = [...conversationRef.current, resumeMsg];
                        setMessages([...conversationRef.current]);
                        continue;
                    }

                    // 보고서 모드 감지: round > 0이고 action 없이 텍스트 → 최대 2번 재시도
                    // (LLM이 "정리하겠습니다", "요약" 등 보고서를 쓰다가 action을 빠뜨린 경우)
                    if (round > 0 && round < MAX_ROUNDS - 1 && textOnlyRetries < 2) {
                        textOnlyRetries++;
                        const nudgeMsg: ChatMessage = {
                            id: `msg_${Date.now()}_nudge`,
                            role: 'user',
                            content: '작업이 아직 남아있다면 <action> 태그로 다음 작업을 실행하세요. 모든 작업이 완료되었다면 간단히 완료 보고만 하세요.',
                            timestamp: new Date(),
                        };
                        // 현재 assistant 응답도 기록
                        const partialMsg: ChatMessage = {
                            id: `msg_${Date.now()}_${round}`,
                            role: 'assistant',
                            content: text,
                            timestamp: new Date(),
                        };
                        conversationRef.current = [...conversationRef.current, partialMsg, nudgeMsg];
                        setMessages([...conversationRef.current]);
                        continue;
                    }

                    // 액션 없이 텍스트만 반환 → 자동 종료 대신 human-in-the-loop 진입
                    // 사용자가 "계속해"하면 이어서 작업, 아니면 자연스럽게 종료
                    const assistantMsg: ChatMessage = {
                        id: `msg_${Date.now()}_${round}`,
                        role: 'assistant',
                        content: text + '\n\n추가 작업이 필요하면 계속 버튼을 누르거나 메시지를 입력해주세요.',
                        timestamp: new Date(),
                    };
                    conversationRef.current = [...conversationRef.current, assistantMsg];
                    setMessages([...conversationRef.current]);

                    // human-in-the-loop: 사용자가 추가 지시를 줄 수 있음
                    const userResponse = await pauseForHuman();
                    const resumeMsg = buildResumeContext(userResponse);
                    conversationRef.current = [...conversationRef.current, resumeMsg];
                    setMessages([...conversationRef.current]);
                    textOnlyRetries = 0; // 리셋
                    continue;
                }

                // 무한 루프 감지: 같은 도구 조합이 연속으로 반복되면 일시정지
                const toolSignature = browserActions.map(a => `${a.tool}:${JSON.stringify(a.args)}`).join('|');
                if (toolSignature === lastToolSignature) {
                    sameSignatureCount++;
                    if (sameSignatureCount >= 2) {
                        // 3번째 동일 액션 → 사용자에게 수동 조작 요청
                        const stuckMsg: ChatMessage = {
                            id: `msg_${Date.now()}_stuck`,
                            role: 'assistant',
                            content: '같은 작업이 반복되어 일시정지합니다. 브라우저에서 직접 조작한 후 완료 버튼을 클릭해주세요.',
                            timestamp: new Date(),
                        };
                        conversationRef.current = [...conversationRef.current, stuckMsg];
                        setMessages([...conversationRef.current]);

                        // 일시정지: 사용자 수동 조작 대기
                        const userResponse = await pauseForHuman();
                        const resumeMsg = buildResumeContext(userResponse);
                        conversationRef.current = [...conversationRef.current, resumeMsg];
                        setMessages([...conversationRef.current]);
                        sameSignatureCount = 0;
                        lastToolSignature = '';
                        continue;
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
                            selector_alternatives: result.recordedAction.selector_alternatives || [],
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

                // 각 라운드 끝에서도 pause 체크 (액션 실행 후 즉시 반응)
                if (stopRef.current === 'pause') {
                    stopRef.current = false;
                    const pauseMsg: ChatMessage = {
                        id: `msg_${Date.now()}_paused`,
                        role: 'assistant',
                        content: '일시정지되었습니다. 브라우저에서 직접 작업한 후 계속 버튼을 눌러주세요.',
                        timestamp: new Date(),
                    };
                    conversationRef.current = [...conversationRef.current, pauseMsg];
                    setMessages([...conversationRef.current]);

                    const userResponse = await pauseForHuman();
                    const resumeMsg = buildResumeContext(userResponse);
                    conversationRef.current = [...conversationRef.current, resumeMsg];
                    setMessages([...conversationRef.current]);
                    // continue → 다음 라운드에서 LLM 재호출
                }
                if (stopRef.current === 'stop') {
                    const stopMsg2: ChatMessage = {
                        id: `msg_${Date.now()}_stopped`,
                        role: 'system',
                        content: '처리가 중지되었습니다.',
                        timestamp: new Date(),
                    };
                    conversationRef.current = [...conversationRef.current, stopMsg2];
                    setMessages([...conversationRef.current]);
                    break outerLoop;
                }
            } // end for

            // MAX_ROUNDS 도달 시 완전 종료 대신 human-in-the-loop 진입
            if (stopRef.current) {
                break outerLoop;
            }
            const maxRoundMsg: ChatMessage = {
                id: `msg_${Date.now()}_maxround`,
                role: 'assistant',
                content: `${MAX_ROUNDS}라운드가 완료되었습니다. 추가 작업이 필요하면 계속 버튼을 누르거나 메시지를 입력해주세요.`,
                timestamp: new Date(),
            };
            conversationRef.current = [...conversationRef.current, maxRoundMsg];
            setMessages([...conversationRef.current]);

            const userResponse = await pauseForHuman();
            const resumeMsg = buildResumeContext(userResponse);
            conversationRef.current = [...conversationRef.current, resumeMsg];
            setMessages([...conversationRef.current]);
            // continue outerLoop → for 루프 재시작 (MAX_ROUNDS 리셋)

            } // end while (outerLoop)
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
            setCurrentRound(0);
            // 로딩 메시지 제거
            setMessages(prev => prev.filter(m => !m.isLoading));
            // 시나리오 자동 정리 (실패/중복 액션 제거)
            cleanupActions();
        }
    }, [isProcessing, callLLM, parseResponse, executeBrowserAction, pauseForHuman, buildResumeContext, cleanupActions]);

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

    // ─── 중지 ───

    const stopProcessing = useCallback(() => {
        stopRef.current = 'stop';
        abortRef.current?.abort();
    }, []);

    const pauseProcessing = useCallback(() => {
        stopRef.current = 'pause';
    }, []);

    // ─── 초기화 ───

    const clearChat = useCallback(() => {
        conversationRef.current = [];
        setMessages([]);
        setActions([]);
        // 새 세션을 위해 interaction_id 재생성
        interactionIdRef.current = `agent_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    }, []);

    // ─── 시나리오 검증 (LLM에게 액션 + 대화 맥락 전달하여 검토/수정) ───

    const validateActions = useCallback(async () => {
        if (isValidating || actions.length === 0) return;
        setIsValidating(true);

        try {
            // 액션 목록을 간결한 형태로 직렬화
            const actionsSummary = actions.map((a, i) => {
                const parts = [`${i + 1}. [${a.type}]`];
                if (a.selector) parts.push(`selector="${a.selector}"`);
                if (a.url) parts.push(`url="${a.url}"`);
                if (a.value) parts.push(`value="${a.value}"`);
                if (a.element_tag) parts.push(`tag=${a.element_tag}`);
                if (a.element_text) parts.push(`text="${a.element_text}"`);
                return parts.join(' ');
            }).join('\n');

            // 사용자의 원래 요청 추출 (첫 번째 user 메시지들)
            const userRequests = conversationRef.current
                .filter(m => m.role === 'user')
                .map(m => m.content)
                .slice(0, 5) // 최대 5개 요청
                .join('\n---\n');

            // 대화 맥락 요약 (실패/재시도 패턴 감지를 위해)
            const chatContext = conversationRef.current
                .filter(m => m.role === 'assistant' || m.role === 'tool')
                .map(m => {
                    if (m.role === 'tool') {
                        // 실패 메시지 추출
                        const lines = m.content.split('\n');
                        const failures = lines.filter(l => l.includes('Failed') || l.includes('Error') || l.includes('실패'));
                        if (failures.length > 0) return `[실패] ${failures.join('; ')}`;
                        return null;
                    }
                    // 어시스턴트의 시도/재시도 메시지
                    if (m.content.length > 200) return m.content.substring(0, 200) + '...';
                    return m.content;
                })
                .filter(Boolean)
                .slice(-30) // 최근 30개만
                .join('\n');

            const validatePrompt = `아래는 AI 에이전트가 브라우저를 조작하며 기록한 시나리오 액션 목록입니다.
이 시나리오는 재실행(replay)을 위해 저장됩니다. 실패했거나 불필요한 액션을 정리하여 **완전한 시나리오**를 만들어주세요.

## 사용자가 요청한 작업
${userRequests || '(요청 내용 없음)'}

## 현재 액션 목록
${actionsSummary}

## 에이전트 실행 맥락 (실패/재시도 기록)
${chatContext || '(맥락 없음)'}

## 검증 및 정리 항목 (중요도 순)
1. **사용자 요청 부합 여부**: 위 사용자 요청의 모든 단계가 액션에 포함되어 있는지 확인. 누락된 단계가 있으면 summary에 경고
2. **실패 후 재시도 패턴**: 같은 작업을 여러 번 시도한 경우, 성공한 마지막 시도만 남기고 실패한 시도들은 모두 제거
3. **탐색/시행착오 액션**: 에이전트가 올바른 요소를 찾기 위해 시도한 탐색 클릭, 잘못된 메뉴 클릭 등 제거
4. **중복 액션**: 같은 요소에 대한 연속 클릭, 같은 값 입력 반복
5. **불필요한 액션**: 최종 목적에 기여하지 않는 액션 (Escape 키, 빈 입력, 불필요한 페이지 이동 등)
6. **셀렉터 문제**: selector가 비어있거나 접근성 트리 설명(예: "- textbox", "- generic")으로 되어있는 경우 → 제거 또는 경고
7. **누락된 대기**: 페이지 전환, AJAX 요청 후 대기가 필요한 경우

## 목표
입력된 액션들에서 **성공적으로 완료된 최소한의 액션 시퀀스**만 남겨서, 사용자가 요청한 작업을 처음부터 재실행하면 동일한 결과를 얻을 수 있는 깨끗한 시나리오를 만드세요.

## 응답 형식
반드시 아래 JSON 형식으로만 응답하세요. 설명 텍스트 없이 JSON만:
\`\`\`json
{
  "changes": [
    {"action": "remove", "index": 5, "reason": "실패한 클릭 시도 (이후 #7에서 성공)"},
    {"action": "remove", "index": 6, "reason": "실패 후 재시도 과정의 탐색 클릭"},
    {"action": "remove", "index": 12, "reason": "불필요한 Escape 키"},
    {"action": "modify", "index": 3, "field": "value", "newValue": "수정값", "reason": "오타 수정"},
    {"action": "add_wait", "after_index": 4, "ms": 2000, "reason": "페이지 로드 대기"}
  ],
  "missing_steps": ["저장 버튼 클릭이 누락됨"],
  "summary": "변경 사항 요약 (1-2문장). 누락된 단계가 있으면 여기에 명시"
}
\`\`\`
변경이 없으면: \`{"changes": [], "missing_steps": [], "summary": "문제 없음"}\``;

            // LLM 호출 (기존 callLLM과 동일한 워크플로우 사용)
            const validateConversation: ChatMessage[] = [
                {
                    id: `msg_validate_${Date.now()}`,
                    role: 'user',
                    content: validatePrompt,
                    timestamp: new Date(),
                },
            ];
            const response = await callLLM(validateConversation);

            // JSON 추출
            const jsonMatch = response.match(/```json\s*([\s\S]*?)```/) || response.match(/\{[\s\S]*"changes"[\s\S]*\}/);
            let parsed: { changes: any[]; missing_steps?: string[]; summary: string };
            try {
                const jsonStr = jsonMatch ? (jsonMatch[1] || jsonMatch[0]) : response;
                parsed = JSON.parse(jsonStr.trim());
            } catch {
                // JSON 파싱 실패 시 응답 그대로 표시
                const msg: ChatMessage = {
                    id: `msg_validate_result_${Date.now()}`,
                    role: 'assistant',
                    content: `검증 결과:\n${response}`,
                    timestamp: new Date(),
                };
                conversationRef.current = [...conversationRef.current, msg];
                setMessages([...conversationRef.current]);
                return;
            }

            if (!parsed.changes || parsed.changes.length === 0) {
                const msg: ChatMessage = {
                    id: `msg_validate_ok_${Date.now()}`,
                    role: 'assistant',
                    content: `검증 완료: ${parsed.summary || '문제 없음'}`,
                    timestamp: new Date(),
                };
                conversationRef.current = [...conversationRef.current, msg];
                setMessages([...conversationRef.current]);
                return;
            }

            // 변경 사항 적용
            setActions(prev => {
                let updated = [...prev];
                const removeIndices = new Set<number>();
                const addWaits: { afterIndex: number; ms: number }[] = [];

                for (const change of parsed.changes) {
                    const idx = (change.index ?? change.after_index ?? 0) - 1; // 1-based → 0-based

                    if (change.action === 'remove' && idx >= 0 && idx < updated.length) {
                        removeIndices.add(idx);
                    } else if (change.action === 'modify' && idx >= 0 && idx < updated.length && change.field) {
                        (updated[idx] as any)[change.field] = change.newValue;
                    } else if (change.action === 'add_wait' && idx >= 0) {
                        addWaits.push({ afterIndex: idx, ms: change.ms || 2000 });
                    }
                }

                // 삭제 적용 (역순)
                updated = updated.filter((_, i) => !removeIndices.has(i));

                // wait 추가 (역순으로 삽입하여 인덱스 밀림 방지)
                addWaits.sort((a, b) => b.afterIndex - a.afterIndex);
                for (const w of addWaits) {
                    const insertAt = Math.min(w.afterIndex + 1, updated.length);
                    updated.splice(insertAt, 0, {
                        action_id: `action_${Date.now()}_wait_${Math.random().toString(36).substr(2, 5)}`,
                        type: 'wait',
                        value: String(w.ms),
                        timestamp: new Date().toISOString(),
                        selector_alternatives: [],
                        wait_after: 0,
                        only_if_confirmed: false,
                        in_loop: false,
                    });
                }

                console.log(`[AgentBuilder] Validate: ${prev.length} → ${updated.length} actions (${parsed.changes.length} changes)`);
                return updated;
            });

            // 검증 결과 채팅에 표시
            const changeDesc = parsed.changes.map(c => {
                if (c.action === 'remove') return `- 삭제 #${c.index}: ${c.reason}`;
                if (c.action === 'modify') return `- 수정 #${c.index} ${c.field}: ${c.reason}`;
                if (c.action === 'add_wait') return `- 대기 추가 (${c.ms}ms) #${c.after_index} 이후: ${c.reason}`;
                return `- ${c.action}: ${c.reason || ''}`;
            }).join('\n');

            const missingWarning = parsed.missing_steps && parsed.missing_steps.length > 0
                ? `\n\n⚠️ 누락된 단계:\n${parsed.missing_steps.map(s => `- ${s}`).join('\n')}`
                : '';

            const resultMsg: ChatMessage = {
                id: `msg_validate_done_${Date.now()}`,
                role: 'assistant',
                content: `검증 완료 (${parsed.changes.length}건 수정):\n${changeDesc}${missingWarning}\n\n${parsed.summary || ''}`,
                timestamp: new Date(),
            };
            conversationRef.current = [...conversationRef.current, resultMsg];
            setMessages([...conversationRef.current]);
        } catch (error) {
            const errMsg: ChatMessage = {
                id: `msg_validate_err_${Date.now()}`,
                role: 'system',
                content: `검증 오류: ${error instanceof Error ? error.message : String(error)}`,
                timestamp: new Date(),
            };
            conversationRef.current = [...conversationRef.current, errMsg];
            setMessages([...conversationRef.current]);
        } finally {
            setIsValidating(false);
        }
    }, [isValidating, actions, callLLM]);

    // ─── 엑셀 루프 변환 (액션을 엑셀 컬럼 기반 반복으로 변환) ───

    const convertToExcelLoop = useCallback(async (excelColumns?: string[]) => {
        if (isConvertingLoop || actions.length === 0) return;
        setIsConvertingLoop(true);

        try {
            // 1. 엑셀 컬럼 정보 확보
            let columns: string[] = excelColumns || [];

            if (columns.length === 0) {
                // 워크플로우에 연결된 파일에서 컬럼 정보 조회 시도
                try {
                    const fileList = await listTableDataFiles(interactionIdRef.current);
                    if (fileList.success && fileList.files.length > 0) {
                        // 첫 번째 엑셀 파일의 컬럼 가져오기
                        const excelFile = fileList.files.find(f =>
                            f.filename.endsWith('.xlsx') || f.filename.endsWith('.xls') || f.filename.endsWith('.csv')
                        );
                        if (excelFile) {
                            // 파일의 첫 행에서 컬럼명 읽기 — scenarioRecorderAPI 사용
                            const colResponse = await apiClient(
                                `${API_BASE_URL}/api/scenario-recorder/excel/${encodeURIComponent(excelFile.filename)}/columns`
                            );
                            if (colResponse.ok) {
                                const colData = await colResponse.json();
                                columns = colData.columns || [];
                            }
                        }
                    }
                } catch (e) {
                    console.warn('[AgentBuilder] Failed to fetch excel columns from workflow files:', e);
                }
            }

            // 컬럼을 못 가져왔으면 LLM에게 액션 값에서 추론하도록 요청
            const columnsInfo = columns.length > 0
                ? `\n\n## 엑셀 파일 컬럼 목록\n${columns.map(c => `- ${c}`).join('\n')}`
                : '\n\n## 엑셀 컬럼 정보 없음\n엑셀 파일 컬럼 정보가 없습니다. 액션의 값과 컨텍스트를 분석하여 반복 대상 액션을 식별하고, 적절한 컬럼명을 제안하세요.';

            // 2. 액션 목록 직렬화
            const actionsSummary = actions.map((a, i) => {
                const parts = [`${i + 1}. [${a.type}]`];
                if (a.selector) parts.push(`selector="${a.selector}"`);
                if (a.url) parts.push(`url="${a.url}"`);
                if (a.value) parts.push(`value="${a.value}"`);
                if (a.element_tag) parts.push(`tag=${a.element_tag}`);
                if (a.element_text) parts.push(`text="${a.element_text}"`);
                if (a.value_type) parts.push(`value_type=${a.value_type}`);
                return parts.join(' ');
            }).join('\n');

            // 3. LLM에게 엑셀 루프 변환 요청
            const convertPrompt = `아래는 브라우저 자동화 시나리오의 액션 목록입니다.
이 시나리오를 엑셀 데이터 기반 반복 시나리오로 변환하세요.

## 현재 액션 목록
${actionsSummary}
${columnsInfo}

## 변환 규칙
1. **반복 대상 식별**: 엑셀 행마다 반복 실행해야 하는 액션을 찾으세요.
   - 상품코드 입력, 수량 입력, 금액 입력 등 데이터 입력 액션
   - 검색/조회 클릭, Enter 키 등 데이터 입력과 연관된 액션
2. **비반복 액션**: 로그인, 메뉴 이동, 초기 설정 등 한 번만 실행하는 액션은 제외
3. **value_key 매핑**: 각 반복 액션의 값이 어떤 엑셀 컬럼에 대응하는지 지정
   - 컬럼명이 있으면 매칭, 없으면 적절한 컬럼명 제안
4. **loop_start_index**: 반복이 시작되는 액션의 인덱스 (1-based)

## 응답 형식
반드시 아래 JSON 형식으로만 응답하세요:
\`\`\`json
{
  "loop_actions": [
    {"index": 15, "value_key": "상품코드", "reason": "상품코드 입력 필드"},
    {"index": 17, "value_key": "수량", "reason": "배송예정량 입력"},
    {"index": 18, "value_key": "", "reason": "Enter 키 (반복에 포함되지만 엑셀 값 불필요)"}
  ],
  "loop_start_index": 14,
  "loop_end_index": 20,
  "suggested_columns": ["상품코드", "수량"],
  "summary": "상품코드 입력 → 수량 입력 → Enter 반복 구간 설정"
}
\`\`\`
반복 대상이 없으면: \`{"loop_actions": [], "summary": "반복 대상 액션 없음"}\``;

            const convertConversation: ChatMessage[] = [
                {
                    id: `msg_convert_${Date.now()}`,
                    role: 'user',
                    content: convertPrompt,
                    timestamp: new Date(),
                },
            ];
            const response = await callLLM(convertConversation);

            // 4. JSON 추출 및 파싱
            const jsonMatch = response.match(/```json\s*([\s\S]*?)```/) || response.match(/\{[\s\S]*"loop_actions"[\s\S]*\}/);
            let parsed: {
                loop_actions: { index: number; value_key: string; reason: string }[];
                loop_start_index?: number;
                loop_end_index?: number;
                suggested_columns?: string[];
                summary: string;
            };
            try {
                const jsonStr = jsonMatch ? (jsonMatch[1] || jsonMatch[0]) : response;
                parsed = JSON.parse(jsonStr.trim());
            } catch {
                const msg: ChatMessage = {
                    id: `msg_convert_result_${Date.now()}`,
                    role: 'assistant',
                    content: `엑셀 루프 변환 결과:\n${response}`,
                    timestamp: new Date(),
                };
                conversationRef.current = [...conversationRef.current, msg];
                setMessages([...conversationRef.current]);
                return;
            }

            if (!parsed.loop_actions || parsed.loop_actions.length === 0) {
                const msg: ChatMessage = {
                    id: `msg_convert_none_${Date.now()}`,
                    role: 'assistant',
                    content: `엑셀 루프 변환: ${parsed.summary || '반복 대상 액션을 찾지 못했습니다.'}`,
                    timestamp: new Date(),
                };
                conversationRef.current = [...conversationRef.current, msg];
                setMessages([...conversationRef.current]);
                return;
            }

            // 5. 액션에 in_loop, value_type, value_key 적용
            const loopStart = (parsed.loop_start_index || parsed.loop_actions[0].index) - 1; // 0-based
            const loopEnd = (parsed.loop_end_index || parsed.loop_actions[parsed.loop_actions.length - 1].index) - 1;
            const loopActionIndices = new Map(
                parsed.loop_actions.map(la => [la.index - 1, la]) // 0-based
            );

            setActions(prev => {
                const updated = prev.map((action, i) => {
                    const loopInfo = loopActionIndices.get(i);

                    if (loopInfo) {
                        // 엑셀 컬럼 매핑 액션
                        return {
                            ...action,
                            in_loop: true,
                            value_type: loopInfo.value_key ? 'excel_column' as const : action.value_type,
                            value_key: loopInfo.value_key || undefined,
                        };
                    } else if (i >= loopStart && i <= loopEnd) {
                        // 루프 구간 내 비매핑 액션 (클릭, 대기 등) — 반복에 포함
                        return { ...action, in_loop: true };
                    }

                    // 루프 구간 외 — in_loop: false 유지
                    return action;
                });

                console.log(`[AgentBuilder] Excel loop: ${parsed.loop_actions.length} actions mapped, range [${loopStart + 1}-${loopEnd + 1}]`);
                return updated;
            });

            // 6. 결과 채팅 표시
            const actionDesc = parsed.loop_actions.map(la =>
                `- #${la.index}: ${la.value_key ? `엑셀 컬럼 "${la.value_key}"` : '반복 포함'} — ${la.reason}`
            ).join('\n');

            const suggestedCols = parsed.suggested_columns?.length
                ? `\n\n필요한 엑셀 컬럼: ${parsed.suggested_columns.join(', ')}`
                : '';

            const resultMsg: ChatMessage = {
                id: `msg_convert_done_${Date.now()}`,
                role: 'assistant',
                content: `엑셀 루프 변환 완료 (${parsed.loop_actions.length}개 액션):\n${actionDesc}${suggestedCols}\n\n${parsed.summary || ''}`,
                timestamp: new Date(),
            };
            conversationRef.current = [...conversationRef.current, resultMsg];
            setMessages([...conversationRef.current]);
        } catch (error) {
            const errMsg: ChatMessage = {
                id: `msg_convert_err_${Date.now()}`,
                role: 'system',
                content: `엑셀 루프 변환 오류: ${error instanceof Error ? error.message : String(error)}`,
                timestamp: new Date(),
            };
            conversationRef.current = [...conversationRef.current, errMsg];
            setMessages([...conversationRef.current]);
        } finally {
            setIsConvertingLoop(false);
        }
    }, [isConvertingLoop, actions, callLLM]);

    return {
        messages,
        actions,
        isProcessing,
        isValidating,
        isConvertingLoop,
        isBrowserOpen,
        currentUrl,
        isWaitingForHuman,
        sendMessage,
        startBrowser,
        closeBrowser,
        clearChat,
        cleanupActions,
        validateActions,
        convertToExcelLoop,
        resumeFromHuman,
        currentRound,
        maxRounds: MAX_ROUNDS,
        queueMessage,
        stopProcessing,
        pauseProcessing,
    };
}
