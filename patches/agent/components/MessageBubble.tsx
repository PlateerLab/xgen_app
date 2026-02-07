'use client';

/**
 * Message Bubble
 *
 * 에이전트 채팅의 메시지 버블.
 * 사용자, 에이전트, 시스템 메시지 각각 다른 스타일.
 */

import React from 'react';
import { FiUser, FiCpu, FiAlertCircle } from 'react-icons/fi';
import type { AgentMessage } from '../AgentService';
import { ToolCallCard } from './ToolCallCard';
import styles from './AgentChat.module.scss';

interface MessageBubbleProps {
    message: AgentMessage;
}

export function MessageBubble({ message }: MessageBubbleProps) {
    if (message.role === 'tool') {
        // 도구 결과는 ToolCallCard로 표시
        return (
            <div className={styles.toolResultGroup}>
                {message.toolResults?.map((result, idx) => (
                    <ToolCallCard
                        key={result.id || idx}
                        call={{
                            id: result.id,
                            tool: result.tool,
                            args: {},
                        }}
                        result={result}
                    />
                ))}
            </div>
        );
    }

    const isUser = message.role === 'user';
    const isSystem = message.role === 'system';

    return (
        <div className={`${styles.messageBubble} ${isUser ? styles.userMessage : isSystem ? styles.systemMessage : styles.assistantMessage}`}>
            <div className={styles.messageAvatar}>
                {isUser ? <FiUser /> : isSystem ? <FiAlertCircle /> : <FiCpu />}
            </div>
            <div className={styles.messageContent}>
                {message.content && (
                    <div className={styles.messageText}>
                        {message.content.split('\n').map((line, i) => (
                            <React.Fragment key={i}>
                                {line}
                                {i < message.content.split('\n').length - 1 && <br />}
                            </React.Fragment>
                        ))}
                    </div>
                )}

                {/* 에이전트 메시지에 도구 호출이 포함된 경우 */}
                {message.toolCalls && message.toolCalls.length > 0 && (
                    <div className={styles.inlineToolCalls}>
                        {message.toolCalls.map((call, idx) => (
                            <ToolCallCard
                                key={call.id || idx}
                                call={call}
                                isExecuting={true}
                            />
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
