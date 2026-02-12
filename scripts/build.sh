#!/bin/bash

# xgen_app Tauri 데스크톱 앱 빌드 스크립트
# Remote WebView 모드 - https://xgen.x2bee.com 로드
# Frontend 빌드 불필요 (Rust만 빌드)

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

# Load .env file if exists (src-tauri/.env)
ENV_FILE="$PROJECT_ROOT/src-tauri/.env"
if [ -f "$ENV_FILE" ]; then
    echo "[INFO] Loading environment from $ENV_FILE"
    set -a
    source "$ENV_FILE"
    set +a
fi

# 색상 정의
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

print_step() {
    echo ""
    echo -e "${GREEN}==== $1 ====${NC}"
    echo ""
}

print_warn() {
    echo -e "${YELLOW}[WARN] $1${NC}"
}

print_error() {
    echo -e "${RED}[ERROR] $1${NC}"
}

# 파라미터 파싱
DEV_MODE=false

while [[ $# -gt 0 ]]; do
    case $1 in
        --dev)
            DEV_MODE=true
            shift
            ;;
        -h|--help)
            echo "Usage: $0 [options]"
            echo ""
            echo "Options:"
            echo "  --dev        개발 모드로 실행 (Tauri dev)"
            echo "  -h, --help   도움말 표시"
            echo ""
            echo "Note: 이 앱은 https://xgen.x2bee.com을 WebView로 로드합니다."
            echo "      Frontend 빌드는 불필요합니다."
            exit 0
            ;;
        *)
            print_error "알 수 없는 옵션: $1"
            exit 1
            ;;
    esac
done

cd "$PROJECT_ROOT/src-tauri"

# 설정 파일 경로
TAURI_CONF="$PROJECT_ROOT/src-tauri/tauri.conf.json"
TAURI_CONF_BACKUP="$PROJECT_ROOT/src-tauri/tauri.conf.json.backup"
CAPABILITIES_FILE="$PROJECT_ROOT/src-tauri/capabilities/default.json"
CAPABILITIES_BACKUP="$PROJECT_ROOT/src-tauri/capabilities/default.json.backup"

# 기본값 설정 (환경변수가 없으면)
TAURI_DEV_URL="${TAURI_DEV_URL:-https://xgen.x2bee.com}"

# TAURI_DEV_URL에서 도메인 추출
TAURI_REMOTE_DOMAIN=$(echo "$TAURI_DEV_URL" | sed -E 's|^https?://([^:/]+).*|\1|')

# ============================================================
# 빌드 설정 요약
# ============================================================
print_step "빌드 설정 요약"
echo -e "  빌드 모드:      $([ "$DEV_MODE" = true ] && echo -e "${GREEN}개발 (cargo tauri dev)${NC}" || echo -e "${YELLOW}프로덕션 (cargo tauri build)${NC}")"
echo -e "  Remote WebView:  ${GREEN}$TAURI_DEV_URL${NC}"
echo -e "  허용 도메인:     $TAURI_REMOTE_DOMAIN"
echo -e "  .env 파일:       $ENV_FILE"
echo ""

# ============================================================
# 치환 전 설정 파일 상태
# ============================================================
echo -e "${YELLOW}[치환 전] tauri.conf.json (build 섹션):${NC}"
grep -A 4 '"build"' "$TAURI_CONF" | head -6
echo ""
echo -e "${YELLOW}[치환 전] capabilities/default.json (remote 섹션):${NC}"
grep -A 2 '"remote"' "$CAPABILITIES_FILE" | head -4
echo ""

# tauri.conf.json URL 치환 (기본값과 다른 경우에만)
# tauri.conf.json에는 실제 URL이 들어있으므로, .env의 URL로 교체
DEFAULT_URL="https://xgen.x2bee.com"
if [ "$TAURI_DEV_URL" != "$DEFAULT_URL" ]; then
    echo "[INFO] Substituting URL in tauri.conf.json: $DEFAULT_URL → $TAURI_DEV_URL"
    cp "$TAURI_CONF" "$TAURI_CONF_BACKUP"
    sed -i.tmp "s|$DEFAULT_URL|$TAURI_DEV_URL|g" "$TAURI_CONF"
    rm -f "$TAURI_CONF.tmp"
    TAURI_CONF_MODIFIED=true
else
    echo "[INFO] tauri.conf.json URL matches .env ($DEFAULT_URL) — 치환 불필요"
    TAURI_CONF_MODIFIED=false
fi

# capabilities/default.json 환경변수 치환
if grep -q "\$TAURI_REMOTE_DOMAIN" "$CAPABILITIES_FILE"; then
    echo "[INFO] Substituting environment variables in capabilities/default.json"

    cp "$CAPABILITIES_FILE" "$CAPABILITIES_BACKUP"
    sed -i.tmp "s|\$TAURI_REMOTE_DOMAIN|$TAURI_REMOTE_DOMAIN|g" "$CAPABILITIES_FILE"
    rm -f "$CAPABILITIES_FILE.tmp"
