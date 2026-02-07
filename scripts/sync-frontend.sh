#!/bin/bash

# xgen-frontend 소스를 동기화하는 스크립트
# 빌드 전에 실행하여 최신 프론트엔드 소스를 가져옴

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
FRONTEND_DIR="$PROJECT_ROOT/frontend"
FRONTEND_REPO="${FRONTEND_REPO_URL:-https://gitlab.x2bee.com/xgen2.0/xgen-frontend.git}"

# Load .env file if exists (src-tauri/.env)
ENV_FILE="$PROJECT_ROOT/src-tauri/.env"
if [ -f "$ENV_FILE" ]; then
    set -a
    source "$ENV_FILE"
    set +a
fi

BRANCH="${FRONTEND_BRANCH:-main}"

echo "================================================"
echo "xgen-frontend 소스 동기화"
echo "================================================"
echo "Project Root: $PROJECT_ROOT"
echo "Frontend Dir: $FRONTEND_DIR"
echo "Branch: $BRANCH"
echo ""

# frontend 디렉토리가 존재하는지 확인
if [ -d "$FRONTEND_DIR" ]; then
    echo "[INFO] 기존 frontend 디렉토리 발견. 최신 소스로 업데이트..."
    cd "$FRONTEND_DIR"

    # git 저장소인지 확인
    if [ -d ".git" ]; then
        echo "[INFO] Git pull 실행..."
        git fetch origin
        git checkout "$BRANCH"
        git pull origin "$BRANCH"
    else
        echo "[WARN] .git 디렉토리 없음. 디렉토리 삭제 후 다시 클론..."
        cd "$PROJECT_ROOT"
        rm -rf "$FRONTEND_DIR"
        git clone --depth 1 --branch "$BRANCH" "$FRONTEND_REPO" "$FRONTEND_DIR"
    fi
else
    echo "[INFO] frontend 디렉토리 없음. 새로 클론..."
    git clone --depth 1 --branch "$BRANCH" "$FRONTEND_REPO" "$FRONTEND_DIR"
fi

cd "$FRONTEND_DIR"
COMMIT_HASH=$(git rev-parse --short HEAD)
COMMIT_DATE=$(git log -1 --format=%ci)

echo ""
echo "================================================"
echo "동기화 완료!"
echo "================================================"
echo "Commit: $COMMIT_HASH"
echo "Date: $COMMIT_DATE"
echo ""

# ================================================
# Post-sync 패치: Tauri 데스크톱 앱 전용 수정
# xgen-frontend 원본에서 불필요한 페이지 제거 및 리다이렉트 수정
# ================================================
echo "================================================"
echo "Post-sync 패치 적용"
echo "================================================"

# 1. mode-select 페이지 제거 (Tauri 앱에서는 환경변수/설정으로 자동 시작)
if [ -d "$FRONTEND_DIR/src/app/mode-select" ]; then
    echo "[PATCH] mode-select 페이지 제거"
    rm -rf "$FRONTEND_DIR/src/app/mode-select"
fi

# 2. 루트 페이지(page.tsx)에서 mode-select 리다이렉트를 /main으로 변경
ROOT_PAGE="$FRONTEND_DIR/src/app/page.tsx"
if [ -f "$ROOT_PAGE" ]; then
    if grep -q "mode-select" "$ROOT_PAGE"; then
        echo "[PATCH] page.tsx: mode-select 리다이렉트를 /main으로 변경"
        sed -i '' "s|/mode-select|/main|g" "$ROOT_PAGE" 2>/dev/null || \
        sed -i "s|/mode-select|/main|g" "$ROOT_PAGE"
    fi
fi

# 3. 로그인 후 리다이렉트: / → /main (mode-select 경유 방지)
LOGIN_PAGE="$FRONTEND_DIR/src/app/(auth)/login/page.tsx"
if [ -f "$LOGIN_PAGE" ]; then
    if grep -q "router.replace('/')" "$LOGIN_PAGE"; then
        echo "[PATCH] login/page.tsx: 로그인 후 /main으로 리다이렉트"
        sed -i '' "s|router.replace('/')|router.replace('/main')|g" "$LOGIN_PAGE" 2>/dev/null || \
        sed -i "s|router.replace('/')|router.replace('/main')|g" "$LOGIN_PAGE"
    fi
