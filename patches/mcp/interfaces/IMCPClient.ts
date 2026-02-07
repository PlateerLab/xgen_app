/**
 * MCP Client Interface
 *
 * MCP 브라우저 클라이언트의 공통 인터페이스
 * TauriMCPClient와 ApiRouteMCPClient 모두 이 인터페이스를 구현
 */

export interface IMCPClient {
  /**
   * MCP 브라우저 서버 시작
   * @param options 시작 옵션 (headless, viewport 등)
   * @returns 성공 여부 및 에러 메시지
   */
  start(options?: MCPStartOptions): Promise<{success: boolean; error?: string}>;

  /**
   * MCP 브라우저 서버 중지
   * @returns 성공 여부 및 에러 메시지
   */
  stop(): Promise<{success: boolean; error?: string}>;

  /**
   * MCP 도구 호출 (navigate, click, fill 등)
   * @param toolName MCP 도구 이름
   * @param args 도구 인자
   * @returns 도구 실행 결과
   */
  callTool(toolName: string, args: Record<string, any>): Promise<MCPToolResult>;

  /**
   * 현재 브라우저 상태 조회
   * @returns 브라우저 상태
   */
  getStatus(): Promise<BrowserState>;

  /**
   * 브라우저 상태 변경 구독
   * @param callback 상태 변경 시 호출될 콜백
   * @returns 구독 취소 함수
   */
  onStateChange(callback: (state: BrowserState) => void): () => void;

  /**
   * 브라우저 연결 상태 확인
   * @returns 연결 여부
   */
  isConnected(): Promise<boolean>;
}

/**
 * 브라우저 상태
 */
export type BrowserState = {
  /** 브라우저 실행 여부 */
  isRunning: boolean;

  /** 브라우저 연결 여부 */
  isConnected: boolean;

  /** 브라우저 상태 */
  status: 'idle' | 'starting' | 'ready' | 'executing' | 'completed' | 'waiting_confirmation' | 'error';

  /** 현재 URL */
  currentUrl?: string;

  /** 시나리오 ID */
  scenarioId?: string;

  /** 실행 ID */
  executionId?: string;

  /** 시작 시간 */
  startedAt?: Date;

  /** 에러 메시지 */
  errorMessage?: string;
};

/**
 * MCP 브라우저 시작 옵션
 */
export type MCPStartOptions = {
  /** Headless 모드 여부 (기본: false) */
  headless?: boolean;

  /** 뷰포트 크기 */
  viewport?: {
    width: number;
    height: number;
  };

  /** CDP 연결 모드 (기존 브라우저에 연결) */
  connectMode?: boolean;

  /** CDP 엔드포인트 URL (connectMode가 true일 때) */
  cdpUrl?: string;
};

/**
 * MCP 도구 실행 결과
 */
export type MCPToolResult = {
  /** 성공 여부 */
  success: boolean;

  /** 결과 내용 (MCP 표준 형식) */
  content?: any;

  /** 결과 데이터 (간소화된 형식) */
  data?: any;

  /** 에러 메시지 */
  error?: string;
};

/**
 * MCP 도구 이름
 */
export type MCPToolName =
  | 'browser_navigate'
  | 'browser_click'
  | 'browser_fill'
  | 'browser_type'
  | 'browser_select_option'
  | 'browser_press_key'
  | 'browser_hover'
  | 'browser_scroll'
  | 'browser_wait'
  | 'browser_take_screenshot'
  | 'browser_evaluate'
  | 'browser_run_code'
  | 'browser_snapshot'
  | 'browser_close'
  | 'browser_tabs'
  | 'browser_pdf_save'
  | 'browser_resize';

/**
 * 주요 MCP 도구 목록
 */
export const MCPTools = {
  NAVIGATE: 'browser_navigate',
  CLICK: 'browser_click',
  FILL: 'browser_fill',
  TYPE: 'browser_type',
  SELECT_OPTION: 'browser_select_option',
  PRESS_KEY: 'browser_press_key',
  HOVER: 'browser_hover',
  SCROLL: 'browser_scroll',
  WAIT: 'browser_wait',
  TAKE_SCREENSHOT: 'browser_take_screenshot',
  EVALUATE: 'browser_evaluate',
  RUN_CODE: 'browser_run_code',
  SNAPSHOT: 'browser_snapshot',
  CLOSE: 'browser_close',
  TABS: 'browser_tabs',
  PDF_SAVE: 'browser_pdf_save',
  RESIZE: 'browser_resize',
} as const;
