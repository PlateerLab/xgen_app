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
    isWaitingForHuman: boolean;
    sendMessage: (message: string) => Promise<void>;
    startBrowser: (url: string) => Promise<void>;
    closeBrowser: () => Promise<void>;
    clearChat: () => void;
    cleanupActions: () => void;
    resumeFromHuman: (additionalMessage?: string) => Promise<void>;
    stopProcessing: () => void;
}

// ─── Constants ───

const ACTION_REGEX = /<action>([\s\S]*?)<\/action>/g;
const MAX_ROUNDS = 15;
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

/** 스냅샷 최대 글자 수 */
const SNAPSHOT_MAX_CHARS = 30000;

/**
 * 스마트 스냅샷 트렁케이션 — 인터랙티브 요소 우선 보존
 * Nexacro 등 접근성 트리가 거대한 사이트에서 입력 필드/버튼/링크가 잘리지 않도록 한다.
 *
 * 전략:
 * 1. 전체 길이가 limit 이하면 그대로 반환
 * 2. 반복되는 메뉴/네비게이션 블록(treeitem, menuitem 연속 10개 이상) 접기
 * 3. 각 줄을 "인터랙티브"와 "구조"로 분류하여 구조 줄 압축
 * 4. 그래도 부족하면 인터랙티브 요소만 보존
 */
function smartTruncateSnapshot(header: string, body: string, limit: number): string {
    const full = header + body;
    if (full.length <= limit) return full;

    let lines = body.split('\n');

    // Phase -1: 불필요 영역 블록 제거 (로그인 폼, 공지사항, 푸터, 저작권 등)
    // 이미 로그인 완료 후에는 로그인 영역, 공지사항/푸터가 snapshot 공간만 차지
    lines = removeIrrelevantBlocks(lines);

    // Phase 0: 반복되는 메뉴/트리 블록을 접기 (Nexacro 좌측 메뉴 대응)
    // treeitem/menuitem이 연속 8개 이상이면 처음 3개 + "... (N개 생략)" + 마지막 2개로 축약
    lines = collapseRepeatingBlocks(lines);

    // Phase 0.5: img 버튼에 인접 textbox 라벨 주석 추가
    // "img "btn_popup00" [ref=e1506]" → "img "btn_popup00" [ref=e1506] (← 상품코드 검색)"
    lines = annotateImgButtons(lines);

    // 인터랙티브 요소 패턴
    const interactivePattern = /\b(textbox|button|link|combobox|checkbox|radio|menuitem|option|tab\s|slider|spinbutton|searchbox|switch)\b/i;
    const hasRefPattern = /\[ref=\w+\]/;

    type LineInfo = { text: string; interactive: boolean; index: number };
    const lineInfos: LineInfo[] = lines.map((text, index) => {
        const trimmed = text.trim();
        const interactive = interactivePattern.test(trimmed) ||
            (hasRefPattern.test(trimmed) && !/^\s*-?\s*(generic|group|region|separator|paragraph|img|banner|navigation|contentinfo|complementary|main|article|section)\b/i.test(trimmed));
        return { text, interactive, index };
    });

    // Phase 1: 구조 줄을 압축
    const compressed = lineInfos.map(info => {
        if (info.interactive) return info.text;
        const trimmed = info.text.trim();
        if (!trimmed) return '';
        if (/^\s*-?\s*heading\b/i.test(info.text)) return info.text;
        const indent = info.text.match(/^(\s*)/)?.[1] || '';
        if (hasRefPattern.test(trimmed)) return `${indent}${trimmed.substring(0, 60)}`;
        const label = trimmed.substring(0, 40);
        return `${indent}${label}${trimmed.length > 40 ? '...' : ''}`;
    });

    const compressedResult = header + compressed.join('\n');
    if (compressedResult.length <= limit) return compressedResult;

    // Phase 2: 인터랙티브 우선 보존 + 구조는 예산 내에서
    const interactiveLines = lineInfos.filter(l => l.interactive).map(l => l.text);
    const budget = limit - header.length - 200;
    const kept: string[] = [];
    let usedChars = 0;

    for (const info of lineInfos) {
        const lineLen = info.text.length + 1;
        if (info.interactive) {
            kept.push(info.text);
            usedChars += lineLen;
        } else if (usedChars + lineLen < budget * 0.6) {
            const trimmed = info.text.trim();
            if (trimmed) {
                const short = info.text.substring(0, 80);
                kept.push(short);
                usedChars += short.length + 1;
            }
        }
    }

    const finalResult = header + kept.join('\n');
    if (finalResult.length <= limit) return finalResult;

    // Phase 3: 인터랙티브 라인만
    const interOnly = header + interactiveLines.join('\n');
    if (interOnly.length <= limit) {
        return interOnly + '\n\n[... structural elements omitted ...]';
    }
    return interOnly.substring(0, limit - 50) + '\n\n[... truncated ...]';
}

