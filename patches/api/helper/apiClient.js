import { getAuthCookie, setCookieAuth } from '@/app/_common/utils/cookieUtils';
import { devLog } from '@/app/_common/utils/logger';
import { API_BASE_URL } from '@/app/config.js';
import { isTauri } from '../core/platform';

/**
 * Remote WebView 감지 함수
 * - Remote WebView: http(s):// 프로토콜 (웹 URL)
 * - 로컬 번들: tauri:// 프로토콜
 */
const isRemoteWebView = () => {
    if (typeof window === 'undefined') return false;
    const protocol = window.location.protocol;
    return protocol === 'http:' || protocol === 'https:';
};

// Tauri 클라이언트 캐시 (lazy initialization)
let tauriClientPromise = null;

// Tauri Connected 모드 캐시 (한 번만 확인)
let isTauriConnectedMode = null;
const checkTauriConnectedMode = async () => {
    if (isTauriConnectedMode !== null) return isTauriConnectedMode;
    if (!isTauri()) { isTauriConnectedMode = false; return false; }
    try {
        const { invoke } = await import('@tauri-apps/api/core');
        const modeInfo = await invoke('get_app_mode');
        isTauriConnectedMode = modeInfo.mode === 'connected';
    } catch {
        isTauriConnectedMode = false;
    }
    return isTauriConnectedMode;
};

/**
 * Tauri 클라이언트 가져오기 (싱글톤)
 */
const getTauriClient = async () => {
    if (!tauriClientPromise) {
        tauriClientPromise = (async () => {
            const { TauriApiClient } = await import('../core/TauriApiClient');
            const client = new TauriApiClient();
            await client.initialize();
            return client;
        })();
    }
    return tauriClientPromise;
};

/**
 * Tauri 환경용 apiClient 래퍼
 * ApiResponse를 Response-like 객체로 변환하여 하위 호환성 유지
 */
const tauriApiClient = async (url, options = {}, skipAuth = false) => {
    const client = await getTauriClient();

    // RequestOptions 형태로 변환
    const requestOptions = {
        method: options.method || 'GET',
        headers: options.headers,
        body: options.body,
        signal: options.signal,
        skipAuth,
    };

    const result = await client.request(url, requestOptions);

    // Response-like 객체 반환 (하위 호환성)
    return {
        ok: result.success,
        status: result.success ? 200 : (result.error?.code?.startsWith('HTTP_')
            ? parseInt(result.error.code.replace('HTTP_', ''))
            : 400),
        statusText: result.success ? 'OK' : (result.error?.message || 'Error'),
        headers: new Headers(),
        json: async () => result.success ? result.data : {
            detail: result.error?.message,
            code: result.error?.code
        },
        text: async () => JSON.stringify(result.success ? result.data : result.error),
        clone: function() { return this; },
        body: null,
        bodyUsed: false,
    };
};

/**
 * 쿠키에서 인증 토큰을 가져옵니다.
 * @returns {string|null}
 */
const getToken = () => {
    return getAuthCookie('access_token');
};


// 토큰 갱신 진행 상태를 추적하는 전역 변수
let isRefreshing = false;
const REFRESH_COOLDOWN = 5 * 60 * 1000; // 5분 (밀리초)
const REFRESH_KEY = 'xgenLastRefresh';

/**
 * 마지막 갱신 시간을 가져오는 함수 (localStorage 사용)
 */
const getLastRefreshTime = () => {
    if (typeof window === 'undefined') return 0;
    const storedTime = localStorage.getItem(REFRESH_KEY);
    return storedTime ? parseInt(storedTime, 10) : 0;
};

/**
 * 마지막 갱신 시간을 저장하는 함수
 */
const setLastRefreshTime = (time) => {
    if (typeof window !== 'undefined') {
        localStorage.setItem(REFRESH_KEY, time.toString());
    }
};

/**
 * 토큰 갱신 함수 (중복 호출 방지 및 쿨다운 적용)
 * @returns {Promise<boolean>} 갱신 성공 여부
 */
