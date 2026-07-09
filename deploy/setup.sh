#!/usr/bin/env bash
# 지금 여기 응급실 MCP — 카카오클라우드 Ubuntu VM 초기 설정 스크립트
# 사용법: VM에 코드 업로드 후  sudo bash deploy/setup.sh
set -euo pipefail

APP_DIR=/opt/here-now-er
SERVICE=here-now-er

echo "== 1/5 Node.js 20 설치 =="
if ! command -v node >/dev/null || [[ "$(node -v | cut -c2-3)" -lt 20 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
node -v

echo "== 2/5 앱 배치 =="
mkdir -p "$APP_DIR"
# 이 스크립트를 프로젝트 루트에서 실행했다고 가정하고 필요한 파일 복사
rsync -a --exclude node_modules --exclude dist --exclude .git ./ "$APP_DIR"/
cd "$APP_DIR"

if [[ ! -f .env ]]; then
  echo "!! $APP_DIR/.env 가 없습니다. .env.example을 복사해 DATA_GO_KR_SERVICE_KEY를 설정하세요."
  cp .env.example .env
fi

echo "== 3/5 빌드 =="
npm ci
npm run build

echo "== 4/5 systemd 서비스 등록 =="
cp deploy/here-now-er.service /etc/systemd/system/${SERVICE}.service
systemctl daemon-reload
systemctl enable "$SERVICE"
systemctl restart "$SERVICE"
sleep 2
systemctl --no-pager status "$SERVICE" | head -5

echo "== 5/5 동작 확인 =="
curl -sf http://localhost:3000/healthz && echo " ← healthz OK"

echo
echo "완료! 다음 단계:"
echo "  1) .env에 실제 인증키가 들어있는지 확인: sudo nano $APP_DIR/.env && sudo systemctl restart $SERVICE"
echo "  2) (HTTPS 권장) sudo bash deploy/setup-caddy.sh <도메인>"
echo "  3) PlayMCP에 엔드포인트 등록: http(s)://<주소>/mcp"
