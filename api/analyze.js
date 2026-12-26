'use strict';

const crypto = require('crypto');

/**
 * 교통사고 과실비율 AI 자동 판독 API (Vercel Serverless Function)
 *
 * POST /api/analyze
 *   body: {
 *     aFrames: [{ timestamp, dataUrl }],   // A차량(본인·기준) 블랙박스에서 추출한 장면 (시간순)
 *     bFrames: [{ timestamp, dataUrl }],   // B차량(상대) 블랙박스 장면 (선택)
 *     photos:  [{ label, dataUrl }],       // 현장·파손 사진 (선택, 최대 4장)
 *     narrative: string,                   // 사고 경위 · 의뢰인 진술
 *     accidentTypeHint: string,            // 사용자가 고른 사고 유형 (참고용)
 *     placeHint: string                    // 사고 장소·도로 환경 메모 (참고용)
 *   }
 *
 * 환경변수 GEMINI_API_KEY 는 Vercel 암호화 Environment Variable 로만 보관합니다.
 * 키 값은 어떤 응답·로그·오류 메시지에도 담지 않습니다.
 */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
// 2026-12 기준 이 API 키에서 동작 확인된 최신 Flash-Lite 모델.
// (gemini-2.5-flash 는 신규 사용자에게 제공 종료 안내가 내려오고, 일반 Flash 모델은 응답 지연이 커서 Lite 를 기본으로 쓴다.)
const PRIMARY_MODEL = process.env.GEMINI_PRIMARY_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.1-flash-lite';
const MAX_BODY_CHARS = 4.2 * 1024 * 1024; // Vercel 4.5MB 요청 제한보다 조금 아래
const MAX_FRAMES_PER_SIDE = 12;
const MAX_PHOTOS = 4;
const MODEL_TIMEOUT_MS = 48000;

/* ============================================================================
 * 무료 AI 분석 하루 5회 제한 (한국시간 Asia/Seoul 자정 YYYY-MM-DD 기준)
 *
 * [정직한 기술 메모]
 * Vercel 서버리스는 인스턴스마다 메모리가 따로이고, 콜드 스타트 때 이 프로세스
 * 메모리(Map)가 초기화된다. 그래서 이 MVP 제한기는 일반 사용자의 반복 사용과
 * 단순 매크로 반복 호출을 추가 비용 0원으로 즉시 막아 주지만, 모든 서버리스
 * 인스턴스에 걸친 '전역(global) 엄격 제한'은 아니다.
 * -> 트래픽이 늘어 전역 제한이 필요해지면 아래 DAILY_STORE(Map) 자리만
 *    Upstash Redis / Cloudflare KV 같은 공유 저장소로 바꾸면 된다.
 * 보조 수단으로, HMAC 서명된 HttpOnly 쿠키(tfa_daily=날짜.횟수.서명)의 횟수도
 * 함께 읽어 둘 중 '더 많이 쓴 쪽'을 적용한다. (쿠키가 없거나 위조돼도 IP Map
 * 횟수는 절대 줄어들지 않는다.)
 * ========================================================================== */
