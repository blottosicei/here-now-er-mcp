import { XMLParser } from "fast-xml-parser";

const BASE = "https://apis.data.go.kr";
// parseTagValue: false — "00"(성공코드), "0900"(영업시간) 같은 값이 숫자로 변환돼 앞자리 0이 사라지는 것을 방지
const xmlParser = new XMLParser({ ignoreAttributes: true, trimValues: true, parseTagValue: false });

function serviceKey(): string {
  const key = process.env.DATA_GO_KR_SERVICE_KEY;
  if (!key) {
    throw new Error(
      "DATA_GO_KR_SERVICE_KEY 환경변수가 설정되지 않았습니다. 공공데이터포털(data.go.kr)에서 발급받은 인증키를 설정하세요."
    );
  }
  return key;
}

// ---------- TTL 캐시 ----------

interface CacheEntry {
  expires: number;
  data: unknown;
}

const cache = new Map<string, CacheEntry>();

function cacheGet(key: string): unknown | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expires) {
    cache.delete(key);
    return undefined;
  }
  return entry.data;
}

function cacheSet(key: string, data: unknown, ttlMs: number): void {
  if (cache.size > 500) cache.clear();
  cache.set(key, { expires: Date.now() + ttlMs, data });
}

// ---------- HTTP ----------

async function request(
  path: string,
  params: Record<string, string | number | undefined>,
  timeoutMs = 10_000
): Promise<string> {
  const url = new URL(BASE + path);
  url.searchParams.set("serviceKey", serviceKey());
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`공공데이터포털 API 오류: HTTP ${res.status} (${path})`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null || (typeof v === "string" && v === "")) return [];
  return Array.isArray(v) ? v : [v];
}

/** E-Gen(B552657) 계열 XML API → items 배열 */
export async function fetchEgenItems(
  path: string,
  params: Record<string, string | number | undefined>,
  ttlMs: number
): Promise<Record<string, unknown>[]> {
  const key = path + JSON.stringify(params);
  const cached = cacheGet(key);
  if (cached) return cached as Record<string, unknown>[];

  const text = await request(path, params);
  const doc = xmlParser.parse(text);
  const response = doc?.response;
  if (!response) {
    // 인증키 오류 등은 OpenAPI_ServiceResponse 로 내려옴
    const errMsg =
      doc?.OpenAPI_ServiceResponse?.cmmMsgHeader?.returnAuthMsg ??
      "공공데이터포털 응답을 해석할 수 없습니다.";
    throw new Error(`공공데이터포털 오류: ${errMsg}`);
  }
  const code = String(response?.header?.resultCode ?? "");
  if (code !== "00") {
    throw new Error(`공공데이터포털 오류: ${response?.header?.resultMsg ?? code}`);
  }
  const items = asArray<Record<string, unknown>>(response?.body?.items?.item);
  cacheSet(key, items, ttlMs);
  return items;
}

/** 식약처(1471000) 계열 JSON API → items 배열 */
export async function fetchMfdsItems(
  path: string,
  params: Record<string, string | number | undefined>,
  ttlMs: number
): Promise<Record<string, unknown>[]> {
  const key = path + JSON.stringify(params);
  const cached = cacheGet(key);
  if (cached) return cached as Record<string, unknown>[];

  const text = await request(path, { ...params, type: "json" });
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch {
    // 인증 오류 시 XML이 내려오는 경우
    const xml = xmlParser.parse(text);
    const errMsg = xml?.OpenAPI_ServiceResponse?.cmmMsgHeader?.returnAuthMsg ?? "응답 형식 오류";
    throw new Error(`공공데이터포털 오류: ${errMsg}`);
  }
  const header = doc?.header;
  if (header && String(header.resultCode) !== "00") {
    throw new Error(`공공데이터포털 오류: ${header.resultMsg ?? header.resultCode}`);
  }
  const items = asArray<Record<string, unknown>>(doc?.body?.items);
  cacheSet(key, items, ttlMs);
  return items;
}

// ---------- 낱알식별 전체 DB 캐시 ----------
// 낱알식별 API(03)는 외형(색상/모양/각인) 서버측 검색을 지원하지 않고 페이지당 최대 500건만 반환한다.
// 전체 DB(약 2.5만 건)를 받아 메모리에 캐시하고 필터링한다. (전체 로드 ≈ 51페이지)
//
// 캐시 전략: stale-while-revalidate.
//  - 데이터가 한 번이라도 로드돼 있으면 오래됐더라도 즉시 반환하고, 갱신은 백그라운드에서 수행한다.
//    (사용자 요청이 DB 재로딩 2분을 기다리며 멈추는 것을 방지 — 투표 기간 무중단 핵심)
//  - REFRESH 주기(12h)가 지나면 다음 접근 시 백그라운드 갱신을 트리거한다.
//  - 최초 1회(데이터가 아예 없을 때)만 로딩 완료까지 대기한다.

const PILL_REFRESH = 12 * 60 * 60 * 1000; // 백그라운드 갱신 주기
const PILL_PAGE_CONCURRENCY = 5; // 페이지 병렬 로딩 동시성
let pillDb: Record<string, unknown>[] | null = null;
let pillDbAt = 0;
let pillLoading: Promise<Record<string, unknown>[]> | null = null;

export function pillApiPath(): string {
  const v = process.env.PILL_API_VERSION ?? "03";
  return `/1471000/MdcinGrnIdntfcInfoService${v}/getMdcinGrnIdntfcInfoList${v}`;
}

