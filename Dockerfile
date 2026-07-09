# 지금 여기 응급실 MCP — 컨테이너 이미지
# PlayMCP in KC(카카오클라우드) 배포용. Git 소스 빌드/컨테이너 이미지 양쪽 모두 이 파일로 동작.

# ---------- build stage ----------
FROM node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------- runtime stage ----------
FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
# 운영 의존성만 설치
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist

# PlayMCP는 Streamable HTTP로 /mcp 를 호출. PORT 환경변수로 주입(기본 3000).
ENV PORT=8080
EXPOSE 8080

# 헬스체크 (카카오클라우드 컨테이너 오케스트레이션이 활용)
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
