'use client';

import React, { useState, useRef, useEffect } from 'react';
import { FiSend, FiGlobe, FiX, FiTrash2, FiRefreshCw, FiCpu, FiUser, FiCheck, FiSquare, FiPause, FiCheckCircle, FiRepeat, FiMessageCircle } from 'react-icons/fi';
import { useAgentScenarioBuilder, type ChatMessage } from '../hooks/useAgentScenarioBuilder';
import { apiClient } from '@/app/_common/api/helper/apiClient';
import { API_BASE_URL } from '@/app/config';
import type { RecordedAction } from '../types';
import styles from './AgentChat.module.scss';

interface WorkflowInfo {
    workflow_id: string;
    workflow_name: string;
    is_deployed?: boolean;
    [key: string]: unknown;
}

interface AgentChatProps {
    /** Agent가 생성한 액션 목록을 부모에게 전달 */
    onActionsChange?: (actions: Partial<RecordedAction>[]) => void;
    /** 시나리오 저장 시작 URL 설정 */
    onUrlChange?: (url: string) => void;
}

const AgentChat: React.FC<AgentChatProps> = ({ onActionsChange, onUrlChange }) => {
    const [workflowId, setWorkflowId] = useState(
        () => (typeof window !== 'undefined' && localStorage.getItem('agent_workflow_id')) || ''
    );
    const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
    const [isLoadingWorkflows, setIsLoadingWorkflows] = useState(false);

    const {
        messages,
        actions,
        isProcessing,
        isValidating,
        isConvertingLoop,
        isBrowserOpen,
        currentUrl,
        isWaitingForHuman,
        currentRound,
        maxRounds,
        sendMessage,
        queueMessage,
        startBrowser,
        closeBrowser,
        clearChat,
        validateActions,
        convertToExcelLoop,
        resumeFromHuman,
        stopProcessing,
        pauseProcessing,
    } = useAgentScenarioBuilder({ workflowId });

    const [inputValue, setInputValue] = useState('');
    const [startUrl, setStartUrl] = useState('');
    const [showQueuedFeedback, setShowQueuedFeedback] = useState(false);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    // 워크플로우 목록 로드 (apiClient로 인증 처리)
    const loadWorkflows = async () => {
        setIsLoadingWorkflows(true);
        try {
            const response = await apiClient(`${API_BASE_URL}/api/workflow/list/detail`);
            if (!response.ok) {
                const err = await response.json().catch(() => ({ detail: response.statusText }));
                throw new Error(err.detail || 'Failed to load workflows');
            }
            const data = await response.json();
            setWorkflows(data.workflows || []);
        } catch (err) {
            console.error('[AgentChat] Failed to load workflows:', err);
        } finally {
            setIsLoadingWorkflows(false);
        }
    };

    // 초기 로드
    useEffect(() => {
        loadWorkflows();
    }, []);

    // workflow_id 변경 시 localStorage 저장
    useEffect(() => {
        if (workflowId) {
            localStorage.setItem('agent_workflow_id', workflowId);
        }
    }, [workflowId]);

    // 액션 변경 시 부모에게 알림
    useEffect(() => {
        onActionsChange?.(actions);
    }, [actions, onActionsChange]);

    // URL 변경 시 부모에게 알림
    useEffect(() => {
        if (currentUrl) {
            onUrlChange?.(currentUrl);
        }
    }, [currentUrl, onUrlChange]);

    // 자동 스크롤
    useEffect(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [messages]);

    const handleSend = async () => {
        const msg = inputValue.trim();
        if (!msg) return;

        // 실행 중이면 큐에 추가
        if (isProcessing && !isWaitingForHuman) {
            queueMessage(msg);
            setInputValue('');
            if (textareaRef.current) textareaRef.current.style.height = 'auto';
            setShowQueuedFeedback(true);
            setTimeout(() => setShowQueuedFeedback(false), 2000);
            return;
        }

        if (isProcessing) return;
        setInputValue('');
        // textarea 높이 리셋
        if (textareaRef.current) textareaRef.current.style.height = 'auto';
        await sendMessage(msg);
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            handleSend();
        }
    };

    const handleStartBrowser = async () => {
        const url = startUrl.trim();
        if (!url) return;
        if (!workflowId.trim()) {
            alert('워크플로우를 선택해주세요.');
            return;
        }
        await startBrowser(url);
    };

    /** Clean tool output for compact UI display */
    const cleanToolContent = (content: string): string => {
        const lines = content.split('\n');
        const summaries: string[] = [];
        let skipUntilNextTool = false;

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            const toolMatch = trimmed.match(/^\[(\w+)\]\s*(.*)/);
            if (toolMatch) {
                const [, tool, rest] = toolMatch;
                skipUntilNextTool = false;

                if (tool === 'snapshot') {
                    summaries.push('snapshot: 페이지 구조 확인 완료');
                    skipUntilNextTool = true;
                    continue;
                }
                if (tool === 'screenshot') {
                    summaries.push('screenshot: 화면 캡처 완료');
                    continue;
                }

                // Clean ref markers and trailing metadata
                const clean = rest
                    .replace(/\s*\[ref=\w+\]/g, '')
                    .replace(/\s*\|\s*Current page:.*$/g, '')
                    .replace(/\s*\(\d+ popup tab.*?\)/g, '')
                    .trim();
                if (clean) summaries.push(`${tool}: ${clean}`);
                continue;
            }

            if (skipUntilNextTool) continue;
            if (trimmed.startsWith('###') || trimmed.startsWith('[Open tabs]') || trimmed.startsWith('[Current page]')) continue;
        }

        return summaries.join('\n') || content.substring(0, 200);
    };

    /** Human-readable action badge label */
    const getActionLabel = (a: Partial<RecordedAction>): string => {
        const target = (a.selector || '').substring(0, 25);
        const val = a.value || '';
        switch (a.type) {
            case 'click': return `클릭: ${target || val}`.trim();
            case 'type': return `입력: "${val.substring(0, 15)}"`;
            case 'select': return `선택: "${val.substring(0, 15)}"`;
            case 'hover': return `호버: ${target || val}`.trim();
            case 'navigate': return `이동: ${(a.url || val).substring(0, 25)}`;
            case 'press_key': return `키: ${val}`;
            case 'wait': return `대기: ${val}ms`;
            default: return a.type || '';
        }
    };

    const renderMessage = (msg: ChatMessage) => {
        if (msg.isLoading) {
            return (
                <div key={msg.id} className={`${styles.message} ${styles.assistant}`}>
                    <div className={styles.loading}>
                        <span /><span /><span />
                    </div>
                </div>
            );
        }

        const roleClass = styles[msg.role] || '';

        // Tool messages: show cleaned compact output
        if (msg.role === 'tool') {
            return (
                <div key={msg.id} className={`${styles.message} ${styles.tool}`}>
                    {cleanToolContent(msg.content)}
                </div>
            );
        }

        // Assistant messages with actions: skip placeholder text
        const showContent = msg.content && msg.content !== '(액션 실행 중...)';

        return (
            <div key={msg.id} className={`${styles.message} ${roleClass}`}>
                {showContent && <div>{msg.content}</div>}
                {msg.actions && msg.actions.length > 0 && (
                    <div className={styles.actionBadges}>
                        {msg.actions.map((a, i) => (
                            <span key={i} className={styles.actionBadge}>
                                {getActionLabel(a)}
                            </span>
                        ))}
                    </div>
                )}
            </div>
        );
    };

    const selectedWorkflow = workflows.find(w => w.workflow_id === workflowId);

    // 브라우저 미시작 상태: 시작 화면
    if (!isBrowserOpen) {
        return (
            <div className={styles.container}>
                <div className={styles.header}>
                    <h3>AI Scenario Builder</h3>
                </div>
                <div className={styles.startSection}>
                    <div className={styles.startIcon}><FiCpu /></div>
                    <h3 className={styles.startTitle}>AI로 시나리오 만들기</h3>
                    <p className={styles.startDesc}>
                        워크플로우를 선택하고 URL을 입력한 뒤 브라우저를 열면,<br />
                        대화를 통해 AI가 브라우저를 제어하며 시나리오를 만듭니다.
                    </p>

                    {/* Workflow 선택 */}
                    <div className={styles.startForm}>
                        <select
                            className={styles.workflowSelect}
                            value={workflowId}
                            onChange={(e) => setWorkflowId(e.target.value)}
                        >
                            <option value="">-- 워크플로우 선택 --</option>
                            {workflows.map((w) => (
                                <option key={w.workflow_id} value={w.workflow_id}>
                                    {w.workflow_name}
                                    {(w as any).is_deployed ? ' (배포됨)' : ''}
                                </option>
                            ))}
                        </select>
                        <button
                            className={styles.refreshBtn}
                            onClick={loadWorkflows}
                            disabled={isLoadingWorkflows}
                            title="워크플로우 목록 새로고침"
                        >
                            <FiRefreshCw className={isLoadingWorkflows ? styles.spinning : ''} />
                        </button>
                    </div>

                    {/* URL 입력 + Start */}
                    <div className={styles.startForm}>
                        <input
                            type="text"
                            className={styles.urlInput}
                            placeholder="https://example.com"
                            value={startUrl}
                            onChange={(e) => setStartUrl(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') handleStartBrowser();
                            }}
                        />
                        <button
                            className={styles.startBtn}
                            onClick={handleStartBrowser}
                            disabled={!startUrl.trim() || !workflowId}
                        >
                            <FiGlobe />
                            Start
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    // 브라우저 열린 상태: 채팅 화면
    const statusLabel = isWaitingForHuman ? '대기 중' : isProcessing ? '실행 중' : '대기';
    const statusClass = isWaitingForHuman ? styles.paused : isProcessing ? styles.active : styles.idle;

    return (
        <div className={styles.container}>
            <div className={styles.header}>
                <h3>AI Scenario Builder</h3>
                <div className={styles.headerActions}>
                    {selectedWorkflow && (
                        <span className={styles.urlBadge} title={`Workflow: ${selectedWorkflow.workflow_name}`}>
                            {selectedWorkflow.workflow_name}
                        </span>
                    )}
                    {actions.length > 0 && (
                        <>
                            <button
                                className={`${styles.smallBtn} ${styles.validateBtn}`}
                                onClick={validateActions}
                                disabled={isValidating || isConvertingLoop || isProcessing}
                                title={`시나리오 검증 (${actions.length}개 액션)`}
                            >
                                {isValidating ? <FiRefreshCw className={styles.spinning} /> : <FiCheckCircle />}
                            </button>
                            <button
                                className={`${styles.smallBtn} ${styles.excelLoopBtn}`}
                                onClick={() => convertToExcelLoop()}
                                disabled={isConvertingLoop || isValidating || isProcessing}
                                title="엑셀 루프 변환"
                            >
                                {isConvertingLoop ? <FiRefreshCw className={styles.spinning} /> : <FiRepeat />}
                            </button>
                        </>
                    )}
                    <button
                        className={styles.smallBtn}
                        onClick={clearChat}
                        title="Clear chat"
                    >
                        <FiTrash2 />
                    </button>
                    <button
                        className={styles.smallBtn}
                        onClick={closeBrowser}
                        title="Close browser"
                    >
                        <FiX />
                    </button>
                </div>
            </div>

            {/* Status Bar */}
            <div className={styles.statusBar}>
                <div className={styles.statusRow}>
                    {currentUrl && (
                        <span className={styles.statusUrl} title={currentUrl}>
                            {currentUrl}
                        </span>
                    )}
                </div>
                <div className={styles.statusRow}>
                    <span className={`${styles.statusDot} ${statusClass}`} />
                    <span className={styles.statusMeta}>
                        {statusLabel}
                        {currentRound > 0 && <> · Round {currentRound}/{maxRounds}</>}
                        {actions.length > 0 && <> · Actions: {actions.length}</>}
                    </span>
                    {isProcessing && !isWaitingForHuman && (
                        <div className={styles.statusControls}>
                            <button
                                className={`${styles.statusControlBtn} ${styles.pauseControl}`}
                                onClick={pauseProcessing}
                                title="일시정지 (직접 조작)"
                            >
                                <FiPause /> 일시정지
                            </button>
                            <button
                                className={`${styles.statusControlBtn} ${styles.stopControl}`}
                                onClick={stopProcessing}
                                title="완전 중지"
                            >
                                <FiSquare /> 중지
                            </button>
                        </div>
                    )}
                </div>
                {isProcessing && currentRound > 0 && (
                    <div className={styles.progressBar}>
                        <div
                            className={styles.progressFill}
                            style={{ width: `${Math.min((currentRound / maxRounds) * 100, 100)}%` }}
                        />
                    </div>
                )}
            </div>

            <div className={styles.messages}>
                {messages.map(renderMessage)}
                <div ref={messagesEndRef} />
            </div>

            {isWaitingForHuman && (
                <div className={styles.humanBanner}>
                    <div className={styles.humanBannerIcon}><FiUser /></div>
                    <div className={styles.humanBannerText}>
                        <strong>AI가 도움을 요청합니다</strong>
                        <span>브라우저에서 직접 작업한 후 &apos;완료&apos; 버튼을 클릭하세요</span>
                    </div>
                    <button
                        className={styles.humanResumeBtn}
                        onClick={() => {
                            const msg = inputValue.trim() || undefined;
                            setInputValue('');
                            if (textareaRef.current) textareaRef.current.style.height = 'auto';
                            resumeFromHuman(msg);
                        }}
                    >
                        완료
                    </button>
                </div>
            )}

            <div className={styles.inputArea}>
                <textarea
                    ref={textareaRef}
                    className={styles.input}
                    placeholder={isWaitingForHuman
                        ? '(선택) 추가 지시를 입력하세요...'
                        : isProcessing
                            ? '추가 지시를 입력하세요 (다음 라운드에 반영)'
                            : '예: 로그인 페이지에서 아이디와 비밀번호를 입력하고 로그인 버튼을 클릭해줘'}
                    value={inputValue}
                    onChange={(e) => {
                        setInputValue(e.target.value);
                        const ta = e.target;
                        ta.style.height = 'auto';
                        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
                    }}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            if (isWaitingForHuman) {
                                const msg = inputValue.trim() || undefined;
                                setInputValue('');
                                if (textareaRef.current) textareaRef.current.style.height = 'auto';
                                resumeFromHuman(msg);
                            } else {
                                handleSend();
                            }
                        }
                    }}
                    rows={1}
                />
                {showQueuedFeedback && (
                    <span className={styles.queuedFeedback}>다음 라운드에 반영됩니다</span>
                )}
                {isWaitingForHuman ? (
                    <button
                        className={styles.resumeBtn}
                        onClick={() => {
                            const msg = inputValue.trim() || undefined;
                            setInputValue('');
                            if (textareaRef.current) textareaRef.current.style.height = 'auto';
                            resumeFromHuman(msg);
                        }}
                    >
                        <FiCheck />
                    </button>
                ) : (
                    <button
                        className={isProcessing ? styles.sendBtn : styles.sendBtn}
                        onClick={handleSend}
                        disabled={!inputValue.trim()}
                        title={isProcessing ? '다음 라운드에 지시 추가' : '메시지 전송'}
                    >
                        {isProcessing ? <FiMessageCircle /> : <FiSend />}
                    </button>
                )}
            </div>
        </div>
    );
};

export default AgentChat;