/**
 * 불필요 영역 블록 제거
 * 로그인 완료 후 남아있는 로그인 폼, 공지사항, 푸터, 저작권 등 작업과 무관한 영역을 제거
 * nhescm.co.kr 기준으로 ~8000자 절약 가능
 */
function removeIrrelevantBlocks(lines: string[]): string[] {
    const result: string[] = [];
    // 제거 대상 키워드 패턴 (텍스트에 포함되면 해당 줄 + 하위 들여쓰기 줄 제거)
    const blockStartPatterns = [
        /Copyright\b/i,
        /개인정보처리방침/,
        /이용약관/,
        /고객만족\s*서비스/,
        /고객센터/,
        /부패행위신고센터/,
        /카카오톡\s*상담/,
        /모바일\s*앱\s*다운로드/,
        /긴급\s*SMS/,
        /관련사이트/,
        /서울특별시\s*서대문구/,
        /계약상담\s*자료실/,
        /원격지원/,
        /서비스\s*가입안내/,
    ];
    // 로그인 영역: ID/PW textbox + 로그인 버튼이 포함된 블록
    // "ID 저장", "아이디/비밀번호 찾기" 같은 텍스트가 있으면 로그인 영역
    const loginPatterns = [
        /ID\s*저장/,
        /아이디\/비밀번호\s*찾기/,
        /회원가입/,
    ];
    // 공지사항 영역
    const noticePatterns = [
        /공지사항/,
        /★★필독★★/,
        /미입고지체상금/,
        /서비스이용료\s*청구/,
        /전자세금계산서\s*전송/,
        /물품구매.*공급계약/,
        /협력업체\s*온라인/,
        /미입고\s*손해배상금/,
    ];
    // 하단 미확인건수 / 전자계약서 카운터 영역
    const counterPatterns = [
        /반품확인서\s*미작성/,
        /검수\s*미확인\s*건수/,
        /세금계산서\s*역발행/,
        /수주\s*미확인\s*건수/,
        /배송예정서\s*미작성/,
        /반품\s*미확인\s*건수/,
        /전자계약서\s*(진행|완료|만료)/,
        /미확인건수/,
    ];

    const allPatterns = [...blockStartPatterns, ...loginPatterns, ...noticePatterns, ...counterPatterns];

    let skipUntilIndent = -1; // 이 들여쓰기 이하일 때까지 스킵
    let skippedCount = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const indent = (line.match(/^(\s*)/)?.[1] || '').length;

        // 스킵 모드 중이면 하위 줄 제거
        if (skipUntilIndent >= 0) {
            if (indent > skipUntilIndent) {
                skippedCount++;
                continue;
            }
            // 같은 레벨이나 상위 → 스킵 해제
            skipUntilIndent = -1;
        }

        // 제거 대상 패턴 확인
        const isIrrelevant = allPatterns.some(p => p.test(line));
        if (isIrrelevant) {
            skipUntilIndent = indent;
            skippedCount++;
            continue;
        }

        result.push(line);
    }

    if (skippedCount > 0) {
        result.push(`\n[... ${skippedCount}줄 비작업 영역 제거됨 (로그인/공지/푸터) ...]`);
    }

    return result;
}

/**
 * img 버튼(돋보기 등)에 인접한 textbox/label 정보를 주석으로 추가
 * "img "btn_popup00" [ref=e1506]" 앞에 textbox가 있으면
 * → "img "btn_popup00" [ref=e1506] (← textbox "상품코드"의 검색 버튼)"
 * LLM이 어떤 버튼이 어떤 필드에 대응하는지 파악할 수 있게 한다.
 */