const DAILY_LIMIT = 5;
const BURST_COOLDOWN_MS = 10000; // 같은 IP에서 10초 안에 연속 호출하면 차단 (횟수 차감 없음)
const DAILY_COOKIE_NAME = 'tfa_daily';
const DAILY_LIMIT_CODE = 'DAILY_LIMIT_REACHED';
const DAILY_LIMIT_MESSAGE = '오늘 무료 AI 분석 5회를 모두 사용했습니다. 내일 다시 이용하시거나, 급한 사고는 교통사고감정사 배영근(010-5248-7014)으로 직접 문의해 주세요.';
// 모듈이 다시 로드돼도 같은 인스턴스 안에서는 카운트를 유지한다.
const DAILY_STORE = (globalThis.__tfaDailyStore = globalThis.__tfaDailyStore || new Map());
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function kstDateKey(ms) {
  const d = new Date((ms == null ? Date.now() : ms) + KST_OFFSET_MS);
  const p = n => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

function msUntilNextKstMidnight(ms) {
  const now = ms == null ? Date.now() : ms;
  const d = new Date(now + KST_OFFSET_MS);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - KST_OFFSET_MS;
  return Math.max(1000, next - now);
}

function getClientIp(req) {
  const h = (req && req.headers) || {};
  const xff = h['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim().toLowerCase();
  const xreal = h['x-real-ip'];
  if (typeof xreal === 'string' && xreal.trim()) return xreal.trim().toLowerCase();
  const sock = req && req.socket && req.socket.remoteAddress;
  return sock ? String(sock).toLowerCase() : 'unknown';
}

function parseCookies(req) {
  const raw = (req && req.headers && req.headers.cookie) || '';
  const out = {};
  raw.split(';').forEach(pair => {
    const i = pair.indexOf('=');
    if (i < 0) return;
    const k = pair.slice(0, i).trim();
    if (!k) return;
    let v = pair.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch (e) { /* keep raw */ }
    out[k] = v;
  });
  return out;
}

function dailyCookieSecret() {
  return process.env.LIMIT_COOKIE_SECRET || process.env.GEMINI_API_KEY || 'tfa-daily-local-dev';
}

function dailyCookieSig(dateKey, count, secret) {
  return crypto.createHmac('sha256', secret)
    .update('tfa_daily_v1|' + dateKey + '|' + count)
    .digest('base64url')
    .slice(0, 22);
}

function readDailyCookieCount(req, todayKey, secret) {
  const c = parseCookies(req)[DAILY_COOKIE_NAME];
  if (!c) return 0;
  const parts = c.split('.');
  if (parts.length !== 3) return 0;
  const d = parts[0], nStr = parts[1], sig = parts[2];
  if (d !== todayKey) return 0; // 다른 날짜의 쿠키는 무시 (자정에 자동 초기화)
  const n = parseInt(nStr, 10);
  if (!Number.isInteger(n) || n < 0 || n > DAILY_LIMIT) return 0;
  const expect = dailyCookieSig(d, n, secret);
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return 0;
  return n;
}

function buildDailyCookie(dateKey, count, secret) {
  const sig = dailyCookieSig(dateKey, count, secret);
  const maxAge = Math.ceil(msUntilNextKstMidnight(Date.now()) / 1000) + 3600;
  return DAILY_COOKIE_NAME + '=' + encodeURIComponent(dateKey + '.' + count + '.' + sig) +
    '; Max-Age=' + maxAge + '; Path=/; HttpOnly; SameSite=Lax; Secure';
}

function pruneDailyStore(todayKey) {
  for (const key of DAILY_STORE.keys()) {
    if (key.slice(0, 10) !== todayKey) DAILY_STORE.delete(key);
  }
  // 비정상적으로 커지면 가장 먼저 들어온 항목부터 정리
  if (DAILY_STORE.size > 5000) {
    const excess = DAILY_STORE.size - 5000;
    let i = 0;
    for (const key of DAILY_STORE.keys()) {
      DAILY_STORE.delete(key);
      if (++i >= excess) break;
    }
  }
}

function quotaSnapshot(req) {
  const now = Date.now();
  const todayKey = kstDateKey(now);
  pruneDailyStore(todayKey);
  const ip = getClientIp(req);
  const storeKey = todayKey + ':' + ip;
  const entry = DAILY_STORE.get(storeKey) || { count: 0, lastAt: 0 };
  const cookieCount = readDailyCookieCount(req, todayKey, dailyCookieSecret());
  const used = Math.min(DAILY_LIMIT, Math.max(entry.count || 0, cookieCount));
  return { now, todayKey, storeKey, entry, used, remaining: Math.max(0, DAILY_LIMIT - used) };
}

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING', description: '한 줄 결론 (한국어, 60자 내외)' },
    faultA: { type: 'INTEGER', description: 'A차량(기준 차량) 과실 비율 0~100 정수' },
    faultB: { type: 'INTEGER', description: 'B차량(상대 차량) 과실 비율 0~100 정수. faultA와 합이 100' },
    confidence: { type: 'STRING', enum: ['높음', '보통', '낮음'] },
    contactStatus: { type: 'STRING', enum: ['접촉 확인', '비접촉 정황', '미확인'] },
    sameIncidentCheck: {
      type: 'OBJECT',
      description: 'A차량 프레임과 B차량 프레임이 같은 사고로 보이는지 비교한 결과',
      properties: {
        verdict: { type: 'STRING', enum: ['일치', '불일치 가능', '확인 불가'] },
        note: { type: 'STRING' }
      },
      required: ['verdict', 'note'],
      propertyOrdering: ['verdict', 'note']
    },
    accidentType: { type: 'STRING', description: '예상 사고 유형 (예: 동일 방향 진로변경 사고)' },
    timeline: {
      type: 'ARRAY',
      description: '프레임 타임스탬프 기준 사고 전개 (3~8개)',
      items: {
        type: 'OBJECT',
        properties: {
          time: { type: 'STRING', description: '프레임 타임스탬프 또는 구간 (예: 00:07)' },
          label: { type: 'STRING', description: '짧은 단계 제목' },
          detail: { type: 'STRING', description: '그 시점에 화면에서 확인된 사실' }
        },
        required: ['time', 'label', 'detail'],
        propertyOrdering: ['time', 'label', 'detail']
      }
    },
    keyEvidence: {
      type: 'ARRAY',
      description: '사진에서 직접 확인한 사실적 근거',
      items: { type: 'STRING' }
    },
    legalBasis: {
      type: 'ARRAY',
      description: '도로교통법 조문·과실비율 인정기준·판례 요지 (3~6개)',
      items: { type: 'STRING' }
    },
    unverifiedPoints: {
      type: 'ARRAY',
      description: '이 장면만으로 확인할 수 없는 사항 (번호판·방향지시등·접촉·속도 등)',
      items: { type: 'STRING' }
    },
    expertChecklist: {
      type: 'ARRAY',
      description: '교통사고감정사가 보험사·법원 제출 전 추가로 확인할 항목',
      items: { type: 'STRING' }
    }
  },
  required: [
    'summary', 'faultA', 'faultB', 'confidence', 'contactStatus', 'sameIncidentCheck',
    'accidentType', 'timeline', 'keyEvidence', 'legalBasis', 'unverifiedPoints', 'expertChecklist'
  ],
  propertyOrdering: [
    'summary', 'faultA', 'faultB', 'confidence', 'contactStatus', 'sameIncidentCheck',
    'accidentType', 'timeline', 'keyEvidence', 'legalBasis', 'unverifiedPoints', 'expertChecklist'
  ]
};

const DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/;

function json(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').trim().slice(0, max || 600);
}

function parseImage(item, index, kind) {
  if (!item || typeof item.dataUrl !== 'string') return null;
  const m = item.dataUrl.match(DATA_URL_RE);
  if (!m) return null;
  const mime = 'image/' + (m[1] === 'jpg' ? 'jpeg' : m[1]);
  const data = m[2].replace(/\s+/g, '');
  if (data.length < 64) return null;
  const timestamp = kind === 'photo'
    ? cleanText(item.label || ('사진 ' + (index + 1)), 60)
    : cleanText(item.timestamp, 30) || ('프레임 ' + (index + 1));
  return { mime, data, timestamp };
}

function isAllowedOrigin(req) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true; // 서버 간 호출·curl 테스트 허용
  try {
    const host = new URL(origin).hostname;
    const selfHost = (req.headers.host || '').split(':')[0];
    if (host === selfHost) return true;
    if (host.endsWith('.vercel.app')) return true;
    if (host.endsWith('.github.io')) return true;
    if (host === 'localhost' || host === '127.0.0.1') return true;
    return false;
  } catch (e) {
    return false;
  }
}

function buildPrompt({ aFrames, bFrames, photos, narrative, accidentTypeHint, placeHint }) {
  const aTimes = aFrames.map(f => f.timestamp).join(', ') || '(없음)';
  const bTimes = bFrames.map(f => f.timestamp).join(', ') || '(없음)';
  const photoLabels = photos.map(p => p.timestamp).join(', ') || '(없음)';

  return [
    '당신은 대한민국 교통사고감정사(교통사고 과실비율 판독 전문가)의 판독을 돕는 AI 분석관입니다.',
    '아래에 A차량(본인·기준 차량) 블랙박스 영상에서 시간순으로 추출한 장면 사진, B차량(상대) 영상 장면(있으면), 현장·파손 사진, 의뢰인 진술이 주어집니다.',
    '이를 근거로 「자동차사고 과실비율 인정기준」(손해보험협회)과 대한민국 도로교통법·판례에 비추어 과실비율 1차 분석서를 JSON으로 작성하세요.',
    '',
    '[반드시 지킬 원칙 — 과학수사 감정의 엄격한 정직성]',
    '1. 사진에서 직접 확인한 사실만 keyEvidence에 적으세요. 번호판·간판·차종 등 흐릿하거나 가려진 글자는 절대 추측해서 읽지 말고, 필요하면 unverifiedPoints에 적으세요.',
    '2. 방향지시등 점등, 접촉 여부, 정확한 속도, 안전거리(m), 신호 색, 운전자 시선처럼 사진만으로 확정할 수 없는 것은 단정하지 말고 unverifiedPoints에 적으세요.',
    '3. B차량 영상이 없으면 B차량의 시점·행동은 A영상에 보이는 범위에서만 판단하고 그 한계를 밝히세요. B차량 영상이 없으면 sameIncidentCheck.verdict는 "확인 불가", note에는 "B차량 영상 미제공"이라고 적으세요.',
    '4. sameIncidentCheck는 A와 B 프레임이 같은 장소·차량·상황(같은 사고)인지 비교한 결과입니다. 날씨·도로구조·차량이 뚜렷이 다르면 "불일치 가능"으로 하고 그 근거를 note에 적으세요.',
    '5. faultA, faultB는 0~100 정수이고 합이 정확히 100이어야 합니다. A는 A차량(첫 번째 영상 제공 차량) 기준, B는 상대 차량입니다. 진로변경·신호위반·중앙선 침범 등 명백한 위반이 있으면 그 차량의 과실을 높게 잡고, 영상이 빈약하면 신중한 중간값과 낮은 confidence를 주세요.',
    '6. timeline의 time은 제공된 프레임 타임스탬프(예: 00:07)를 쓰고, 프레임 사이 구간은 "약 00:05~00:08"처럼 표현하세요.',
    '7. legalBasis는 도로교통법 조문과 「자동차사고 과실비율 인정기준」 항목·판례 요지를 3~6개로 간결히 적으세요. 아래에 적힌 조문만 인용하고, 확실하지 않으면 조문 번호 없이 원칙만 쓰세요.',
    '   · 도로교통법 제5조 신호·지시에 따를 의무 / 제13조③ 중앙선 침범 금지 / 제14조⑤ 진로변경 금지장소 / 제18조 횡단·유턴·후진 금지 / 제19조① 안전거리 확보 / 제19조③ 진로변경 금지(진로변경 시 안전확인) / 제19조④ 급제동 금지 / 제20조 진로 양보의무 / 제26조 교통정리 없는 교차로 양보 / 제38조① 차의 신호(방향지시기) / 제46조의3 난폭운전 금지 / 제48조① 안전운전 의무',
    '8. expertChecklist는 교통사고감정사·보험사·법원 제출 전 사람이 추가로 확인해야 할 항목(원본 영상 프레임 단위 판독, 차량 손상 부위 대조, 블랙박스 시각·GPS, 상대 진술, 보험사 과실비율 조정 등)을 4~7개 적으세요.',
    '9. 모든 출력은 한국어로, 개조식(명사형 종결)으로 간결하게 쓰세요.',
    '10. 이 분석은 참고용 1차 추정이며 법적 효력이 있는 감정서가 아닙니다. summary에 그 취지를 과장 없이 반영하세요.',
    '11. 응답은 지정된 JSON 스키마에 맞는 JSON 객체 하나만 출력하세요. 설명 문장이나 코드 펜스를 붙이지 마세요.',
    '',
    '[사건 정보]',
    '- 의뢰인 진술: ' + (narrative || '(미입력)'),
    '- 사고 장소·도로 환경(입력): ' + (placeHint || '(미입력)'),
    '- 사용자가 고른 사고유형(참고용, 틀릴 수 있음): ' + (accidentTypeHint || '(미선택)'),
    '- A차량 프레임: ' + aFrames.length + '장 (타임스탬프: ' + aTimes + ')',
    '- B차량 프레임: ' + bFrames.length + '장 (타임스탬프: ' + bTimes + ')',
    '- 현장·파손 사진: ' + photos.length + '장 (' + photoLabels + ')',
    '',
    '아래 이미지 순서: A차량 프레임 → B차량 프레임 → 현장·파손 사진. 각 이미지 앞 문장으로 구분합니다.'
  ].join('\n');
}

