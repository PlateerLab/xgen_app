'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
import { browserManager } from '@/lib/mcp';
import type { RecordedAction, SelectorCandidate } from '../types';

/**
 * Tauri MCP 녹화 훅
 *
 * browserManager → TauriMCPClient → Rust IPC → 로컬 Playwright MCP를 통해
 * 브라우저를 제어하고, 주입된 캡처 스크립트에서 액션을 폴링으로 수집합니다.
 *
 * 주입: browser_evaluate 단일 호출로 주입+검증 (browser_run_code 컨텍스트 불일치 방지)
 * 수집: evaluate 폴링 방식 사용.
 */

export interface UseTauriMCPRecordingOptions {
    onAction?: (action: Partial<RecordedAction>) => void;
    onReady?: (url: string) => void;
    onNavigate?: (url: string) => void;
    onError?: (error: string) => void;
    onClose?: () => void;
}

export type InjectionStatus = 'idle' | 'pending' | 'success' | 'failed';

export interface UseTauriMCPRecordingReturn {
    isOpen: boolean;
    isRecording: boolean;
    currentUrl: string | null;
    screenshot: string | null;
    actionCount: number;
    injectionStatus: InjectionStatus;
    recordingStartTime: number | null;
    startRecording: (url: string) => Promise<void>;
    stopRecording: () => Promise<void>;
    pauseRecording: () => void;
    resumeRecording: () => void;
    closeBrowser: () => Promise<void>;
}