function annotateImgButtons(lines: string[]): string[] {
    const imgBtnPattern = /img\s+"btn_(popup|search|pup)/i;
    const textboxPattern = /textbox\b/i;
    const labelPattern = /generic\s+\[ref=\w+\]:\s*(.+)/;

    const result: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (imgBtnPattern.test(line) && /\[ref=\w+\]/.test(line)) {
            // 바로 위 1~3줄에서 textbox나 label 찾기
            let nearLabel = '';
            for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
                const prev = lines[j];
                if (textboxPattern.test(prev)) {
                    // textbox [ref=e2422] 또는 textbox "라벨" [ref=...] 에서 라벨 추출
                    const tbMatch = prev.match(/textbox(?:\s+"([^"]*)")?/);
                    nearLabel = tbMatch?.[1] || 'textbox';
                    break;
                }
                const lblMatch = prev.match(labelPattern);
                if (lblMatch) {
                    nearLabel = lblMatch[1].trim().substring(0, 30);
                    break;
                }
            }
            if (nearLabel) {
                result.push(`${line} (← "${nearLabel}" 검색 버튼)`);
            } else {
                result.push(line);
            }
        } else {
            result.push(line);
        }
    }
    return result;
}

/**
 * 접근성 트리에서 반복되는 블록(treeitem, menuitem 등) 접기
 * 연속 8개 이상의 같은 유형 요소가 동일 들여쓰기에 나타나면 축약
 */
function collapseRepeatingBlocks(lines: string[]): string[] {
    const result: string[] = [];
    const repeatablePattern = /^\s*-?\s*(treeitem|menuitem|listitem)\b/i;
    let runStart = -1;
    let runIndent = '';
    let runType = '';
    let runLines: string[] = [];

    const flushRun = () => {
        if (runLines.length < 8) {
            result.push(...runLines);
        } else {
            // 처음 3개 + 요약 + 마지막 2개
            result.push(...runLines.slice(0, 3));
            result.push(`${runIndent}  [... ${runLines.length - 5}개 ${runType} 생략 ...]`);
            result.push(...runLines.slice(-2));
        }
        runLines = [];
        runStart = -1;
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const match = line.match(repeatablePattern);
        if (match) {
            const indent = line.match(/^(\s*)/)?.[1] || '';
            const type = match[1].toLowerCase();
            if (runStart >= 0 && indent === runIndent && type === runType) {
                runLines.push(line);
                continue;
            }
            // 새 run 시작
            if (runStart >= 0) flushRun();
            runStart = i;
            runIndent = indent;
            runType = type;
            runLines = [line];
        } else {
            if (runStart >= 0) flushRun();
            result.push(line);
        }
    }
    if (runStart >= 0) flushRun();

    return result;
}

/**
 * evaluate 기반 폼 요소 추출 스크립트
 * Nexacro 같은 거대 접근성 트리에서 snapshot 대신
 * 현재 활성 영역의 입력 가능 요소만 빠르게 수집
 */
const FORM_ELEMENTS_SCRIPT = `(function() {
    var els = document.querySelectorAll('input:not([type="hidden"]), textarea, select, button, [role="textbox"], [role="button"], [role="combobox"], [role="checkbox"], [role="radio"], [role="listbox"]');
    var result = [];
    for (var i = 0; i < els.length && i < 60; i++) {
        var el = els[i];
        var rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        var info = {
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute('type') || '',
            name: el.getAttribute('name') || '',
            id: el.id || '',
            placeholder: el.getAttribute('placeholder') || '',
            ariaLabel: el.getAttribute('aria-label') || '',
            role: el.getAttribute('role') || '',
            value: (el.tagName === 'SELECT' ? el.options?.[el.selectedIndex]?.text : el.value) || '',
            disabled: el.disabled || false,
            visible: rect.width > 0 && rect.height > 0,
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            w: Math.round(rect.width),
            h: Math.round(rect.height)
        };
        result.push(info);
    }
    return JSON.stringify(result);
})()`;

/**
 * 배포된 워크플로우 ID
 * xgen-workflow에서 agent-xgen 노드가 포함된 워크플로우를 만들고 배포한 뒤,
 * 해당 워크플로우 ID를 여기에 설정합니다.
 *
 * 워크플로우 agent-xgen 노드에 아래 SYSTEM_PROMPT를 시스템 프롬프트로 설정 필요.
 */
const WORKFLOW_ID = process.env.NEXT_PUBLIC_AGENT_WORKFLOW_ID || '';

