'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import {
    FiPlay,
    FiSquare,
    FiPause,
    FiSave,
    FiList,
    FiSettings,
    FiChevronLeft,
    FiChevronRight,
    FiRefreshCw,
    FiTrash2,
    FiEdit2,
    FiCopy,
    FiDownload,
    FiUpload,
    FiTarget,
    FiGlobe,
    FiExternalLink,
    FiMonitor,
    FiMessageSquare,
    FiVideo,
} from 'react-icons/fi';
import ActionList from './components/ActionList';
import ActionEditor from './components/ActionEditor';
import AgentChat from './components/AgentChat';
import ScenarioList from './components/ScenarioList';
import SaveScenarioModal from './components/SaveScenarioModal';
import ExecuteScenarioModal from './components/ExecuteScenarioModal';
import EditScenarioModal from './components/EditScenarioModal';
import ExecutionStatusPanel from './components/ExecutionStatusPanel';
import ExecutionLogsPanel from './components/ExecutionLogsPanel';
import { useRecordingWindow } from './hooks/useRecordingWindow';
import { useTauriMCPRecording } from './hooks/useTauriMCPRecording';
import { useRecordingWebSocket } from './hooks/useRecordingWebSocket';
import {
    startRecording,
    stopRecording,
    pauseRecording,
    resumeRecording,
    getRecordingStatus,
    getRecordedActions,
    updateAction,
    deleteAction,
    saveScenario,
    listScenarios,
    testSelector,
} from './api/scenarioRecorderAPI';
import { isTauri } from '@/app/_common/api/core/platform';
import type { RecordedAction, Scenario, RecordingSession } from './types';
import styles from './ScenarioRecorder.module.scss';

type RecordingMode = 'popup' | 'mcp' | 'tauri-mcp';
type BuilderMode = 'manual' | 'agent';