// 캡처 스크립트 본문 (IIFE 래퍼 없이)
// evaluate에서 함수로 감싸서 주입하므로 본문만 정의
const CAPTURE_SCRIPT_BODY = `
    if (window.__XGEN_RECORDER) return typeof window.__XGEN_RECORDER;

    var XGEN_RECORDER = {
        paused: false,
        actions: [],
        lastCollectedIndex: 0,
        STORAGE_KEY: '__XGEN_RECORDER_PENDING',

        init: function() {
            this.restoreFromStorage();
            this.attachEventListeners();
        },

        restoreFromStorage: function() {
            try {
                var saved = sessionStorage.getItem(this.STORAGE_KEY);
                if (saved) {
                    sessionStorage.removeItem(this.STORAGE_KEY);
                    var pending = JSON.parse(saved);
                    if (Array.isArray(pending) && pending.length > 0) {
                        this.actions = pending.concat(this.actions);
                    }
                }
            } catch(e) {}
        },

        saveToStorage: function() {
            try {
                var uncollected = this.actions.slice(this.lastCollectedIndex);
                if (uncollected.length > 0) {
                    sessionStorage.setItem(this.STORAGE_KEY, JSON.stringify(uncollected));
                }
            } catch(e) {}
        },

        attachEventListeners: function() {
            document.addEventListener('click', function(e) {
                if (!XGEN_RECORDER.paused) XGEN_RECORDER.captureClick(e);
            }, true);

            document.addEventListener('input', function(e) {
                if (!XGEN_RECORDER.paused) XGEN_RECORDER.captureInput(e);
            }, true);

            // change 이벤트: SELECT, checkbox, radio 등 input 이벤트가 안 나는 요소
            document.addEventListener('change', function(e) {
                if (XGEN_RECORDER.paused) return;
                var target = e.target;
                if (!target) return;
                var tag = target.tagName;
                if (tag === 'SELECT') {
                    XGEN_RECORDER.captureInput(e);
                } else if (tag === 'INPUT' && (target.type === 'checkbox' || target.type === 'radio')) {
                    XGEN_RECORDER.actions.push({
                        type: 'action',
                        action: {
                            type: target.type === 'checkbox' ? 'check' : 'radio',
                            selector: XGEN_RECORDER.generateSelector(target),
                            selectorAlternatives: XGEN_RECORDER.generateSelectorAlternatives(target),
                            value: String(target.checked),
                            timestamp: Date.now(),
                            metadata: {
                                tag: 'input',
                                inputType: target.type,
                                name: target.name || null,
                                label: target.labels && target.labels[0] ? target.labels[0].textContent.trim().substring(0, 50) : null
                            }
                        }
                    });
                }
            }, true);

            document.addEventListener('keydown', function(e) {
                if (XGEN_RECORDER.paused) return;
                if (e.key === 'Enter') {
                    var target = e.target;
                    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
                        XGEN_RECORDER.actions.push({
                            type: 'action',
                            action: {
                                type: 'keypress',
                                selector: XGEN_RECORDER.generateSelector(target),
                                selectorAlternatives: XGEN_RECORDER.generateSelectorAlternatives(target),
                                value: 'Enter',
                                timestamp: Date.now(),
                                metadata: {
                                    tag: target.tagName.toLowerCase(),
                                    inputType: target.type || null
                                }
                            }
                        });
                    }
                }
            }, true);

            // form submit 이벤트 캡처 (로그인 버튼 등)
            document.addEventListener('submit', function(e) {
                if (XGEN_RECORDER.paused) return;
                var form = e.target;
                if (!form || form.tagName !== 'FORM') return;

                // submit 버튼 찾기
                var submitBtn = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
                var selector = submitBtn ? XGEN_RECORDER.generateSelector(submitBtn) : XGEN_RECORDER.generateSelector(form);
                var alternatives = submitBtn ? XGEN_RECORDER.generateSelectorAlternatives(submitBtn) : XGEN_RECORDER.generateSelectorAlternatives(form);

                XGEN_RECORDER.actions.push({
                    type: 'action',
                    action: {
                        type: 'click',
                        selector: selector,
                        selectorAlternatives: alternatives,
                        timestamp: Date.now(),
                        metadata: {
                            tag: submitBtn ? submitBtn.tagName.toLowerCase() : 'form',
                            text: submitBtn ? (submitBtn.textContent || submitBtn.value || '').trim().substring(0, 50) : 'form-submit',
                            formAction: form.action || null
                        }
                    }
                });
            }, true);

            window.addEventListener('beforeunload', function() {
                XGEN_RECORDER.saveToStorage();
            });

            var originalPushState = history.pushState;
            var originalReplaceState = history.replaceState;

            history.pushState = function() {
                originalPushState.apply(this, arguments);
                XGEN_RECORDER.captureNavigation();
            };

            history.replaceState = function() {
                originalReplaceState.apply(this, arguments);
                XGEN_RECORDER.captureNavigation();
            };

            window.addEventListener('popstate', function() {
                XGEN_RECORDER.captureNavigation();
            });
        },

        captureClick: function(e) {
            var target = e.target;
            if (!target || target.tagName === 'HTML' || target.tagName === 'BODY') return;

            this.actions.push({
                type: 'action',
                action: {
                    type: 'click',
                    selector: this.generateSelector(target),
                    selectorAlternatives: this.generateSelectorAlternatives(target),
                    timestamp: Date.now(),
                    metadata: {
                        tag: target.tagName.toLowerCase(),
                        text: (target.textContent || '').trim().substring(0, 50) || null,
                        position: { x: e.clientX, y: e.clientY }
                    }
                }
            });
        },

        captureInput: function(e) {
            var target = e.target;
            if (!target || ['INPUT', 'TEXTAREA', 'SELECT'].indexOf(target.tagName) === -1) return;

            var selector = this.generateSelector(target);
            var actionType = target.tagName === 'SELECT' ? 'select' : 'input';

            // 같은 필드의 연속 input → 마지막 항목의 value만 교체 (폴링 사이클과 무관하게 항상 최신값 보장)
            var last = this.actions[this.actions.length - 1];
            if (last && last.type === 'action' && last.action && last.action.type === actionType
                && last.action.selector === selector) {
                last.action.value = target.value;
                last.action.timestamp = Date.now();
                return;
            }

            this.actions.push({
                type: 'action',
                action: {
                    type: actionType,
                    selector: selector,
                    selectorAlternatives: this.generateSelectorAlternatives(target),
                    value: target.value,
                    timestamp: Date.now(),
                    metadata: {
                        tag: target.tagName.toLowerCase(),
                        inputType: target.type || null,
                        placeholder: target.placeholder || null
                    }
                }
            });
        },

        captureNavigation: function() {
            this.actions.push({
                type: 'navigate',
                url: window.location.href
            });
        },

        generateSelector: function(el) {
            // 1순위: data-testid (가장 안정적)
            if (el.dataset && el.dataset.testid) {
                return '[data-testid="' + el.dataset.testid + '"]';
            }
            // 2순위: aria-label (고유한 경우)
            var ariaLabel = el.getAttribute('aria-label');
            if (ariaLabel) {
                var ariaSelector = el.tagName.toLowerCase() + '[aria-label="' + ariaLabel.replace(/"/g, '\\\\"') + '"]';
                try {
                    if (document.querySelectorAll(ariaSelector).length === 1) return ariaSelector;
                } catch(e) {}
            }
            // 3순위: id
            if (el.id) return '#' + CSS.escape(el.id);
            // 4순위: name
            if (el.name) return el.tagName.toLowerCase() + '[name="' + el.name + '"]';
            // 5순위: 클래스 (CSS module 해시 필터링)
            if (el.className && typeof el.className === 'string') {
                var classes = el.className.split(' ').filter(function(c) {
                    if (c.length === 0) return false;
                    if (c.indexOf('__') !== -1) return false;
                    if (/___[a-zA-Z0-9]{5,}$/.test(c)) return false;
                    return true;
                });
                if (classes.length > 0) {
                    var selector = el.tagName.toLowerCase() + '.' + classes.map(function(c) { return CSS.escape(c); }).join('.');
                    try {
                        if (document.querySelectorAll(selector).length === 1) {
                            return selector;
                        }
                    } catch(e) {}
                }
            }

            return this.generateCssPath(el);
        },

        generateCssPath: function(el) {
            var path = [];
            while (el && el.nodeType === Node.ELEMENT_NODE && el.tagName !== 'HTML') {
                var selector = el.tagName.toLowerCase();
                if (el.id) {
                    path.unshift('#' + CSS.escape(el.id));
                    break;
                }
                var sibling = el, nth = 1;
                while (sibling = sibling.previousElementSibling) {
                    if (sibling.tagName === el.tagName) nth++;
                }
                if (nth > 1) selector += ':nth-of-type(' + nth + ')';
                path.unshift(selector);
                el = el.parentNode;
                if (path.length > 5) break;
            }
            return path.join(' > ');
        },

        generateSelectorAlternatives: function(el) {
            var alternatives = [];

            // data-testid (최고 안정성)
            if (el.dataset && el.dataset.testid) {
                alternatives.push({
                    selector: '[data-testid="' + el.dataset.testid + '"]',
                    type: 'css', confidence: 1.0
                });
            }
            if (el.id) {
                alternatives.push({ selector: '#' + CSS.escape(el.id), type: 'id', confidence: 0.95 });
            }
            // aria-label
            var ariaLabel = el.getAttribute('aria-label');
            if (ariaLabel) {
                alternatives.push({
                    selector: el.tagName.toLowerCase() + '[aria-label="' + ariaLabel.replace(/"/g, '\\\\"') + '"]',
                    type: 'css', confidence: 0.9
                });
            }
            if (el.name) {
                alternatives.push({
                    selector: el.tagName.toLowerCase() + '[name="' + el.name + '"]',
                    type: 'name', confidence: 0.9
                });
            }
            if (el.className && typeof el.className === 'string') {
                var classes = el.className.split(' ').filter(function(c) {
                    if (c.length === 0) return false;
                    if (c.indexOf('__') !== -1) return false;
                    if (/___[a-zA-Z0-9]{5,}$/.test(c)) return false;
                    return true;
                });
                if (classes.length > 0) {
                    alternatives.push({
                        selector: el.tagName.toLowerCase() + '.' + classes.map(function(c) { return CSS.escape(c); }).join('.'),
                        type: 'class', confidence: 0.7
                    });
                }
            }
            var text = (el.textContent || '').trim();
            if (text && text.length > 0 && text.length < 30) {
                alternatives.push({
                    selector: el.tagName.toLowerCase() + ':has-text("' + text.replace(/"/g, '\\\\"') + '")',
                    type: 'text', confidence: 0.6
                });
            }
            alternatives.push({ selector: this.generateCssPath(el), type: 'css', confidence: 0.5 });

            return alternatives;
        },

        getActions: function() {
            var endIndex = this.actions.length;
            // 마지막 항목이 input/select이면 아직 타이핑 중일 수 있으므로 보류
            // (다음 폴링에서 완결된 값을 수집)
            if (endIndex > this.lastCollectedIndex) {
                var last = this.actions[endIndex - 1];
                if (last && last.type === 'action' && last.action
                    && (last.action.type === 'input' || last.action.type === 'select')) {
                    // 최소 500ms 경과해야 완결로 간주
                    if (Date.now() - last.action.timestamp < 500) {
                        endIndex = endIndex - 1;
                    }
                }
            }
            var newActions = this.actions.slice(this.lastCollectedIndex, endIndex);
            this.lastCollectedIndex = endIndex;
            return JSON.stringify({ events: newActions, url: window.location.href });
        },

        pause: function() { this.paused = true; },
        resume: function() { this.paused = false; }
    };

    window.__XGEN_RECORDER = XGEN_RECORDER;
    XGEN_RECORDER.init();
    return typeof window.__XGEN_RECORDER;
`;

