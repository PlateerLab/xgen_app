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

            document.addEventListener('keydown', function(e) {
                if (XGEN_RECORDER.paused) return;
                if (e.key === 'Enter') {
                    var target = e.target;
                    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
                        XGEN_RECORDER.captureInput(e);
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

            this.actions.push({
                type: 'action',
                action: {
                    type: target.tagName === 'SELECT' ? 'select' : 'input',
                    selector: this.generateSelector(target),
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
            if (el.id) return '#' + CSS.escape(el.id);
            if (el.name) return el.tagName.toLowerCase() + '[name="' + el.name + '"]';

            if (el.className && typeof el.className === 'string') {
                var classes = el.className.split(' ').filter(function(c) { return c.length > 0 && c.indexOf('__') !== 0; });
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

            if (el.id) {
                alternatives.push({ selector: '#' + CSS.escape(el.id), type: 'id', confidence: 1.0 });
            }
            if (el.name) {
                alternatives.push({
                    selector: el.tagName.toLowerCase() + '[name="' + el.name + '"]',
                    type: 'name', confidence: 0.9
                });
            }
            if (el.className && typeof el.className === 'string') {
                var classes = el.className.split(' ').filter(function(c) { return c.length > 0 && c.indexOf('__') !== 0; });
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
            var newActions = this.actions.slice(this.lastCollectedIndex);
            this.lastCollectedIndex = this.actions.length;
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

            if (actionsResult.success && actionsResult.data != null) {
                let payload: { events: any[]; url: string } | null = null;

                if (typeof actionsResult.data === 'string') {
                    try {
                        const parsed = JSON.parse(actionsResult.data);
                        if (parsed && Array.isArray(parsed.events)) {
                            payload = parsed;
                        }
                    } catch {
                        // JSON 파싱 실패
                    }
                } else if (actionsResult.data && Array.isArray(actionsResult.data.events)) {
                    payload = actionsResult.data;
                }

                if (!payload) return { count: 0 };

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
                        }
                        // 연속 navigate → 마지막 URL로 교체
                        if (event.type === 'navigate' && prev?.type === 'navigate') {
                            prev.url = event.url;
                            continue;
                        }
                        merged.push(event);
                    }

                    console.log(`[TauriMCPRecording] Got ${events.length} events → ${merged.length} after merge`);
                    actionCountRef.current += merged.length;
                    setActionCount(actionCountRef.current);
                    for (const event of merged) {
                        if (event.type === 'action' && event.action) {
                            const a = event.action;
                            console.log(`[TauriMCPRecording] Action: ${a.type} ${a.selector || ''} ${a.value || ''}`);
                            onAction?.({
                                action_id: `action_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                                type: a.type === 'input' ? 'type' : a.type === 'keypress' ? 'press_key' : a.type,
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
                                wait_after: 0,
                                only_if_confirmed: false,
                                in_loop: false,
                            });
                        } else if (event.type === 'navigate' && event.url) {
                            console.log(`[TauriMCPRecording] Navigate: ${event.url}`);
                            setCurrentUrl(event.url);
                            onNavigate?.(event.url);
                            onAction?.({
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
                                wait_after: 0,
                                only_if_confirmed: false,
                                in_loop: false,
                            });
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
        try {
            const code = `async (page) => {
                await page.addInitScript(() => { ${CAPTURE_SCRIPT_IIFE} });
                return 'persistent-ok';
            }`;
            const result = await browserManager.runCode(code);
            console.log('[TauriMCPRecording] Persistent injection installed:', result.success);
        } catch (err) {
            console.warn('[TauriMCPRecording] Failed to install persistent injection:', err);
        }
    }, []);

    // 캡처 스크립트 주입 — evaluate 단일 호출로 주입+검증 동시 수행
    // runCode/browser_run_code는 browser_evaluate와 다른 컨텍스트일 수 있으므로 사용하지 않음
    const injectCaptureScript = useCallback(async (): Promise<boolean> => {
        const expression = `(function() { ${CAPTURE_SCRIPT_BODY} })()`;
        setInjectionStatus('pending');

        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                const result = await browserManager.evaluate(expression);
                const status = result.data;
                console.log(`[TauriMCPRecording] Inject attempt ${attempt}: ${status}`);

                if (status === 'object') {
                    setInjectionStatus('success');
                    return true;
                }
            } catch (err) {
                console.warn(`[TauriMCPRecording] Inject attempt ${attempt} error:`, err);
            }

            if (attempt < 3) {
                await new Promise(r => setTimeout(r, 1000));
            }
        }

        console.error('[TauriMCPRecording] All injection attempts failed');
        setInjectionStatus('failed');
        return false;
    }, []);

    // 연속 폴링 루프: 단일 evaluate로 이벤트+URL 수집 → 완료 즉시 다음 호출
    const startPolling = useCallback(() => {
        stopPolling();
        let active = true;

        const loop = async () => {
            while (active) {
                if (isPausedRef.current) {
                    await new Promise(r => setTimeout(r, 300));
                    continue;
                }

                try {
                    // 단일 evaluate로 이벤트 + URL 동시 수집
                    const { url } = await collectActions();

                    // URL 변경 감지 → 재주입
                    if (url) {
                        const cleanUrl = url.replace(/^"|"$/g, '');
                        if (cleanUrl && cleanUrl !== lastUrlRef.current) {
                            console.log(`[TauriMCPRecording] URL changed: ${lastUrlRef.current} → ${cleanUrl}`);
                            lastUrlRef.current = cleanUrl;
                            setCurrentUrl(cleanUrl);
                            await injectCaptureScript();
                        }
                    }
                } catch (err) {
                    console.warn('[TauriMCPRecording] Polling error:', err);
                    await new Promise(r => setTimeout(r, 500));
                }

                // 최소 간격 (연속 호출 과부하 방지)
                await new Promise(r => setTimeout(r, 100));
            }
        };

        loop();

        // stopPolling에서 사용할 cleanup
        pollingRef.current = { cancel: () => { active = false; } } as any;
    }, [stopPolling, collectActions, injectCaptureScript]);

    // cleanup on unmount
    useEffect(() => {
        return () => {
            stopPolling();
        };
    }, [stopPolling]);

    const startRecording = useCallback(async (url: string) => {
        try {
            // 1. Playwright MCP 시작
            const startResult = await browserManager.startForScenario({
                scenarioId: `rec_${Date.now()}`,
                executionId: `rec_exec_${Date.now()}`,
                scenarioName: 'Tauri MCP Recording',
            });

            if (!startResult.success) {
                onError?.(startResult.error || 'Failed to start Playwright browser');
                return;
            }

            setIsOpen(true);
            setActionCount(0);
            actionCountRef.current = 0;
            setInjectionStatus('pending');

            // 2. addInitScript 등록 (네비게이션 시 자동 재주입)
            await installPersistentInjection();

            // 3. URL 이동
            await browserManager.navigate(url);
            setCurrentUrl(url);
            lastUrlRef.current = url;

            // 4. 페이지 로드 대기 (충분히 대기)
            await new Promise((resolve) => setTimeout(resolve, 2000));

            // 5. 캡처 스크립트 주입 (재시도 포함)
            const injected = await injectCaptureScript();
            if (!injected) {
                console.warn('[TauriMCPRecording] Initial injection failed, polling will retry');
            }

            // 6. 녹화 시작
            setIsRecording(true);
            setRecordingStartTime(Date.now());
            isPausedRef.current = false;
            onReady?.(url);

            // 7. 폴링 시작
            startPolling();

            console.log('[TauriMCPRecording] Recording started:', url);
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to start recording';
            onError?.(msg);
            console.error('[TauriMCPRecording] Start error:', err);
        }
    }, [installPersistentInjection, injectCaptureScript, startPolling, onReady, onError]);

    const stopRecording = useCallback(async () => {
        // 중복 호출 방지
        if (isStoppingRef.current) return;
        isStoppingRef.current = true;

        try {
            // 1. 폴링 중지 (새 폴링 사이클 방지)
            stopPolling();

            // 2. 마지막으로 남은 액션 수집 (핵심!)
            console.log('[TauriMCPRecording] Collecting remaining actions before stop...');
            const { count } = await collectActions();
            console.log(`[TauriMCPRecording] Final collection: ${count} events`);

            // 3. 상태 업데이트
            setIsRecording(false);
            isPausedRef.current = false;
            console.log('[TauriMCPRecording] Recording stopped (browser kept open)');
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
        stopPolling();
        setIsOpen(false);
        setIsRecording(false);
        setCurrentUrl(null);
        setScreenshot(null);
        setInjectionStatus('idle');
        setRecordingStartTime(null);
        isPausedRef.current = false;
        lastUrlRef.current = null;

        try {
            await browserManager.closeBrowser();
        } catch (err) {
            console.warn('[TauriMCPRecording] Error closing browser:', err);
        }

        onClose?.();
        console.log('[TauriMCPRecording] Browser closed');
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