function buildParts(prompt, aFrames, bFrames, photos) {
  const parts = [{ text: prompt }];
  aFrames.forEach((f, i) => {
    parts.push({ text: '[A차량 프레임 ' + (i + 1) + ' · ' + f.timestamp + ']' });
    parts.push({ inlineData: { mimeType: f.mime, data: f.data } });
  });
  bFrames.forEach((f, i) => {
    parts.push({ text: '[B차량 프레임 ' + (i + 1) + ' · ' + f.timestamp + ']' });
    parts.push({ inlineData: { mimeType: f.mime, data: f.data } });
  });
  photos.forEach((p, i) => {
    parts.push({ text: '[현장·파손 사진 ' + (i + 1) + ' · ' + p.timestamp + ']' });
    parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
  });
  return parts;
}

async function callGemini(model, apiKey, parts) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
  try {
    const r = await fetch(GEMINI_BASE + '/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.2,
          topP: 0.9,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA
        },
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' }
        ]
      }),
      signal: controller.signal
    });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch (e) { body = null; }
    return { status: r.status, ok: r.ok, body, raw: text };
  } catch (e) {
    const aborted = e && e.name === 'AbortError';
    return { status: aborted ? 504 : 599, ok: false, body: null, raw: '', networkError: aborted ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

function extractJsonText(apiBody) {
  if (!apiBody) return '';
  const cand = apiBody.candidates && apiBody.candidates[0];
  if (!cand) return '';
  const parts = (cand.content && cand.content.parts) || [];
  return parts.map(p => (typeof p.text === 'string' ? p.text : '')).join('').trim();
}

function parseReportJson(text) {
  if (!text) return null;
  let t = text.trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try { return JSON.parse(t); } catch (e) { /* fall through */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch (e) { /* fall through */ }
  }
  return null;
}

function strList(v, maxItems, maxLen) {
  if (!Array.isArray(v)) return [];
  return v
    .map(x => (typeof x === 'string' ? x : (x && typeof x === 'object' ? JSON.stringify(x) : '')))
    .map(x => cleanText(x, maxLen || 400))
    .filter(Boolean)
    .slice(0, maxItems);
}

function normalizeReport(raw) {
  const confidenceMap = { '높음': '높음', '보통': '보통', '낮음': '낮음', 'high': '높음', 'medium': '보통', 'low': '낮음' };
  const contactMap = { '접촉 확인': '접촉 확인', '비접촉 정황': '비접촉 정황', '미확인': '미확인' };
  const verdictMap = {
    '일치': '일치', '불일치 가능': '불일치 가능', '확인 불가': '확인 불가',
    '같은 사고': '일치', '다른 사고 가능': '불일치 가능', '다른 사고 가능성': '불일치 가능', '판단 불가': '확인 불가'
  };

  let a = Math.round(Number(raw.faultA));
  let b = Math.round(Number(raw.faultB));
  if (!Number.isFinite(a) && !Number.isFinite(b)) { a = 50; b = 50; }
  else if (!Number.isFinite(a)) a = 100 - b;
  else if (!Number.isFinite(b)) b = 100 - a;
  a = Math.max(0, Math.min(100, a));
  b = Math.max(0, Math.min(100, b));
  if (a + b !== 100) { b = 100 - a; } // A 기준으로 합 100에 맞춤

  const sic = (raw.sameIncidentCheck && typeof raw.sameIncidentCheck === 'object') ? raw.sameIncidentCheck : {};
  const verdictRaw = cleanText(sic.verdict || raw.sameIncidentCheck || '', 40);
  const verdict = verdictMap[verdictRaw] || '확인 불가';

  const timeline = (Array.isArray(raw.timeline) ? raw.timeline : [])
    .map(it => ({
      time: cleanText(it && it.time, 30),
      label: cleanText(it && it.label, 80),
      detail: cleanText(it && it.detail, 400)
    }))
    .filter(it => it.detail || it.label)
    .slice(0, 10);

  return {
    summary: cleanText(raw.summary, 400) || '요약을 생성하지 못했습니다.',
    faultA: a,
    faultB: b,
    confidence: confidenceMap[cleanText(raw.confidence, 20)] || '보통',
    contactStatus: contactMap[cleanText(raw.contactStatus, 20)] || '미확인',
    sameIncidentCheck: { verdict, note: cleanText(sic.note, 300) },
    accidentType: cleanText(raw.accidentType, 120) || '미분류',
    timeline,
    keyEvidence: strList(raw.keyEvidence, 10, 400),
    legalBasis: strList(raw.legalBasis, 8, 400),
    unverifiedPoints: strList(raw.unverifiedPoints, 12, 400),
    expertChecklist: strList(raw.expertChecklist, 10, 400)
  };
}

function isRetryableStatus(s) {
  // 404 = 모델 제공 종료/미지원 → 다른 모델로 폴백
  return s === 404 || s === 429 || s === 500 || s === 502 || s === 503 || s === 504 || s === 599;
}

function geminiErrorSummary(result, model) {
  const err = result && result.body && result.body.error;
  const status = err && (err.status || err.code);
  return { model, httpStatus: result && result.status, apiStatus: status || null, message: cleanText(err && err.message, 160) };
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    if (!req || typeof req.on !== 'function') return resolve('');
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.length;
      if (size > MAX_BODY_CHARS + 1024) {
        const err = new Error('too_large');
        err.code = 'TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', err => reject(err));
  });
}