const refreshTokenInternal = async () => {
    try {
        // 이미 토큰 갱신 중이면 스킵
        if (isRefreshing) {
            devLog.log('Token refresh already in progress, skipping...');
            return false;
        }

        // 마지막 갱신 후 쿨다운 시간이 지나지 않았으면 스킵
        const now = Date.now();
        const lastRefreshTime = getLastRefreshTime();

        if (now - lastRefreshTime < REFRESH_COOLDOWN) {
            devLog.log('Token refresh cooldown active, skipping...');
            return false;
        }

        const refToken = getAuthCookie('refresh_token');

        if (!refToken) {
            devLog.warn('No refresh token found for token refresh');
            return false;
        }

        isRefreshing = true;
        devLog.log('Starting token refresh...');

        const response = await fetch(`${API_BASE_URL}/api/auth/refresh`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ refresh_token: refToken }),
        });

        const result = await response.json();

        if (!response.ok) {
            devLog.error('Token refresh failed:', result.message || result.detail || response.status);
            isRefreshing = false;
            return false;
        }

        // 백엔드는 access_token만 갱신하여 반환 (refresh_token은 그대로 유지)
        // RefreshResponse: { success, message, access_token, token_type }
        if (result.success && result.access_token) {
            setCookieAuth('access_token', result.access_token);
            setLastRefreshTime(Date.now());
            devLog.log('Access token refreshed successfully');

            // 🔥 쿠키 업데이트가 브라우저에 반영될 시간 확보 (10ms 지연)
            await new Promise(resolve => setTimeout(resolve, 10));

            // 🔥 토큰 갱신 이벤트 발행 (쿠키 반영 후)
            if (typeof window !== 'undefined') {
                const event = new CustomEvent('tokenRefreshed', {
                    detail: { access_token: result.access_token }
                });
                window.dispatchEvent(event);
                devLog.log('Token refresh event dispatched');
            }

            isRefreshing = false;
            return true;
        }

        devLog.warn('Token refresh response missing access_token');
        isRefreshing = false;
        return false;
    } catch (error) {
        devLog.error('Failed to refresh token:', error);
        isRefreshing = false;
        return false;
    }
};

// 토큰 검증 쿨타임 관리 상수
const VALIDATION_COOLDOWN = 30 * 60 * 1000; // 30분
const VALIDATION_KEY = 'xgenLastValidate';

/**
 * 마지막 검증 시간을 가져오는 함수 (localStorage 사용)
 */
const getLastValidationTime = () => {
    if (typeof window === 'undefined') return 0;
    const storedTime = localStorage.getItem(VALIDATION_KEY);
    return storedTime ? parseInt(storedTime, 10) : 0;
};

/**
 * 마지막 검증 시간을 저장하는 함수
 */
const setLastValidationTime = (time) => {
    if (typeof window !== 'undefined') {
        localStorage.setItem(VALIDATION_KEY, time.toString());
    }
};

/**
 * 토큰 유효성 검증 및 자동 갱신 함수 (30분 쿨타임)
 * apiClient 실행 전에 호출되어 토큰 상태를 점검합니다.
 */
const validateTokenInternal = async () => {
    const now = Date.now();
    const lastValidationTime = getLastValidationTime();
    
    // 쿨타임 체크
    if (now - lastValidationTime < VALIDATION_COOLDOWN) {
        return;
    }

    const authToken = getAuthCookie('access_token');
    const refreshToken = getAuthCookie('refresh_token');

    // 토큰이 없으면 검증할 필요 없음
    if (!authToken) {
        return;
    }

    try {
        devLog.log('Performing periodic token validation...');
        
        let url = `${API_BASE_URL}/api/auth/validate-token?token=${encodeURIComponent(authToken)}`;
        if (refreshToken) {
            url += `&refresh_token=${encodeURIComponent(refreshToken)}`;
        }

        const response = await fetch(url, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
            },
        });

        // 응답 처리
        if (response.ok) {
            const result = await response.json();
            
            // 백엔드에서 갱신된 토큰을 내려준 경우
            if (result.new_access_token) {
                setCookieAuth('access_token', result.new_access_token);
                devLog.log('Token automatically refreshed during periodic validation');
                
                // 토큰 갱신 이벤트 발행
                if (typeof window !== 'undefined') {
                    const event = new CustomEvent('tokenRefreshed', {
                        detail: { access_token: result.new_access_token }
                    });
                    window.dispatchEvent(event);
                }
                
                // 쿠키 반영 대기
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            
            // 검증 성공 시 쿨타임 갱신
            setLastValidationTime(now);
        } else {
            devLog.warn('Periodic token validation failed with status:', response.status);
            // 실패 시에도 쿨타임을 적용하여 반복적인 실패 요청 방지
            setLastValidationTime(now);
        }
    } catch (error) {
        devLog.error('Error during periodic token validation:', error);
        // 에러 시에도 쿨타임 적용
        setLastValidationTime(now);
    }
};

