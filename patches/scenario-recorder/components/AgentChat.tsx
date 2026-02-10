'use client';

import React, { useState, useRef, useEffect } from 'react';
import { FiSend, FiGlobe, FiX, FiTrash2, FiRefreshCw, FiCpu, FiUser, FiCheck, FiSquare, FiPause, FiCheckCircle, FiMessageCircle, FiTable, FiUpload, FiZap, FiDatabase, FiFolder, FiFile, FiChevronLeft, FiLoader } from 'react-icons/fi';
import { useAgentScenarioBuilder, type ChatMessage, type HumanWaitReason } from '../hooks/useAgentScenarioBuilder';
import {
    uploadExcel, getExcelPreview,
    listStorages as listMinioStorages,
    listStorageFiles as listMinioFiles,
    loadExcelFromMinio,
} from '../api/scenarioRecorderAPI';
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
    /** Excel 매핑 적용 시 부모에게 설정 전달 */
    onExcelMappingApplied?: (config: { fileAlias: string; columns: string[] }) => void;
}

const AgentChat: React.FC<AgentChatProps> = ({ onActionsChange, onUrlChange, onExcelMappingApplied }) => {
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
        isBrowserOpen,
        currentUrl,
        isWaitingForHuman,
        humanWaitReason,
        currentRound,
        maxRounds,
        stopStatus,
        excelMapping,
        sendMessage,
        queueMessage,
        startBrowser,
        closeBrowser,
        clearChat,
        validateActions,
        resumeFromHuman,
        stopProcessing,
        pauseProcessing,
        startExcelMapping,
        autoMapExcelColumns,
        applyExcelMapping,
        updateSingleMapping,
        cancelExcelMapping,
    } = useAgentScenarioBuilder({ workflowId });

    const [inputValue, setInputValue] = useState('');
    const [startUrl, setStartUrl] = useState('');
    const [isStarting, setIsStarting] = useState(false);
    const [showQueuedFeedback, setShowQueuedFeedback] = useState(false);
    const [showExcelPanel, setShowExcelPanel] = useState(false);
    const [isUploadingExcel, setIsUploadingExcel] = useState(false);
    const [excelSourceTab, setExcelSourceTab] = useState<'upload' | 'storage'>('upload');
    const [storages, setStorages] = useState<any[]>([]);
    const [storageFiles, setStorageFiles] = useState<any[]>([]);
    const [selectedStorageName, setSelectedStorageName] = useState<string | null>(null);
    const [isLoadingStorages, setIsLoadingStorages] = useState(false);
    const [isLoadingStorageFiles, setIsLoadingStorageFiles] = useState(false);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const excelInputRef = useRef<HTMLInputElement>(null);

    // Excel 파일 업로드 핸들러
    const handleExcelUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        setIsUploadingExcel(true);
        try {
            const uploadResult = await uploadExcel(file);
            const previewResult = await getExcelPreview(uploadResult.file_id, 5);
            startExcelMapping(
                uploadResult.file_id,
                'default',
                uploadResult.columns,
                previewResult.preview.sample_rows,
            );
        } catch (err) {
            console.error('[AgentChat] Excel upload failed:', err);
            alert(`엑셀 업로드 실패: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
            setIsUploadingExcel(false);
            if (excelInputRef.current) excelInputRef.current.value = '';
        }
    };

    // 스토리지 목록 로드 (MinIO 기반)
    const handleLoadStorages = async () => {
        setIsLoadingStorages(true);
        try {
            const data = await listMinioStorages();
            setStorages(data.storages || []);
        } catch (err) {
            console.error('[AgentChat] Failed to load storages:', err);
        } finally {
            setIsLoadingStorages(false);
        }
    };

    // 스토리지 내 파일 목록 로드 (MinIO — 엑셀/CSV만 반환)
    const handleSelectStorage = async (storageName: string) => {
        setSelectedStorageName(storageName);
        setIsLoadingStorageFiles(true);
        try {
            const data = await listMinioFiles(storageName);
            setStorageFiles(data.files || []);
        } catch (err) {
            console.error('[AgentChat] Failed to load storage files:', err);
            setStorageFiles([]);
        } finally {
            setIsLoadingStorageFiles(false);
        }
    };

    // 스토리지 파일 선택 → MinIO에서 직접 로드 (다운로드+재업로드 불필요)
    const handleSelectStorageFile = async (file: any) => {
        if (!selectedStorageName) return;
        setIsUploadingExcel(true);
        try {
            const filename = file.filename || 'data.xlsx';

            // MinIO에서 직접 엑셀 로드 (서버가 파싱까지 처리)
            const loadResult = await loadExcelFromMinio(selectedStorageName, filename);
            const previewResult = await getExcelPreview(loadResult.file_id, 5);

            startExcelMapping(
                loadResult.file_id,
                selectedStorageName,
                loadResult.columns,
                previewResult.preview.sample_rows,
            );
        } catch (err) {
            console.error('[AgentChat] Storage file load failed:', err);
            alert(`스토리지 파일 불러오기 실패: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
            setIsUploadingExcel(false);
        }
    };

    // 스토리지 탭으로 전환 시 목록 로드
    const handleSwitchToStorageTab = () => {
        setExcelSourceTab('storage');
        if (storages.length === 0) {
            handleLoadStorages();
        }
    };

    // 스토리지 목록으로 돌아가기
    const handleBackToStorageList = () => {
        setSelectedStorageName(null);
        setStorageFiles([]);
    };

    // Excel 매핑 적용 + 부모 콜백
    const handleApplyMapping = () => {
        applyExcelMapping();
        const mappedColumns = excelMapping.mappings
            .filter(m => m.value_type === 'excel_column' && m.value_key)
            .map(m => m.value_key!);
        onExcelMappingApplied?.({
            fileAlias: excelMapping.fileAlias,
            columns: mappedColumns,
        });
    };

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
        setIsStarting(true);
        try {
            await startBrowser(url);
        } finally {
            setIsStarting(false);
        }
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
                                if (e.key === 'Enter' && !isStarting) handleStartBrowser();
                            }}
                            disabled={isStarting}
                        />
                        <button
                            className={styles.startBtn}
                            onClick={handleStartBrowser}
                            disabled={!startUrl.trim() || !workflowId || isStarting}
                        >
                            {isStarting ? (
                                <>
                                    <FiLoader className={styles.spinning} />
                                    Starting...
                                </>
                            ) : (
                                <>
                                    <FiGlobe />
                                    Start
                                </>
                            )}
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    // 브라우저 열린 상태: 채팅 화면
    const statusLabel = stopStatus === 'stopping' ? '중지 중...'
        : stopStatus === 'pausing' ? '일시정지 중...'
        : isWaitingForHuman ? '대기 중'
        : isProcessing ? '실행 중' : '대기';
    const statusClass = (stopStatus !== 'none') ? styles.paused
        : isWaitingForHuman ? styles.paused
        : isProcessing ? styles.active : styles.idle;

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
                    {actions.length > 0 && (!isProcessing || isWaitingForHuman) && (
                        <button
                            className={`${styles.smallBtn} ${styles.excelLoopBtn}`}
                            onClick={() => setShowExcelPanel(prev => !prev)}
                            title="Excel Loop 매핑"
                        >
                            <FiTable />
                        </button>
                    )}
                    {actions.length > 0 && (
                        <button
                            className={`${styles.smallBtn} ${styles.validateBtn}`}
                            onClick={validateActions}
                            disabled={isValidating || isProcessing}
                            title={`시나리오 검증 (${actions.length}개 액션)`}
                        >
                            {isValidating ? <FiRefreshCw className={styles.spinning} /> : <FiCheckCircle />}
                        </button>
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
                                disabled={stopStatus !== 'none'}
                                title="일시정지 — 내가 직접 조작한 뒤 이어서 진행"
                            >
                                {stopStatus === 'pausing'
                                    ? <><FiRefreshCw className={styles.spinning} /> 정지 중...</>
                                    : <><FiPause /> 일시정지</>}
                            </button>
                            <button
                                className={`${styles.statusControlBtn} ${styles.stopControl}`}
                                onClick={stopProcessing}
                                disabled={stopStatus !== 'none'}
                                title="중지 — 에이전트를 완전히 멈추고 종료"
                            >
                                {stopStatus === 'stopping'
                                    ? <><FiRefreshCw className={styles.spinning} /> 중지 중...</>
                                    : <><FiSquare /> 중지</>}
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

            {/* Excel Mapping Panel */}
            {showExcelPanel && (
                <div className={styles.excelPanel}>
                    <div className={styles.excelPanelHeader}>
                        <span>Excel Loop 매핑</span>
                        <button className={styles.smallBtn} onClick={() => { setShowExcelPanel(false); cancelExcelMapping(); }} title="닫기">
                            <FiX />
                        </button>
                    </div>

                    {/* Step 1: 파일 소스 선택 (업로드 / 스토리지) */}
                    {!excelMapping.isActive && (
                        <div className={styles.excelSourceArea}>
                            {/* 탭 헤더 */}
                            <div className={styles.excelSourceTabs}>
                                <button
                                    className={`${styles.excelSourceTab} ${excelSourceTab === 'upload' ? styles.activeTab : ''}`}
                                    onClick={() => setExcelSourceTab('upload')}
                                >
                                    <FiUpload /> 직접 업로드
                                </button>
                                <button
                                    className={`${styles.excelSourceTab} ${excelSourceTab === 'storage' ? styles.activeTab : ''}`}
                                    onClick={handleSwitchToStorageTab}
                                >
                                    <FiDatabase /> 스토리지
                                </button>
                            </div>

                            {/* 직접 업로드 탭 */}
                            {excelSourceTab === 'upload' && (
                                <div className={styles.excelUploadArea}>
                                    <input
                                        ref={excelInputRef}
                                        type="file"
                                        accept=".xlsx,.xls,.csv"
                                        onChange={handleExcelUpload}
                                        style={{ display: 'none' }}
                                    />
                                    <button
                                        className={styles.excelUploadBtn}
                                        onClick={() => excelInputRef.current?.click()}
                                        disabled={isUploadingExcel}
                                    >
                                        {isUploadingExcel
                                            ? <><FiRefreshCw className={styles.spinning} /> 업로드 중...</>
                                            : <><FiUpload /> 엑셀 파일 선택</>}
                                    </button>
                                    <span className={styles.excelUploadHint}>.xlsx, .xls, .csv</span>
                                </div>
                            )}

                            {/* 스토리지 탭 */}
                            {excelSourceTab === 'storage' && (
                                <div className={styles.storageArea}>
                                    {isUploadingExcel && (
                                        <div className={styles.storageLoading}>
                                            <FiRefreshCw className={styles.spinning} /> 파일 불러오는 중...
                                        </div>
                                    )}

                                    {!isUploadingExcel && !selectedStorageName && (
                                        <>
                                            {isLoadingStorages ? (
                                                <div className={styles.storageLoading}>
                                                    <FiRefreshCw className={styles.spinning} /> 스토리지 로드 중...
                                                </div>
                                            ) : storages.length === 0 ? (
                                                <div className={styles.storageEmpty}>
                                                    스토리지가 없습니다.
                                                    <button className={styles.storageRetryBtn} onClick={handleLoadStorages}>
                                                        <FiRefreshCw /> 다시 시도
                                                    </button>
                                                </div>
                                            ) : (
                                                <div className={styles.storageList}>
                                                    {storages.map((s: any) => (
                                                        <button
                                                            key={s.name}
                                                            className={styles.storageItem}
                                                            onClick={() => handleSelectStorage(s.name)}
                                                        >
                                                            <FiFolder className={styles.storageIcon} />
                                                            <div className={styles.storageInfo}>
                                                                <span className={styles.storageName}>{s.name}</span>
                                                                {s.path && (
                                                                    <span className={styles.storageDesc}>{s.path}</span>
                                                                )}
                                                            </div>
                                                        </button>
                                                    ))}
                                                </div>
                                            )}
                                        </>
                                    )}

                                    {!isUploadingExcel && selectedStorageName && (
                                        <>
                                            <button className={styles.storageBackBtn} onClick={handleBackToStorageList}>
                                                <FiChevronLeft /> 스토리지 목록
                                            </button>
                                            {isLoadingStorageFiles ? (
                                                <div className={styles.storageLoading}>
                                                    <FiRefreshCw className={styles.spinning} /> 파일 로드 중...
                                                </div>
                                            ) : storageFiles.length === 0 ? (
                                                <div className={styles.storageEmpty}>
                                                    엑셀 파일이 없습니다.
                                                </div>
                                            ) : (
                                                <div className={styles.storageFileList}>
                                                    {storageFiles.map((f: any) => (
                                                        <button
                                                            key={f.filename}
                                                            className={styles.storageFileItem}
                                                            onClick={() => handleSelectStorageFile(f)}
                                                        >
                                                            <FiFile className={styles.storageFileIcon} />
                                                            <span className={styles.storageFileName}>
                                                                {f.filename}
                                                            </span>
                                                        </button>
                                                    ))}
                                                </div>
                                            )}
                                        </>
                                    )}
                                </div>
                            )}
                        </div>
                    )}

                    {/* Step 2: 컬럼 표시 + 자동 매핑 */}
                    {excelMapping.isActive && excelMapping.mappings.length === 0 && (
                        <div className={styles.excelColumnsArea}>
                            <div className={styles.columnChips}>
                                {excelMapping.columns.map(col => (
                                    <span key={col} className={styles.columnChip}>{col}</span>
                                ))}
                            </div>
                            {excelMapping.sampleRows.length > 0 && (
                                <div className={styles.samplePreview}>
                                    <div className={styles.sampleLabel}>샘플 데이터 (1행)</div>
                                    <div className={styles.sampleData}>
                                        {Object.entries(excelMapping.sampleRows[0] || {}).map(([k, v]) => (
                                            <span key={k} className={styles.sampleItem}>{k}: <strong>{String(v)}</strong></span>
                                        ))}
                                    </div>
                                </div>
                            )}
                            <button
                                className={styles.autoMapBtn}
                                onClick={autoMapExcelColumns}
                                disabled={excelMapping.isMapping}
                            >
                                {excelMapping.isMapping
                                    ? <><FiRefreshCw className={styles.spinning} /> 매핑 분석 중...</>
                                    : <><FiZap /> 자동 매핑</>}
                            </button>
                        </div>
                    )}

                    {/* Step 3: 매핑 결과 테이블 */}
                    {excelMapping.mappings.length > 0 && (
                        <div className={styles.excelMappingArea}>
                            {excelMapping.summary && (
                                <div className={styles.mappingSummary}>{excelMapping.summary}</div>
                            )}
                            <div className={styles.mappingTable}>
                                {excelMapping.mappings.map((m) => {
                                    const action = actions[m.index];
                                    if (!action) return null;
                                    return (
                                        <div key={m.index} className={`${styles.mappingRow} ${m.in_loop ? styles.inLoop : ''}`}>
                                            <span className={styles.mappingIndex}>#{m.index + 1}</span>
                                            <span className={styles.mappingAction}>
                                                {action.type}{action.value ? `: ${(action.value as string).substring(0, 20)}` : ''}
                                            </span>
                                            <select
                                                className={styles.mappingSelect}
                                                value={m.value_type === 'excel_column' ? m.value_key || '' : '_literal_'}
                                                onChange={(e) => {
                                                    const val = e.target.value;
                                                    if (val === '_literal_') {
                                                        updateSingleMapping(m.index, { value_type: 'literal', value_key: undefined });
                                                    } else {
                                                        updateSingleMapping(m.index, { value_type: 'excel_column', value_key: val });
                                                    }
                                                }}
                                            >
                                                <option value="_literal_">고정값</option>
                                                {excelMapping.columns.map(col => (
                                                    <option key={col} value={col}>{col}</option>
                                                ))}
                                            </select>
                                            <label className={styles.loopCheckbox}>
                                                <input
                                                    type="checkbox"
                                                    checked={m.in_loop}
                                                    onChange={(e) => updateSingleMapping(m.index, { in_loop: e.target.checked })}
                                                />
                                                반복
                                            </label>
                                        </div>
                                    );
                                })}
                            </div>
                            <div className={styles.mappingActions}>
                                <button className={styles.applyMappingBtn} onClick={handleApplyMapping}>
                                    <FiCheck /> 적용
                                </button>
                                <button className={styles.cancelMappingBtn} onClick={cancelExcelMapping}>
                                    초기화
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            )}

            <div className={styles.messages}>
                {messages.map(renderMessage)}
                <div ref={messagesEndRef} />
            </div>

            {isWaitingForHuman && (() => {
                const bannerConfig: Record<HumanWaitReason, { icon: React.ReactNode; title: string; desc: string; btnLabel: string; btnClass: string }> = {
                    completion: {
                        icon: <FiCheckCircle />,
                        title: '작업 완료',
                        desc: '추가 작업이 필요하면 메시지를 입력하고 이어서 버튼을 누르세요',
                        btnLabel: '이어서',
                        btnClass: styles.humanResumeBtnCompletion,
                    },
                    need_help: {
                        icon: <FiUser />,
                        title: 'AI가 도움을 요청합니다',
                        desc: '브라우저에서 직접 작업한 후 완료 버튼을 클릭하세요',
                        btnLabel: '완료',
                        btnClass: styles.humanResumeBtn,
                    },
                    stuck: {
                        icon: <FiPause />,
                        title: '반복 감지 — 일시정지',
                        desc: '같은 작업이 반복되고 있습니다. 브라우저에서 직접 해결 후 이어서 버튼을 누르세요',
                        btnLabel: '이어서',
                        btnClass: styles.humanResumeBtn,
                    },
                    paused: {
                        icon: <FiPause />,
                        title: '일시정지됨',
                        desc: '브라우저에서 직접 작업한 후 이어서 버튼을 누르세요',
                        btnLabel: '이어서',
                        btnClass: styles.humanResumeBtn,
                    },
                    max_rounds: {
                        icon: <FiRefreshCw />,
                        title: `${maxRounds}라운드 완료`,
                        desc: '추가 작업이 필요하면 메시지를 입력하고 이어서 버튼을 누르세요',
                        btnLabel: '이어서',
                        btnClass: styles.humanResumeBtnCompletion,
                    },
                };
                const config = bannerConfig[humanWaitReason || 'need_help'];
                const isComplete = humanWaitReason === 'completion' || humanWaitReason === 'max_rounds';
                return (
                    <div className={`${styles.humanBanner} ${isComplete ? styles.humanBannerComplete : ''}`}>
                        <div className={`${styles.humanBannerIcon} ${isComplete ? styles.humanBannerIconComplete : ''}`}>{config.icon}</div>
                        <div className={styles.humanBannerText}>
                            <strong>{config.title}</strong>
                            <span>{config.desc}</span>
                        </div>
                        <div className={styles.humanBannerActions}>
                            {isComplete && (
                                <button
                                    className={styles.humanFinishBtn}
                                    onClick={stopProcessing}
                                >
                                    <FiSquare /> 완료
                                </button>
                            )}
                            <button
                                className={config.btnClass}
                                onClick={() => {
                                    const msg = inputValue.trim() || undefined;
                                    setInputValue('');
                                    if (textareaRef.current) textareaRef.current.style.height = 'auto';
                                    resumeFromHuman(msg);
                                }}
                            >
                                {config.btnLabel}
                            </button>
                        </div>
                    </div>
                );
            })()}

            <div className={styles.inputArea}>
                <textarea
                    ref={textareaRef}
                    className={styles.input}
                    placeholder={isWaitingForHuman
                        ? (humanWaitReason === 'completion' || humanWaitReason === 'max_rounds')
                            ? '추가 지시를 입력하거나, 이어서 버튼을 누르세요'
                            : '(선택) 추가 지시를 입력하세요...'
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
                        className={`${styles.resumeBtn} ${humanWaitReason === 'completion' || humanWaitReason === 'max_rounds' ? styles.resumeBtnComplete : ''}`}
                        onClick={() => {
                            const msg = inputValue.trim() || undefined;
                            setInputValue('');
                            if (textareaRef.current) textareaRef.current.style.height = 'auto';
                            resumeFromHuman(msg);
                        }}
                        title={humanWaitReason === 'completion' || humanWaitReason === 'max_rounds' ? '추가 지시와 함께 이어서 진행' : '작업 완료 후 AI에게 전달'}
                    >
                        <FiSend />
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
