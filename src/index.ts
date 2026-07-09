import "dotenv/config";
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildServer } from "./server.js";
import { loadPillDb, ensurePillDbFresh } from "./datago.js";

const app = express();
app.use(express.json({ limit: "1mb" }));

// Stateless Streamable HTTP: 요청마다 서버/트랜스포트 인스턴스를 새로 만든다.
// (PlayMCP·다중 클라이언트 환경에서 세션 충돌 없이 수평 확장 가능)
app.post("/mcp", async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP 요청 처리 오류:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// stateless 모드에서는 GET(SSE 스트림)/DELETE(세션 종료)를 지원하지 않음
const methodNotAllowed = (_req: express.Request, res: express.Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null,
  });
};
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

app.get("/healthz", (_req, res) => {
  res.json({ ok: true, service: "here-now-er-mcp", time: new Date().toISOString() });
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`지금 여기 응급실 MCP 서버 실행 중 → http://localhost:${port}/mcp`);
  if (!process.env.DATA_GO_KR_SERVICE_KEY) {
    console.warn("⚠️  DATA_GO_KR_SERVICE_KEY가 설정되지 않았습니다. 도구 호출 시 오류가 반환됩니다 (.env 참고).");
    return;
  }
  // 낱알식별 전체 DB 사전 로딩 (외형 검색용) — 첫 사용자 대기 방지
  void loadPillDb()
    .then((db) => console.log(`낱알식별 DB 로딩 완료: ${db.length}건`))
    .catch((err) => console.warn("낱알식별 DB 사전 로딩 실패(첫 검색 시 재시도):", err?.message ?? err));

  // 주기적 백그라운드 갱신 — 트래픽이 없어도 캐시가 만료되지 않도록 6시간마다 신선도 확인
  setInterval(() => {
    void ensurePillDbFresh();
  }, 6 * 60 * 60 * 1000).unref();
});