/**
 * 전역 fetch 래퍼 함수. 모든 API 요청은 이 함수를 통해 이루어집니다.
 * @param {string} url - 요청을 보낼 URL
 * @param {object} options - fetch에 전달할 옵션 객체
 * @param {boolean} skipAuth - true일 경우 Authorization 헤더를 추가하지 않음 (Embed iframe용)
 * @returns {Promise<Response>} fetch의 응답(Response) 객체를 담은 프로미스
 */
export const apiClient = async (url, options = {}, skipAuth = false) => {
    // 🔥 Tauri 환경 확인
    if (isTauri()) {
        // Remote WebView 감지: http(s):// 프로토콜 사용 시
        // Tauri 설정(tauri.conf.json 또는 .env)에서 지정한 URL 자동 감지
        if (isRemoteWebView()) {
            // Remote WebView: 웹과 동일하게 fetch + Next.js 프록시 사용
            // 아래 웹 경로 사용
        } else {
            // 로컬 Tauri: Standalone/Connected 모드 확인
            const isConnected = await checkTauriConnectedMode();
            if (!isConnected) {
                // Standalone 모드: TauriApiClient 사용 (IPC)
                return tauriApiClient(url, options, skipAuth);
            }
            // Connected 모드: 아래 웹 경로 사용 (fetch + auth headers)
        }
    }

    // 🔥 토큰 검증 및 갱신 (30분 쿨타임)
    // 인증 관련 API 호출이 아니고, 인증을 건너뛰지 않는 경우에만 수행
    const isAuthApi = url.includes('/api/auth/');
    if (!skipAuth && !isAuthApi) {
        await validateTokenInternal();
    }

    // 항상 최신 토큰을 쿠키에서 직접 가져옴 (토큰 갱신 후에도 최신 값 사용)
    const token = getToken();
    // const userId = getUserId();
    // const userName = getUserName();
    const isFormDataRequest =
        typeof FormData !== 'undefined' && options?.body instanceof FormData;

    const defaultHeaders = {};

    if (!isFormDataRequest) {
        defaultHeaders['Content-Type'] = 'application/json';
    }

    // 🔥 skipAuth가 false일 때만 Authorization 헤더 추가 (기본 동작)
    if (!skipAuth && token) {
        defaultHeaders['Authorization'] = `Bearer ${token}`;
    }

    // // user_id가 있으면 별도의 헤더로 추가
    // if (userId) {
    //     defaultHeaders['X-User-ID'] = userId;
    // }

    // if (userName) {
    //     // ISO-8859-1 인코딩 제약을 우회하기 위해 Base64 인코딩
    //     try {
    //         defaultHeaders['X-User-Name'] = btoa(encodeURIComponent(userName));
    //     } catch (error) {
    //         devLog.warn('Failed to encode username for header:', error);
    //     }
    // }

    const mergedOptions = {
        ...options,
        headers: {
            ...defaultHeaders,
            ...options.headers,
        },
    };

    const response = await fetch(`${url}`, mergedOptions);

    if (response.status === 401) {
        devLog.error('Unauthorized request. Redirecting to login...');
    }

    // 🔥 토큰 갱신 및 노드 갱신 엔드포인트, 업로드 진행 상황 폴링은 자동 토큰 갱신 제외
    const skipAutoRefresh = url.includes('/api/auth/refresh') ||
                           url.includes('/api/node/refresh') ||
                           url.includes('/api/node/export') ||
                           url.includes('/api/retrieval/upload/progress');

    // 🔥 성공적인 응답인 경우 토큰 갱신 시도 (동기적으로 대기)
    if (!skipAuth && response.ok && !skipAutoRefresh) {
        try {
            // 토큰 갱신이 완료될 때까지 대기 (쿠키 업데이트 완료 보장)
            await refreshTokenInternal();
        } catch (err) {
            devLog.warn('Background token refresh failed:', err);
        }
    }

    return response;
};


