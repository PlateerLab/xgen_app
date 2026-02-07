'use client';

/**
 * Security Policy
 *
 * 에이전트 도구 실행 시 보안 정책.
 * 위험한 명령 차단, 파일 경로 제한 등.
 */

// ─── Exec Security ───

const BLOCKED_COMMAND_PATTERNS: RegExp[] = [
    /rm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+)?\/($|\s)/,  // rm -rf / or rm /
    /rm\s+-[a-zA-Z]*r[a-zA-Z]*\s+\/($|\s)/,       // rm -r /
    /mkfs/,
    /dd\s+if=.*of=\/dev\//,
    /:\(\)\{.*\|.*:\s*;\s*\}/,                      // fork bomb
    />(\/dev\/sda|\/dev\/disk)/,                     // overwrite disk
    /shutdown/,
    /reboot/,
    /halt/,
    /init\s+0/,
];

const WARN_COMMAND_PATTERNS: RegExp[] = [
    /sudo\s/,
    /chmod\s+777/,
    /curl\s.*\|\s*(ba)?sh/,                          // pipe to shell
    /wget\s.*\|\s*(ba)?sh/,
    /rm\s+-[a-zA-Z]*r/,                              // recursive delete (non-root)
    /git\s+push\s+.*--force/,
    /git\s+reset\s+--hard/,
    /npm\s+publish/,
    /docker\s+rm\s+-f/,
];

export type SecurityLevel = 'auto' | 'confirm-dangerous' | 'confirm-all';

export interface ValidationResult {
    allowed: boolean;
    level: 'safe' | 'warn' | 'blocked';
    reason?: string;
}

export function validateExecCommand(command: string): ValidationResult {
    // Check blocked patterns
    for (const pattern of BLOCKED_COMMAND_PATTERNS) {
        if (pattern.test(command)) {
            return {
                allowed: false,
                level: 'blocked',
                reason: `Blocked: destructive command pattern detected (${pattern.source})`,
            };
        }
    }

    // Check warn patterns
    for (const pattern of WARN_COMMAND_PATTERNS) {
        if (pattern.test(command)) {
            return {
                allowed: true,
                level: 'warn',
                reason: `Warning: potentially dangerous command (${pattern.source})`,
            };
        }
    }

    return { allowed: true, level: 'safe' };
}

// ─── FS Security ───

const BLOCKED_FS_PATHS: RegExp[] = [
    /^\/System\//,
    /^\/Library\//,
    /^\/usr\/(bin|sbin|lib)/,
    /^\/bin\//,
    /^\/sbin\//,
    /^\/etc\//,
    /^\/var\/root/,
    /^\/private\/var\/db/,
    /^\/(dev|proc|sys)\//,
];

const BLOCKED_FS_PATTERNS: RegExp[] = [
    /\.ssh\/(id_|authorized_keys|known_hosts)/,
    /\.gnupg\//,
    /\.env$/,
    /\.env\.local$/,
    /credentials/i,
    /\.kube\/config/,
    /\.aws\/credentials/,
];

export function validateFsPath(path: string, operation: 'read' | 'write' | 'delete'): ValidationResult {
    const normalizedPath = path.replace(/\/+/g, '/');

    // Block system paths
    for (const pattern of BLOCKED_FS_PATHS) {
        if (pattern.test(normalizedPath)) {
            return {
                allowed: false,
                level: 'blocked',
                reason: `Blocked: system path access not allowed (${normalizedPath})`,
            };
        }
    }

    // Block sensitive file patterns
    for (const pattern of BLOCKED_FS_PATTERNS) {
        if (pattern.test(normalizedPath)) {
            if (operation === 'read') {
                return {
                    allowed: true,
                    level: 'warn',
                    reason: `Warning: reading potentially sensitive file (${normalizedPath})`,
                };
            }
            return {
                allowed: false,
                level: 'blocked',
                reason: `Blocked: cannot modify sensitive file (${normalizedPath})`,
            };
        }
    }

    // Warn on write/delete operations outside home directory
    if ((operation === 'write' || operation === 'delete') &&
        !normalizedPath.startsWith('/Users/') &&
        !normalizedPath.startsWith('/tmp/')) {
        return {
            allowed: true,
            level: 'warn',
            reason: `Warning: ${operation} operation outside home directory`,
        };
    }

    return { allowed: true, level: 'safe' };
}

// ─── Browser Security ───

const BLOCKED_URLS: RegExp[] = [
    /^file:\/\//,
    /^chrome:\/\//,
    /^about:/,
];

export function validateBrowserUrl(url: string): ValidationResult {
    for (const pattern of BLOCKED_URLS) {
        if (pattern.test(url)) {
            return {
                allowed: false,
                level: 'blocked',
                reason: `Blocked: cannot navigate to ${url}`,
            };
        }
    }

    return { allowed: true, level: 'safe' };
}

/**
 * SecurityLevel에 따라 사용자 확인 필요 여부 결정
 */
export function needsConfirmation(
    validation: ValidationResult,
    securityLevel: SecurityLevel,
): boolean {
    if (securityLevel === 'auto') return false;
    if (securityLevel === 'confirm-all') return true;
    // confirm-dangerous: warn 이상만 확인
    return validation.level === 'warn' || validation.level === 'blocked';
}
