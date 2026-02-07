'use client';

/**
 * Tool Call Card
 *
 * 에이전트의 도구 호출 결과를 표시하는 접이식 카드.
 */

import React, { useState } from 'react';
import { FiChevronDown, FiChevronRight, FiCheck, FiX, FiClock, FiTerminal, FiFolder, FiGlobe } from 'react-icons/fi';
import type { ToolCall, ToolResult } from '../tools/ToolRegistry';
import styles from './AgentChat.module.scss';

interface ToolCallCardProps {
    call: ToolCall;
    result?: ToolResult | null;
    isExecuting?: boolean;
}

const TOOL_ICONS: Record<string, React.ReactNode> = {
    exec: <FiTerminal />,
    fs_read: <FiFolder />,
    fs_write: <FiFolder />,
    fs_list: <FiFolder />,
    fs_exists: <FiFolder />,
    fs_mkdir: <FiFolder />,
    fs_remove: <FiFolder />,
    browser_start: <FiGlobe />,
    browser_navigate: <FiGlobe />,
    browser_click: <FiGlobe />,
    browser_fill: <FiGlobe />,
    browser_type: <FiGlobe />,
    browser_screenshot: <FiGlobe />,
    browser_evaluate: <FiGlobe />,
    browser_press_key: <FiGlobe />,
    browser_close: <FiGlobe />,
};

export function ToolCallCard({ call, result, isExecuting }: ToolCallCardProps) {
    const [expanded, setExpanded] = useState(false);
    const icon = TOOL_ICONS[call.tool] || <FiTerminal />;

    const statusClass = isExecuting
        ? styles.toolExecuting
        : result?.success
            ? styles.toolSuccess
            : result
                ? styles.toolFailed
                : '';

    return (
        <div className={`${styles.toolCard} ${statusClass}`}>
            <div
                className={styles.toolCardHeader}
                onClick={() => setExpanded(!expanded)}
            >
                <span className={styles.toolIcon}>{icon}</span>
                <span className={styles.toolName}>{call.tool}</span>
                <span className={styles.toolArgs}>
                    {Object.entries(call.args)
                        .map(([k, v]) => `${k}=${typeof v === 'string' && v.length > 40 ? v.substring(0, 40) + '...' : JSON.stringify(v)}`)
                        .join(', ')}
                </span>

                <span className={styles.toolStatus}>
                    {isExecuting && <FiClock className={styles.spinning} />}
                    {result?.success && <FiCheck />}
                    {result && !result.success && <FiX />}
                </span>

                {result?.duration && (
                    <span className={styles.toolDuration}>{result.duration}ms</span>
                )}

                <span className={styles.toolExpand}>
                    {expanded ? <FiChevronDown /> : <FiChevronRight />}
                </span>
            </div>

            {expanded && result && (
                <div className={styles.toolCardBody}>
                    {/* Screenshot preview */}
                    {result.data?.type === 'image' && result.data.base64 && (
                        <div className={styles.toolScreenshot}>
                            <img
                                src={`data:image/png;base64,${result.data.base64}`}
                                alt="Browser screenshot"
                            />
                        </div>
                    )}

                    {/* Text output */}
                    <pre className={styles.toolOutput}>
                        {result.output}
                    </pre>
                </div>
            )}
        </div>
    );
}
