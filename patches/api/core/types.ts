/**
 * API Core Type Definitions
 *
 * API 클라이언트와 LLM 클라이언트에서 사용되는 공통 타입 정의
 */

/**
 * API 응답 타입
 */
export type ApiResponse<T> = {
  /** 성공 여부 */
  success: boolean;

  /** 응답 데이터 */
  data?: T;

  /** 에러 정보 */
  error?: {
    code: string;
    message: string;
  };

  /** HTTP 상태 코드 */
  status?: number;
};

/**
 * LLM 모델 로드 옵션
 */
export type LoadModelOptions = {
  /** 모델 파일 경로 (GGUF) */
  modelPath: string;

  /** 컨텍스트 크기 (토큰) */
  contextSize?: number;

  /** GPU 레이어 수 (0이면 CPU만 사용) */
  gpuLayers?: number;
};

/**
 * LLM 모델 상태
 */
export type ModelStatus = {
  /** 모델 로드 여부 */
  loaded: boolean;

  /** 로드된 모델 경로 */
  modelPath?: string;

  /** 컨텍스트 크기 */
  contextSize?: number;

  /** 에러 메시지 */
  error?: string;
};

/**
 * LLM 텍스트 생성 옵션
 */
export type GenerateOptions = {
  /** 생성 온도 (0.0 ~ 2.0, 기본: 0.7) */
  temperature?: number;

  /** 최대 생성 토큰 수 */
  maxTokens?: number;

  /** Top-p 샘플링 (0.0 ~ 1.0) */
  topP?: number;

  /** 중지 시퀀스 배열 */
  stopSequences?: string[];
};

/**
 * 앱 모드 정보
 */
export type AppModeInfo = {
  /** 앱 모드 */
  mode: 'standalone' | 'service' | 'connected';

  /** 사용 가능한 기능들 */
  features: {
    /** 로컬 LLM 지원 */
    llm: boolean;

    /** MCP Browser 지원 */
    mcp: boolean;

    /** Bore 터널 지원 */
    tunnel: boolean;
  };

  /** 백엔드 URL (Connected 모드) */
  backends?: {
    /** xgen-workflow 서버 */
    workflow?: string;

    /** xgen-embedding 서버 */
    embedding?: string;

    /** xgen-gateway 서버 */
    gateway?: string;
  };
};

/**
 * 파일 메타데이터
 */
export type FileMetadata = {
  /** 파일명 */
  name: string;

  /** 파일 크기 (바이트) */
  size: number;

  /** MIME 타입 */
  mimeType: string;

  /** 마지막 수정 시간 */
  lastModified: Date;
};

/**
 * 업로드 진행 상태
 */
export type UploadProgress = {
  /** 업로드된 바이트 */
  loaded: number;

  /** 전체 바이트 */
  total: number;

  /** 진행률 (0 ~ 100) */
  percentage: number;

  /** 업로드 속도 (바이트/초) */
  speed?: number;
};

/**
 * 다운로드 진행 상태
 */
export type DownloadProgress = {
  /** 다운로드된 바이트 */
  loaded: number;

  /** 전체 바이트 */
  total: number;

  /** 진행률 (0 ~ 100) */
  percentage: number;

  /** 다운로드 속도 (바이트/초) */
  speed?: number;
};
