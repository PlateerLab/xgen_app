'use client';

/**
 * XGEN Agent Page
 *
 * /agent 라우트에 매핑되는 에이전트 채팅 페이지.
 * 로컬 LLM이 도구(exec, fs, browser)를 사용하여 사용자 PC를 제어.
 */

import React from 'react';
import { AgentChat } from './components/AgentChat';

export default function AgentPage() {
    return (
        <div style={{
            height: '100vh',
            display: 'flex',
            flexDirection: 'column',
        }}>
            <AgentChat />
        </div>
    );
}
