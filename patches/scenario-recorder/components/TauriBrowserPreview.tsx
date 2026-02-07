'use client';

import React, { useState, useCallback, useRef } from 'react';
import {
    FiRefreshCw,
    FiMaximize2,
    FiMinimize2,
    FiExternalLink,
    FiChevronUp,
    FiChevronDown,
    FiChevronsUp,
    FiChevronsDown,
    FiChevronLeft,
    FiChevronRight,
    FiTarget,
    FiCopy,
    FiMousePointer,
    FiAlertCircle,
} from 'react-icons/fi';
import { browserManager } from '@/lib/mcp';
import styles from './BrowserPreview.module.scss';

/**
 * Tauri 로컬 Playwright 기반 브라우저 프리뷰
 *
 * 기존 BrowserPreview (HTTP API → xgen-workflow) 대신
 * browserManager → TauriMCPClient → Rust IPC → 로컬 Playwright를 사용합니다.
 */

type InteractionMode = 'none' | 'select' | 'click';

interface ElementInfo {
    found: boolean;
    selector?: string;
    selectorAlternatives?: Array<{
        selector: string;
        type: string;
        confidence: number;
    }>;
    element?: {
        tag: string;
        text: string | null;
        isInput: boolean;
        isClickable: boolean;
    };
    found_count?: number;
}

interface PageInfo {
    scrollX: number;
    scrollY: number;
    scrollWidth: number;
    scrollHeight: number;
    viewportWidth: number;
    viewportHeight: number;
    canScrollUp: boolean;
    canScrollDown: boolean;
    canScrollLeft: boolean;
    canScrollRight: boolean;
}

interface TauriBrowserPreviewProps {
    screenshot: string | null;
    currentUrl: string | null;
    isRecording: boolean;
    onElementSelect?: (element: ElementInfo) => void;
    onActionRecorded?: (action: { type: string; selector: string; value?: string }) => void;
}

