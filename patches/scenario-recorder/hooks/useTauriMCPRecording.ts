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
 * Popup 모드의 postMessage 대신 evaluate 폴링 방식 사용.
 */

export interface UseTauriMCPRecordingOptions {
    onAction?: (action: Partial<RecordedAction>) => void;
    onReady?: (url: string) => void;
    onNavigate?: (url: string) => void;
    onError?: (error: string) => void;
    onClose?: () => void;
}

export interface UseTauriMCPRecordingReturn {
    isOpen: boolean;
    isRecording: boolean;
    currentUrl: string | null;
    screenshot: string | null;
    startRecording: (url: string) => Promise<void>;
    stopRecording: () => Promise<void>;
    pauseRecording: () => void;
    resumeRecording: () => void;
    closeBrowser: () => Promise<void>;
}

// 캡처 스크립트 — Playwright 브라우저에 주입
// postMessage 대신 window.__XGEN_RECORDER.actions[] 배열에 저장
// 폴링으로 getActions() 호출하여 수집
const CAPTURE_SCRIPT = `
(function() {
    if (window.__XGEN_RECORDER_INITIALIZED) return;
    window.__XGEN_RECORDER_INITIALIZED = true;

    const XGEN_RECORDER = {
        paused: false,
        actions: [],
        lastCollectedIndex: 0,

        init: function() {
            this.attachEventListeners();
        },

        attachEventListeners: function() {
            document.addEventListener('click', (e) => {
                if (!this.paused) this.captureClick(e);
            }, true);

            let inputTimeout;
            document.addEventListener('input', (e) => {
                if (this.paused) return;
                clearTimeout(inputTimeout);
                inputTimeout = setTimeout(() => {
                    this.captureInput(e);
                }, 500);
            }, true);

            const originalPushState = history.pushState;
            const originalReplaceState = history.replaceState;
            const self = this;

            history.pushState = function() {
                originalPushState.apply(this, arguments);
                self.captureNavigation();
            };

            history.replaceState = function() {
                originalReplaceState.apply(this, arguments);
                self.captureNavigation();
            };

            window.addEventListener('popstate', () => {
                this.captureNavigation();
            });
        },

        captureClick: function(e) {
            const target = e.target;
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
                        text: target.textContent?.trim().substring(0, 50) || null,
                        position: { x: e.clientX, y: e.clientY }
                    }
                }
            });
        },

        captureInput: function(e) {
            const target = e.target;
            if (!target || !['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;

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
                const classes = el.className.split(' ').filter(c => c.length > 0 && !c.startsWith('__'));
                if (classes.length > 0) {
                    const selector = el.tagName.toLowerCase() + '.' + classes.map(c => CSS.escape(c)).join('.');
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
            const path = [];
            while (el && el.nodeType === Node.ELEMENT_NODE && el.tagName !== 'HTML') {
                let selector = el.tagName.toLowerCase();
                if (el.id) {
                    path.unshift('#' + CSS.escape(el.id));
                    break;
                }
                let sibling = el, nth = 1;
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
            const alternatives = [];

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
                const classes = el.className.split(' ').filter(c => c.length > 0 && !c.startsWith('__'));
                if (classes.length > 0) {
                    alternatives.push({
                        selector: el.tagName.toLowerCase() + '.' + classes.map(c => CSS.escape(c)).join('.'),
                        type: 'class', confidence: 0.7
                    });
                }
            }
            const text = el.textContent?.trim();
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
            const newActions = this.actions.slice(this.lastCollectedIndex);
            this.lastCollectedIndex = this.actions.length;
            return JSON.stringify(newActions);
        },

        getUrl: function() {
            return window.location.href;
        },

        pause: function() { this.paused = true; },
        resume: function() { this.paused = false; }
    };

    window.__XGEN_RECORDER = XGEN_RECORDER;
    XGEN_RECORDER.init();
})();
`;

// evaluate 래퍼 — 캡처 스크립트 주입용 Playwright 코드
const INJECT_CODE = `async (page) => {
    await page.evaluate(() => {
        ${CAPTURE_SCRIPT}
    });
    return 'injected';
}`;

