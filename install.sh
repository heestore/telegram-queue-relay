#!/usr/bin/env bash
# telegram-queue-relay 설치 스크립트 (Linux · systemd 전용)
# 하는 일: node 확인 → /etc/<서비스>.env 준비 → systemd 유닛 설치·기동
# macOS 등 systemd 가 없는 환경은 README 의 "수동 실행"을 참고하세요.
set -euo pipefail

SERVICE="${SERVICE_NAME:-telegram-queue-relay}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="/etc/${SERVICE}.env"
UNIT="/etc/systemd/system/${SERVICE}.service"

echo "== telegram-queue-relay 설치 =="
echo "설치 위치: ${DIR}"

# 1) systemd 확인
if ! command -v systemctl >/dev/null 2>&1; then
  echo "오류: 이 스크립트는 systemd(Linux)용입니다. macOS 등에서는 README 의 '수동 실행'을 보세요." >&2
  exit 1
fi

# 2) node 확인
NODE="$(command -v node || true)"
if [ -z "${NODE}" ]; then
  echo "오류: node 가 PATH 에 없습니다. Node.js 18 이상을 먼저 설치하세요." >&2
  exit 1
fi
echo "node: ${NODE} ($(${NODE} -v))"

# 3) .env 준비
if [ ! -f "${ENV_FILE}" ]; then
  echo "설정 파일이 없어 예시를 복사합니다: ${ENV_FILE}"
  sudo install -m 600 "${DIR}/.env.example" "${ENV_FILE}"
  echo
  echo "다음을 하세요:"
  echo "  1) sudo \$EDITOR ${ENV_FILE}  — BOT_TOKEN·WEBHOOK_SECRET·QUEUE_KEY·ALLOWED_CHAT_IDS 를 채웁니다"
  echo "  2) 다시 이 스크립트를 실행합니다: ${DIR}/install.sh"
  exit 0
fi
echo "설정 파일 확인: ${ENV_FILE} (권한 $(stat -c '%a' "${ENV_FILE}" 2>/dev/null || echo '?'))"

# 4) systemd 유닛 치환 설치
echo "systemd 유닛 설치: ${UNIT}"
sed \
  -e "s#__USER__#${USER}#g" \
  -e "s#__DIR__#${DIR}#g" \
  -e "s#__NODE__#${NODE}#g" \
  -e "s#__SERVICE__#${SERVICE}#g" \
  "${DIR}/systemd/telegram-queue-relay.service.tpl" | sudo tee "${UNIT}" >/dev/null

# 5) 기동
sudo systemctl daemon-reload
sudo systemctl enable --now "${SERVICE}"
echo
echo "== 완료 =="
sudo systemctl --no-pager --lines=0 status "${SERVICE}" || true
echo
echo "상태 로그:  journalctl -u ${SERVICE} -f"
echo "헬스 확인:  curl -s http://127.0.0.1:${PORT:-8080}/health"
echo
echo "다음 단계: 공개 HTTPS 경로를 열고 텔레그램 웹훅을 등록하세요(README 의 '웹훅 등록')."
