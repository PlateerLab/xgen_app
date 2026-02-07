'use client';

/**
 * Agent Chat
 *
 * XGEN 에이전트와 대화하는 메인 채팅 컴포넌트.
 * LLM에 메시지를 보내고, 도구 호출 과정을 실시간 표시.
 */

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { FiSend, FiTrash2, FiSettings, FiSquare } from 'react-icons/fi';
import { AgentService, type AgentMessage } from '../AgentService';
import type { ToolCall, ToolResult } from '../tools/ToolRegistry';
import { MessageBubble } from './MessageBubble';
import { ToolStatusBar } from './ToolStatusBar';
import styles from './AgentChat.module.scss';

export function AgentChat() {
    const [messages, setMessages] = useState<AgentMessage[]>([]);
    const [input, setInput] = useState('');
    const [isProcessing, setIsProcessing] = useState(false);
    const [currentTool, setCurrentTool] = useState<string | null>(null);
    const [round, setRound] = useState(0);

    const agentRef = useRef<AgentService | null>(null);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLTextAreaElement>(null);

    // AgentService 초기화
    useEffect(() => {
        agentRef.current = new AgentService({
            maxToolRounds: 10,
            temperature: 0.3,
            maxTokens: 4096,
            onMessage: (msg) => {
                setMessages((prev) => {
                    // 중복 방지
                    if (prev.some((m) => m.id === msg.id)) return prev;
                    return [...prev, msg];
                });
            },
            onToolCallStart: (call: ToolCall) => {
                setCurrentTool(call.tool);
                setRound((r) => r + 1);
            },
            onToolCallEnd: (_call: ToolCall, _result: ToolResult) => {
                setCurrentTool(null);
            },
            onError: (error: string) => {
                console.error('[AgentChat] Error:', error);
            },
        });

        return () => {
            agentRef.current?.abort();
        };
    }, []);

    // 자동 스크롤
    useEffect(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [messages]);

    const handleSend = useCallback(async () => {
        const text = input.trim();
        if (!text || isProcessing || !agentRef.current) return;

        setInput('');
        setIsProcessing(true);
        setRound(0);

        try {
            await agentRef.current.chat(text);
        } catch (err) {
            console.error('[AgentChat] Chat error:', err);
        } finally {
            setIsProcessing(false);
            setCurrentTool(null);
            inputRef.current?.focus();
        }
    }, [input, isProcessing]);

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSend();
            }
        },
        [handleSend],
    );

    const handleStop = useCallback(() => {
        agentRef.current?.abort();
        setIsProcessing(false);
        setCurrentTool(null);
    }, []);

    const handleClear = useCallback(() => {
        agentRef.current?.reset();
        setMessages([]);
        setRound(0);
    }, []);

    return (
        <div className={styles.chatContainer}>
            {/* Header */}
            <div className={styles.chatHeader}>
                <div className={styles.chatTitle}>
                    <span className={styles.chatTitleIcon}>&#x1F916;</span>
                    <h2>XGEN Agent</h2>
                </div>
                <div className={styles.chatActions}>
                    <button
                        className={styles.iconButton}
                        onClick={handleClear}
                        disabled={isProcessing}
                        title="Clear conversation"
                    >
                        <FiTrash2 />
                    </button>
                </div>
            </div>

            {/* Messages */}
            <div className={styles.messageList}>
                {messages.length === 0 && (
                    <div className={styles.emptyState}>
                        <div className={styles.emptyIcon}>&#x1F916;</div>
                        <h3>XGEN Agent</h3>
                        <p>
                            AI agent that can control your PC.<br />
                            Try: &quot;List files in my Documents folder&quot;<br />
                            or: &quot;Open google.com and take a screenshot&quot;
                        </p>
                        <div className={styles.exampleChips}>
                            {[
                                'Show system info',
                                'List files in ~/Desktop',
                                'Open https://google.com in browser',
                                'Read package.json',
                            ].map((example) => (
                                <button
                                    key={example}
                                    className={styles.exampleChip}
                                    onClick={() => {
                                        setInput(example);
                                        inputRef.current?.focus();
                                    }}
                                >
                                    {example}
                                </button>
                            ))}
                        </div>
                    </div>
                )}

                {messages.map((msg) => (
                    <MessageBubble key={msg.id} message={msg} />
                ))}

                <div ref={messagesEndRef} />
            </div>

            {/* Status Bar */}
            <ToolStatusBar
                isProcessing={isProcessing}
                currentTool={currentTool}
                round={round}
                maxRounds={10}
            />

            {/* Input */}
            <div className={styles.inputArea}>
                <textarea
                    ref={inputRef}
                    className={styles.chatInput}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder="Ask the agent to do something..."
                    rows={1}
                    disabled={isProcessing}
                />
                {isProcessing ? (
                    <button
                        className={`${styles.sendButton} ${styles.stopButton}`}
                        onClick={handleStop}
                        title="Stop"
                    >
                        <FiSquare />
                    </button>
                ) : (
                    <button
                        className={styles.sendButton}
                        onClick={handleSend}
                        disabled={!input.trim()}
                        title="Send (Enter)"
                    >
                        <FiSend />
                    </button>
                )}
            </div>
        </div>
    );
}
