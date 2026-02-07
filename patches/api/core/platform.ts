/**
 * Platform Detection Utilities
 *
 * 실행 환경 감지 유틸리티 함수들
 */

/**
 * Tauri 환경인지 확인
 *
 * @returns Tauri 데스크톱 앱에서 실행 중이면 true
 */
export function isTauri(): boolean {
  if (typeof window === 'undefined') return false;
  return typeof (window as any).__TAURI_INTERNALS__ !== 'undefined';
}

/**
 * 브라우저 환경인지 확인
 *
 * @returns 브라우저(클라이언트)에서 실행 중이면 true
 */
export function isBrowser(): boolean {
  return typeof window !== 'undefined';
}

/**
 * 서버 환경인지 확인
 *
 * @returns Next.js 서버 사이드에서 실행 중이면 true
 */
export function isServer(): boolean {
  return typeof window === 'undefined';
}

/**
 * 개발 환경인지 확인
 *
 * @returns 개발 모드면 true
 */
export function isDevelopment(): boolean {
  return process.env.NODE_ENV === 'development';
}

/**
 * 프로덕션 환경인지 확인
 *
 * @returns 프로덕션 모드면 true
 */
export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}
