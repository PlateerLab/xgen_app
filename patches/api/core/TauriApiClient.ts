/**
 * Tauri API Client
 *
 * Tauri 환경용 API 클라이언트 - IPC 기반
 */

import type { IApiClient, ILLMClient } from './ApiClient.interface';
import type {
  ApiResponse,
  RequestOptions,
  StreamRequestOptions,
  StreamCleanup,
  LoadModelOptions,
  ModelStatus,
  GenerateOptions,
  GenerateStats,
  AppModeInfo,
} from './types';
import { devLog } from '@/app/_common/utils/logger';
import { getAuthCookie } from '@/app/_common/utils/cookieUtils';

/**
 * Tauri 환경용 API 클라이언트
 *
 * - Connected 모드: Gateway를 통해 서버와 통신 (HTTP)
 * - Standalone 모드: 로컬 Rust 백엔드와 IPC 통신
 */
export class TauriApiClient implements IApiClient, ILLMClient {
  private mode: 'standalone' | 'connected' = 'standalone';
  private serverUrl: string | null = null;
  private initialized = false;

  /**
   * Connected 모드 요청용 인증 헤더 빌드
   */
  private buildAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    try {
      const token = getAuthCookie('access_token');
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    } catch (error) {
      devLog.warn('Failed to get auth token:', error);
    }
    return headers;
  }

  /**
   * 개발 모드 여부 확인 (Next.js 프록시 사용 가능)
   * 개발 모드: WebView가 localhost에서 로드됨 → Next.js 프록시 사용
   * 프로덕션: 정적 파일에서 로드됨 → 직접 요청
   */
  private isDevMode(): boolean {
    if (typeof window === 'undefined') return false;
    return window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  }

  /**
   * Connected 모드에서 실제 요청 URL 결정
   * 개발 모드: 상대 경로 (Next.js 프록시 경유) → CORS 문제 없음
   * 프로덕션: serverUrl 직접 사용
   */
  private resolveConnectedUrl(endpoint: string): string {
    if (endpoint.startsWith('http')) return endpoint;
    if (this.isDevMode()) return endpoint; // Next.js 프록시 사용
    return `${this.serverUrl}${endpoint}`;
  }

  constructor() {
    // 생성자에서는 동기 작업만
  }

  /**
   * 클라이언트 초기화 (앱 모드 확인)
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const modeInfo = await invoke<AppModeInfo>('get_app_mode');
      this.mode = modeInfo.mode;
      this.serverUrl = modeInfo.serverUrl;
      this.initialized = true;
      devLog.log(`TauriApiClient initialized: mode=${this.mode}`);
    } catch (error) {
      devLog.warn('Failed to get app mode, defaulting to standalone:', error);
      this.mode = 'standalone';
      this.initialized = true;
    }
  }

  /**
   * 초기화 보장
   */
  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initialize();
    }
  }

  // ============================================================================
  // IApiClient Implementation
  // ============================================================================

  async request<T = unknown>(
    endpoint: string,
    options?: RequestOptions
  ): Promise<ApiResponse<T>> {
    await this.ensureInitialized();

    if (this.mode === 'connected' && this.serverUrl) {
      // Connected 모드: HTTP 요청 (WebApiClient와 유사하게 처리)
      return this.handleConnectedRequest<T>(endpoint, options);
    }

    // Standalone 모드: 로컬 IPC
    return this.handleStandaloneRequest<T>(endpoint, options);
  }

  /**
   * Connected 모드 요청 처리
   */
  private async handleConnectedRequest<T>(
    endpoint: string,
    options?: RequestOptions
  ): Promise<ApiResponse<T>> {
    const url = this.resolveConnectedUrl(endpoint);

    try {
      const response = await fetch(url, {
        method: options?.method || 'GET',
        headers: {
          'Content-Type': 'application/json',
          ...this.buildAuthHeaders(),
          ...options?.headers,
        },
        body: options?.body ? JSON.stringify(options.body) : undefined,
        signal: options?.signal,
      });

      const data = await response.json();

      if (!response.ok) {
        return {
          success: false,
          error: {
            code: `HTTP_${response.status}`,
            message: data.detail || data.message || response.statusText,
          },
        };
      }

      return { success: true, data };
    } catch (error) {
      return {
        success: false,
        error: {
          code: 'NETWORK_ERROR',
          message: error instanceof Error ? error.message : 'Network error',
        },
      };
    }
  }

  /**
   * Standalone 모드 요청 처리
   */
  private async handleStandaloneRequest<T>(
    endpoint: string,
    options?: RequestOptions
  ): Promise<ApiResponse<T>> {
    // Standalone 모드에서 지원되는 로컬 엔드포인트 매핑
    const localCommands: Record<string, string> = {
      '/api/llm/status': 'get_model_status',
      '/api/gpu/info': 'get_hardware_info',
      '/api/models/list': 'list_models',
      '/api/mcp/servers': 'list_mcp_servers',
    };

    const command = localCommands[endpoint];
    if (command) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const result = await invoke<T>(command, options?.body as Record<string, unknown> | undefined);
        return { success: true, data: result };
      } catch (error) {
        return {
          success: false,
          error: {
            code: 'INVOKE_ERROR',
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }

    return {
      success: false,
      error: {
        code: 'NOT_AVAILABLE',
        message: `Endpoint ${endpoint} not available in standalone mode`,
      },
    };
  }

  async get<T = unknown>(
    endpoint: string,
    options?: Omit<RequestOptions, 'method' | 'body'>
  ): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: 'GET' });
  }

  async post<T = unknown>(
    endpoint: string,
    body?: unknown,
    options?: Omit<RequestOptions, 'method' | 'body'>
  ): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: 'POST', body });
  }

  async put<T = unknown>(
    endpoint: string,
    body?: unknown,
    options?: Omit<RequestOptions, 'method' | 'body'>
  ): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: 'PUT', body });
  }

  async delete<T = unknown>(
    endpoint: string,
    options?: Omit<RequestOptions, 'method'>
  ): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: 'DELETE' });
  }

  async stream(
    endpoint: string,
    options: StreamRequestOptions
  ): Promise<StreamCleanup> {
    await this.ensureInitialized();

    if (this.mode === 'connected' && this.serverUrl) {
      return this.handleConnectedStream(endpoint, options);
    }

    return this.handleStandaloneStream(endpoint, options);
  }

  /**
   * Connected 모드 스트리밍 (SSE)
   */
  private async handleConnectedStream(
    endpoint: string,
    options: StreamRequestOptions
  ): Promise<StreamCleanup> {
    const url = this.resolveConnectedUrl(endpoint);

    const abortController = new AbortController();

    try {
      const response = await fetch(url, {
        method: options.method || 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.buildAuthHeaders(),
          ...options.headers,
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: abortController.signal,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        options.callbacks.onError?.(
          new Error(errorData.detail || `HTTP ${response.status}`)
        );
        return () => {};
      }

      const reader = response.body?.getReader();
      if (!reader) {
        options.callbacks.onError?.(new Error('No response body'));
        return () => {};
      }

      // SSE 처리
      this.processSSE(reader, options.callbacks);

      return () => {
        abortController.abort();
        reader.cancel().catch(() => {});
      };
    } catch (error) {
      if ((error as Error).name !== 'AbortError') {
        options.callbacks.onError?.(error as Error);
      }
      return () => {};
    }
  }

  private async processSSE(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    callbacks: StreamRequestOptions['callbacks']
  ): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          callbacks.onDone?.();
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() || '';

        for (const block of blocks) {
          const dataMatch = block.match(/data: (.+)/);
          if (dataMatch) {
            try {
              const parsed = JSON.parse(dataMatch[1]);
              if (parsed.type === 'data') {
                callbacks.onData?.(parsed.content);
              } else if (parsed.type === 'end') {
                callbacks.onDone?.(parsed);
              }
            } catch {
              callbacks.onToken?.(dataMatch[1]);
            }
          }
        }
      }
    } catch (error) {
      if ((error as Error).name !== 'AbortError') {
        callbacks.onError?.(error as Error);
      }
    }
  }

  /**
   * Standalone 모드 스트리밍 (Tauri Events)
   */
  private async handleStandaloneStream(
    endpoint: string,
    options: StreamRequestOptions
  ): Promise<StreamCleanup> {
    const { invoke } = await import('@tauri-apps/api/core');
    const { listen } = await import('@tauri-apps/api/event');

    type UnlistenFn = () => void;
    const unlisteners: UnlistenFn[] = [];

    // 이벤트 리스너 설정
    if (options.callbacks.onToken) {
      unlisteners.push(
        await listen<string>('llm:token', (event) => {
          options.callbacks.onToken?.(event.payload);
        })
      );
    }

    if (options.callbacks.onDone) {
      unlisteners.push(
        await listen<GenerateStats>('llm:done', (event) => {
          options.callbacks.onDone?.(event.payload);
        })
      );
    }

    if (options.callbacks.onError) {
      unlisteners.push(
        await listen<string>('llm:error', (event) => {
          options.callbacks.onError?.(new Error(event.payload));
        })
      );
    }

    // generate 명령 호출
    try {
      await invoke('generate', options.body as Record<string, unknown> | undefined);
    } catch (error) {
      options.callbacks.onError?.(error as Error);
    }

    return () => {
      unlisteners.forEach((unlisten) => unlisten());
      invoke('stop_generation').catch(() => {});
    };
  }

  async upload<T = unknown>(
    endpoint: string,
    formData: FormData,
    options?: Omit<RequestOptions, 'body'>
  ): Promise<ApiResponse<T>> {
    await this.ensureInitialized();

    if (this.mode === 'connected' && this.serverUrl) {
      // Connected 모드: HTTP 업로드
      const url = this.resolveConnectedUrl(endpoint);

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            ...this.buildAuthHeaders(),
          },
          body: formData,
          signal: options?.signal,
        });

        const data = await response.json();
        return response.ok
          ? { success: true, data }
          : { success: false, error: { code: 'UPLOAD_ERROR', message: data.detail } };
      } catch (error) {
        return {
          success: false,
          error: {
            code: 'UPLOAD_ERROR',
            message: error instanceof Error ? error.message : 'Upload failed',
          },
        };
      }
    }

    // Standalone 모드: 파일 업로드 미지원
    return {
      success: false,
      error: {
        code: 'NOT_SUPPORTED',
        message: 'File upload not supported in standalone mode',
      },
    };
  }

  // ============================================================================
  // ILLMClient Implementation (Standalone 모드 전용)
  // ============================================================================

  async loadModel(options: LoadModelOptions): Promise<ModelStatus> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<ModelStatus>('load_model', {
      modelPath: options.modelPath,
      modelId: options.modelId,
      tokenizerId: options.tokenizerId,
      contextLength: options.contextLength,
      pagedAttention: options.pagedAttention,
      chatTemplate: options.chatTemplate,
    });
  }

  async getModelStatus(): Promise<ModelStatus> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<ModelStatus>('get_model_status');
  }

  async unloadModel(): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<void>('unload_model');
  }

  async generate(
    prompt: string,
    options: GenerateOptions
  ): Promise<StreamCleanup> {
    const { invoke } = await import('@tauri-apps/api/core');
    const { listen } = await import('@tauri-apps/api/event');

    type UnlistenFn = () => void;
    const unlisteners: UnlistenFn[] = [];

    if (options.onToken) {
      unlisteners.push(
        await listen<string>('llm:token', (event) => {
          options.onToken?.(event.payload);
        })
      );
    }

    if (options.onDone) {
      unlisteners.push(
        await listen<GenerateStats>('llm:done', (event) => {
          options.onDone?.(event.payload);
        })
      );
    }

    if (options.onError) {
      unlisteners.push(
        await listen<string>('llm:error', (event) => {
          options.onError?.(event.payload);
        })
      );
    }

    await invoke('generate', {
      prompt,
      systemPrompt: options.systemPrompt,
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      topP: options.topP,
      stopSequences: options.stopSequences,
    });

    return () => {
      unlisteners.forEach((unlisten) => unlisten());
    };
  }

  async generateSync(
    prompt: string,
    options: Omit<GenerateOptions, 'onToken' | 'onDone' | 'onError'>
  ): Promise<string> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<string>('generate_sync', {
      prompt,
      systemPrompt: options.systemPrompt,
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      topP: options.topP,
    });
  }

  async stopGeneration(): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<void>('stop_generation');
  }

  async embedText(texts: string[]): Promise<number[][]> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<number[][]>('embed_text', { texts });
  }
}
