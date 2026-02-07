/**
 * API Client Interfaces
 *
 * API 클라이언트의 공통 인터페이스 정의
 * WebApiClient와 TauriApiClient 모두 이 인터페이스를 구현
 */

import type { ApiResponse, LoadModelOptions, ModelStatus, GenerateOptions } from './types';

/**
 * API 클라이언트 인터페이스
 */
export interface IApiClient {
  /**
   * HTTP 요청 실행
   * @param endpoint API 엔드포인트 (예: '/api/chat')
   * @param options 요청 옵션
   * @returns API 응답
   */
  request<T>(endpoint: string, options?: RequestOptions): Promise<ApiResponse<T>>;

  /**
   * GET 요청
   * @param endpoint API 엔드포인트
   * @param options 요청 옵션 (method 제외)
   * @returns API 응답
   */
  get<T>(endpoint: string, options?: Omit<RequestOptions, 'method'>): Promise<ApiResponse<T>>;

  /**
   * POST 요청
   * @param endpoint API 엔드포인트
   * @param data 요청 본문 데이터
   * @param options 요청 옵션 (method, body 제외)
   * @returns API 응답
   */
  post<T>(
    endpoint: string,
    data?: any,
    options?: Omit<RequestOptions, 'method' | 'body'>
  ): Promise<ApiResponse<T>>;

  /**
   * PUT 요청
   * @param endpoint API 엔드포인트
   * @param data 요청 본문 데이터
   * @param options 요청 옵션 (method, body 제외)
   * @returns API 응답
   */
  put<T>(
    endpoint: string,
    data?: any,
    options?: Omit<RequestOptions, 'method' | 'body'>
  ): Promise<ApiResponse<T>>;

  /**
   * DELETE 요청
   * @param endpoint API 엔드포인트
   * @param options 요청 옵션 (method 제외)
   * @returns API 응답
   */
  delete<T>(endpoint: string, options?: Omit<RequestOptions, 'method'>): Promise<ApiResponse<T>>;

  /**
   * 스트리밍 요청 (SSE, 청크 전송 등)
   * @param endpoint API 엔드포인트
   * @param options 스트리밍 옵션
   * @returns 읽기 가능한 스트림
   */
  stream(endpoint: string, options?: StreamRequestOptions): Promise<ReadableStream>;

  /**
   * 파일 업로드
   * @param endpoint API 엔드포인트
   * @param formData FormData 객체
   * @param options 요청 옵션
   * @returns API 응답
   */
  upload<T>(
    endpoint: string,
    formData: FormData,
    options?: RequestOptions
  ): Promise<ApiResponse<T>>;
}

/**
 * LLM 클라이언트 인터페이스 (Tauri Standalone 전용)
 */
export interface ILLMClient {
  /**
   * LLM 모델 로드
   * @param options 모델 로드 옵션
   * @returns 모델 상태
   */
  loadModel(options: LoadModelOptions): Promise<ModelStatus>;

  /**
   * LLM 모델 언로드
   */
  unloadModel(): Promise<void>;

  /**
   * 텍스트 생성 (동기)
   * @param prompt 프롬프트
   * @param options 생성 옵션
   * @returns 생성된 텍스트
   */
  generate(prompt: string, options?: GenerateOptions): Promise<string>;

  /**
   * 텍스트 생성 (스트리밍)
   * @param prompt 프롬프트
   * @param options 생성 옵션
   * @returns 생성된 텍스트 스트림
   */
  generateStream(
    prompt: string,
    options?: GenerateOptions
  ): Promise<ReadableStream<string>>;

  /**
   * 모델 상태 조회
   * @returns 현재 모델 상태
   */
  getModelStatus(): Promise<ModelStatus>;
}

/**
 * HTTP 요청 옵션
 */
export type RequestOptions = {
  /** HTTP 메서드 */
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

  /** 요청 헤더 */
  headers?: Record<string, string>;

  /** 요청 본문 */
  body?: any;

  /** 타임아웃 (밀리초) */
  timeout?: number;
};

/**
 * 스트리밍 요청 옵션
 */
export type StreamRequestOptions = RequestOptions & {
  /** 청크 수신 시 호출될 콜백 */
  onChunk?: (chunk: string) => void;

  /** 에러 발생 시 호출될 콜백 */
  onError?: (error: Error) => void;

  /** 스트림 완료 시 호출될 콜백 */
  onComplete?: () => void;
};