async function fetchPillPage(page: number): Promise<{ items: Record<string, unknown>[]; total: number }> {
  // 페이지별 3회 재시도 — 한 페이지의 일시적 타임아웃이 전체 로딩을 무산시키지 않도록
  for (let attempt = 1; ; attempt++) {
    try {
      const text = await request(pillApiPath(), { type: "json", numOfRows: 500, pageNo: page }, 20_000);
      const doc = JSON.parse(text);
      if (doc?.header && String(doc.header.resultCode) !== "00") {
        throw new Error(`공공데이터포털 오류: ${doc.header.resultMsg ?? doc.header.resultCode}`);
      }
      return {
        items: asArray<Record<string, unknown>>(doc?.body?.items),
        total: Number(doc?.body?.totalCount ?? 0),
      };
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 1_000 * attempt));
    }
  }
}

function refreshPillDb(): Promise<Record<string, unknown>[]> {
  if (pillLoading) return pillLoading;
  pillLoading = (async () => {
    try {
      // 1페이지로 totalCount 확보 → 나머지 페이지를 동시성 제한 배치로 병렬 로딩
      const first = await fetchPillPage(1);
      const all = [...first.items];
      const pageCount = Math.min(Math.ceil(first.total / 500), 60);
      for (let start = 2; start <= pageCount; start += PILL_PAGE_CONCURRENCY) {
        const batch: Promise<{ items: Record<string, unknown>[]; total: number }>[] = [];
        for (let p = start; p < start + PILL_PAGE_CONCURRENCY && p <= pageCount; p++) {
          batch.push(fetchPillPage(p));
        }
        const results = await Promise.all(batch);
        for (const r of results) all.push(...r.items);
      }
      pillDb = all;
      pillDbAt = Date.now();
      return all;
    } finally {
      pillLoading = null;
    }
  })();
  return pillLoading;
}

/** 캐시가 오래됐으면 백그라운드 갱신을 트리거(비차단). 최초 로딩 Promise가 있으면 그것을 반환. */
export function ensurePillDbFresh(): Promise<Record<string, unknown>[]> | null {
  if (!pillLoading && Date.now() - pillDbAt > PILL_REFRESH) {
    const p = refreshPillDb();
    p.catch(() => {}); // 백그라운드 실패는 삼킴(다음 접근 시 재시도)
    return p;
  }
  return pillLoading;
}

/** 현재 메모리에 있는 DB(없으면 null). stale-while-revalidate의 즉시 반환용. */
export function getPillDbNow(): Record<string, unknown>[] | null {
  return pillDb;
}

/** 서버 시작 시 사전 로딩 및 최초 접근용 — 데이터가 없으면 로딩 완료까지 대기. */
export async function loadPillDb(): Promise<Record<string, unknown>[]> {
  if (pillDb) {
    void ensurePillDbFresh();
    return pillDb;
  }
  return refreshPillDb();
}

// ---------- 지역명 정규화 ----------

const SIDO_MAP: Record<string, string> = {
  서울: "서울특별시",
  부산: "부산광역시",
  대구: "대구광역시",
  인천: "인천광역시",
  광주: "광주광역시",
  대전: "대전광역시",
  울산: "울산광역시",
  세종: "세종특별자치시",
  경기: "경기도",
  강원: "강원특별자치도",
  충북: "충청북도",
  충남: "충청남도",
  전북: "전북특별자치도",
  전남: "전라남도",
  경북: "경상북도",
  경남: "경상남도",
  제주: "제주특별자치도",
};

/** "서울", "서울시", "서울특별시" 등을 공공 API가 요구하는 정식 시도명으로 변환 */
export function normalizeSido(input: string): string {
  const s = input.trim();
  if (Object.values(SIDO_MAP).includes(s)) return s;
  for (const [short, full] of Object.entries(SIDO_MAP)) {
    if (s.startsWith(short)) return full;
  }
  return s;
}

// ---------- KST 시간 유틸 ----------

export interface KstNow {
  /** E-Gen 진료요일 코드: 1(월)~7(일), 8(공휴일) */
  dayCode: number;
  dayName: string;
  /** HHMM 정수 (예: 1430) */
  hhmm: number;
  display: string;
}

export function kstNow(): KstNow {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const dayNames: Record<string, number> = { 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6, 일: 7 };
  const dayCode = dayNames[parts.weekday] ?? 1;
  const hour = Number(parts.hour) % 24;
  return {
    dayCode,
    dayName: parts.weekday,
    hhmm: hour * 100 + Number(parts.minute),
    display: `${parts.year}-${parts.month}-${parts.day}(${parts.weekday}) ${String(hour).padStart(2, "0")}:${parts.minute} KST`,
  };
}

/**
 * dutyTime 문자열("0900", "2530" 등) 기준 현재 영업 여부 판정.
 * 마감이 자정을 넘는 경우(예: 09:00~02:00, "2530"처럼 24 초과 표기 포함)를 처리한다.
 */
export function isOpenNow(openStr: unknown, closeStr: unknown, nowHhmm: number): boolean {
  const open = parseHhmm(openStr);
  let close = parseHhmm(closeStr);
  if (open === undefined || close === undefined) return false;
  if (close <= open) close += 2400; // 자정 넘김
  let now = nowHhmm;
  if (now < open) now += 2400;
  return now >= open && now <= close;
}

function parseHhmm(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).replace(/[^0-9]/g, "");
  if (s.length < 3) return undefined;
  return Number(s.padStart(4, "0").slice(0, 4));
}

export function formatTime(v: unknown): string {
  if (v === undefined || v === null || v === "") return "정보없음";
  const s = String(v).padStart(4, "0");
  return `${s.slice(0, 2)}:${s.slice(2, 4)}`;
}
