#!/usr/bin/env bash
# HTTPS 리버스 프록시(Caddy) 설치 — 도메인이 있을 때 실행하면 인증서 자동 발급/갱신
# 사용법: sudo bash deploy/setup-caddy.sh mcp.example.com
set -euo pipefail

DOMAIN="${1:?사용법: sudo bash deploy/setup-caddy.sh <도메인>}"

apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list
apt-get update && apt-get install -y caddy

cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
    reverse_proxy localhost:3000
}
EOF

systemctl restart caddy
echo "완료! PlayMCP 엔드포인트: https://${DOMAIN}/mcp"