// addInitScript용 IIFE 래퍼 (네비게이션 시 자동 재주입)
const CAPTURE_SCRIPT_IIFE = `(function() { ${CAPTURE_SCRIPT_BODY} })();`;

export function useTauriMCPRecording(
    options: UseTauriMCPRecordingOptions = {}
): UseTauriMCPRecordingReturn {
    const { onAction, onReady, onNavigate, onError, onClose } = options;

    const [isOpen, setIsOpen] = useState(false);
    const [isRecording, setIsRecording] = useState(false);
    const [currentUrl, setCurrentUrl] = useState<string | null>(null);
    const [screenshot, setScreenshot] = useState<string | null>(null);
    const [actionCount, setActionCount] = useState(0);
    const [injectionStatus, setInjectionStatus] = useState<InjectionStatus>('idle');
    const [recordingStartTime, setRecordingStartTime] = useState<number | null>(null);

    const pollingRef = useRef<NodeJS.Timeout | null>(null);
    const lastUrlRef = useRef<string | null>(null);
    const isPausedRef = useRef(false);
    const isStoppingRef = useRef(false);
    const actionCountRef = useRef(0);
    const lastEmittedActionRef = useRef<{ type: string; url?: string } | null>(null);

    // 폴링 정리
    const stopPolling = useCallback(() => {
        if (pollingRef.current) {
            if (typeof (pollingRef.current as any).cancel === 'function') {
                (pollingRef.current as any).cancel();
            } else {
                clearInterval(pollingRef.current);
            }
            pollingRef.current = null;
        }
    }, []);

    // 액션 수집 헬퍼 — 단일 evaluate로 이벤트 + URL 동시 수집
    const collectActions = useCallback(async (): Promise<{ count: number; url?: string }> => {
        try {
            const actionsResult = await browserManager.evaluate(
                'window.__XGEN_RECORDER ? window.__XGEN_RECORDER.getActions() : JSON.stringify({events:[],url:window.location.href})'
            );

            console.log('[DEBUG][collectActions] evaluate result:', {
                success: actionsResult.success,
                dataType: typeof actionsResult.data,
                dataPreview: typeof actionsResult.data === 'string'
                    ? actionsResult.data.substring(0, 200)
                    : JSON.stringify(actionsResult.data)?.substring(0, 200),
            });

            if (actionsResult.success && actionsResult.data != null) {
                // MCP 에러 응답 감지 (브라우저 닫힘 등)
                if (typeof actionsResult.data === 'string' && actionsResult.data.startsWith('### Error')) {
                    console.warn('[collectActions] MCP error:', actionsResult.data.substring(0, 100));
                    return { count: 0, error: true } as any;
                }

                let payload: { events: any[]; url: string } | null = null;

                if (typeof actionsResult.data === 'string') {
                    try {
                        const parsed = JSON.parse(actionsResult.data);
                        if (parsed && Array.isArray(parsed.events)) {
                            payload = parsed;
                        }
                    } catch (parseErr) {
                        console.error('[DEBUG][collectActions] JSON parse failed:', parseErr, 'raw:', actionsResult.data.substring(0, 300));
                    }
                } else if (actionsResult.data && Array.isArray(actionsResult.data.events)) {
                    payload = actionsResult.data;
                }

                if (!payload) {
                    return { count: 0 };
                }

                const { events, url } = payload;

                if (events.length > 0) {
                    // 연속 중복 이벤트 병합: input(같은 selector) + navigate(연속)
                    const merged: any[] = [];
                    for (const event of events) {
                        const prev = merged[merged.length - 1];
                        // 같은 필드의 연속 input → 마지막 값으로 교체
                        if (event.type === 'action' && event.action?.type === 'input') {
                            if (prev?.type === 'action' && prev.action?.type === 'input'
                                && prev.action.selector === event.action.selector) {
                                prev.action.value = event.action.value;
                                prev.action.timestamp = event.action.timestamp;
                                continue;
                            }
                            // keypress(Enter) 직후 같은 selector의 input → 중복 제거
                            // (브라우저가 Enter 시 추가 input 이벤트를 발생시킬 수 있음)
                            if (prev?.type === 'action' && prev.action?.type === 'keypress'
                                && prev.action.value === 'Enter'
                                && prev.action.selector === event.action.selector) {
                                // keypress 이전의 input을 찾아 값 업데이트
                                const prevPrev = merged[merged.length - 2];
                                if (prevPrev?.type === 'action' && prevPrev.action?.type === 'input'
                                    && prevPrev.action.selector === event.action.selector) {
                                    prevPrev.action.value = event.action.value;
                                    continue;
                                }
                            }
                        }
                        // 연속 keypress(같은 key, 같은 selector) → 중복 제거
                        if (event.type === 'action' && event.action?.type === 'keypress') {
                            if (prev?.type === 'action' && prev.action?.type === 'keypress'
                                && prev.action.value === event.action.value
                                && prev.action.selector === event.action.selector) {
                                continue;
                            }
                        }
                        // 연속 navigate → 마지막 URL로 교체
                        if (event.type === 'navigate' && prev?.type === 'navigate') {
                            prev.url = event.url;
                            continue;
                        }
                        merged.push(event);
                    }

                    console.log(`[DEBUG][collectActions] Raw events: ${events.length}, Merged: ${merged.length}`);
                    console.log('[DEBUG][collectActions] Merged events:', JSON.stringify(merged, null, 2));
                    actionCountRef.current += merged.length;
                    setActionCount(actionCountRef.current);
                    for (const event of merged) {
                        if (event.type === 'action' && event.action) {
                            const a = event.action;
                            const mappedType = a.type === 'input' ? 'type' : a.type === 'keypress' ? 'press_key' : (a.type === 'check' || a.type === 'radio') ? 'click' : a.type;
                            console.log(`[DEBUG][collectActions] Processing action: raw_type=${a.type} → mapped_type=${mappedType}, selector=${a.selector || '(none)'}, value=${a.value || '(none)'}, metadata=`, a.metadata);
                            const emitted = {
                                action_id: `action_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                                type: mappedType,
                                selector: a.selector || '',
                                selector_alternatives: (a.selectorAlternatives || []).map((s: any) => ({
                                    selector: s.selector || '',
                                    type: s.type || 'css',
                                    confidence: typeof s.confidence === 'number' ? s.confidence : 0.5,
                                    ...(s.description ? { description: s.description } : {}),
                                })),
                                value: a.value,
                                value_type: 'literal',
                                timestamp: new Date(a.timestamp).toISOString(),
                                element_tag: a.metadata?.tag,
                                element_text: a.metadata?.text,
                                page_url: url || undefined,
                                wait_after: 0,
                                only_if_confirmed: false,
                                in_loop: false,
                            };
                            lastEmittedActionRef.current = { type: mappedType };
                            onAction?.(emitted);
                        } else if (event.type === 'navigate' && event.url) {
                            console.log(`[DEBUG][collectActions] Navigate event: url=${event.url}`);
                            setCurrentUrl(event.url);
                            onNavigate?.(event.url);
                            const emitted = {
                                action_id: `action_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                                type: 'navigate',
                                selector: '',
                                selector_alternatives: [],
                                url: event.url,
                                value: event.url,
                                value_type: 'literal',
                                timestamp: new Date().toISOString(),
                                element_tag: '',
                                element_text: event.url,
                                page_url: url || undefined,
                                wait_after: 0,
                                only_if_confirmed: false,
                                in_loop: false,
                            };
                            lastEmittedActionRef.current = { type: 'navigate', url: event.url };
                            onAction?.(emitted);
                        }
                    }
                }
                return { count: events.length, url };
            }
        } catch (err) {
            console.warn('[TauriMCPRecording] collectActions error:', err);
        }
        return { count: 0 };
    }, [onAction, onNavigate]);

    // addInitScript로 네비게이션 시 자동 재주입 설치
    const installPersistentInjection = useCallback(async () => {
        console.log('[DEBUG][installPersistentInjection] Installing addInitScript...');
        try {
            const code = `async (page) => {
                await page.addInitScript(() => { ${CAPTURE_SCRIPT_IIFE} });
                return 'persistent-ok';
            }`;
            const result = await browserManager.runCode(code);
            console.log('[DEBUG][installPersistentInjection] Result:', JSON.stringify(result));
        } catch (err) {
            console.warn('[DEBUG][installPersistentInjection] FAILED:', err);
        }
    }, []);

    // 캡처 스크립트 주입 — evaluate 단일 호출로 주입+검증 동시 수행
    // runCode/browser_run_code는 browser_evaluate와 다른 컨텍스트일 수 있으므로 사용하지 않음
    const injectCaptureScript = useCallback(async (): Promise<boolean> => {
        const expression = `(function() { ${CAPTURE_SCRIPT_BODY} })()`;
        console.log('[DEBUG][injectCaptureScript] Starting injection...');
        setInjectionStatus('pending');

        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                const result = await browserManager.evaluate(expression);
                const status = result.data;
                console.log(`[DEBUG][injectCaptureScript] Attempt ${attempt}: result.success=${result.success}, result.data=${status}, type=${typeof status}`);

                if (status === 'object') {
                    console.log('[DEBUG][injectCaptureScript] Injection SUCCESS');
                    setInjectionStatus('success');
                    return true;
                }
            } catch (err) {
                console.warn(`[DEBUG][injectCaptureScript] Attempt ${attempt} error:`, err);
            }

            if (attempt < 3) {
                console.log(`[DEBUG][injectCaptureScript] Waiting 1s before retry...`);
                await new Promise(r => setTimeout(r, 1000));
            }
        }

        console.error('[DEBUG][injectCaptureScript] All 3 injection attempts FAILED');
        setInjectionStatus('failed');
        return false;
    }, []);

    // 새 탭 감지 + 전환: target=_blank 등으로 열린 새 탭을 감지하고 전환
    const checkAndSwitchToNewTab = useCallback(async (): Promise<boolean> => {
        try {
            const code = `async (page) => {
                const context = page.context();
                const pages = context.pages();
                if (pages.length > 1) {
                    const newPage = pages[pages.length - 1];
                    await newPage.bringToFront();
                    return JSON.stringify({ switched: true, url: newPage.url(), tabCount: pages.length });
                }
                return JSON.stringify({ switched: false, tabCount: pages.length });
            }`;
            const result = await browserManager.runCode(code);
            console.log('[TauriMCPRecording] Tab check raw result:', JSON.stringify(result).substring(0, 300));
            if (result.success && result.data) {
                let dataStr = typeof result.data === 'string' ? result.data : '';

                // browser_run_code는 escaped JSON 문자열을 반환할 수 있음
                // 예: "\"{ \\\"switched\\\": true, ... }\""  또는  "{\"switched\":true,...}"
                // 먼저 외부 따옴표 제거 시도
                if (dataStr.startsWith('"') && dataStr.endsWith('"')) {
                    try {
                        dataStr = JSON.parse(dataStr);
                    } catch (_) {
                        // parse 실패 시 원본 사용
                    }
                }

                // 이제 JSON 오브젝트 파싱 시도
                let parsed: any = null;
                try {
                    parsed = JSON.parse(dataStr);
                } catch (_) {
                    // 중첩 escaped 문자열일 수 있음 — 한 번 더 시도
                    if (typeof dataStr === 'string' && dataStr.startsWith('{')) {
                        try {
                            parsed = JSON.parse(dataStr.replace(/\\"/g, '"'));
                        } catch (_2) {}
                    }
                    // 여전히 실패 시 regex로 switched/url/tabCount 직접 추출
                    if (!parsed) {
                        const switchedMatch = dataStr.match(/switched["\s:]+(\w+)/);
                        const urlMatch = dataStr.match(/url["\s:]+["']([^"']+)["']/);
                        const tabCountMatch = dataStr.match(/tabCount["\s:]+(\d+)/);
                        if (switchedMatch) {
                            parsed = {
                                switched: switchedMatch[1] === 'true',
                                url: urlMatch ? urlMatch[1] : '',
                                tabCount: tabCountMatch ? parseInt(tabCountMatch[1]) : 0,
                            };
                        }
                    }
                }

                if (parsed?.switched) {
                    console.log(`[TauriMCPRecording] Switched to new tab: ${parsed.url} (${parsed.tabCount} tabs)`);
                    lastUrlRef.current = parsed.url;
                    setCurrentUrl(parsed.url);
                    // 새 탭에 캡처 스크립트 주입
                    await injectCaptureScript();
                    return true;
                }
            }
        } catch (err) {
            console.warn('[TauriMCPRecording] Tab check error:', err);
        }
        return false;
    }, [injectCaptureScript]);

    // 연속 폴링 루프: 단일 evaluate로 이벤트+URL 수집 → 완료 즉시 다음 호출
    const startPolling = useCallback(() => {
        stopPolling();
        let active = true;

        const loop = async () => {
            let consecutiveErrors = 0;
            let emptyPolls = 0; // 연속 빈 결과 카운터 (새 탭 감지용)
            const MAX_CONSECUTIVE_ERRORS = 15;
            const EMPTY_POLLS_BEFORE_TAB_CHECK = 10; // ~1초간 빈 결과 시 탭 체크

            while (active) {
                if (isPausedRef.current) {
                    await new Promise(r => setTimeout(r, 300));
                    continue;
                }

                try {
                    // 단일 evaluate로 이벤트 + URL 동시 수집
                    const result = await collectActions();

                    // MCP 에러 (브라우저 닫힘 또는 페이지 전환 중)
                    if ((result as any).error) {
                        consecutiveErrors++;
                        console.warn(`[TauriMCPRecording] MCP error (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS})`);

                        if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                            console.warn('[TauriMCPRecording] Too many consecutive errors, browser likely closed');
                            active = false;
                            break;
                        }

                        // 페이지 전환 중일 수 있음 — 대기 후 재주입 시도
                        await new Promise(r => setTimeout(r, 1000));
                        console.log('[TauriMCPRecording] Retrying capture script injection after navigation...');
                        try {
                            await injectCaptureScript();
                        } catch (_e) {
                            // 주입 실패해도 다음 루프에서 재시도
                        }
                        continue;
                    }

                    // 성공 시 에러 카운터 리셋
                    consecutiveErrors = 0;

                    const { count, url } = result;

                    // 빈 결과 카운터 — 새 탭 감지용
                    if (count === 0) {
                        emptyPolls++;
                        if (emptyPolls === EMPTY_POLLS_BEFORE_TAB_CHECK) {
                            console.log('[TauriMCPRecording] No actions for a while, checking for new tabs...');
                            const switched = await checkAndSwitchToNewTab();
                            if (switched) {
                                emptyPolls = 0;
                                continue;
                            }
                        }
                    } else {
                        emptyPolls = 0;
                    }

                    // URL 변경 감지 → navigate 액션 자동 삽입 + 재주입
                    if (url) {
                        const cleanUrl = url.replace(/^"|"$/g, '');
                        if (cleanUrl && cleanUrl !== lastUrlRef.current) {
                            console.log(`[TauriMCPRecording] URL changed: ${lastUrlRef.current} → ${cleanUrl}`);

                            // 중복 체크: 마지막 emitted 액션이 같은 URL의 navigate면 스킵
                            const isDuplicate = lastEmittedActionRef.current?.type === 'navigate'
                                && lastEmittedActionRef.current?.url === cleanUrl;

                            if (!isDuplicate) {
                                // navigate 액션 자동 삽입 (크로스오리진 이동 시 캡처 스크립트가 못 잡으므로)
                                onAction?.({
                                    action_id: `action_${Date.now()}_nav_${Math.random().toString(36).substr(2, 9)}`,
                                    type: 'navigate',
                                    selector: '',
                                    selector_alternatives: [],
                                    url: cleanUrl,
                                    value: cleanUrl,
                                    value_type: 'literal',
                                    timestamp: new Date().toISOString(),
                                    element_tag: '',
                                    element_text: cleanUrl,
                                    page_url: cleanUrl,
                                    wait_after: 0,
                                    only_if_confirmed: false,
                                    in_loop: false,
                                } as any);
                                lastEmittedActionRef.current = { type: 'navigate', url: cleanUrl };
                                actionCountRef.current += 1;
                                setActionCount(actionCountRef.current);
                            } else {
                                console.log(`[TauriMCPRecording] Skipping duplicate navigate: ${cleanUrl}`);
                            }

                            lastUrlRef.current = cleanUrl;
                            setCurrentUrl(cleanUrl);
                            await injectCaptureScript();
                        }
                    }
                } catch (err) {
                    consecutiveErrors++;
                    console.warn(`[TauriMCPRecording] Polling error (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}):`, err);
                    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                        console.warn('[TauriMCPRecording] Too many consecutive errors, stopping');
                        active = false;
                        break;
                    }
                    await new Promise(r => setTimeout(r, 1000));
                }

                // 최소 간격 (연속 호출 과부하 방지)
                await new Promise(r => setTimeout(r, 100));
            }
        };

        loop();

        // stopPolling에서 사용할 cleanup
        pollingRef.current = { cancel: () => { active = false; } } as any;
    }, [stopPolling, collectActions, injectCaptureScript, checkAndSwitchToNewTab, onAction]);

    // cleanup on unmount
    useEffect(() => {
        return () => {
            stopPolling();
        };
    }, [stopPolling]);

    const startRecording = useCallback(async (url: string) => {
        console.log('[DEBUG][startRecording] ========== START RECORDING ==========');
        console.log('[DEBUG][startRecording] URL:', url);
        try {
            // 1. Playwright MCP 시작
            console.log('[DEBUG][startRecording] Step 1: Starting Playwright MCP...');
            const startResult = await browserManager.startForScenario({
                scenarioId: `rec_${Date.now()}`,
                executionId: `rec_exec_${Date.now()}`,
                scenarioName: 'Tauri MCP Recording',
            });
            console.log('[DEBUG][startRecording] Step 1 result:', JSON.stringify(startResult));

            if (!startResult.success) {
                console.error('[DEBUG][startRecording] Step 1 FAILED:', startResult.error);
                onError?.(startResult.error || 'Failed to start Playwright browser');
                return;
            }

            setIsOpen(true);
            setActionCount(0);
            actionCountRef.current = 0;
            lastEmittedActionRef.current = null;
            setInjectionStatus('pending');

            // 2. addInitScript 등록 (네비게이션 시 자동 재주입)
            console.log('[DEBUG][startRecording] Step 2: Installing persistent injection...');
            await installPersistentInjection();

            // 3. URL 이동
            console.log('[DEBUG][startRecording] Step 3: Navigating to URL...');
            await browserManager.navigate(url);
            setCurrentUrl(url);
            lastUrlRef.current = url;

            // 4. 페이지 로드 대기 (충분히 대기)
            console.log('[DEBUG][startRecording] Step 4: Waiting 2s for page load...');
            await new Promise((resolve) => setTimeout(resolve, 2000));

            // 5. 캡처 스크립트 주입 (재시도 포함)
            console.log('[DEBUG][startRecording] Step 5: Injecting capture script...');
            const injected = await injectCaptureScript();
            console.log('[DEBUG][startRecording] Step 5 result: injected=', injected);
            if (!injected) {
                console.warn('[DEBUG][startRecording] Initial injection failed, polling will retry');
            }

            // 6. 녹화 시작
            console.log('[DEBUG][startRecording] Step 6: Setting recording state...');
            setIsRecording(true);
            setRecordingStartTime(Date.now());
            isPausedRef.current = false;
            onReady?.(url);

            // 7. 폴링 시작
            console.log('[DEBUG][startRecording] Step 7: Starting polling loop...');
            startPolling();

            console.log('[DEBUG][startRecording] ========== RECORDING STARTED ==========');
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to start recording';
            onError?.(msg);
            console.error('[DEBUG][startRecording] FATAL ERROR:', err);
        }
    }, [installPersistentInjection, injectCaptureScript, startPolling, onReady, onError]);

    const stopRecording = useCallback(async () => {
        console.log('[DEBUG][stopRecording] ========== STOP RECORDING ==========');
        // 중복 호출 방지
        if (isStoppingRef.current) {
            console.log('[DEBUG][stopRecording] Already stopping, skip');
            return;
        }
        isStoppingRef.current = true;

        try {
            // 1. 폴링 중지 (새 폴링 사이클 방지)
            console.log('[DEBUG][stopRecording] Step 1: Stopping polling...');
            stopPolling();

            // 2. 마지막으로 남은 액션 수집 (핵심!)
            console.log('[DEBUG][stopRecording] Step 2: Final action collection...');
            const { count } = await collectActions();
            console.log(`[DEBUG][stopRecording] Final collection: ${count} events, total actionCount=${actionCountRef.current}`);

            // 3. 상태 업데이트
            setIsRecording(false);
            isPausedRef.current = false;
            console.log('[DEBUG][stopRecording] ========== RECORDING STOPPED (browser kept open) ==========');
        } finally {
            isStoppingRef.current = false;
        }
    }, [stopPolling, collectActions]);

    const pauseRecording = useCallback(() => {
        isPausedRef.current = true;
        setIsRecording(false);

        // 브라우저 내 스크립트도 일시정지
        browserManager.evaluate('window.__XGEN_RECORDER && window.__XGEN_RECORDER.pause()').catch(() => {});
    }, []);

    const resumeRecording = useCallback(() => {
        isPausedRef.current = false;
        setIsRecording(true);

        browserManager.evaluate('window.__XGEN_RECORDER && window.__XGEN_RECORDER.resume()').catch(() => {});
    }, []);

    const closeBrowser = useCallback(async () => {
        console.log('[DEBUG][closeBrowser] ========== CLOSING BROWSER ==========');
        stopPolling();
        setIsOpen(false);
        setIsRecording(false);
        setCurrentUrl(null);
        setScreenshot(null);
        setInjectionStatus('idle');
        setRecordingStartTime(null);
        isPausedRef.current = false;
        lastUrlRef.current = null;
        lastEmittedActionRef.current = null;

        try {
            await browserManager.closeBrowser();
            console.log('[DEBUG][closeBrowser] browserManager.closeBrowser() success');
        } catch (err) {
            console.warn('[DEBUG][closeBrowser] Error closing browser:', err);
        }

        onClose?.();
        console.log('[DEBUG][closeBrowser] ========== BROWSER CLOSED ==========');
    }, [stopPolling, onClose]);

    return {
        isOpen,
        isRecording,
        currentUrl,
        screenshot,
        actionCount,
        injectionStatus,
        recordingStartTime,
        startRecording,
        stopRecording,
        pauseRecording,
        resumeRecording,
        closeBrowser,
    };
}
