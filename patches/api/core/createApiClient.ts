/**
 * API Client Factory
 *
 * 환경에 따라 적절한 API 클라이언트 인스턴스 생성
 */

import type { IApiClient, ILLMClient } from './ApiClient.interface';
import { isTauri, isServer } from './platform';

// 싱글톤 인스턴스
let apiClientInstance: IApiClient | null = null;
let llmClientInstance: ILLMClient | null = null;

/**
 * API 클라이언트 생성 (싱글톤)
 *
 * 환경에 따라 WebApiClient 또는 TauriApiClient 반환
 * - Tauri Standalone: TauriApiClient (IPC 기반)
 * - Tauri Connected: WebApiClient (HTTP, 웹과 동일 동작)
 * - 웹/서버: WebApiClient
 */
export async function createApiClient(): Promise<IApiClient> {
  if (apiClientInstance) {
    return apiClientInstance;
  }

  // 서버 환경에서는 WebApiClient 사용
  if (isServer()) {
    const { WebApiClient } = await import('./WebApiClient');
    apiClientInstance = new WebApiClient();
    return apiClientInstance;
  }

  // Tauri 환경 확인
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const modeInfo = await invoke<{ mode: string }>('get_app_mode');

      if (modeInfo.mode === 'connected') {
        // Connected 모드: WebApiClient 사용 (웹과 동일 HTTP 통신)
        // Next.js 프록시를 통해 백엔드와 통신하므로 CORS 문제 없음
        const { WebApiClient } = await import('./WebApiClient');
        apiClientInstance = new WebApiClient();
        return apiClientInstance;
      }
    } catch {
      // get_app_mode 실패 시 TauriApiClient로 폴백
    }

    // Standalone 모드: TauriApiClient (IPC 기반)
    const { TauriApiClient } = await import('./TauriApiClient');
    const client = new TauriApiClient();
    await client.initialize();
    apiClientInstance = client;
    return apiClientInstance;
  }

  // 웹 환경
  const { WebApiClient } = await import('./WebApiClient');
  apiClientInstance = new WebApiClient();
  return apiClientInstance;
}

/**
 * LLM 클라이언트 생성 (Tauri Standalone 전용)
 *
 * 웹 환경에서는 null 반환
 */
export async function createLLMClient(): Promise<ILLMClient | null> {
  if (llmClientInstance) {
    return llmClientInstance;
  }

  // Tauri 환경에서만 LLM 클라이언트 제공
  if (!isServer() && isTauri()) {
    const { TauriApiClient } = await import('./TauriApiClient');
    const client = new TauriApiClient();
    await client.initialize();
    llmClientInstance = client;
    return llmClientInstance;
  }

  return null;
}

/**
 * 클라이언트 인스턴스 초기화
 *
 * 테스트나 앱 재시작 시 사용
 */
export function resetClients(): void {
  apiClientInstance = null;
  llmClientInstance = null;
}

/**
 * API 클라이언트 동기 접근 (초기화 후 사용)
 *
 * createApiClient()로 먼저 초기화 필요
 */
export function getApiClient(): IApiClient | null {
  return apiClientInstance;
}

/**
 * LLM 클라이언트 동기 접근 (초기화 후 사용)
 *
 * createLLMClient()로 먼저 초기화 필요
 */
export function getLLMClient(): ILLMClient | null {
  return llmClientInstance;
}