const ScenarioRecorderPage: React.FC = () => {
    const router = useRouter();

    // Builder mode: manual recording vs AI agent
    const [builderMode, setBuilderMode] = useState<BuilderMode>('manual');
    const [agentActions, setAgentActions] = useState<Partial<RecordedAction>[]>([]);
    const [agentUrl, setAgentUrl] = useState<string>('');

    // Recording state
    const [isRecording, setIsRecording] = useState(false);
    const [isPaused, setIsPaused] = useState(false);
    const [sessionId, setSessionId] = useState<string | null>(null);
    const [mcpSessionId, setMcpSessionId] = useState<string>('');

    // Actions state
    const [actions, setActions] = useState<RecordedAction[]>([]);
    const [selectedAction, setSelectedAction] = useState<RecordedAction | null>(null);

    // Scenarios state
    const [scenarios, setScenarios] = useState<Scenario[]>([]);
    const [selectedScenario, setSelectedScenario] = useState<Scenario | null>(null);

    // UI state
    const [activePanel, setActivePanel] = useState<'actions' | 'scenarios' | 'logs'>('actions');
    const [showSaveModal, setShowSaveModal] = useState(false);
    const [showExecuteModal, setShowExecuteModal] = useState(false);
    const [executeScenarioInfo, setExecuteScenarioInfo] = useState<{ id: string; name: string } | null>(null);
    const [showEditModal, setShowEditModal] = useState(false);
    const [editScenarioId, setEditScenarioId] = useState<string | null>(null);
    const [currentExecutionId, setCurrentExecutionId] = useState<string | null>(null);
    const [currentUrl, setCurrentUrl] = useState('');
    const [startUrl, setStartUrl] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // Recording mode: 'popup' | 'mcp' | 'tauri-mcp'
    const [recordingMode, setRecordingMode] = useState<RecordingMode>(() => {
        // Tauri 환경이면 기본 tauri-mcp, 아니면 popup
        if (typeof window !== 'undefined' && isTauri()) return 'tauri-mcp';
        return 'popup';
    });

    // Tauri 환경 감지 상태
    const [isTauriEnv, setIsTauriEnv] = useState(false);
    useEffect(() => {
        setIsTauriEnv(isTauri());
    }, []);

    // Stop 안내 배너
    const [showStopBanner, setShowStopBanner] = useState(false);

    // 녹화 경과 시간 (초)
    const [elapsedSeconds, setElapsedSeconds] = useState(0);

    // Refs
    const pollingRef = useRef<NodeJS.Timeout | null>(null);
    const actionIdCounter = useRef<number>(0);
    const receivedActionIds = useRef<Set<string>>(new Set());
    const fileInputRef = useRef<HTMLInputElement>(null);

    // MCP 모드용 WebSocket 훅
    const { isConnected: isWsConnected, connectionStatus } = useRecordingWebSocket({
        sessionId: sessionId,
        enabled: recordingMode === 'mcp' && isRecording && !!sessionId,
        onAction: (action) => {
            if (!receivedActionIds.current.has(action.action_id)) {
                receivedActionIds.current.add(action.action_id);
                setActions((prev) => [...prev, action]);
            }
        },
        onStatusUpdate: (status) => {
            if (status.current_url) {
                setCurrentUrl(status.current_url);
            }
        },
        onError: (errorMsg) => {
            console.error('WebSocket error:', errorMsg);
        },
        onConnect: () => {
            console.log('WebSocket connected for recording session');
        },
        onDisconnect: () => {
            console.log('WebSocket disconnected');
        },
    });

    // 팝업 윈도우 기반 녹화 훅
    const {
        isOpen: isPopupOpen,
        isRecording: isPopupRecording,
        currentUrl: popupCurrentUrl,
        openRecordingWindow,
        closeRecordingWindow,
        pauseRecording: pausePopupRecording,
        resumeRecording: resumePopupRecording,
    } = useRecordingWindow({
        onAction: (partialAction) => {
            const newAction: RecordedAction = {
                action_id: partialAction.action_id || `action_${Date.now()}_${++actionIdCounter.current}`,
                type: partialAction.type || 'click',
                selector: partialAction.selector || '',
                selector_alternatives: partialAction.selector_alternatives || [],
                value: partialAction.value,
                value_type: 'literal',
                timestamp: partialAction.timestamp || new Date().toISOString(),
                element_tag: partialAction.element_tag,
                element_text: partialAction.element_text,
                wait_after: partialAction.wait_after ?? 0,
                only_if_confirmed: partialAction.only_if_confirmed ?? false,
            };
            setActions((prev) => [...prev, newAction]);
        },
        onReady: (url) => {
            setCurrentUrl(url);
            setIsRecording(true);
        },
        onNavigate: (url) => {
            setCurrentUrl(url);
        },
        onError: (errorMsg) => {
            setError(errorMsg);
        },
        onClose: () => {
            setIsRecording(false);
            setIsPaused(false);
        },
    });

    // Tauri MCP 녹화 훅
    const {
        isOpen: isTauriMCPOpen,
        isRecording: isTauriMCPRecording,
        currentUrl: tauriMCPUrl,
        actionCount: tauriActionCount,
        injectionStatus: tauriInjectionStatus,
        recordingStartTime: tauriRecordingStartTime,
        startRecording: startTauriMCPRecording,
        stopRecording: stopTauriMCPRecording,
        pauseRecording: pauseTauriMCPRecording,
        resumeRecording: resumeTauriMCPRecording,
        closeBrowser: closeTauriMCPBrowser,
    } = useTauriMCPRecording({
        onAction: (partialAction) => {
            console.log('[DEBUG][page.onAction] Received action from hook:', {
                type: partialAction.type,
                selector: partialAction.selector,
                value: partialAction.value,
                url: (partialAction as any).url,
                in_loop: (partialAction as any).in_loop,
                selector_alternatives_count: partialAction.selector_alternatives?.length,
            });
            const newAction: RecordedAction = {
                action_id: partialAction.action_id || `action_${Date.now()}_${++actionIdCounter.current}`,
                type: partialAction.type || 'click',
                selector: partialAction.selector || '',
                selector_alternatives: partialAction.selector_alternatives || [],
                value: partialAction.value,
                value_type: 'literal',
                timestamp: partialAction.timestamp || new Date().toISOString(),
                element_tag: partialAction.element_tag,
                element_text: partialAction.element_text,
                url: (partialAction as any).url,
                page_url: (partialAction as any).page_url,
                wait_after: partialAction.wait_after ?? 0,
                only_if_confirmed: partialAction.only_if_confirmed ?? false,
                in_loop: (partialAction as any).in_loop ?? false,
            };
            console.log('[DEBUG][page.onAction] Created RecordedAction:', JSON.stringify(newAction));
            setActions((prev) => {
                // 같은 selector의 연속 type 액션 → 마지막 값으로 업데이트 (중간값 제거)
                if (newAction.type === 'type' && prev.length > 0) {
                    const last = prev[prev.length - 1];
                    if (last.type === 'type' && last.selector === newAction.selector) {
                        console.log(`[DEBUG][page.onAction] Merging type action: "${last.value}" → "${newAction.value}" (selector: ${newAction.selector})`);
                        const updated = [...prev];
                        updated[updated.length - 1] = { ...last, value: newAction.value, timestamp: newAction.timestamp };
                        return updated;
                    }
                }
                // navigate 액션도 연속이면 마지막 URL로 교체
                if (newAction.type === 'navigate' && prev.length > 0) {
                    const last = prev[prev.length - 1];
                    if (last.type === 'navigate') {
                        console.log(`[DEBUG][page.onAction] Merging navigate: "${last.url}" → "${newAction.url}"`);
                        const updated = [...prev];
                        updated[updated.length - 1] = { ...last, url: newAction.url, value: newAction.value, timestamp: newAction.timestamp };
                        return updated;
                    }
                }
                console.log(`[DEBUG][page.onAction] Actions count: ${prev.length} → ${prev.length + 1}`);
                return [...prev, newAction];
            });
        },
        onReady: (url) => {
            console.log('[DEBUG][page.onReady] Recording ready, url:', url);
            setCurrentUrl(url);
            setIsRecording(true);
        },
        onNavigate: (url) => {
            console.log('[DEBUG][page.onNavigate] URL changed:', url);
            setCurrentUrl(url);
        },
        onError: (errorMsg) => {
            console.error('[DEBUG][page.onError] Error:', errorMsg);
            setError(errorMsg);
        },
        onClose: () => {
            console.log('[DEBUG][page.onClose] Browser closed callback');
            setIsRecording(false);
            setIsPaused(false);
        },
    });

    // 녹화 타이머 (useTauriMCPRecording 호출 후에 위치해야 TDZ 에러 방지)
    useEffect(() => {
        if (!tauriRecordingStartTime || !isTauriMCPRecording) {
            return;
        }
        const timer = setInterval(() => {
            setElapsedSeconds(Math.floor((Date.now() - tauriRecordingStartTime) / 1000));
        }, 1000);
        return () => clearInterval(timer);
    }, [tauriRecordingStartTime, isTauriMCPRecording]);

    // Load scenarios on mount
    useEffect(() => {
        loadScenarios();
    }, []);

    // Fallback polling when WebSocket is not connected (MCP mode only)
    useEffect(() => {
        if (isWsConnected) {
            if (pollingRef.current) {
                clearInterval(pollingRef.current);
                pollingRef.current = null;
            }
            return;
        }

        if (recordingMode === 'mcp' && isRecording && sessionId && !isPaused) {
            pollingRef.current = setInterval(async () => {
                try {
                    const actionsData = await getRecordedActions(sessionId);
                    if (actionsData.success) {
                        const newActions = actionsData.actions.filter(
                            (a: RecordedAction) => !receivedActionIds.current.has(a.action_id)
                        );
                        newActions.forEach((a: RecordedAction) => receivedActionIds.current.add(a.action_id));
                        if (newActions.length > 0) {
                            setActions((prev) => [...prev, ...newActions]);
                        }
                    }
                } catch (err) {
                    console.error('Failed to fetch actions:', err);
                }
            }, 3000);
        }

        return () => {
            if (pollingRef.current) {
                clearInterval(pollingRef.current);
                pollingRef.current = null;
            }
        };
    }, [recordingMode, isRecording, sessionId, isPaused, isWsConnected]);

    // URL에 프로토콜이 없으면 https:// 자동 추가
    const ensureProtocol = (url: string): string => {
        const trimmed = (url || '').trim();
        if (!trimmed) return trimmed;
        if (/^https?:\/\//i.test(trimmed)) return trimmed;
        return `https://${trimmed}`;
    };

    const loadScenarios = async () => {
        console.log('[DEBUG][loadScenarios] Loading scenarios from backend...');
        try {
            const response = await listScenarios();
            console.log('[DEBUG][loadScenarios] Response:', JSON.stringify(response));
            if (response.success) {
                // base_url에 프로토콜이 없는 기존 시나리오 데이터 보정
                const sanitized = (response.scenarios || []).map((s: any) => ({
                    ...s,
                    base_url: ensureProtocol(s.base_url),
                }));
                console.log(`[DEBUG][loadScenarios] Loaded ${sanitized.length} scenarios`);
                setScenarios(sanitized);
            } else {
                console.warn('[DEBUG][loadScenarios] Response not success:', response);
            }
        } catch (err) {
            console.error('[DEBUG][loadScenarios] FAILED:', err);
        }
    };

    const handleStartRecording = async () => {
        console.log('[DEBUG][handleStartRecording] mode:', recordingMode, 'startUrl:', startUrl);
        setError(null);

        if (recordingMode === 'tauri-mcp') {
            // Tauri MCP 모드
            if (!startUrl) {
                setError('Start URL is required');
                return;
            }
            const normalizedUrl = ensureProtocol(startUrl);
            setStartUrl(normalizedUrl);
            console.log('[DEBUG][handleStartRecording] Resetting state and starting Tauri MCP recording...');
            setActions([]);
            setSelectedAction(null);
            actionIdCounter.current = 0;
            setShowStopBanner(false);
            setElapsedSeconds(0);
            await startTauriMCPRecording(normalizedUrl);
            console.log('[DEBUG][handleStartRecording] startTauriMCPRecording returned');
            return;
        }

        if (recordingMode === 'popup') {
            // 팝업 윈도우 모드
            if (!startUrl) {
                setError('Start URL is required for popup recording');
                return;
            }
            const normalizedUrl = ensureProtocol(startUrl);
            setStartUrl(normalizedUrl);
            setActions([]);
            setSelectedAction(null);
            actionIdCounter.current = 0;
            openRecordingWindow(normalizedUrl);
            return;
        }

        // MCP 모드
        if (!mcpSessionId) {
            setError('MCP Session ID is required');
            return;
        }

        setIsLoading(true);

        try {
            const response = await startRecording({
                mcp_session_id: mcpSessionId,
                start_url: startUrl || undefined,
            });

            if (response.success) {
                setSessionId(response.session_id);
                setIsRecording(true);
                setIsPaused(false);
                setActions([]);
                setSelectedAction(null);
                receivedActionIds.current.clear();
            } else {
                setError(response.message || 'Failed to start recording');
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to start recording');
        } finally {
            setIsLoading(false);
        }
    };

    const handleStopRecording = async () => {
        console.log('[DEBUG][handleStopRecording] mode:', recordingMode, 'actions count:', actions.length);
        if (recordingMode === 'tauri-mcp') {
            await stopTauriMCPRecording();
            setIsRecording(false);
            setIsPaused(false);
            setShowStopBanner(true);
            console.log('[DEBUG][handleStopRecording] Tauri MCP stopped, actions:', actions.length);
            return;
        }

        if (recordingMode === 'popup') {
            closeRecordingWindow();
            setIsRecording(false);
            setIsPaused(false);
            return;
        }

        // MCP 모드
        if (!sessionId) return;

        setIsLoading(true);
        try {
            const response = await stopRecording({ session_id: sessionId });

            if (response.success) {
                setIsRecording(false);
                setIsPaused(false);
                setActions(response.actions || []);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to stop recording');
        } finally {
            setIsLoading(false);
        }
    };

    const handlePauseRecording = async () => {
        if (recordingMode === 'tauri-mcp') {
            if (isPaused) {
                resumeTauriMCPRecording();
                setIsPaused(false);
            } else {
                pauseTauriMCPRecording();
                setIsPaused(true);
            }
            return;
        }

        if (recordingMode === 'popup') {
            if (isPaused) {
                resumePopupRecording();
                setIsPaused(false);
            } else {
                pausePopupRecording();
                setIsPaused(true);
            }
            return;
        }

        // MCP 모드
        if (!sessionId) return;

        try {
            if (isPaused) {
                await resumeRecording(sessionId);
                setIsPaused(false);
            } else {
                await pauseRecording(sessionId);
                setIsPaused(true);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to pause/resume recording');
        }
    };

    const handleSaveScenario = async (name: string, description: string, tags: string[]) => {
        console.log('[DEBUG][handleSaveScenario] ========== SAVE START ==========');
        console.log('[DEBUG][handleSaveScenario] name:', name, 'description:', description, 'tags:', tags);

        // Agent 모드 시 agentActions 사용, Manual 모드 시 actions 사용
        const actionsToSave = builderMode === 'agent' ? agentActions as RecordedAction[] : actions;
        const baseUrl = builderMode === 'agent' ? agentUrl : (startUrl || currentUrl);

        console.log('[DEBUG][handleSaveScenario] actions count:', actionsToSave.length, 'builderMode:', builderMode);
        console.log('[DEBUG][handleSaveScenario] Raw actions:', JSON.stringify(actionsToSave, null, 2));

        if (actionsToSave.length === 0) {
            setError('No actions to save');
            return;
        }

        setIsLoading(true);
        try {
            const isLocalMode = builderMode === 'agent' || recordingMode === 'popup' || recordingMode === 'tauri-mcp';
            console.log('[DEBUG][handleSaveScenario] isLocalMode:', isLocalMode);
            // 타임스탬프 기준으로 정렬 (폴링 수집 순서가 아닌 실제 발생 순서)
            const sortedActions = [...actionsToSave].sort((a, b) => {
                const ta = a.timestamp ? new Date(a.timestamp).getTime() : 0;
                const tb = b.timestamp ? new Date(b.timestamp).getTime() : 0;
                return ta - tb;
            });
            console.log('[DEBUG][handleSaveScenario] sortedActions order:', sortedActions.map(a => `${a.type}@${a.timestamp}`));

            // 백엔드 pydantic 검증을 위해 모든 필수 필드 보장
            const sanitizedActions = sortedActions.map((a) => ({
                action_id: a.action_id,
                type: a.type,
                timestamp: a.timestamp || new Date().toISOString(),
                selector: a.selector || '',
                selector_alternatives: (a.selector_alternatives || []).map((s) => ({
                    selector: s.selector || '',
                    type: s.type || 'css',
                    confidence: typeof s.confidence === 'number' ? s.confidence : 0.5,
                    ...(s.description ? { description: s.description } : {}),
                })),
                value: a.value || '',
                value_type: a.value_type || 'literal',
                ...(a.value_key ? { value_key: a.value_key } : {}),
                ...(a.env_var ? { env_var: a.env_var } : {}),
                ...(a.type === 'navigate' ? { url: a.url || a.value || '' } : {}),
                wait_after: a.wait_after ?? 0,
                ...(a.wait_for_selector ? { wait_for_selector: a.wait_for_selector } : {}),
                only_if_confirmed: a.only_if_confirmed ?? false,
                in_loop: a.in_loop ?? false,
                ...(a.element_tag ? { element_tag: a.element_tag } : {}),
                ...(a.element_text ? { element_text: a.element_text } : {}),
                ...(a.page_url ? { page_url: a.page_url } : {}),
                ...(a.screenshot_before ? { screenshot_before: a.screenshot_before } : {}),
                ...(a.name ? { name: a.name } : {}),
                ...(a.description ? { description: a.description } : {}),
            }));
            console.log('[DEBUG][handleSaveScenario] sanitizedActions:', JSON.stringify(sanitizedActions, null, 2));
            const scenarioData = isLocalMode ? {
                name,
                description,
                base_url: baseUrl,
                tags,
                scenario: {
                    scenario_id: `scenario_${Date.now()}`,
                    name,
                    description,
                    version: '1.0.0',
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                    base_url: baseUrl,
                    phases: [{
                        phase_id: `phase_${Date.now()}`,
                        name: 'Main',
                        type: 'custom' as const,
                        actions: sanitizedActions,
                        loop: false,
                        require_user_confirmation: false,
                    }],
                    settings: {
                        screenshot_on_error: true,
                        screenshot_on_success: false,
                        retry_on_failure: 0,
                        timeout_per_action: 30000,
                        headless: false,
                        viewport_width: 1920,
                        viewport_height: 1080,
                    },
                    tags,
                },
            } : {
                session_id: sessionId || undefined,
                name,
                description,
                base_url: baseUrl,
                tags,
            };

            console.log('[ScenarioRecorder] Saving scenario:', JSON.stringify(scenarioData, null, 2));
            const response = await saveScenario(scenarioData);
            console.log('[ScenarioRecorder] Save response:', response);

            if (response.success) {
                setShowSaveModal(false);
                loadScenarios();
                setActivePanel('scenarios');
                setShowStopBanner(false);
            } else {
                console.error('[ScenarioRecorder] Save failed:', response);
                setError(response.message || 'Failed to save scenario');
            }
        } catch (err) {
            console.error('[DEBUG][handleSaveScenario] CATCH error:', err);
            console.error('[DEBUG][handleSaveScenario] Error type:', typeof err, 'constructor:', (err as any)?.constructor?.name);
            if (err instanceof Error) {
                console.error('[DEBUG][handleSaveScenario] Error message:', err.message);
                console.error('[DEBUG][handleSaveScenario] Error stack:', err.stack);
            }
            setError(err instanceof Error ? err.message : 'Failed to save scenario');
        } finally {
            setIsLoading(false);
            console.log('[DEBUG][handleSaveScenario] ========== SAVE END ==========');
        }
    };

    const handleActionSelect = (action: RecordedAction) => {
        setSelectedAction(action);
    };

    const handleActionUpdate = async (actionId: string, updates: Partial<RecordedAction>) => {
        const isLocalMode = recordingMode === 'popup' || recordingMode === 'tauri-mcp';
        if (isLocalMode || !sessionId) {
            setActions((prev) =>
                prev.map((a) =>
                    a.action_id === actionId ? { ...a, ...updates } : a
                )
            );

            if (selectedAction?.action_id === actionId) {
                setSelectedAction((prev) =>
                    prev ? { ...prev, ...updates } : null
                );
            }
            return;
        }

        // MCP 모드에서는 서버에도 업데이트
        try {
            const response = await updateAction({
                session_id: sessionId,
                action_id: actionId,
                updates,
            });

            if (response.success) {
                setActions((prev) =>
                    prev.map((a) =>
                        a.action_id === actionId ? { ...a, ...updates } : a
                    )
                );

                if (selectedAction?.action_id === actionId) {
                    setSelectedAction((prev) =>
                        prev ? { ...prev, ...updates } : null
                    );
                }
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to update action');
        }
    };

    const handleActionDelete = async (actionId: string) => {
        const isLocalMode = recordingMode === 'popup' || recordingMode === 'tauri-mcp';
        if (isLocalMode || !sessionId) {
            setActions((prev) => prev.filter((a) => a.action_id !== actionId));

            if (selectedAction?.action_id === actionId) {
                setSelectedAction(null);
            }
            return;
        }

        // MCP 모드에서는 서버에도 삭제 요청
        try {
            const response = await deleteAction(sessionId, actionId);

            if (response.success) {
                setActions((prev) => prev.filter((a) => a.action_id !== actionId));

                if (selectedAction?.action_id === actionId) {
                    setSelectedAction(null);
                }
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to delete action');
        }
    };

    const handleTestSelector = async (selector: string) => {
        if (!mcpSessionId) {
            setError('MCP Session ID is required');
            return null;
        }

        try {
            const response = await testSelector({
                mcp_session_id: mcpSessionId,
                selector,
            });
            return response;
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to test selector');
            return null;
        }
    };

    const handleScenarioSelect = (scenario: Scenario) => {
        setSelectedScenario(scenario);
    };

    // JSON Import Handler
    const handleImportClick = () => {
        fileInputRef.current?.click();
    };

    const handleFileImport = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (!file) return;

        try {
            const text = await file.text();
            const imported = JSON.parse(text);

            let importedActions: RecordedAction[] = [];

            if (imported.phases && Array.isArray(imported.phases)) {
                importedActions = imported.phases.flatMap((phase: any) => phase.actions || []);
                if (imported.base_url) {
                    setStartUrl(imported.base_url);
                }
            } else if (Array.isArray(imported)) {
                importedActions = imported;
            } else if (imported.actions && Array.isArray(imported.actions)) {
                importedActions = imported.actions;
            }

            if (importedActions.length === 0) {
                setError('No valid actions found in the imported file');
                return;
            }

            const normalizedActions: RecordedAction[] = importedActions.map((action: any, index: number) => ({
                action_id: action.action_id || `imported_${Date.now()}_${index}`,
                type: action.type || 'click',
                timestamp: action.timestamp || new Date().toISOString(),
                selector: action.selector || '',
                selector_alternatives: action.selector_alternatives || [],
                value: action.value,
                value_type: action.value_type || 'literal',
                value_key: action.value_key,
                env_var: action.env_var,
                url: action.url,
                wait_after: action.wait_after ?? 500,
                wait_for_selector: action.wait_for_selector,
                only_if_confirmed: action.only_if_confirmed ?? false,
                element_tag: action.element_tag,
                element_text: action.element_text,
                name: action.name,
                description: action.description,
            }));

            setActions(normalizedActions);
            setSelectedAction(null);
            setActivePanel('actions');
            setError(null);

            if (fileInputRef.current) {
                fileInputRef.current.value = '';
            }

            console.log(`Imported ${normalizedActions.length} actions from ${file.name}`);
        } catch (err) {
            console.error('Import error:', err);
            setError(err instanceof Error ? `Import failed: ${err.message}` : 'Failed to import scenario file');

            if (fileInputRef.current) {
                fileInputRef.current.value = '';
            }
        }
    };

    const handleExecuteScenario = (scenarioId: string) => {
        const scenario = scenarios.find((s: Scenario) => s.scenario_id === scenarioId);
        if (scenario) {
            setExecuteScenarioInfo({ id: scenarioId, name: scenario.name });
            setShowExecuteModal(true);
        }
    };

    const handleExecutionStarted = (executionId: string) => {
        console.log('Execution started:', executionId);
        setCurrentExecutionId(executionId);
        setShowExecuteModal(false);
    };

    const handleExecutionComplete = (success: boolean) => {
        console.log('Execution complete:', success ? 'Success' : 'Failed');
    };

    const handleExecutionRetry = () => {
        if (executeScenarioInfo) {
            setCurrentExecutionId(null);
            setShowExecuteModal(true);
        }
    };

    const handleEditScenario = (scenarioId: string) => {
        setEditScenarioId(scenarioId);
        setShowEditModal(true);
    };

    const handleScenarioSaved = () => {
        loadScenarios();
    };

    // 녹화 활성 여부 (모든 모드 공통)
    const isAnyRecordingActive = isRecording || isPopupOpen || isTauriMCPOpen;

    // Start 버튼 비활성 조건
    const isStartDisabled =
        isLoading ||
        (recordingMode === 'mcp' && !mcpSessionId) ||
        ((recordingMode === 'popup' || recordingMode === 'tauri-mcp') && !startUrl);

    return (
        <div className={styles.container}>
            {/* Header */}
            <header className={styles.header}>
                <div className={styles.headerLeft}>
                    <h1 className={styles.title}>Scenario Recorder</h1>
                    <span className={styles.subtitle}>
                        {builderMode === 'agent'
                            ? `AI Agent — ${agentActions.length} actions`
                            : recordingMode === 'tauri-mcp' && isTauriMCPOpen
                                ? tauriInjectionStatus === 'pending' && !isTauriMCPRecording
                                    ? 'Initializing browser...'
                                    : tauriInjectionStatus === 'failed'
                                        ? 'Browser injection failed'
                                        : isTauriMCPRecording
                                            ? `Recording... ${tauriActionCount} actions`
                                            : showStopBanner
                                                ? `Stopped — ${actions.length} actions recorded`
                                                : 'Browser open'
                                : isRecording
                                    ? isPaused
                                        ? 'Recording Paused'
                                        : 'Recording...'
                                    : 'Ready to Record'}
                    </span>
                </div>

                <div className={styles.headerCenter}>
                    {/* Builder Mode Toggle: Manual vs AI Agent */}
                    <div className={styles.modeToggle}>
                        <button
                            className={`${styles.modeButton} ${builderMode === 'manual' ? styles.active : ''}`}
                            onClick={() => setBuilderMode('manual')}
                            disabled={isAnyRecordingActive}
                            title="수동 녹화 모드"
                        >
                            <FiVideo />
                            Manual
                        </button>
                        <button
                            className={`${styles.modeButton} ${builderMode === 'agent' ? styles.active : ''}`}
                            onClick={() => setBuilderMode('agent')}
                            disabled={isAnyRecordingActive}
                            title="AI 에이전트 시나리오 빌더"
                        >
                            <FiMessageSquare />
                            AI Agent
                        </button>
                    </div>

                    {/* Recording Mode Toggle (Manual mode only) */}
                    {builderMode === 'manual' && <div className={styles.modeToggle}>
                        <button
                            className={`${styles.modeButton} ${recordingMode === 'popup' ? styles.active : ''}`}
                            onClick={() => setRecordingMode('popup')}
                            disabled={isAnyRecordingActive}
                            title="실시간 팝업 윈도우 모드"
                        >
                            <FiExternalLink />
                            Popup
                        </button>
                        <button
                            className={`${styles.modeButton} ${recordingMode === 'mcp' ? styles.active : ''}`}
                            onClick={() => setRecordingMode('mcp')}
                            disabled={isAnyRecordingActive}
                            title="MCP 세션 기반 모드 (서버)"
                        >
                            <FiTarget />
                            MCP
                        </button>
                        {isTauriEnv && (
                            <button
                                className={`${styles.modeButton} ${recordingMode === 'tauri-mcp' ? styles.active : ''}`}
                                onClick={() => setRecordingMode('tauri-mcp')}
                                disabled={isAnyRecordingActive}
                                title="로컬 Playwright MCP 모드 (Tauri)"
                            >
                                <FiMonitor />
                                Local
                            </button>
                        )}
                    </div>}

                    {builderMode === 'manual' && (
                        <>
                            <div className={styles.urlBar}>
                                <FiGlobe className={styles.urlIcon} />
                                <input
                                    type="text"
                                    placeholder="Enter start URL..."
                                    value={startUrl}
                                    onChange={(e) => setStartUrl(e.target.value)}
                                    className={styles.urlInput}
                                    disabled={isAnyRecordingActive}
                                />
                            </div>

                            {recordingMode === 'mcp' && (
                                <div className={styles.sessionBar}>
                                    <input
                                        type="text"
                                        placeholder="MCP Session ID"
                                        value={mcpSessionId}
                                        onChange={(e) => setMcpSessionId(e.target.value)}
                                        className={styles.sessionInput}
                                        disabled={isRecording}
                                    />
                                </div>
                            )}

                            {/* Popup Status Indicator */}
                            {recordingMode === 'popup' && isPopupOpen && (
                                <div className={styles.popupStatus}>
                                    <span className={isPopupRecording ? styles.recordingDot : styles.pausedDot} />
                                    <span>{isPopupRecording ? 'Recording' : 'Paused'}</span>
                                    {popupCurrentUrl && (
                                        <span className={styles.popupUrl} title={popupCurrentUrl}>
                                            {popupCurrentUrl.length > 40 ? popupCurrentUrl.substring(0, 40) + '...' : popupCurrentUrl}
                                        </span>
                                    )}
                                </div>
                            )}

                            {/* Tauri MCP Status Indicator */}
                            {recordingMode === 'tauri-mcp' && isTauriMCPOpen && (
                                <div className={styles.popupStatus}>
                                    <span className={
                                        tauriInjectionStatus === 'failed'
                                            ? styles.pausedDot
                                            : isTauriMCPRecording ? styles.recordingDot : styles.pausedDot
                                    } />
                                    <span>
                                        {tauriInjectionStatus === 'pending' && !isTauriMCPRecording
                                            ? 'Initializing...'
                                            : tauriInjectionStatus === 'failed'
                                                ? 'Injection Failed'
                                                : isTauriMCPRecording
                                                    ? `Recording... ${tauriActionCount} actions (${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')})`
                                                    : 'Stopped'}
                                    </span>
                                    {tauriMCPUrl && (
                                        <span className={styles.popupUrl} title={tauriMCPUrl}>
                                            {tauriMCPUrl.length > 40 ? tauriMCPUrl.substring(0, 40) + '...' : tauriMCPUrl}
                                        </span>
                                    )}
                                </div>
                            )}

                            {/* MCP Mode Status Indicator */}
                            {recordingMode === 'mcp' && isRecording && (
                                <div className={styles.popupStatus}>
                                    <span className={isWsConnected ? styles.recordingDot : styles.pausedDot} />
                                    <span>{isWsConnected ? 'Live' : 'Polling'}</span>
                                    {currentUrl && (
                                        <span className={styles.popupUrl} title={currentUrl}>
                                            {currentUrl.length > 40 ? currentUrl.substring(0, 40) + '...' : currentUrl}
                                        </span>
                                    )}
                                </div>
                            )}
                        </>
                    )}
                </div>

                <div className={styles.headerRight}>
                    {builderMode === 'manual' && (
                        <>
                            {!isAnyRecordingActive ? (
                                <button
                                    className={`${styles.controlButton} ${styles.startButton}`}
                                    onClick={handleStartRecording}
                                    disabled={isStartDisabled}
                                >
                                    <FiPlay />
                                    {recordingMode === 'popup'
                                        ? 'Open & Record'
                                        : recordingMode === 'tauri-mcp'
                                            ? 'Start Local'
                                            : 'Start Recording'}
                                </button>
                            ) : (
                                <>
                                    <button
                                        className={`${styles.controlButton} ${styles.pauseButton}`}
                                        onClick={handlePauseRecording}
                                        disabled={isLoading}
                                    >
                                        {isPaused ? <FiPlay /> : <FiPause />}
                                        {isPaused ? 'Resume' : 'Pause'}
                                    </button>
                                    <button
                                        className={`${styles.controlButton} ${styles.stopButton}`}
                                        onClick={handleStopRecording}
                                        disabled={isLoading}
                                    >
                                        <FiSquare />
                                        Stop
                                    </button>
                                    {recordingMode === 'tauri-mcp' && (
                                        <button
                                            className={`${styles.controlButton} ${styles.stopButton}`}
                                            onClick={closeTauriMCPBrowser}
                                            title="Close Playwright browser"
                                        >
                                            <FiSquare />
                                            Close
                                        </button>
                                    )}
                                </>
                            )}

                            <button
                                className={`${styles.controlButton} ${styles.importButton}`}
                                onClick={handleImportClick}
                                disabled={isRecording}
                                title="Import scenario from JSON file (Chrome Extension export)"
                            >
                                <FiUpload />
                                Import
                            </button>
                        </>
                    )}

                    <button
                        className={`${styles.controlButton} ${styles.saveButton} ${showStopBanner ? styles.saveButtonHighlight : ''}`}
                        onClick={() => setShowSaveModal(true)}
                        disabled={builderMode === 'agent' ? agentActions.length === 0 : actions.length === 0}
                    >
                        <FiSave />
                        Save
                    </button>

                    {/* Hidden file input for JSON import */}
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept=".json,application/json"
                        onChange={handleFileImport}
                        style={{ display: 'none' }}
                    />
                </div>
            </header>

            {/* Error Message */}
            {error && (
                <div className={styles.errorBanner}>
                    <span>{error}</span>
                    <button onClick={() => setError(null)}>&times;</button>
                </div>
            )}

            {/* Stop 안내 배너 */}
            {showStopBanner && recordingMode === 'tauri-mcp' && !isRecording && actions.length > 0 && (
                <div className={styles.infoBanner}>
                    <span>{actions.length} actions recorded. Save your scenario or continue editing.</span>
                    <div className={styles.infoBannerActions}>
                        <button
                            className={styles.infoBannerSave}
                            onClick={() => { setShowStopBanner(false); setShowSaveModal(true); }}
                        >
                            <FiSave /> Save Scenario
                        </button>
                        <button
                            className={styles.infoBannerDismiss}
                            onClick={() => setShowStopBanner(false)}
                        >
                            Continue Editing
                        </button>
                        {isTauriMCPOpen && (
                            <button
                                className={styles.infoBannerClose}
                                onClick={() => { setShowStopBanner(false); closeTauriMCPBrowser(); }}
                            >
                                Close Browser
                            </button>
                        )}
                    </div>
                </div>
            )}

            {/* Main Content */}
            <main className={styles.main}>
                {builderMode === 'agent' ? (
                    <>
                        {/* Left Panel - AI Chat */}
                        <div className={styles.centerPanel}>
                            <AgentChat
                                onActionsChange={setAgentActions}
                                onUrlChange={setAgentUrl}
                            />
                        </div>

                        {/* Right Panel - Agent Actions + Scenarios */}
                        <div className={styles.rightPanel}>
                            <div className={styles.panelTabs}>
                                <button
                                    className={`${styles.panelTab} ${activePanel === 'actions' ? styles.active : ''}`}
                                    onClick={() => setActivePanel('actions')}
                                >
                                    <FiList />
                                    Actions ({agentActions.length})
                                </button>
                                <button
                                    className={`${styles.panelTab} ${activePanel === 'scenarios' ? styles.active : ''}`}
                                    onClick={() => setActivePanel('scenarios')}
                                >
                                    <FiList />
                                    Scenarios ({scenarios.length})
                                </button>
                            </div>
                            <div className={styles.panelContent}>
                                {activePanel === 'actions' && (
                                    <ActionList
                                        actions={agentActions as RecordedAction[]}
                                        selectedAction={selectedAction}
                                        onActionSelect={handleActionSelect}
                                        onActionDelete={(id) => {
                                            setAgentActions(prev => prev.filter(a => a.action_id !== id));
                                        }}
                                        isRecording={false}
                                    />
                                )}
                                {activePanel === 'scenarios' && (
                                    <ScenarioList
                                        scenarios={scenarios}
                                        selectedScenario={selectedScenario}
                                        onScenarioSelect={handleScenarioSelect}
                                        onScenarioExecute={handleExecuteScenario}
                                        onScenarioEdit={handleEditScenario}
                                        onRefresh={loadScenarios}
                                    />
                                )}
                            </div>
                        </div>
                    </>
                ) : (
                    <>
                        {/* Center Panel - Actions or Scenarios */}
                        <div className={styles.centerPanel}>
                            <div className={styles.panelTabs}>
                                <button
                                    className={`${styles.panelTab} ${activePanel === 'actions' ? styles.active : ''}`}
                                    onClick={() => setActivePanel('actions')}
                                >
                                    <FiList />
                                    Actions ({actions.length})
                                </button>
                                <button
                                    className={`${styles.panelTab} ${activePanel === 'scenarios' ? styles.active : ''}`}
                                    onClick={() => setActivePanel('scenarios')}
                                >
                                    <FiList />
                                    Scenarios ({scenarios.length})
                                </button>
                                <button
                                    className={`${styles.panelTab} ${activePanel === 'logs' ? styles.active : ''}`}
                                    onClick={() => setActivePanel('logs')}
                                >
                                    <FiList />
                                    Logs
                                </button>
                            </div>

                            <div className={styles.panelContent}>
                                {activePanel === 'actions' && (
                                    <ActionList
                                        actions={actions}
                                        selectedAction={selectedAction}
                                        onActionSelect={handleActionSelect}
                                        onActionDelete={handleActionDelete}
                                        isRecording={isRecording}
                                    />
                                )}
                                {activePanel === 'scenarios' && (
                                    <ScenarioList
                                        scenarios={scenarios}
                                        selectedScenario={selectedScenario}
                                        onScenarioSelect={handleScenarioSelect}
                                        onScenarioExecute={handleExecuteScenario}
                                        onScenarioEdit={handleEditScenario}
                                        onRefresh={loadScenarios}
                                    />
                                )}
                                {activePanel === 'logs' && (
                                    <ExecutionLogsPanel
                                        scenarioId={selectedScenario?.scenario_id}
                                    />
                                )}
                            </div>
                        </div>

                        {/* Right Panel - Action Editor */}
                        <div className={styles.rightPanel}>
                            <div className={styles.panelHeader}>
                                <h2>
                                    {selectedAction
                                        ? `Edit Action: ${selectedAction.type}`
                                        : 'Action Details'}
                                </h2>
                            </div>
                            <ActionEditor
                                action={selectedAction}
                                onUpdate={handleActionUpdate}
                                onTestSelector={handleTestSelector}
                                disabled={isRecording && !isPaused}
                            />
                        </div>
                    </>
                )}
            </main>

            {/* Save Modal */}
            {showSaveModal && (
                <SaveScenarioModal
                    onSave={handleSaveScenario}
                    onClose={() => setShowSaveModal(false)}
                    isLoading={isLoading}
                />
            )}

            {/* Execute Modal */}
            {showExecuteModal && executeScenarioInfo && (
                <ExecuteScenarioModal
                    scenarioId={executeScenarioInfo.id}
                    scenarioName={executeScenarioInfo.name}
                    onClose={() => {
                        setShowExecuteModal(false);
                        if (!currentExecutionId) {
                            setExecuteScenarioInfo(null);
                        }
                    }}
                    onExecutionStarted={handleExecutionStarted}
                />
            )}

            {/* Edit Modal */}
            {showEditModal && editScenarioId && (
                <EditScenarioModal
                    scenarioId={editScenarioId}
                    onClose={() => {
                        setShowEditModal(false);
                        setEditScenarioId(null);
                    }}
                    onSaved={handleScenarioSaved}
                />
            )}

            {/* Execution Status Panel */}
            {currentExecutionId && (
                <ExecutionStatusPanel
                    executionId={currentExecutionId}
                    onClose={() => setCurrentExecutionId(null)}
                    onComplete={handleExecutionComplete}
                    onRetry={handleExecutionRetry}
                />
            )}
        </div>
    );
};

export default ScenarioRecorderPage;