const TauriBrowserPreview: React.FC<TauriBrowserPreviewProps> = ({
    screenshot: externalScreenshot,
    currentUrl,
    isRecording,
    onElementSelect,
    onActionRecorded,
}) => {
    const [localScreenshot, setLocalScreenshot] = useState<string | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [lastUpdatedText, setLastUpdatedText] = useState<string>('');
    const [pageInfo, setPageInfo] = useState<PageInfo | null>(null);
    const [selectedElement, setSelectedElement] = useState<ElementInfo | null>(null);
    const [interactionMode, setInteractionMode] = useState<InteractionMode>('none');
    const [isExecuting, setIsExecuting] = useState(false);
    const [multipleElementsWarning, setMultipleElementsWarning] = useState<string | null>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const imageRef = useRef<HTMLImageElement>(null);

    // 외부 스크린샷 (폴링) 또는 로컬 스크린샷 사용
    const displayScreenshot = externalScreenshot || localScreenshot;

    const fetchScreenshot = useCallback(async () => {
        setIsLoading(true);
        try {
            const result = await browserManager.takeScreenshot();
            if (result.success && result.content) {
                for (const item of result.content) {
                    if (item.type === 'image' && item.data) {
                        setLocalScreenshot(`data:image/png;base64,${item.data}`);
                        setLastUpdatedText(new Date().toLocaleTimeString());
                        break;
                    }
                }
            }
        } catch (error) {
            console.error('[TauriBrowserPreview] Failed to fetch screenshot:', error);
        } finally {
            setIsLoading(false);
        }
    }, []);

    const fetchPageInfo = useCallback(async () => {
        try {
            const result = await browserManager.evaluate(`JSON.stringify({
                scrollX: window.scrollX,
                scrollY: window.scrollY,
                scrollWidth: document.documentElement.scrollWidth,
                scrollHeight: document.documentElement.scrollHeight,
                viewportWidth: window.innerWidth,
                viewportHeight: window.innerHeight,
                canScrollUp: window.scrollY > 0,
                canScrollDown: window.scrollY + window.innerHeight < document.documentElement.scrollHeight,
                canScrollLeft: window.scrollX > 0,
                canScrollRight: window.scrollX + window.innerWidth < document.documentElement.scrollWidth
            })`);

            if (result.success && result.content) {
                const text = result.content.map((c: any) => c.text || '').join('');
                try {
                    setPageInfo(JSON.parse(text));
                } catch {}
            }
        } catch (error) {
            console.error('[TauriBrowserPreview] Failed to fetch page info:', error);
        }
    }, []);

    const handleScroll = async (direction: string) => {
        const scrollMap: Record<string, string> = {
            up: 'window.scrollBy(0, -300)',
            down: 'window.scrollBy(0, 300)',
            left: 'window.scrollBy(-300, 0)',
            right: 'window.scrollBy(300, 0)',
            top: 'window.scrollTo(0, 0)',
            bottom: 'window.scrollTo(0, document.documentElement.scrollHeight)',
        };

        const expr = scrollMap[direction];
        if (!expr) return;

        try {
            await browserManager.evaluate(expr);
            await fetchScreenshot();
            await fetchPageInfo();
        } catch (error) {
            console.error('[TauriBrowserPreview] Failed to scroll:', error);
        }
    };

    const handleImageClick = async (e: React.MouseEvent<HTMLImageElement>) => {
        if (interactionMode === 'none' || !imageRef.current) return;

        const rect = imageRef.current.getBoundingClientRect();
        const scaleX = imageRef.current.naturalWidth / rect.width;
        const scaleY = imageRef.current.naturalHeight / rect.height;

        const x = Math.round((e.clientX - rect.left) * scaleX);
        const y = Math.round((e.clientY - rect.top) * scaleY);

        setMultipleElementsWarning(null);

        if (interactionMode === 'select') {
            // 선택 모드: 요소 정보 가져오기
            try {
                const result = await browserManager.evaluate(`(() => {
                    const el = document.elementFromPoint(${x}, ${y});
                    if (!el) return JSON.stringify({ found: false });

                    function genSelector(el) {
                        if (el.id) return '#' + CSS.escape(el.id);
                        if (el.name) return el.tagName.toLowerCase() + '[name="' + el.name + '"]';
                        const path = [];
                        let node = el;
                        while (node && node.nodeType === 1 && node.tagName !== 'HTML') {
                            let s = node.tagName.toLowerCase();
                            if (node.id) { path.unshift('#' + CSS.escape(node.id)); break; }
                            let sib = node, n = 1;
                            while (sib = sib.previousElementSibling) { if (sib.tagName === node.tagName) n++; }
                            if (n > 1) s += ':nth-of-type(' + n + ')';
                            path.unshift(s);
                            node = node.parentNode;
                            if (path.length > 5) break;
                        }
                        return path.join(' > ');
                    }

                    const selector = genSelector(el);
                    const tag = el.tagName.toLowerCase();
                    const isInput = ['INPUT','TEXTAREA','SELECT'].includes(el.tagName);
                    const isClickable = ['A','BUTTON','INPUT','SELECT','TEXTAREA'].includes(el.tagName) || el.onclick != null || el.getAttribute('role') === 'button';

                    return JSON.stringify({
                        found: true,
                        selector: selector,
                        element: {
                            tag: tag,
                            text: el.textContent?.trim().substring(0, 50) || null,
                            isInput: isInput,
                            isClickable: isClickable
                        }
                    });
                })()`);

                if (result.success && result.content) {
                    const text = result.content.map((c: any) => c.text || '').join('');
                    try {
                        const data = JSON.parse(text);
                        if (data.found) {
                            setSelectedElement(data);
                            onElementSelect?.(data);
                            await fetchScreenshot();
                        } else {
                            setSelectedElement(null);
                        }
                    } catch {}
                }
            } catch (error) {
                console.error('[TauriBrowserPreview] Failed to get element:', error);
            }
        } else if (interactionMode === 'click') {
            // 클릭 모드: Playwright에서 클릭 실행
            setIsExecuting(true);
            try {
                const code = `async (page) => {
                    await page.mouse.click(${x}, ${y});
                    return 'clicked';
                }`;
                const result = await browserManager.runCode(code);

                if (result.success) {
                    if (isRecording && onActionRecorded) {
                        // 클릭 위치의 요소 셀렉터 가져오기
                        const selectorResult = await browserManager.evaluate(`(() => {
                            const el = document.elementFromPoint(${x}, ${y});
                            if (!el) return '';
                            if (el.id) return '#' + CSS.escape(el.id);
                            if (el.name) return el.tagName.toLowerCase() + '[name="' + el.name + '"]';
                            return el.tagName.toLowerCase();
                        })()`);

                        const selector = selectorResult.content?.map((c: any) => c.text || '').join('') || `position(${x},${y})`;
                        onActionRecorded({ type: 'click', selector });
                    }

                    await new Promise(resolve => setTimeout(resolve, 500));
                    await fetchScreenshot();
                }
            } catch (error) {
                console.error('[TauriBrowserPreview] Failed to click:', error);
            } finally {
                setIsExecuting(false);
            }
        }
    };

    const copySelector = (selector: string) => {
        navigator.clipboard.writeText(selector);
    };

    const handleFullscreen = () => {
        if (containerRef.current) {
            if (!isFullscreen) {
                containerRef.current.requestFullscreen?.();
            } else {
                document.exitFullscreen?.();
            }
            setIsFullscreen(!isFullscreen);
        }
    };

    const handleOpenInNewTab = () => {
        if (currentUrl) {
            window.open(currentUrl, '_blank');
        }
    };

    return (
        <div
            ref={containerRef}
            className={`${styles.container} ${isFullscreen ? styles.fullscreen : ''}`}
        >
            {/* Toolbar */}
            <div className={styles.toolbar}>
                <div className={styles.urlDisplay}>
                    <span className={styles.urlText}>{currentUrl || 'No URL'}</span>
                </div>
                <div className={styles.actions}>
                    <button
                        className={`${styles.toolbarButton} ${interactionMode === 'select' ? styles.active : ''}`}
                        onClick={() => setInteractionMode(interactionMode === 'select' ? 'none' : 'select')}
                        title={interactionMode === 'select' ? 'Exit select mode' : 'Select element mode'}
                    >
                        <FiTarget />
                    </button>
                    <button
                        className={`${styles.toolbarButton} ${interactionMode === 'click' ? styles.active : ''}`}
                        onClick={() => setInteractionMode(interactionMode === 'click' ? 'none' : 'click')}
                        title={interactionMode === 'click' ? 'Exit click mode' : 'Click interaction mode'}
                        disabled={isExecuting}
                    >
                        <FiMousePointer />
                    </button>
                    <button
                        className={styles.toolbarButton}
                        onClick={async () => { await fetchScreenshot(); await fetchPageInfo(); }}
                        disabled={isLoading}
                        title="Refresh screenshot"
                    >
                        <FiRefreshCw className={isLoading ? styles.spinning : ''} />
                    </button>
                    <button
                        className={styles.toolbarButton}
                        onClick={handleFullscreen}
                        title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                    >
                        {isFullscreen ? <FiMinimize2 /> : <FiMaximize2 />}
                    </button>
                    <button
                        className={styles.toolbarButton}
                        onClick={handleOpenInNewTab}
                        disabled={!currentUrl}
                        title="Open in new tab"
                    >
                        <FiExternalLink />
                    </button>
                </div>
            </div>

            {/* Preview Content */}
            <div className={styles.previewContent}>
                {displayScreenshot ? (
                    <div className={styles.screenshotContainer}>
                        <img
                            ref={imageRef}
                            src={displayScreenshot}
                            alt="Browser Preview"
                            className={`${styles.screenshot} ${interactionMode !== 'none' ? styles.selectMode : ''} ${isExecuting ? styles.executing : ''}`}
                            onClick={handleImageClick}
                        />

                        {/* Scroll Controls */}
                        <div className={styles.scrollControls}>
                            <button className={styles.scrollButton} onClick={() => handleScroll('top')} disabled={!pageInfo?.canScrollUp} title="Scroll to top">
                                <FiChevronsUp />
                            </button>
                            <button className={styles.scrollButton} onClick={() => handleScroll('up')} disabled={!pageInfo?.canScrollUp} title="Scroll up">
                                <FiChevronUp />
                            </button>
                            <button className={styles.scrollButton} onClick={() => handleScroll('down')} disabled={!pageInfo?.canScrollDown} title="Scroll down">
                                <FiChevronDown />
                            </button>
                            <button className={styles.scrollButton} onClick={() => handleScroll('bottom')} disabled={!pageInfo?.canScrollDown} title="Scroll to bottom">
                                <FiChevronsDown />
                            </button>
                        </div>

                        {(pageInfo?.canScrollLeft || pageInfo?.canScrollRight) && (
                            <div className={styles.horizontalScrollControls}>
                                <button className={styles.scrollButton} onClick={() => handleScroll('left')} disabled={!pageInfo?.canScrollLeft} title="Scroll left">
                                    <FiChevronLeft />
                                </button>
                                <button className={styles.scrollButton} onClick={() => handleScroll('right')} disabled={!pageInfo?.canScrollRight} title="Scroll right">
                                    <FiChevronRight />
                                </button>
                            </div>
                        )}
                    </div>
                ) : (
                    <div className={styles.placeholder}>
                        {isLoading ? (
                            <div className={styles.loadingSpinner}>
                                <FiRefreshCw className={styles.spinning} />
                                <p>Loading preview...</p>
                            </div>
                        ) : (
                            <p>Start recording to see browser preview</p>
                        )}
                    </div>
                )}

                {/* Interaction Mode Indicator */}
                {interactionMode !== 'none' && displayScreenshot && (
                    <div className={`${styles.selectModeIndicator} ${interactionMode === 'click' ? styles.clickMode : ''}`}>
                        {interactionMode === 'select' ? <FiTarget /> : <FiMousePointer />}
                        {interactionMode === 'select'
                            ? 'Click on an element to get its selector'
                            : 'Click to execute action in browser'}
                        {isExecuting && <span className={styles.executingSpinner}>...</span>}
                    </div>
                )}

                {/* Multiple Elements Warning */}
                {multipleElementsWarning && (
                    <div className={styles.warningBanner}>
                        <FiAlertCircle />
                        {multipleElementsWarning}
                        <button onClick={() => setMultipleElementsWarning(null)}>&times;</button>
                    </div>
                )}

                {/* Recording indicator */}
                {isRecording && (
                    <div className={styles.recordingIndicator}>
                        <span className={styles.recordingDot} />
                        Tauri MCP Recording
                    </div>
                )}
            </div>

            {/* Selected Element Info */}
            {selectedElement?.found && (
                <div className={styles.elementInfo}>
                    <div className={styles.elementInfoHeader}>
                        <span>Selected Element</span>
                        <button
                            className={styles.copyButton}
                            onClick={() => copySelector(selectedElement.selector || '')}
                            title="Copy selector"
                        >
                            <FiCopy />
                        </button>
                    </div>
                    <div className={styles.selectorDisplay}>
                        <code>{selectedElement.selector}</code>
                    </div>
                    {selectedElement.element && (
                        <div className={styles.elementDetails}>
                            <span className={styles.tag}>&lt;{selectedElement.element.tag}&gt;</span>
                            {selectedElement.element.isInput && <span className={styles.badge}>Input</span>}
                            {selectedElement.element.isClickable && <span className={styles.badge}>Clickable</span>}
                            {selectedElement.element.text && (
                                <span className={styles.text}>
                                    &quot;{selectedElement.element.text.substring(0, 50)}
                                    {selectedElement.element.text.length > 50 ? '...' : ''}&quot;
                                </span>
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* Status bar */}
            <div className={styles.statusBar}>
                <span>
                    {lastUpdatedText
                        ? `Last updated: ${lastUpdatedText}`
                        : 'Auto-refreshing from recording'}
                </span>
                {pageInfo && (
                    <span className={styles.scrollInfo}>
                        Scroll: {pageInfo.scrollY}px / {pageInfo.scrollHeight - pageInfo.viewportHeight}px
                    </span>
                )}
                {isRecording && (
                    <span className={styles.recordingStatus}>
                        Local Playwright MCP
                    </span>
                )}
            </div>
        </div>
    );
};

export default TauriBrowserPreview;