module.exports = async function handler(req, res) {
  if (req.method === 'GET') {
    // 화면 로드 시 '오늘 남은 횟수'만 읽어 가는 경량 조회 (상태를 바꾸지 않음)
    if (!isAllowedOrigin(req)) {
      return json(res, 403, { ok: false, error: '허용되지 않은 출처에서의 요청입니다.' });
    }
    const q = quotaSnapshot(req);
    return json(res, 200, {
      ok: true,
      dailyLimit: DAILY_LIMIT,
      remainingToday: q.remaining,
      usedToday: q.used,
      date: q.todayKey,
      resetsAt: new Date(q.now + msUntilNextKstMidnight(q.now)).toISOString()
    });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return json(res, 405, { ok: false, error: 'GET(남은 횟수 조회) · POST(분석) 요청만 지원합니다.' });
  }
  if (!isAllowedOrigin(req)) {
    return json(res, 403, { ok: false, error: '허용되지 않은 출처에서의 요청입니다.' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return json(res, 500, { ok: false, error: '서버에 AI 판독 키(GEMINI_API_KEY)가 설정되어 있지 않습니다. 관리자 설정을 확인해 주세요.' });
  }

  // ---- 요청 본문 읽기/검증 ----
  const cl = Number(req.headers && req.headers['content-length']);
  if (Number.isFinite(cl) && cl > MAX_BODY_CHARS) {
    return json(res, 413, { ok: false, error: '요청 용량이 너무 큽니다(약 3.5MB 이하). 장면 수를 줄여 다시 시도해 주세요.' });
  }
  let body = req.body;
  if (body === undefined || body === null || body === '') {
    if (req.readable && typeof req.on === 'function') {
      try {
        body = await readRawBody(req);
      } catch (e) {
        if (e && e.code === 'TOO_LARGE') return json(res, 413, { ok: false, error: '요청 용량이 너무 큽니다(약 3.5MB 이하). 장면 수를 줄여 다시 시도해 주세요.' });
        return json(res, 400, { ok: false, error: '요청 본문을 읽지 못했습니다.' });
      }
    }
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (body.length > MAX_BODY_CHARS) return json(res, 413, { ok: false, error: '요청 용량이 너무 큽니다(약 3.5MB 이하). 장면 수를 줄여 다시 시도해 주세요.' });
    try { body = JSON.parse(body); } catch (e) { return json(res, 400, { ok: false, error: '요청 본문(JSON)을 읽지 못했습니다.' }); }
  }
  if (!body || typeof body !== 'object') return json(res, 400, { ok: false, error: '요청 본문이 비어 있습니다.' });

  const serializedLen = JSON.stringify(body).length;
  if (serializedLen > MAX_BODY_CHARS) {
    return json(res, 413, { ok: false, error: '요청 용량이 너무 큽니다(약 3.5MB 이하). 장면 수를 줄여 다시 시도해 주세요.' });
  }

  const narrative = cleanText(body.narrative, 1500);
  const accidentTypeHint = cleanText(body.accidentTypeHint, 200);
  const placeHint = cleanText(body.placeHint, 300);

  const aFrames = (Array.isArray(body.aFrames) ? body.aFrames : []).slice(0, MAX_FRAMES_PER_SIDE).map((f, i) => parseImage(f, i, 'frame')).filter(Boolean);
  const bFrames = (Array.isArray(body.bFrames) ? body.bFrames : []).slice(0, MAX_FRAMES_PER_SIDE).map((f, i) => parseImage(f, i, 'frame')).filter(Boolean);
  const photos = (Array.isArray(body.photos) ? body.photos : []).slice(0, MAX_PHOTOS).map((p, i) => parseImage(p, i, 'photo')).filter(Boolean);

  if (aFrames.length + bFrames.length + photos.length === 0 && narrative.length < 10) {
    return json(res, 400, { ok: false, error: '분석할 블랙박스 장면·사진이 없고 진술도 짧습니다. 영상을 올리거나 사고 경위를 10자 이상 적어 주세요.' });
  }

  const totalBase64 = [...aFrames, ...bFrames, ...photos].reduce((s, f) => s + f.data.length, 0);
  if (totalBase64 > 4.0 * 1024 * 1024) {
    return json(res, 413, { ok: false, error: '이미지 용량 합이 너무 큽니다. 구간을 좁혀 장면 수를 줄여 다시 시도해 주세요.' });
  }

  // ---- 하루 5회 무료 분석 제한 (IP Map + 서명 쿠키 중 더 많이 쓴 쪽) ----
  // 유효하지 않은 요청(400·413)은 여기까지 오지 않으므로 횟수를 차감하지 않는다.
  const q = quotaSnapshot(req);
  const now = q.now;
  const todayKey = q.todayKey;
  const storeKey = q.storeKey;
  const prevEntry = { count: q.entry.count || 0, lastAt: q.entry.lastAt || 0 };

  if (q.used >= DAILY_LIMIT) {
    res.setHeader('Set-Cookie', buildDailyCookie(todayKey, q.used, dailyCookieSecret()));
    return json(res, 429, {
      ok: false,
      error: DAILY_LIMIT_MESSAGE,
      code: DAILY_LIMIT_CODE,
      dailyLimit: DAILY_LIMIT,
      remainingToday: 0,
      resetsAt: new Date(now + msUntilNextKstMidnight(now)).toISOString()
    });
  }

  if (prevEntry.lastAt && now - prevEntry.lastAt < BURST_COOLDOWN_MS) {
    const waitSec = Math.max(1, Math.ceil((BURST_COOLDOWN_MS - (now - prevEntry.lastAt)) / 1000));
    res.setHeader('Retry-After', String(waitSec));
    return json(res, 429, {
      ok: false,
      error: '요청이 너무 빠릅니다. ' + waitSec + '초 뒤에 다시 시도해 주세요.',
      code: 'TOO_FAST',
      retryAfterSeconds: waitSec,
      dailyLimit: DAILY_LIMIT,
      remainingToday: q.remaining
    });
  }

  // 슬롯 선점(1회 사용 예약). AI 호출이 실패하면 아래 releaseQuota()로 되돌린다.
  const usedEntry = { count: q.used + 1, lastAt: now };
  DAILY_STORE.set(storeKey, usedEntry);
  const remainingAfter = Math.max(0, DAILY_LIMIT - usedEntry.count);
  const releaseQuota = () => {
    const cur = DAILY_STORE.get(storeKey);
    if (!cur || cur.lastAt !== now) return;
    if (prevEntry.count <= 0 && !prevEntry.lastAt) DAILY_STORE.delete(storeKey);
    else DAILY_STORE.set(storeKey, prevEntry);
  };

  const prompt = buildPrompt({ aFrames, bFrames, photos, narrative, accidentTypeHint, placeHint });
  const parts = buildParts(prompt, aFrames, bFrames, photos);

  // ---- Gemini 호출 (기본 모델 → 한도/과부하 시 Lite 폴백) ----
  const attempts = [];
  let result = await callGemini(PRIMARY_MODEL, apiKey, parts);
  attempts.push(geminiErrorSummary(result, PRIMARY_MODEL));

  if (!result.ok && isRetryableStatus(result.status) && FALLBACK_MODEL !== PRIMARY_MODEL) {
    result = await callGemini(FALLBACK_MODEL, apiKey, parts);
    attempts.push(geminiErrorSummary(result, FALLBACK_MODEL));
  }

  if (!result.ok) {
    const status = result.status;
    releaseQuota(); // AI 서버 오류·혼잡은 사용자의 무료 횟수를 차감하지 않는다.
    if (status === 429 || status === 503) {
      return json(res, 429, { ok: false, error: 'AI 판독 서버가 지금 혼잡하거나 무료 사용 한도에 걸렸습니다. 1분 정도 뒤 다시 시도해 주세요.', attempts, dailyLimit: DAILY_LIMIT, remainingToday: q.remaining });
    }
    if (status === 400 || status === 401 || status === 403) {
      return json(res, 502, { ok: false, error: 'AI 판독 서버 인증 또는 요청 형식에 문제가 있습니다. 관리자에게 알려 주세요.', attempts, dailyLimit: DAILY_LIMIT, remainingToday: q.remaining });
    }
    if (status === 504) {
      return json(res, 504, { ok: false, error: 'AI 판독 시간이 초과되었습니다. 장면 수를 줄이거나 잠시 후 다시 시도해 주세요.', attempts, dailyLimit: DAILY_LIMIT, remainingToday: q.remaining });
    }
    return json(res, 502, { ok: false, error: 'AI 판독 서버 호출에 실패했습니다. 잠시 후 다시 시도해 주세요.', attempts, dailyLimit: DAILY_LIMIT, remainingToday: q.remaining });
  }

  const text = extractJsonText(result.body);
  if (!text) {
    const block = result.body && result.body.promptFeedback && result.body.promptFeedback.blockReason;
    releaseQuota();
    return json(res, 502, {
      ok: false,
      error: block ? 'AI가 이 이미지·내용을 안전 정책상 판독하지 못했습니다.' : 'AI가 빈 응답을 보냈습니다. 다시 시도해 주세요.',
      attempts,
      dailyLimit: DAILY_LIMIT,
      remainingToday: q.remaining
    });
  }

  const raw = parseReportJson(text);
  if (!raw) {
    releaseQuota();
    return json(res, 502, { ok: false, error: 'AI 응답을 분석서 형식으로 읽지 못했습니다. 다시 시도해 주세요.', attempts, dailyLimit: DAILY_LIMIT, remainingToday: q.remaining });
  }

  const report = normalizeReport(raw);
  const usedModel = (result.body && result.body.modelVersion) ? String(result.body.modelVersion) : '';
  const usage = (result.body && result.body.usageMetadata) || {};

  // 성공: 오늘 사용 횟수를 서명 쿠키에 내려 보내 브라우저·새 인스턴스에서도 보조 확인
  res.setHeader('Set-Cookie', buildDailyCookie(todayKey, usedEntry.count, dailyCookieSecret()));

  return json(res, 200, {
    ok: true,
    report,
    remainingToday: remainingAfter,
    dailyLimit: DAILY_LIMIT,
    meta: {
      model: usedModel || PRIMARY_MODEL,
      requestedModel: attempts.length > 1 ? FALLBACK_MODEL : PRIMARY_MODEL,
      fallbackUsed: attempts.length > 1,
      frames: { a: aFrames.length, b: bFrames.length, photos: photos.length },
      usage: {
        promptTokens: usage.promptTokenCount || null,
        outputTokens: usage.candidatesTokenCount || null,
        totalTokens: usage.totalTokenCount || null
      },
      generatedAt: new Date().toISOString()
    }
  });
};