/**
 * 전역 fetch 래퍼 함수. 모든 API 요청은 이 함수를 통해 이루어집니다.
 * @param {string} url - 요청을 보낼 URL
 * @param {object} options - fetch에 전달할 옵션 객체
 * @returns {Promise<Response>} fetch의 응답(Response) 객체를 담은 프로미스
 */
export const apiClientV2 = async (url, options = {}, skipAuth = false) => {
    // 🔥 Tauri 환경 확인
    if (isTauri()) {
        // Remote WebView 감지: http(s):// 프로토콜 사용 시
        // Tauri 설정(tauri.conf.json 또는 .env)에서 지정한 URL 자동 감지
        if (isRemoteWebView()) {
            // Remote WebView: 웹과 동일하게 fetch + Next.js 프록시 사용
            // 아래 웹 경로 사용
        } else {
            // 로컬 Tauri: Standalone/Connected 모드 확인
            const isConnected = await checkTauriConnectedMode();
            if (!isConnected) {
                // Standalone 모드: TauriApiClient 사용 (IPC)
                return tauriApiClient(url, options, skipAuth);
            }
            // Connected 모드: 아래 웹 경로 사용 (fetch + auth headers)
        }
    }

    // 🔥 토큰 검증 및 갱신 (30분 쿨타임)
    // 인증 관련 API 호출이 아니고, 인증을 건너뛰지 않는 경우에만 수행
    const isAuthApi = url.includes('/api/auth/');
    if (!skipAuth && !isAuthApi) {
        await validateTokenInternal();
    }

    // 항상 최신 토큰을 쿠키에서 직접 가져옴 (토큰 갱신 후에도 최신 값 사용)
    const token = getToken();
    // const userId = getUserId();
    // const userName = getUserName();
    const isFormDataRequest =
        typeof FormData !== 'undefined' && options?.body instanceof FormData;

    const defaultHeaders = {};

    if (!isFormDataRequest) {
        defaultHeaders['Content-Type'] = 'application/json';
    }

    // 🔥 skipAuth가 false일 때만 Authorization 헤더 추가 (기본 동작)
    if (!skipAuth && token) {
        defaultHeaders['Authorization'] = `Bearer ${token}`;
    }

    // // user_id가 있으면 별도의 헤더로 추가
    // if (userId) {
    //     defaultHeaders['X-User-ID'] = userId;
    // }

    // if (userName) {
    //     // ISO-8859-1 인코딩 제약을 우회하기 위해 Base64 인코딩
    //     try {
    //         defaultHeaders['X-User-Name'] = btoa(encodeURIComponent(userName));
    //     } catch (error) {
    //         devLog.warn('Failed to encode username for header:', error);
    //     }
    // }

    const mergedOptions = {
        ...options,
        headers: {
            ...defaultHeaders,
            ...options.headers,
        },
    };

    const response = await fetch(`${url}`, mergedOptions);

    if (response.status === 401) {
        devLog.error('Unauthorized request. Redirecting to login...');
    }

    // 🔥 토큰 갱신 및 노드 갱신 엔드포인트, 업로드 진행 상황 폴링은 자동 토큰 갱신 제외
    const skipAutoRefresh = url.includes('/api/auth/refresh') ||
                           url.includes('/api/node/refresh') ||
                           url.includes('/api/node/export') ||
                           url.includes('/upload/progress');

    // 🔥 성공적인 응답인 경우 토큰 갱신 시도 (동기적으로 대기)
    if (!skipAuth && response.ok && !skipAutoRefresh) {
        try {
            // 토큰 갱신이 완료될 때까지 대기 (쿠키 업데이트 완료 보장)
            await refreshTokenInternal();
        } catch (err) {
            devLog.warn('Background token refresh failed:', err);
        }
    }

    return response;
};

// ============================================================================
// 새 API 추상화 레이어 Re-export (점진적 마이그레이션용)
// ============================================================================

// 플랫폼 감지
export { isTauri, isBrowser, isServer } from '../core/platform';

// 새 클라이언트 팩토리 (신규 코드에서 사용 권장)
export { createApiClient, createLLMClient } from '../core/createApiClient';