fi

# 4. next.config.ts에 mode-select → /main 리다이렉트 추가
NEXT_CONFIG="$FRONTEND_DIR/next.config.ts"
if [ -f "$NEXT_CONFIG" ]; then
    if ! grep -q "mode-select" "$NEXT_CONFIG"; then
        echo "[PATCH] next.config.ts: mode-select → /main 리다이렉트 추가"
        sed -i '' "s|async rewrites()|async redirects() { return [{ source: '/mode-select', destination: '/main', permanent: true }]; },\n    async rewrites()|" "$NEXT_CONFIG" 2>/dev/null || \
        sed -i "s|async rewrites()|async redirects() { return [{ source: '/mode-select', destination: '/main', permanent: true }]; },\n    async rewrites()|" "$NEXT_CONFIG"
    fi
fi

# 5. ReverseAuthGuard에서 mode-select 제외
REVERSE_GUARD="$FRONTEND_DIR/src/app/_common/components/authGuard/ReverseAuthGuard.tsx"
if [ -f "$REVERSE_GUARD" ]; then
    if ! grep -q "mode-select" "$REVERSE_GUARD"; then
        echo "[PATCH] ReverseAuthGuard.tsx: mode-select 경로 필터링 추가"
        sed -i '' "s|!previousPage.includes('/signup')|!previousPage.includes('/signup') \&\& !previousPage.includes('/mode-select')|g" "$REVERSE_GUARD" 2>/dev/null || \
        sed -i "s|!previousPage.includes('/signup')|!previousPage.includes('/signup') \&\& !previousPage.includes('/mode-select')|g" "$REVERSE_GUARD"
    fi
fi

# 6. API 클라이언트 파일 오버레이 (Tauri Connected 모드 인증 수정)
PATCHES_DIR="$PROJECT_ROOT/patches"
for PATCH_FILE in \
    "api/core/TauriApiClient.ts" \
    "api/core/createApiClient.ts" \
    "api/helper/apiClient.js"; do
    SRC="$PATCHES_DIR/$PATCH_FILE"
    DST="$FRONTEND_DIR/src/app/_common/$PATCH_FILE"
    if [ -f "$SRC" ]; then
        echo "[PATCH] $PATCH_FILE 패치 적용"
        cp "$SRC" "$DST"
    fi
done

# 7. MCP 브라우저 클라이언트 오버레이 (Tauri 앱용 로컬 Playwright 지원)
for PATCH_FILE in \
    "mcp/clients/TauriMCPClient.ts" \
    "mcp/BrowserManager.ts" \
    "mcp/index.ts"; do
    SRC="$PATCHES_DIR/$PATCH_FILE"
    DST="$FRONTEND_DIR/src/lib/$PATCH_FILE"
    if [ -f "$SRC" ]; then
        echo "[PATCH] $PATCH_FILE 패치 적용"
        mkdir -p "$(dirname "$DST")"
        cp "$SRC" "$DST"
    fi
done

echo "[DONE] Post-sync 패치 완료"
echo ""

# API 추상화 레이어 확인
echo "================================================"
echo "API 추상화 레이어 확인"
echo "================================================"

API_CORE_DIR="$FRONTEND_DIR/src/app/_common/api/core"
API_DOMAINS_DIR="$FRONTEND_DIR/src/app/_common/api/domains"

if [ -f "$API_CORE_DIR/TauriApiClient.ts" ]; then
    echo "[OK] TauriApiClient.ts 존재"
else
    echo "[WARN] TauriApiClient.ts 없음 - Tauri IPC 지원 불가"
fi

if [ -f "$API_CORE_DIR/createApiClient.ts" ]; then
    echo "[OK] createApiClient.ts 존재"
else
    echo "[WARN] createApiClient.ts 없음 - API 팩토리 없음"
fi

if [ -d "$API_DOMAINS_DIR" ]; then
    echo "[OK] domains/ 폴더 존재"
else
    echo "[INFO] domains/ 폴더 없음 - 레거시 API 사용"
fi

echo ""