export function useTauriMCPRecording(
    options: UseTauriMCPRecordingOptions = {}
): UseTauriMCPRecordingReturn {
    const { onAction, onReady, onNavigate, onError, onClose } = options;

    const [isOpen, setIsOpen] = useState(false);
    const [isRecording, setIsRecording] = useState(false);
    const [currentUrl, setCurrentUrl] = useState<string | null>(null);
    const [screenshot, setScreenshot] = useState<string | null>(null);

    const pollingRef = useRef<NodeJS.Timeout | null>(null);
    const lastUrlRef = useRef<string | null>(null);
    const isPausedRef = useRef(false);
    const isStoppingRef = useRef(false);

    // 폴링 정리
    const stopPolling = useCallback(() => {
        if (pollingRef.current) {
            clearInterval(pollingRef.current);
            pollingRef.current = null;
        }
    }, []);

    // 액션 수집 헬퍼 — 폴링 루프와 stopRecording 양쪽에서 사용
    const collectActions = useCallback(async () => {
        try {
            const actionsResult = await browserManager.evaluate(
                'window.__XGEN_RECORDER ? window.__XGEN_RECORDER.getActions() : "[]"'
            );

            if (actionsResult.success && actionsResult.data != null) {
                let events: any[] | null = null;

                if (typeof actionsResult.data === 'string') {
                    try {
                        const parsed = JSON.parse(actionsResult.data);
                        events = Array.isArray(parsed) ? parsed : null;
                    } catch {
                        // JSON 파싱 실패
                    }
                } else if (Array.isArray(actionsResult.data)) {
                    events = actionsResult.data;
                }

                if (events && events.length > 0) {
                    console.log(`[TauriMCPRecording] Got ${events.length} new events`);
                    for (const event of events) {
                        if (event.type === 'action' && event.action) {
                            const a = event.action;
                            onAction?.({
                                action_id: `action_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                                type: a.type === 'input' ? 'type' : a.type,
                                selector: a.selector,
                                selector_alternatives: a.selectorAlternatives || [],
                                value: a.value,
                                value_type: 'literal',
                                timestamp: new Date(a.timestamp).toISOString(),
                                element_tag: a.metadata?.tag,
                                element_text: a.metadata?.text,
                                wait_after: 0,
                                only_if_confirmed: false,
                            });
                        } else if (event.type === 'navigate' && event.url) {
                            setCurrentUrl(event.url);
                            onNavigate?.(event.url);
                        }
                    }
                    return events.length;
                }
            }
        } catch (err) {
            console.warn('[TauriMCPRecording] collectActions error:', err);
        }
        return 0;
    }, [onAction, onNavigate]);

    // 캡처 스크립트 주입
    const injectCaptureScript = useCallback(async () => {
        try {
            const result = await browserManager.runCode(INJECT_CODE);
            console.log('[TauriMCPRecording] Capture script injected:', result.success, result.data);

            // 주입 확인
            const check = await browserManager.evaluate('typeof window.__XGEN_RECORDER');
            console.log('[TauriMCPRecording] __XGEN_RECORDER check:', check.data);
        } catch (err) {
            console.warn('[TauriMCPRecording] Failed to inject capture script:', err);
        }
    }, []);

    // 폴링 루프: 액션 수집 + URL 변경 감지
    const startPolling = useCallback(() => {
        stopPolling();

        pollingRef.current = setInterval(async () => {
            if (isPausedRef.current) return;

            try {
                // 1. 새 액션 수집
                await collectActions();

                // 2. URL 변경 감지 → 캡처 스크립트 재주입
                const urlResult = await browserManager.evaluate('window.location.href');
                if (urlResult.success && urlResult.data) {
                    const newUrl = typeof urlResult.data === 'string'
                        ? urlResult.data.replace(/^"|"$/g, '')
                        : String(urlResult.data);
                    if (newUrl && newUrl !== lastUrlRef.current) {
                        console.log(`[TauriMCPRecording] URL changed: ${lastUrlRef.current} → ${newUrl}`);
                        lastUrlRef.current = newUrl;
                        setCurrentUrl(newUrl);
                        // 페이지 전환 시 재주입
                        await injectCaptureScript();
                    }
                }
            } catch (err) {
                console.warn('[TauriMCPRecording] Polling error:', err);
            }
        }, 1500);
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

            // 2. URL 이동
            await browserManager.navigate(url);
            setCurrentUrl(url);
            lastUrlRef.current = url;

            // 3. 페이지 로드 대기
            await new Promise((resolve) => setTimeout(resolve, 1500));

            // 4. 캡처 스크립트 주입
            await injectCaptureScript();

            // 5. 녹화 시작
            setIsRecording(true);
            isPausedRef.current = false;
            onReady?.(url);

            // 6. 폴링 시작
            startPolling();

            console.log('[TauriMCPRecording] Recording started:', url);
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to start recording';
            onError?.(msg);
            console.error('[TauriMCPRecording] Start error:', err);
        }
    }, [injectCaptureScript, startPolling, onReady, onError]);

    const stopRecording = useCallback(async () => {
        // 중복 호출 방지
        if (isStoppingRef.current) return;
        isStoppingRef.current = true;

        try {
            // 1. 폴링 중지 (새 폴링 사이클 방지)
            stopPolling();

            // 2. 마지막으로 남은 액션 수집 (핵심!)
            console.log('[TauriMCPRecording] Collecting remaining actions before stop...');
            const count = await collectActions();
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
        startRecording,
        stopRecording,
        pauseRecording,
        resumeRecording,
        closeBrowser,
    };
}
