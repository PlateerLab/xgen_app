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

# tauri.conf.json에서 환경변수 치환
TAURI_CONF="$PROJECT_ROOT/src-tauri/tauri.conf.json"
TAURI_CONF_BACKUP="$PROJECT_ROOT/src-tauri/tauri.conf.json.backup"

# 기본값 설정 (환경변수가 없으면)
TAURI_DEV_URL="${TAURI_DEV_URL:-https://xgen.x2bee.com}"

# 백업 및 환경변수 치환
if grep -q "\$TAURI_DEV_URL" "$TAURI_CONF"; then
    echo "[INFO] Substituting \$TAURI_DEV_URL with: $TAURI_DEV_URL"
    cp "$TAURI_CONF" "$TAURI_CONF_BACKUP"
    sed -i.tmp "s|\$TAURI_DEV_URL|$TAURI_DEV_URL|g" "$TAURI_CONF"
    rm -f "$TAURI_CONF.tmp"
fi

# 빌드 완료 후 원본 복원하는 함수
restore_config() {
    if [ -f "$TAURI_CONF_BACKUP" ]; then
        echo "[INFO] Restoring original tauri.conf.json"
        mv "$TAURI_CONF_BACKUP" "$TAURI_CONF"
    fi
}

# trap으로 스크립트 종료 시 항상 복원
trap restore_config EXIT

if [ "$DEV_MODE" = true ]; then
    print_step "Tauri 개발 모드 실행"
    echo "WebView URL: $TAURI_DEV_URL"
    cargo tauri dev
else
    print_step "Tauri 앱 빌드"
    echo "WebView URL: $TAURI_DEV_URL"
    cargo tauri build

    print_step "빌드 완료!"
    echo "빌드된 앱 위치:"
    if [[ "$OSTYPE" == "darwin"* ]]; then
        echo "  - macOS: $PROJECT_ROOT/src-tauri/target/release/bundle/macos/"
    elif [[ "$OSTYPE" == "linux-gnu"* ]]; then
        echo "  - Linux: $PROJECT_ROOT/src-tauri/target/release/bundle/"
    else
        echo "  - Windows: $PROJECT_ROOT/src-tauri/target/release/"
    fi
fi