else
    print_warn "capabilities/default.json에 플레이스홀더(\$TAURI_REMOTE_DOMAIN)가 없습니다!"
fi

# ============================================================
# 치환 후 설정 파일 상태
# ============================================================
echo ""
echo -e "${GREEN}[치환 후] tauri.conf.json (build 섹션):${NC}"
grep -A 4 '"build"' "$TAURI_CONF" | head -6
echo ""
echo -e "${GREEN}[치환 후] capabilities/default.json (remote 섹션):${NC}"
grep -A 2 '"remote"' "$CAPABILITIES_FILE" | head -4
echo ""

# 빌드 완료 후 원본 복원하는 함수
restore_config() {
    if [ "$TAURI_CONF_MODIFIED" = true ] && [ -f "$TAURI_CONF_BACKUP" ]; then
        echo "[INFO] Restoring original tauri.conf.json"
        mv "$TAURI_CONF_BACKUP" "$TAURI_CONF"
    fi
    if [ -f "$CAPABILITIES_BACKUP" ]; then
        echo "[INFO] Restoring original capabilities/default.json"
        mv "$CAPABILITIES_BACKUP" "$CAPABILITIES_FILE"
    fi
}

# trap으로 스크립트 종료 시 항상 복원
trap restore_config EXIT

# WSL 환경에서는 Windows의 cargo.exe를 사용
if command -v cargo &>/dev/null; then
    CARGO_CMD="cargo"
elif command -v cargo.exe &>/dev/null; then
    CARGO_CMD="cargo.exe"
else
    print_error "cargo를 찾을 수 없습니다. Rust가 설치되어 있는지 확인하세요."
    exit 1
fi

if [ "$DEV_MODE" = true ]; then
    print_step "Tauri 개발 모드 실행 (cargo tauri dev)"
    echo -e "  WebView URL: ${GREEN}$TAURI_DEV_URL${NC}"
    echo -e "  사용 필드:   ${GREEN}devUrl${NC} (개발 모드)"
    echo ""
    $CARGO_CMD tauri dev
else
    print_step "Tauri 프로덕션 빌드 (cargo tauri build)"
    echo -e "  WebView URL: ${GREEN}$TAURI_DEV_URL${NC}"
    echo -e "  사용 필드:   ${GREEN}frontendDist${NC} (프로덕션 모드)"
    echo ""
    $CARGO_CMD tauri build

    print_step "빌드 완료!"
    echo "빌드된 앱 위치:"
    if [[ "$OSTYPE" == "darwin"* ]]; then
        BUNDLE_DIR="$PROJECT_ROOT/src-tauri/target/release/bundle"
        echo "  - macOS app: $BUNDLE_DIR/macos/"
        echo "  - DMG:       $BUNDLE_DIR/dmg/"
        # 빌드 결과물 확인
        if [ -d "$BUNDLE_DIR/macos" ]; then
            echo ""
            echo "번들 내용:"
            ls -lh "$BUNDLE_DIR/macos/" 2>/dev/null
            echo ""
            # 프론트엔드 에셋이 번들에 포함됐는지 확인
            APP_PATH=$(find "$BUNDLE_DIR/macos" -name "*.app" -maxdepth 1 2>/dev/null | head -1)
            if [ -n "$APP_PATH" ]; then
                RESOURCE_COUNT=$(find "$APP_PATH/Contents/Resources" -type f 2>/dev/null | wc -l | tr -d ' ')
                echo -e "번들된 리소스 파일 수: $RESOURCE_COUNT"
                if [ "$RESOURCE_COUNT" -le 2 ]; then
                    echo -e "${GREEN}[OK] Remote WebView 모드 — 프론트엔드 에셋 미포함 (정상)${NC}"
                else
                    print_warn "프론트엔드 에셋이 번들에 포함되었을 수 있습니다!"
                    ls "$APP_PATH/Contents/Resources/" 2>/dev/null
                fi
                # 바이너리에서 설정된 Remote WebView URL 확인
                echo ""
                if strings "$APP_PATH/Contents/MacOS/"* 2>/dev/null | grep -q "$TAURI_DEV_URL"; then
                    echo -e "${GREEN}[OK] Remote WebView URL 확인: $TAURI_DEV_URL (바이너리에 포함됨)${NC}"
                else
                    echo -e "${RED}[FAIL] Remote WebView URL '$TAURI_DEV_URL'이 바이너리에서 발견되지 않았습니다!${NC}"
                fi
            fi
        fi
    elif [[ "$OSTYPE" == "linux-gnu"* ]]; then
        echo "  - Linux: $PROJECT_ROOT/src-tauri/target/release/bundle/"
    else
        echo "  - Windows: $PROJECT_ROOT/src-tauri/target/release/"
    fi
fi
