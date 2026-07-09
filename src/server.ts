import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  fetchEgenItems,
  fetchMfdsItems,
  loadPillDb,
  ensurePillDbFresh,
  getPillDbNow,
  pillApiPath,
  normalizeSido,
  kstNow,
  isOpenNow,
  formatTime,
} from "./datago.js";

const MIN = 60_000;

const EMERGENCY_DISCLAIMER =
  "⚠️ 병상 정보는 병원 입력 시점 기준이며 실제와 다를 수 있습니다. 반드시 출발 전 응급실에 전화로 확인하세요. 위급 상황이면 지체 없이 119에 신고하세요.";
const DRUG_DISCLAIMER =
  "⚠️ 본 정보는 식품의약품안전처 공공데이터 안내이며 의학적 조언이 아닙니다. 복용 전 반드시 의사·약사와 상담하세요.";
const SOURCE_EGEN = "출처: 국립중앙의료원 중앙응급의료센터(E-Gen) · 공공데이터포털";
const SOURCE_MFDS = "출처: 식품의약품안전처 · 공공데이터포털";

// 모든 도구는 공공데이터 조회 전용(읽기 전용·비파괴·멱등, 외부 API 호출)
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  return {
    content: [{ type: "text" as const, text: `조회에 실패했습니다: ${msg}` }],
    isError: true,
  };
}

function clip(v: unknown, max = 350): string {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "정보없음";
  return s.length > max ? s.slice(0, max) + "…" : s;
}

