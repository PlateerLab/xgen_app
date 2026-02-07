'use client';

/**
 * Tool Status Bar
 *
 * 활성 도구 상태 및 에이전트 루프 진행 상황 표시.
 */

import React from 'react';
import { FiTerminal, FiFolder, FiGlobe, FiLoader } from 'react-icons/fi';
import styles from './AgentChat.module.scss';

interface ToolStatusBarProps {
    isProcessing: boolean;
    currentTool?: string | null;
    round?: number;
    maxRounds?: number;
}

export function ToolStatusBar({ isProcessing, currentTool, round, maxRounds }: ToolStatusBarProps) {
    return (
        <div className={styles.statusBar}>
            <div className={styles.statusTools}>
                <span className={`${styles.statusDot} ${styles.statusActive}`} />
                <FiTerminal />
                <span>exec</span>

                <span className={`${styles.statusDot} ${styles.statusActive}`} />
                <FiFolder />
                <span>fs</span>

                <span className={`${styles.statusDot} ${styles.statusActive}`} />
                <FiGlobe />
                <span>browser</span>
            </div>

            <div className={styles.statusInfo}>
                {isProcessing && (
                    <>
                        <FiLoader className={styles.spinning} />
                        <span>
                            {currentTool
                                ? `Executing: ${currentTool}`
                                : 'Thinking...'}
                        </span>
                        {round != null && maxRounds != null && (
                            <span className={styles.statusRound}>
                                Round {round}/{maxRounds}
                            </span>
                        )}
                    </>
                )}
                {!isProcessing && (
                    <span className={styles.statusReady}>Ready</span>
                )}
            </div>
        </div>
    );
}