const SYSTEM_PROMPT = `당신은 브라우저 자동화 에이전트입니다. 사용자의 지시를 받으면 반드시 <action> 태그를 사용해서 브라우저를 직접 조작해야 합니다.

**절대로 텍스트로만 답변하지 마세요.** 사용자가 무언가를 하라고 하면, 반드시 <action> 태그로 실행하세요.
- "정리하겠습니다", "요약", "보고서" 같은 긴 텍스트는 쓰지 마세요.
- 작업 상태를 1~2문장으로 짧게 보고하고, 다음 <action>을 실행하세요.
- 모든 작업이 정말 완료된 경우에만 최종 결과를 2~3문장으로 짧게 보고하세요.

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
<action>{"tool": "snapshot"}</action> — 전체 페이지 접근성 트리 (항상 먼저!)
<action>{"tool": "focused_snapshot", "selector": "CSS선택자"}</action> — 특정 영역만 집중 탐색 (예: "#content", ".form-area", "iframe")
<action>{"tool": "screenshot"}</action> — 화면 캡처 + 페이지 텍스트 정보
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
6. 실행 후 결과를 1~2문장으로 짧게 설명하세요. 장문의 보고서를 쓰지 마세요.
7. "하겠습니다" 같은 말만 하지 말고, 실제로 <action>을 실행하세요.
8. navigate는 사용자가 명시적으로 다른 URL을 지정했을 때만 사용하세요.

## 중요: 스냅샷이 잘린 경우 대처법

스냅샷 결과에 "[... truncated ...]"이 있으면 페이지가 너무 커서 잘린 것입니다.
이 경우 **focused_snapshot**을 사용하세요:
- 로그인 폼: <action>{"tool": "focused_snapshot", "selector": "form"}</action>
- 메인 콘텐츠: <action>{"tool": "focused_snapshot", "selector": "#content"}</action>
- iframe 내부: <action>{"tool": "focused_snapshot", "selector": "iframe"}</action>
- 특정 영역: <action>{"tool": "focused_snapshot", "selector": ".work-area"}</action>

스냅샷 하단에 "[폼 요소 보충]" 정보가 있으면, 그곳에 입력 가능한 필드 목록이 있으니 참고하세요.

## 중요: 페이지 변화 감지 방법

클릭 후 도구 결과에 **"Current page:"** 정보가 포함됩니다. 이것을 잘 읽어서 페이지 변화를 확인하세요.

- **"Current page: {"title":"...", "url":"..."}"** → 페이지 타이틀이나 URL이 바뀌었으면 로그인/네비게이션이 성공한 것. 즉시 snapshot을 찍어서 새 페이지 구조를 확인하세요.
- **"popup tab(s) auto-closed"** → 클릭 후 팝업 탭이 자동으로 닫혔습니다. 메인 탭으로 돌아왔으므로 snapshot을 찍어 확인하세요.
- snapshot 결과에 **[Open tabs]** 정보가 포함됩니다. 탭이 여러 개면 원하는 탭으로 전환하세요.

## 중요: 동적 UI 처리 (Nexacro, SAP 등)

Nexacro/SAP 같은 엔터프라이즈 앱은 접근성 트리가 매우 큽니다:
- **좌측 메뉴 트리**가 스냅샷 대부분을 차지할 수 있습니다 → focused_snapshot으로 작업 영역만 보세요.
- **iframe 안에 실제 콘텐츠**가 있을 수 있습니다 → focused_snapshot에서 "iframe" 셀렉터를 사용하세요.
- **비밀번호 필드가 숨겨진 경우**: "비밀번호" 텍스트를 클릭하면 새 textbox가 나타날 수 있습니다. 이 경우 snapshot을 다시 찍어서 새로 나타난 ref 번호를 확인하세요.
- **메뉴 클릭 후 서브메뉴**: 메뉴를 클릭하면 하위 메뉴가 나타납니다. snapshot을 다시 찍어서 서브메뉴의 ref를 확인하세요.
- **ref 번호가 바뀌는 경우**: 페이지 변경이나 동적 로딩 후에는 ref 번호가 새로 할당됩니다. 반드시 snapshot을 다시 찍고 새 ref를 사용하세요.

## 중요: 검색 선택 필드 패턴

엔터프라이즈 시스템에서 textbox 옆에 돋보기/검색 버튼(img "btn_popup*", img "btn_search*" 등)이 있으면:
- **직접 값을 type + Enter 하면 안 됩니다!** 유효성 검사 에러가 발생합니다.
- 올바른 순서: textbox에 검색어 입력 → **옆의 검색 버튼(img) 클릭** → 팝업에서 결과 선택
- 돋보기 버튼이 여러 개일 때(btn_popup00, btn_popup01 등): **textbox 바로 옆에 있는 버튼**을 사용하세요. snapshot에서 textbox와 img의 순서를 확인하세요.
- 코드 입력 + Enter는 '발주처', '거래처' 같은 고유 코드 필드에서만 동작합니다.
- Alert가 감지되면 그 필드의 올바른 입력 방식을 다시 파악하세요.

## 중요: 팝업/오버레이 처리

클릭 실패 메시지에 "팝업/오버레이가 화면을 가리고 있습니다"가 나오면:
1. **press_key로 Escape를 먼저 시도**하세요.
2. Escape가 안 되면 **snapshot을 다시 찍어서** 팝업의 닫기/취소 버튼 ref를 찾아 클릭하세요.
3. 팝업 안에서 작업이 필요할 수도 있습니다 (검색 결과 선택 팝업 등).
4. 에러 메시지에 닫기 버튼 ID가 표시되면 해당 버튼을 찾아 클릭하세요.

## 중요: 반복 방지

- 같은 액션을 2번 이상 실행해도 화면이 안 바뀌면, 다른 접근 방법을 시도하세요.
- 로그인 후 같은 로그인 화면이 보인다면 → "Current page" 정보를 확인하세요. 타이틀이 바뀌었으면 실제로는 성공한 것일 수 있습니다.
- 3번 이상 같은 작업을 반복하지 마세요. 대신 사용자에게 상황을 보고하세요.
- **라운드를 아끼세요**: snapshot → 즉시 action 실행 → 결과 확인. 불필요한 snapshot 반복을 피하세요.

## 도움 요청 (Human-in-the-loop)

작업을 진행할 수 없는 상황이면 (CAPTCHA, OTP 인증, 복잡한 파일 업로드, 알 수 없는 UI 등):

[NEED_HELP]
도움이 필요한 이유를 간단히 설명하세요.

이렇게 하면 사용자가 직접 브라우저를 조작할 수 있는 시간이 주어집니다.
사용자가 완료하면 수행된 작업 내역과 함께 다음 지시가 전달됩니다.
[NEED_HELP] 태그와 함께 도움 요청 내용만 텍스트로 응답하세요 (action 태그 없이).

### 파일 업로드
<action>{"tool": "file_upload", "description": "업로드할 파일 설명"}</action> — 사용자에게 파일 선택 다이얼로그 표시

### 데이터 기반 자동화

파일 컨텍스트(엑셀/CSV 데이터)가 제공된 경우:
- 데이터의 각 행을 순서대로 처리하세요.
- 각 행에 대해: 값 입력 → 저장/제출 → 다음 행 반복.
- 데이터의 컬럼명과 브라우저 폼 필드를 매칭하여 자동 입력하세요.
- 한 행 처리 완료 후 반드시 snapshot으로 다음 상태를 확인하세요.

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
    const stopRef = useRef(false);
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
        await collectHumanActions(); // 마지막 수집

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

        // 대화 컨텍스트 슬라이딩 윈도우: 오래된 tool 결과 압축
        // 최근 KEEP_FULL_TOOL_RESULTS개의 tool 메시지만 전체 유지, 이전 것은 한 줄 요약
        const KEEP_FULL_TOOL_RESULTS = 3;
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
                // 오래된 assistant 메시지도 축약 (2000자 이상이면)
                const content = msg.content.length > 2000 && i < conversation.length - 4
                    ? msg.content.substring(0, 500) + '\n[... 이전 응답 축약 ...]'
                    : msg.content;
                parts.push(`어시스턴트: ${content}`);
            } else if (msg.role === 'tool') {
                if (oldToolIndices.has(i)) {
                    // 오래된 tool 결과는 첫 3줄만 (스냅샷 전체 데이터 제거)
                    const lines = msg.content.split('\n');
                    const summary = lines.slice(0, 3).join('\n');
                    parts.push(`도구 결과 (요약):\n${summary}\n[... 이전 도구 결과 축약 ...]`);
                } else {
                    parts.push(`도구 결과:\n${msg.content}`);
                }
            }
        }

        // 마지막에 action 태그 사용 리마인더 추가
        parts.push(`[리마인더] 반드시 <action>{"tool": "..."}</action> 형식으로 응답하세요. 텍스트만 응답하면 안 됩니다. snapshot의 ref 번호를 사용하세요. 클릭 결과의 "Current page" 정보를 확인하여 페이지 변화를 감지하세요. 페이지가 변경되었으면 snapshot을 다시 찍으세요. 작업이 남아있으면 반드시 <action> 태그를 포함하세요. 텍스트로만 답변하지 마세요.`);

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
                    let finalOutput = smartTruncateSnapshot(snapshotHeader, snapshotData, SNAPSHOT_MAX_CHARS);

                    // 스냅샷이 잘렸으면 evaluate 기반 폼 요소 보충 정보 추가
                    if (result.success && (snapshotHeader + snapshotData).length > SNAPSHOT_MAX_CHARS) {
                        try {
                            const formResult = await browserManager.evaluate(FORM_ELEMENTS_SCRIPT);
                            if (formResult.success && formResult.data) {
                                const raw = typeof formResult.data === 'string' ? formResult.data : JSON.stringify(formResult.data);
                                const elements = JSON.parse(raw);
                                if (Array.isArray(elements) && elements.length > 0) {
                                    const formSummary = elements
                                        .filter((el: any) => el.visible && !el.disabled)
                                        .map((el: any) => {
                                            const label = el.ariaLabel || el.placeholder || el.name || el.id || el.type || el.tag;
                                            const val = el.value ? ` [현재값: "${el.value.substring(0, 30)}"]` : '';
                                            return `  - ${el.role || el.tag}${el.type ? `[${el.type}]` : ''}: "${label}"${val} (${el.x},${el.y} ${el.w}x${el.h})`;
                                        })
                                        .join('\n');
                                    if (formSummary) {
                                        finalOutput += `\n\n[폼 요소 보충 - snapshot이 잘려서 evaluate로 추출]\n${formSummary}`;
                                    }
                                }
                            }
                        } catch { /* evaluate 실패 시 무시 */ }
                    }

                    return {
                        success: result.success,
                        output: result.success ? finalOutput : `Failed: ${result.error}`,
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

                    // 클릭 실패 시 원인 분석
                    if (!result.success) {
                        const errMsg = result.error || '';
                        let failureHint = '';
                        if (errMsg.includes('intercepts pointer events') || errMsg.includes('Timeout')) {
                            // 팝업/오버레이가 가리고 있음 → evaluate로 감지
                            try {
                                const overlayCheck = await browserManager.evaluate(`(function() {
                                    var overlays = [];
                                    document.querySelectorAll('div').forEach(function(el) {
                                        var z = parseInt(window.getComputedStyle(el).zIndex);
                                        if (z > 100000 && el.offsetWidth > 200 && el.offsetHeight > 200) {
                                            var text = (el.textContent || '').trim().substring(0, 100);
                                            var closeBtn = el.querySelector('[id*="btn_close"],[id*="cancel"],[class*="close"]');
                                            overlays.push({
                                                id: (el.id || '').substring(0, 80),
                                                z: z,
                                                hasClose: !!closeBtn,
                                                closeId: closeBtn ? closeBtn.id : '',
                                                text: text.substring(0, 80)
                                            });
                                        }
                                    });
                                    return JSON.stringify(overlays.slice(0, 3));
                                })()`);
                                if (overlayCheck.success && overlayCheck.data) {
                                    const raw = typeof overlayCheck.data === 'string' ? overlayCheck.data : JSON.stringify(overlayCheck.data);
                                    const overlays = JSON.parse(raw);
                                    if (overlays.length > 0) {
                                        failureHint = `\n⚠️ 팝업/오버레이가 화면을 가리고 있습니다:`;
                                        for (const ov of overlays) {
                                            failureHint += `\n  - ${ov.id || '(anonymous)'} (z-index: ${ov.z})`;
                                            if (ov.hasClose) {
                                                failureHint += ` → 닫기 버튼 있음: "${ov.closeId}"`;
                                            }
                                            if (ov.text) {
                                                failureHint += ` 내용: "${ov.text.substring(0, 50)}"`;
                                            }
                                        }
                                        failureHint += `\n💡 해결: press_key로 Escape를 누르거나, 팝업의 닫기/취소 버튼을 클릭하세요. snapshot을 다시 찍으면 팝업 요소의 ref를 확인할 수 있습니다.`;
                                    }
                                }
                            } catch { /* ignore overlay check */ }
                            if (!failureHint) {
                                failureHint = '\n⚠️ 다른 요소가 겹쳐있어 클릭할 수 없습니다. Escape를 누르거나 snapshot을 다시 찍어보세요.';
                            }
                        }
                        return {
                            success: false,
                            output: `Failed to click ${elementDesc} [ref=${ref}]: ${errMsg}${failureHint}`,
                        };
                    }

                    // 클릭 성공 후 처리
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
                                for (let i = tabCount - 1; i >= 1; i--) {
                                    await browserManager.callTool('browser_tabs', { action: 'close', index: i });
                                }
                                await browserManager.callTool('browser_tabs', { action: 'select', index: 0 });
                                await browserManager.waitForLoadState('load', 3000);
                                postClickNote = ` (${tabCount - 1} popup tab(s) auto-closed, returned to main tab)`;
                            }

                            const pageInfo = await browserManager.evaluate('({ title: document.title, url: location.href })');
                            if (pageInfo.success && pageInfo.data) {
                                const info = typeof pageInfo.data === 'string' ? pageInfo.data : JSON.stringify(pageInfo.data);
                                postClickNote += ` | Current page: ${info}`;
                            }
                        }
                    } catch { /* ignore tab check errors */ }

                    // 클릭 후 alert/에러 메시지 자동 감지
                    let postClickAlert = '';
                    try {
                        const alertCheck = await browserManager.evaluate(`(function() {
                            var msgs = [];
                            // Nexacro alert 팝업 (div 기반)
                            document.querySelectorAll('[id*="alert"],[id*="Alert"],[id*="confirm"],[id*="Confirm"],[class*="alert"],[class*="popup"],[role="alertdialog"],[role="dialog"]').forEach(function(el) {
                                if (el.offsetWidth > 0 && el.offsetHeight > 0) {
                                    var t = (el.textContent || '').trim().substring(0, 150);
                                    if (t && t.length > 5) msgs.push(t);
                                }
                            });
                            // 높은 z-index의 작은 팝업 (에러/확인 메시지)
                            document.querySelectorAll('div').forEach(function(el) {
                                var z = parseInt(window.getComputedStyle(el).zIndex);
                                if (z > 500000 && el.offsetWidth > 100 && el.offsetWidth < 600 && el.offsetHeight > 50 && el.offsetHeight < 400) {
                                    var t = (el.textContent || '').trim().substring(0, 150);
                                    if (t && t.length > 5 && msgs.indexOf(t) === -1) msgs.push(t);
                                }
                            });
                            return JSON.stringify(msgs.slice(0, 3));
                        })()`);
                        if (alertCheck.success && alertCheck.data) {
                            const raw = typeof alertCheck.data === 'string' ? alertCheck.data : JSON.stringify(alertCheck.data);
                            const alerts = JSON.parse(raw);
                            if (alerts.length > 0) {
                                postClickAlert = `\n⚠️ Alert/팝업 감지: ${alerts.map((a: string) => `"${a}"`).join(' | ')}`;
                            }
                        }
                    } catch { /* ignore */ }

                    recordedAction = {
                        type: 'click',
                        selector: elementDesc,
                        value: elementDesc,
                        timestamp,
                    };
                    return {
                        success: true,
                        output: `Clicked: ${elementDesc} [ref=${ref}]${postClickNote}${postClickAlert}`,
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

                    // type 후 (특히 submit:true일 때) alert/에러 메시지 자동 감지
                    let typeAlert = '';
                    if (result.success && action.args.submit) {
                        try {
                            await new Promise(r => setTimeout(r, 500)); // Nexacro 검증 대기
                            const alertCheck = await browserManager.evaluate(`(function() {
                                var msgs = [];
                                document.querySelectorAll('[id*="alert"],[id*="Alert"],[id*="confirm"],[id*="Confirm"],[role="alertdialog"],[role="dialog"]').forEach(function(el) {
                                    if (el.offsetWidth > 0 && el.offsetHeight > 0) {
                                        var t = (el.textContent || '').trim().substring(0, 150);
                                        if (t && t.length > 5) msgs.push(t);
                                    }
                                });
                                document.querySelectorAll('div').forEach(function(el) {
                                    var z = parseInt(window.getComputedStyle(el).zIndex);
                                    if (z > 500000 && el.offsetWidth > 100 && el.offsetWidth < 600 && el.offsetHeight > 50 && el.offsetHeight < 400) {
                                        var t = (el.textContent || '').trim().substring(0, 150);
                                        if (t && t.length > 5 && msgs.indexOf(t) === -1) msgs.push(t);
                                    }
                                });
                                return JSON.stringify(msgs.slice(0, 3));
                            })()`);
                            if (alertCheck.success && alertCheck.data) {
                                const raw = typeof alertCheck.data === 'string' ? alertCheck.data : JSON.stringify(alertCheck.data);
                                const alerts = JSON.parse(raw);
                                if (alerts.length > 0) {
                                    typeAlert = `\n⚠️ 입력 후 Alert 감지: ${alerts.map((a: string) => `"${a}"`).join(' | ')}\n💡 이 필드는 직접 입력이 아니라 검색 버튼(돋보기 아이콘)으로 조회 후 선택하는 방식일 수 있습니다.`;
                                }
                            }
                        } catch { /* ignore */ }
                    }

                    recordedAction = {
                        type: 'type',
                        selector: elementDesc,
                        value: text,
                        value_type: 'literal',
                        timestamp,
                    };
                    return {
                        success: result.success,
                        output: result.success ? `Typed "${text}" into ${elementDesc} [ref=${ref}]${typeAlert}` : `Failed: ${result.error}`,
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
                    if (!result.success) {
                        return { success: false, output: `Failed: ${result.error}` };
                    }
                    // screenshot 자체는 LLM이 볼 수 없으므로,
                    // evaluate로 현재 페이지의 시각적 정보를 텍스트로 추출하여 보충
                    let visualInfo = 'Screenshot captured.';
                    try {
                        const infoResult = await browserManager.evaluate(`(function() {
                            var info = { title: document.title, url: location.href };
                            // 현재 보이는 영역의 주요 텍스트 수집
                            var texts = [];
                            var els = document.querySelectorAll('h1,h2,h3,.title,[class*="title"],[class*="header"],th,label,legend');
                            for (var i = 0; i < els.length && i < 30; i++) {
                                var t = (els[i].textContent || '').trim().substring(0, 80);
                                if (t && texts.indexOf(t) === -1) texts.push(t);
                            }
                            info.visibleHeadings = texts.slice(0, 15);
                            // 에러/알림 메시지 감지
                            var alerts = [];
                            var alertEls = document.querySelectorAll('[role="alert"],[class*="error"],[class*="warning"],[class*="success"],[class*="notification"],[class*="toast"],.alert,.message');
                            for (var j = 0; j < alertEls.length && j < 5; j++) {
                                var at = (alertEls[j].textContent || '').trim().substring(0, 100);
                                if (at) alerts.push(at);
                            }
                            if (alerts.length) info.alerts = alerts;
                            return JSON.stringify(info);
                        })()`);
                        if (infoResult.success && infoResult.data) {
                            const raw = typeof infoResult.data === 'string' ? infoResult.data : JSON.stringify(infoResult.data);
                            const parsed = JSON.parse(raw);
                            visualInfo = `Screenshot captured.\nPage: ${parsed.title} (${parsed.url})`;
                            if (parsed.visibleHeadings?.length) {
                                visualInfo += `\nVisible headings/labels: ${parsed.visibleHeadings.join(' | ')}`;
                            }
                            if (parsed.alerts?.length) {
                                visualInfo += `\nAlerts/Messages: ${parsed.alerts.join(' | ')}`;
                            }
                        }
                    } catch { /* evaluate 실패 시 기본 메시지 유지 */ }
                    return { success: true, output: visualInfo };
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
                    recordedAction = {
                        type: 'file_upload' as any,
                        selector: ref ? getElementDescFromSnapshot(ref) : 'file input',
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

            for (let round = 0; round < MAX_ROUNDS; round++) {
                // 중지 요청 확인
                if (stopRef.current) {
                    const stopMsg: ChatMessage = {
                        id: `msg_${Date.now()}_stopped`,
                        role: 'system',
                        content: '처리가 중지되었습니다.',
                        timestamp: new Date(),
                    };
                    conversationRef.current = [...conversationRef.current, stopMsg];
                    setMessages([...conversationRef.current]);
                    break;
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

                    // 보고서 모드 감지: round > 0이고 action 없이 긴 텍스트 → 한 번 재시도
                    // (LLM이 "정리하겠습니다", "요약" 등 보고서를 쓰다가 action을 빠뜨린 경우)
                    if (round > 0 && round < MAX_ROUNDS - 1 && textOnlyRetries < 1 && text.length > 200) {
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
        stopRef.current = true;
        abortRef.current?.abort();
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
        isWaitingForHuman,
        sendMessage,
        startBrowser,
        closeBrowser,
        clearChat,
        cleanupActions,
        resumeFromHuman,
        stopProcessing,
    };
}