export function buildServer(): McpServer {
  const server = new McpServer({
    name: "here-now-er",
    version: "1.0.0",
  });

  // T1. 실시간 응급실 가용 병상
  server.registerTool(
    "find_emergency_rooms",
    {
      title: "실시간 응급실 가용 병상 조회",
      description:
        "[지금 여기 응급실] 지정한 지역의 응급의료기관 실시간 가용 병상 현황을 조회합니다. 야간·새벽·휴일에 지금 갈 수 있는 응급실을 찾을 때 사용하세요. 결과에는 병원명, 응급실 전화번호, 남은 일반 병상 수, 정보 기준 시각이 포함됩니다.",
      annotations: { title: "실시간 응급실 가용 병상 조회", ...READ_ONLY_ANNOTATIONS },
      inputSchema: {
        sido: z.string().describe("시/도 이름 (예: 서울, 경기, 부산)"),
        sigungu: z.string().optional().describe("시/군/구 이름 (예: 마포구, 성남시분당구). 생략하면 시/도 전체"),
        limit: z.number().int().min(1).max(20).optional().describe("최대 결과 수 (기본 10)"),
      },
    },
    async ({ sido, sigungu, limit }) => {
      try {
        const items = await fetchEgenItems(
          "/B552657/ErmctInfoInqireService/getEmrrmRltmUsefulSckbdInfoInqire",
          { STAGE1: normalizeSido(sido), STAGE2: sigungu, numOfRows: 50, pageNo: 1 },
          1 * MIN
        );
        if (items.length === 0) {
          return textResult(
            `'${sido} ${sigungu ?? ""}' 지역의 실시간 응급실 정보를 찾지 못했습니다. 시/군/구 이름을 확인하거나 시/도 단위로 다시 검색해 보세요. 긴급 시 119에 문의하세요.`
          );
        }
        const now = kstNow();
        const max = limit ?? 10;
        const sorted = items
          .map((it) => ({ item: it, beds: Number(it.hvec ?? -99) }))
          .sort((a, b) => b.beds - a.beds)
          .slice(0, max);

        const lines = sorted.map(({ item: it, beds }, i) => {
          const bedText =
            beds > 0 ? `일반병상 ${beds}개 여유` : beds === 0 ? "일반병상 없음" : "포화(초과 수용 중)";
          const at = it.hvidate ? ` (기준: ${String(it.hvidate).replace(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2}).*/, "$2/$3 $4:$5")})` : "";
          return `${i + 1}. ${it.dutyName}\n   - ${bedText}${at}\n   - 응급실 전화: ${it.dutyTel3 ?? "정보없음"}`;
        });

        return textResult(
          [
            `🏥 ${normalizeSido(sido)} ${sigungu ?? ""} 실시간 응급실 현황 (조회 시각: ${now.display}, 병상 여유 많은 순 ${sorted.length}곳)`,
            "",
            ...lines,
            "",
            EMERGENCY_DISCLAIMER,
            SOURCE_EGEN,
          ].join("\n")
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // T2. 야간·휴일 진료 병원
  server.registerTool(
    "find_open_hospitals",
    {
      title: "야간·휴일 진료 병원 검색",
      description:
        "[지금 여기 응급실] 지정한 지역에서 진료 중인 병·의원을 검색합니다. 야간이나 주말·공휴일에 문 연 병원을 찾을 때 사용하세요. 오늘 요일의 진료시간을 함께 보여주며, openNowOnly로 현재 시각 기준 진료 중인 곳만 필터링할 수 있습니다.",
      annotations: { title: "야간·휴일 진료 병원 검색", ...READ_ONLY_ANNOTATIONS },
      inputSchema: {
        sido: z.string().describe("시/도 이름 (예: 서울, 경기)"),
        sigungu: z.string().optional().describe("시/군/구 이름 (예: 강서구)"),
        department: z
          .string()
          .optional()
          .describe("진료과목 필터 (예: 소아청소년과, 내과, 이비인후과) — 병원명·진료과목명에 대한 텍스트 매칭"),
        openNowOnly: z.boolean().optional().describe("true면 현재 시각(KST) 기준 진료 중인 병원만 반환 (기본 true)"),
        limit: z.number().int().min(1).max(20).optional().describe("최대 결과 수 (기본 8)"),
      },
    },
    async ({ sido, sigungu, department, openNowOnly, limit }) => {
      try {
        const now = kstNow();
        const items = await fetchEgenItems(
          "/B552657/HsptlAsembySearchService/getHsptlMdcncListInfoInqire",
          {
            Q0: normalizeSido(sido),
            Q1: sigungu,
            QT: now.dayCode, // 오늘 요일에 진료하는 기관
            numOfRows: 200,
            pageNo: 1,
          },
          10 * MIN
        );

        const openKey = `dutyTime${now.dayCode}s`;
        const closeKey = `dutyTime${now.dayCode}c`;
        const filterOpen = openNowOnly !== false;

        let list = items;
        if (department) {
          const kw = department.replace(/\s/g, "");
          list = list.filter((it) =>
            [it.dutyName, it.dutyDivNam, it.dgidIdName]
              .map((v) => String(v ?? "").replace(/\s/g, ""))
              .some((s) => s.includes(kw))
          );
        }
        if (filterOpen) {
          list = list.filter((it) => isOpenNow(it[openKey], it[closeKey], now.hhmm));
        }

        if (list.length === 0) {
          return textResult(
            `현재 조건(${sido} ${sigungu ?? ""}${department ? `, ${department}` : ""}${filterOpen ? ", 지금 진료 중" : ""})에 맞는 병원을 찾지 못했습니다. 진료과목을 빼거나 openNowOnly=false로 다시 검색해 보세요. 응급 상황이면 find_emergency_rooms로 응급실을 조회하세요.`
          );
        }

        const max = limit ?? 8;
        const lines = list.slice(0, max).map((it, i) => {
          const hours = `${formatTime(it[openKey])}~${formatTime(it[closeKey])}`;
          return `${i + 1}. ${it.dutyName}\n   - 오늘(${now.dayName}) 진료: ${hours}\n   - 전화: ${it.dutyTel1 ?? "정보없음"}\n   - 주소: ${clip(it.dutyAddr, 60)}`;
        });

        return textResult(
          [
            `🩺 ${normalizeSido(sido)} ${sigungu ?? ""}${department ? ` · ${department}` : ""} 진료 병원 (조회 시각: ${now.display}, ${Math.min(list.length, max)}곳${list.length > max ? ` / 총 ${list.length}곳` : ""})`,
            "",
            ...lines,
            "",
            "⚠️ 진료시간은 사정에 따라 변동될 수 있으니 방문 전 전화로 확인하세요.",
            SOURCE_EGEN,
          ].join("\n")
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // T3. 지금 문 연 약국
  server.registerTool(
    "find_open_pharmacies",
    {
      title: "영업 중인 약국 검색",
      description:
        "[지금 여기 응급실] 지정한 지역의 약국을 검색합니다. 심야·주말·공휴일에 지금 문 연 약국을 찾을 때 사용하세요. 현재 시각(KST) 기준 영업 중인 약국만 필터링할 수 있으며, 오늘 영업시간·전화번호·주소를 제공합니다.",
      annotations: { title: "영업 중인 약국 검색", ...READ_ONLY_ANNOTATIONS },
      inputSchema: {
        sido: z.string().describe("시/도 이름 (예: 서울, 경기)"),
        sigungu: z.string().optional().describe("시/군/구 이름 (예: 마포구)"),
        openNowOnly: z.boolean().optional().describe("true면 현재 시각 기준 영업 중인 약국만 반환 (기본 true)"),
        limit: z.number().int().min(1).max(20).optional().describe("최대 결과 수 (기본 8)"),
      },
    },
    async ({ sido, sigungu, openNowOnly, limit }) => {
      try {
        const now = kstNow();
        const items = await fetchEgenItems(
          "/B552657/ErmctInsttInfoInqireService/getParmacyListInfoInqire",
          { Q0: normalizeSido(sido), Q1: sigungu, QT: now.dayCode, numOfRows: 300, pageNo: 1 },
          10 * MIN
        );

        const openKey = `dutyTime${now.dayCode}s`;
        const closeKey = `dutyTime${now.dayCode}c`;
        const filterOpen = openNowOnly !== false;

        let list = items;
        if (filterOpen) {
          list = list.filter((it) => isOpenNow(it[openKey], it[closeKey], now.hhmm));
        }

        if (list.length === 0) {
          return textResult(
            `현재 '${sido} ${sigungu ?? ""}'에서 영업 중인 약국을 찾지 못했습니다. 인근 시/군/구로 넓혀 검색하거나, 응급 의약품이 필요하면 find_emergency_rooms로 응급실을 조회하세요.`
          );
        }

        // 늦게까지 여는 약국 우선
        const sorted = list.sort((a, b) => {
          const ac = Number(String(a[closeKey] ?? "0").replace(/\D/g, "")) || 0;
          const bc = Number(String(b[closeKey] ?? "0").replace(/\D/g, "")) || 0;
          const norm = (v: number) => (v <= 600 ? v + 2400 : v); // 새벽 마감은 익일로 취급
          return norm(bc) - norm(ac);
        });

        const max = limit ?? 8;
        const lines = sorted.slice(0, max).map((it, i) => {
          const hours = `${formatTime(it[openKey])}~${formatTime(it[closeKey])}`;
          return `${i + 1}. ${it.dutyName}\n   - 오늘(${now.dayName}) 영업: ${hours}\n   - 전화: ${it.dutyTel1 ?? "정보없음"}\n   - 주소: ${clip(it.dutyAddr, 60)}`;
        });

        return textResult(
          [
            `💊 ${normalizeSido(sido)} ${sigungu ?? ""} ${filterOpen ? "지금 영업 중인" : ""} 약국 (조회 시각: ${now.display}, 늦게 닫는 순 ${Math.min(sorted.length, max)}곳${sorted.length > max ? ` / 총 ${sorted.length}곳` : ""})`,
            "",
            ...lines,
            "",
            "⚠️ 영업시간은 사정에 따라 변동될 수 있으니 방문 전 전화로 확인하세요.",
            SOURCE_EGEN,
          ].join("\n")
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // T4. 의약품 정보 (e약은요)
  server.registerTool(
    "get_drug_info",
    {
      title: "의약품 정보 조회 (e약은요)",
      description:
        "[지금 여기 응급실] 의약품 이름으로 효능, 사용법, 주의사항, 다른 약과의 상호작용, 부작용, 보관법을 조회합니다. '이 약 먹어도 돼?', '타이레놀 부작용 뭐야?' 같은 질문에 사용하세요. 식약처 e약은요(의약품개요정보) 데이터 기반입니다.",
      annotations: { title: "의약품 정보 조회 (e약은요)", ...READ_ONLY_ANNOTATIONS },
      inputSchema: {
        drugName: z.string().describe("의약품 제품명 (예: 타이레놀, 판콜에이내복액). 부분 일치 검색"),
        limit: z.number().int().min(1).max(5).optional().describe("최대 결과 수 (기본 3)"),
      },
    },
    async ({ drugName, limit }) => {
      try {
        const items = await fetchMfdsItems(
          "/1471000/DrbEasyDrugInfoService/getDrbEasyDrugList",
          { itemName: drugName.trim(), numOfRows: 10, pageNo: 1 },
          24 * 60 * MIN
        );
        if (items.length === 0) {
          return textResult(
            `'${drugName}'에 해당하는 의약품을 찾지 못했습니다. 포장에 적힌 정확한 제품명으로 다시 검색하거나, 알약만 있다면 identify_pill로 낱알 식별을 시도해 보세요.`
          );
        }
        const max = limit ?? 3;
        const blocks = items.slice(0, max).map((it) => {
          return [
            `📋 ${it.itemName} (${it.entpName ?? "제조사 정보없음"})`,
            `- 효능: ${clip(it.efcyQesitm)}`,
            `- 사용법: ${clip(it.useMethodQesitm)}`,
            `- 복용 전 주의(경고): ${clip(it.atpnWarnQesitm, 250)}`,
            `- 주의사항: ${clip(it.atpnQesitm, 250)}`,
            `- 다른 약과의 상호작용: ${clip(it.intrcQesitm, 250)}`,
            `- 부작용: ${clip(it.seQesitm, 250)}`,
            `- 보관법: ${clip(it.depositMethodQesitm, 120)}`,
          ].join("\n");
        });
        return textResult(
          [
            `'${drugName}' 검색 결과 ${Math.min(items.length, max)}건${items.length > max ? ` (총 ${items.length}건 중)` : ""}`,
            "",
            blocks.join("\n\n"),
            "",
            DRUG_DISCLAIMER,
            SOURCE_MFDS,
          ].join("\n")
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // T5. 낱알 식별
  server.registerTool(
    "identify_pill",
    {
      title: "알약 낱알 식별",
      description:
        "[지금 여기 응급실] 알약의 겉모습(각인 글자, 색상, 모양)으로 어떤 의약품인지 후보를 찾습니다. '하얀색 원형에 TY 각인된 알약이 뭐야?' 같은 질문에 사용하세요. 각인(imprint)이 가장 정확한 단서이므로 가능하면 함께 입력하세요. 최소 1개 이상의 조건이 필요합니다.",
      annotations: { title: "알약 낱알 식별", ...READ_ONLY_ANNOTATIONS },
      inputSchema: {
        imprint: z.string().optional().describe("알약에 새겨진 글자/숫자 (예: TYLENOL, TY)"),
        color: z.string().optional().describe("색상 (예: 하양, 노랑, 분홍)"),
        shape: z.string().optional().describe("모양 (예: 원형, 타원형, 장방형)"),
        drugName: z.string().optional().describe("추정되는 제품명 (알고 있는 경우)"),
        limit: z.number().int().min(1).max(10).optional().describe("최대 결과 수 (기본 5)"),
      },
    },
    async ({ imprint, color, shape, drugName, limit }) => {
      try {
        if (!imprint && !color && !shape && !drugName) {
          return textResult("각인·색상·모양·제품명 중 최소 1개를 입력해야 합니다. 각인 글자가 가장 정확한 단서입니다.");
        }

        // API가 외형 검색을 지원하지 않으므로: 제품명이 있으면 서버 검색, 없으면 전체 DB에서 필터
        let candidates: Record<string, unknown>[];
        if (drugName) {
          candidates = await fetchMfdsItems(pillApiPath(), { item_name: drugName.trim(), numOfRows: 100, pageNo: 1 }, 24 * 60 * MIN);
        } else {
          // stale-while-revalidate: 메모리에 DB가 있으면 오래됐어도 즉시 사용(백그라운드 갱신 트리거).
          ensurePillDbFresh();
          const ready = getPillDbNow();
          if (!ready) {
            // 서버 재시작 직후 최초 로딩 중(수분 소요) — 요청을 멈추지 않고 안내 후 대안 제시
            void loadPillDb();
            return textResult(
              "낱알 식별 데이터를 준비하는 중입니다(최초 1~2분 소요). 잠시 후 다시 시도해 주세요. 제품명을 알고 있다면 get_drug_info로 바로 조회할 수 있습니다."
            );
          }
          candidates = ready;
        }

        const norm = (v: unknown) => String(v ?? "").replace(/\s/g, "").toUpperCase();
        const COLOR_SYNONYM: Record<string, string> = {
          흰색: "하양", 하얀색: "하양", 화이트: "하양", 검은색: "검정", 까만색: "검정",
          빨간색: "빨강", 노란색: "노랑", 파란색: "파랑", 주황색: "주황", 오렌지: "주황",
          분홍색: "분홍", 핑크: "분홍", 초록색: "초록", 녹색: "초록", 연두색: "연두",
          보라색: "보라", 갈색빛: "갈색", 회색빛: "회색",
        };
        const colorKw = color ? norm(COLOR_SYNONYM[color.trim()] ?? color) : undefined;
        const shapeKw = shape ? shape.trim().replace(/형$/, "") : undefined;

        const list = candidates.filter((it) => {
          if (imprint) {
            const kw = norm(imprint);
            if (!norm(it.PRINT_FRONT).includes(kw) && !norm(it.PRINT_BACK).includes(kw)) return false;
          }
          if (colorKw && !norm(it.COLOR_CLASS1).includes(colorKw) && !norm(it.COLOR_CLASS2).includes(colorKw)) return false;
          if (shapeKw) {
            // "원형"이 "타원형"에 부분일치하지 않도록 정확 비교
            const s = String(it.DRUG_SHAPE ?? "").trim().replace(/형$/, "");
            if (s !== shapeKw) return false;
          }
          return true;
        });

        if (list.length === 0) {
          return textResult(
            "조건에 맞는 알약을 찾지 못했습니다. 각인 글자를 다시 확인하거나 조건(색상·모양)을 하나 줄여서 다시 검색해 보세요. 정체를 알 수 없는 약은 복용하지 말고 가까운 약국에 문의하세요."
          );
        }

        const max = limit ?? 5;
        const lines = list.slice(0, max).map((it, i) => {
          const front = it.PRINT_FRONT ? `앞 '${it.PRINT_FRONT}'` : "";
          const back = it.PRINT_BACK ? ` 뒤 '${it.PRINT_BACK}'` : "";
          return [
            `${i + 1}. ${it.ITEM_NAME} (${it.ENTP_NAME ?? "제조사 정보없음"})`,
            `   - 외형: ${it.COLOR_CLASS1 ?? "?"} / ${it.DRUG_SHAPE ?? "?"} / 각인: ${front}${back}` + (!front && !back ? "없음" : ""),
            `   - 분류: ${it.CLASS_NAME ?? "정보없음"} · ${it.ETC_OTC_NAME ?? ""}`,
          ].join("\n");
        });

        return textResult(
          [
            `🔍 낱알 식별 후보 ${Math.min(list.length, max)}건${list.length > max ? ` (총 ${list.length}건 중)` : ""}`,
            "",
            ...lines,
            "",
            "⚠️ 외형만으로는 오인 가능성이 있습니다. 정확한 확인은 약사에게 실물을 보여주세요. 식별되지 않은 약은 복용하지 마세요.",
            DRUG_DISCLAIMER,
            SOURCE_MFDS,
          ].join("\n")
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  return server;
}
