'use strict';

const crypto = require('crypto');

/**
 * 교통사고 과실비율 AI 자동 판독 API (Vercel Serverless Function)
 *
 * POST /api/analyze
 *   body: {
 *     aFrames: [{ timestamp, dataUrl }],   // A차량(본인·기준) 블랙박스 영상의 주 채널 장면 (시간순)
 *     bFrames: [{ timestamp, dataUrl }],   // B차량(상대) 블랙박스 주 채널 장면 (선택)
 *     wFrames: [{ timestamp, dataUrl }],   // 목격 차량·CCTV(제3자 시점) 주 채널 장면 (선택)
 *     aAngle, bAngle, wAngle: string,     // 주 채널 촬영 각도: 전방|후방|좌측|우측|페달|기타 (기본 전방 · role W는 '페달' 불가 → '기타'로 보정)
 *     extraChannels: [{ role: 'A'|'B'|'W', angle: '후방'|'좌측'|'우측'|'페달'|'기타', frames: [{ timestamp, dataUrl }] }],
 *                                          // 페달 각도는 A·B 당사자 차량 블랙박스 전용 — role W의 '페달'은 '기타'로 보정
 *                                          // 추가 각도 채널 (선택 · 영상 채널 합계 최대 5개 · 영상 장면 합계 최대 12장)
 *     photos:  [{ label, dataUrl, roleTag }], // 현장·파손 사진 (선택, 최대 4장 · roleTag: 미분류|A차|B차|C차·제3|보행자|현장)
 *     audioEvents: [{ role, angle, startSec, endSec, peak, ratio, clipped }], // 오디오 충격음 실측 구간(브라우저 Web Audio 파형 분석 · 기기 안 · 전체 최대 5개)
 *                                          // 최상위 audioEvents · channels[].audioEvents · extraChannels[].audioEvents · aAudioEvents/bAudioEvents/wAudioEvents 모두 허용
 *     motionSummaries: [{ role, angle, segments: [{ startSec, endSec, label }], departureAfterStop, mostlyStationary }],
 *                                          // 구간별 주행 상태 실측(96×54 흑백 프레임 배경 변화량 기반 · 기기 안 · 채널당 최대 5구간 · label: 정차|저속 이동|주행|불명)
 *                                          // 최상위 motionSummaries · channels[].motionSummary · extraChannels[].motionSummary 허용
 *     videoClips: [{ role, angle, dataBase64, mimeType: 'video/mp4', startSec, endSec, durationSec, hasAudio }],
 *                                          // 🎬 핵심 5~6초 실영상 클립(실제 사고 전후 연속 동영상 + 오디오) — 최대 3개 · video/mp4만 허용 · base64 합계 ≤ 3.8MB · MP4 ftyp 매직 검증
 *                                          // 유효 클립이 있으면 Gemini에 inlineData(mimeType: 'video/mp4')로 직접 첨부, 그 채널 정지 장면은 최대 2장 보조로 축소
 *     narrative: string,                   // 사고 경위 · 의뢰인 진술
 *     accidentTypeHint: string,            // 사용자가 고른 사고 유형 (참고용)
 *     placeHint: string                    // 사고 장소·도로 환경 메모 (참고용)
 *   }
 *
 * aAngle·extraChannels를 빼고 기존처럼 aFrames/bFrames/wFrames만 보내도 그대로 동작한다(하위 호환 · 전부 '전방'으로 간주).
 *
 * 환경변수 GEMINI_API_KEY 는 Vercel 암호화 Environment Variable 로만 보관합니다.
 * 키 값은 어떤 응답·로그·오류 메시지에도 담지 않습니다.
 */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
// 2026-12-29 상향: 프롬프트 규칙 29(후진 역돌 vs 전진 추돌 판별)와 함께, 비전 추론이 Flash-Lite 보다 강한
// Gemini 3 Flash(gemini-3-flash-preview · AI Studio 표기 'Gemini 3 Flash')를 기본으로 쓴다.
// (AI Studio 무료 등급 한도 확인 2026-12-29: gemini-3-flash-preview 5 RPM / 250K TPM / 20 RPD · gemini-3.5-flash-lite 15 RPM / 250K TPM / 500 RPD)
// 같은 10장 실측에서 3-flash-preview 는 16.8초에 정상 응답했고, 3.8 Flash·3.6 Flash·Helium·Hydrogen 은
// 무료 등급 혼잡으로 503·타임아웃이 반복됐다. 무료 등급 일일 20회로 적으므로 실패하면 500 RPD Flash-Lite 로 자동 폴백한다.
const PRIMARY_MODEL = process.env.GEMINI_PRIMARY_MODEL || 'gemini-3-flash-preview';
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite';
// ---- 2026-12-31 2단계 구조화 판독(v2-2stage) + 대표님 전용 상위 모델 라우팅 + Google Files API ----
// 일반 방문자: GEMINI_API_KEY + PUBLIC_GEMINI_MODEL(기본 gemini-3-flash-preview) — 기존 동작 그대로.
// 대표님(ownerBypass) 또는 ENABLE_PAID_PUBLIC=1: GEMINI_PAID_API_KEY(유료 티어 키)가 설정돼 있으면
// 유료 키 + OWNER_GEMINI_MODEL(기본 gemini-2.5-pro)로 먼저 시도한다. 유료 키가 없으면 기존 무료 키·모델로 안전 폴백.
const PUBLIC_MODEL = process.env.PUBLIC_GEMINI_MODEL || PRIMARY_MODEL;
const OWNER_MODEL = process.env.OWNER_GEMINI_MODEL || 'gemini-2.5-pro';
const OWNER_MODEL_TIMEOUT_MS = 42000;          // gemini-2.5-pro(thinking) 여유 — 폴백 몫 11~12초를 남긴다
const OWNER_MODEL_MAX_OUTPUT_TOKENS = 16384;   // thinking 토큰 포함 여유(기본 8192는 thinking에서 잘릴 수 있음)
const PAID_PUBLIC_ENABLED = process.env.ENABLE_PAID_PUBLIC === '1';
const FAULT_TABLE_LIB = require('../lib/faultTable.js');
const FAULT_TABLE = FAULT_TABLE_LIB.FAULT_TABLE;
const FAULT_TABLE_KEYS = FAULT_TABLE_LIB.FAULT_TABLE_KEYS;
const faultTableEntry = FAULT_TABLE_LIB.faultTableEntry;
const FAULT_TOLERANCE_DEFAULT = FAULT_TABLE_LIB.FAULT_TOLERANCE_DEFAULT;
const PIPELINE_VERSION = 'v2-2stage';
// ---- Google Files API (원본급 영상) ----
// 대표님/유료 라우트에서만 사용: POST /api/upload-video 가 resumable 업로드 세션 URL을 발급 →
// 브라우저가 Google Files API에 직접 원본 영상(최대 20MB)을 PUT → 분석 요청에 fileUri 전달 →
// 서버가 Gemini generateContent에 fileData(fileUri + 구간 videoMetadata)로 첨부하고 분석 직후 DELETE로 즉시 삭제한다.
const FILES_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/files';
const GEMINI_FILE_URI_RE = /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/files\/([A-Za-z0-9_-]{3,128})$/;
const MAX_VIDEO_FILES = 3;
const VIDEO_FILE_MIMES = ['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp', 'video/mov'];
const VIDEO_FILE_MAX_BYTES = 20 * 1024 * 1024;
const FILE_READY_WAIT_MS = 8000;      // 영상 처리(PROCESSING) 대기 상한 — 넘으면 클립 폴백
const FILE_READY_POLL_MS = 1200;
const FILE_API_TIMEOUT_MS = 5000;
const MAX_BODY_CHARS = 4.2 * 1024 * 1024; // Vercel 4.5MB 요청 제한보다 조금 아래
const MAX_FRAMES_PER_SIDE = 12;
const MAX_VIDEO_CHANNELS = 5;        // A + B + 목격·CCTV(추가 채널 포함) 합계 영상 채널 상한
const MAX_TOTAL_VIDEO_FRAMES = 12;   // 모든 영상 채널의 장면 합계 상한 (사진 제외)
const MAX_PHOTOS = 4;
const MAX_AUDIO_EVENTS = 5;          // 오디오 충격음 실측 구간 상한(전체 · 피크(배수) 큰 순 상위 5개)
const AUDIO_EVENT_CLIP_LEVEL = 0.98; // 풀스케일 클리핑 판정(피크 진폭 0~1)
const MAX_MOTION_SEGMENTS = 5;       // 구간별 주행 상태 실측 — 채널당 구간 상한
const MAX_VIDEO_CLIPS = 3;           // 🎬 핵심 5~6초 실영상 클립 최대 3개(A·B·목격)
const MAX_VIDEO_CLIP_TOTAL_BASE64 = 3.8 * 1024 * 1024; // 클립 base64 합계 상한(Vercel 4.5MB 요청 한도 안 · 4.0MB 본문 가드)
const VIDEO_CLIP_MIMES = ['video/mp4']; // 화이트리스트 — 그 밖의 MIME은 안전 폐기
const MAX_CLIP_FRAMES_WITH_CLIP = 6;  // 클립이 있는 채널의 보조 정지 장면 상한(2026-12-31: 2→6 — 충격 전·중·후 균등 키프레임을 함께 전송·표시)
const MOTION_LABELS = ['정차', '저속 이동', '주행', '불명']; // 허용 라벨 화이트리스트(그 밖의 문자열은 '불명'으로 치환 — 임의 문구 삽입 차단)
const MODEL_TIMEOUT_MS = 48000;
// 상위 모델 1차 호출이 혼잡으로 늘어질 때도 라이트 폴백이 Vercel 60초 안에 끝나도록 호출별 시간을 나눠 쓴다.
const PRIMARY_TIMEOUT_MS = 24000;
const TOTAL_ANALYSIS_BUDGET_MS = 55000;
// 2026-12-30: 상위 모델(gemini-3-flash-preview)이 일시 503·네트워크·JSON 끊김으로 실패할 때 곧장 경량 폴백(3.5-flash-lite)으로
// 떨어지면 규칙 34(사각지대 측면 접촉 + 오디오 충격음) 판독 품질이 급락한다. 짧은 지연 후 같은 상위 모델을 1회 재시도하고,
// 그래도 실패할 때만 폴백한다(전체 55초 예산 안에서 폴백 몫 최소 11초를 남긴다).
const PRIMARY_RETRY_DELAY_MS = 900;
const PRIMARY_RETRY_TIMEOUT_MS = 20000;
const PRIMARY_RETRY_MIN_TIMEOUT_MS = 12000;
const FALLBACK_RESERVE_MS = 11000;
const ALLOWED_ANGLES = ['전방', '후방', '좌측', '우측', '페달', '기타'];
// '페달' 각도는 A·B 당사자 차량 블랙박스 전용 — 목격 차량·CCTV(W)는 제3자 시점이라 페달 영상이 될 수 없다.
const ALLOWED_ANGLES_BY_ROLE = {
  A: ALLOWED_ANGLES,
  B: ALLOWED_ANGLES,
  W: ['전방', '후방', '좌측', '우측', '기타']
};
const ROLE_ORDER = { A: 0, B: 1, W: 2 };
const ROLE_NAME = { A: 'A차량', B: 'B차량', W: '목격 차량·CCTV' };
const ROLE_SHORT = { A: 'A', B: 'B', W: '목격' };
// 단일 채널(A차량 1개 채널만 · B차량 영상 없음 · A차량 후방 등 추가 채널 없음) 조건부 참고 추정 안내문
const SINGLE_CHANNEL_NOTE = '단일 채널(전/후방 미구비) 조건부 참고 추정 — B차량 주행 경로·속도·사각지대 미확인으로 확정 불가';

// ---- 2번 수정요소 자동 체크 연동(detectedModifiers) — index.html 의 MODIFIERS 배열 id 와 정확히 일치하는 화이트리스트 ----
// (index.html 의 MODIFIERS 정의: A 12개 · B 12개 · 공통 4개 = 28개)
const MODIFIER_IDS = [
  'a_early', 'a_no_blinker', 'a_sudden_lane', 'a_no_safe_gap', 'a_speed', 'a_sudden_stop', 'a_gross', 'a_bus_lane', 'a_no_triangle', 'a_blindspot_cutin', 'a_solid_line', 'a_safety_zone',
  'b_early', 'b_no_blinker', 'b_sudden_lane', 'b_no_safe_gap', 'b_speed', 'b_sudden_stop', 'b_gross', 'b_bus_lane', 'b_no_triangle', 'b_blindspot_cutin', 'b_solid_line', 'b_safety_zone',
  'night', 'school_zone', 'icy_road', 'non_contact'
];
// 정지 프레임(약 3.3~4초 간격) 한계·법적 평가·프레임 밖 확인 불가로 영상에서 단정할 수 없는 항목 — 모델이 checkedIds 에 넣어도 서버가 제거하고 확인 안내(reviewLabels)로 전환한다(가짜 자동 체크 금지).
// 11종: 방향지시등 미점등·과속(기존 4) + 이유 없는 급제동(±20%)·삼각대 미설치·중과실(±20%)·야간·악천후 시야불량(추가 7).
const MODIFIER_UNCONFIRMABLE_IDS = [
  'a_no_blinker', 'b_no_blinker', 'a_speed', 'b_speed',
  'a_sudden_stop', 'b_sudden_stop', 'a_no_triangle', 'b_no_triangle',
  'a_gross', 'b_gross', 'night'
];
const MODIFIER_REVIEW_FOR = {
  a_no_blinker: '방향지시등 미점등(정지 프레임 한계)',
  b_no_blinker: '방향지시등 미점등(정지 프레임 한계)',
  a_speed: '정확한 속도(과속 여부)',
  b_speed: '정확한 속도(과속 여부)',
  a_sudden_stop: '이유 없는 급제동 여부(법적 평가·정지 프레임 확인 불가)',
  b_sudden_stop: '이유 없는 급제동 여부(법적 평가·정지 프레임 확인 불가)',
  a_no_triangle: '삼각대·표지 미설치 여부(프레임 밖 확인 불가)',
  b_no_triangle: '삼각대·표지 미설치 여부(프레임 밖 확인 불가)',
  a_gross: '중과실 여부(저해상도 신호·중앙선 오판 위험)',
  b_gross: '중과실 여부(저해상도 신호·중앙선 오판 위험)',
  night: '야간·악천후 시야불량 여부(후방 그늘·차고 천장 오판 방지)'
};
const MODIFIER_REVIEW_MAX = 5;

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

/* ============================================================================
 * 본인(운영자) 전용 테스트 우회 — 서명 쿠키 tfa_owner
 *
 * - Vercel Production 환경변수 OWNER_TEST_KEY 와 일치하는 키를 제시한 경우에만
 *   30일짜리 서명 쿠키(tfa_owner)를 발급한다.
 * - 이후 요청은 이 쿠키가 유효하면 하루 5회 제한(체크·차감·tfa_daily 쿠키 갱신)을 건너뛴다.
 * - OWNER_TEST_KEY 가 비어 있거나 키가 틀리면 아무 우회도 하지 않고 기존 5회/일 그대로.
 * - 키 원문은 응답·오류·로그 어디에도 담지 않는다. (쿠키 서명 HMAC 키로만 사용)
 * ========================================================================== */
const OWNER_COOKIE_NAME = 'tfa_owner';
const OWNER_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60; // 30일
const OWNER_BURST_COOLDOWN_MS = 3000; // 본인 테스트용 연타 방지 완화 (일반 사용자는 BURST_COOLDOWN_MS 10초 유지)
const OWNER_BURST_STORE = (globalThis.__tfaOwnerBurstStore = globalThis.__tfaOwnerBurstStore || new Map());

function ownerKeyFromEnv() {
  const k = process.env.OWNER_TEST_KEY;
  return (typeof k === 'string' && k.length > 0) ? k : '';
}

function timingSafeStrEqual(a, b) {
  try {
    const ba = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  } catch (e) { return false; }
}

function ownerKeyMatches(candidate) {
  const expected = ownerKeyFromEnv();
  if (!expected) return false;
  if (typeof candidate !== 'string') return false;
  const c = candidate.trim();
  if (!c || c.length > 512) return false;
  return timingSafeStrEqual(c, expected);
}

function readQueryParam(req, name) {
  try {
    if (req && req.query && typeof req.query[name] === 'string' && req.query[name]) return req.query[name];
    const raw = (req && typeof req.url === 'string') ? req.url : '';
    const qi = raw.indexOf('?');
    if (qi < 0) return '';
    const sp = new URLSearchParams(raw.slice(qi + 1));
    const v = sp.get(name);
    return typeof v === 'string' ? v : '';
  } catch (e) { return ''; }
}

function headerOwnerKey(req) {
  const h = (req && req.headers) || {};
  const v = h['x-owner-key'] !== undefined ? h['x-owner-key'] : h['X-Owner-Key'];
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0].trim() : '';
  return typeof v === 'string' ? v.trim() : '';
}

function queryOwnerKey(req) {
  const v = readQueryParam(req, 'owner_key');
  return typeof v === 'string' ? v.trim() : '';
}

function presentedOwnerKey(req) {
  return headerOwnerKey(req) || queryOwnerKey(req);
}

function ownerCookieSig(expSec, secret) {
  return crypto.createHmac('sha256', secret)
    .update('tfa_owner_v1|' + expSec)
    .digest('base64url')
    .slice(0, 22);
}

function buildOwnerCookie(secret, now) {
  const expSec = Math.floor((now == null ? Date.now() : now) / 1000) + OWNER_COOKIE_MAX_AGE_S;
  const sig = ownerCookieSig(expSec, secret);
  return OWNER_COOKIE_NAME + '=' + encodeURIComponent('v1.' + expSec + '.' + sig) +
    '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + OWNER_COOKIE_MAX_AGE_S;
}

function hasValidOwnerCookie(req) {
  const secret = ownerKeyFromEnv();
  if (!secret) return false;
  const c = parseCookies(req)[OWNER_COOKIE_NAME];
  if (!c) return false;
  const parts = c.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const expSec = parseInt(parts[1], 10);
  if (!Number.isInteger(expSec)) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (expSec <= nowSec || expSec > nowSec + OWNER_COOKIE_MAX_AGE_S + 300) return false;
  const expect = ownerCookieSig(expSec, secret);
  return timingSafeStrEqual(parts[2], expect);
}

function ownerBurstGate(req, now) {
  const todayKey = kstDateKey(now);
  const key = todayKey + ':' + getClientIp(req);
  for (const k of OWNER_BURST_STORE.keys()) {
    if (k.slice(0, 10) !== todayKey) OWNER_BURST_STORE.delete(k);
  }
  const prev = OWNER_BURST_STORE.get(key) || 0;
  if (prev && now - prev < OWNER_BURST_COOLDOWN_MS) {
    return { blocked: true, waitSec: Math.max(1, Math.ceil((OWNER_BURST_COOLDOWN_MS - (now - prev)) / 1000)) };
  }
  OWNER_BURST_STORE.set(key, now);
  if (OWNER_BURST_STORE.size > 1000) {
    let i = 0;
    const excess = OWNER_BURST_STORE.size - 1000;
    for (const k of OWNER_BURST_STORE.keys()) {
      OWNER_BURST_STORE.delete(k);
      if (++i >= excess) break;
    }
  }
  return { blocked: false, waitSec: 0 };
}

// 본문 없이 키만 제시한 POST(인증 전용 요청)인지 판별
function requestHasEmptyBody(req) {
  const b = req && req.body;
  const empty = b === undefined || b === null || b === '' ||
    (typeof b === 'string' && b.trim() === '') ||
    (Buffer.isBuffer(b) && b.length === 0) ||
    (typeof b === 'object' && !Buffer.isBuffer(b) && Object.keys(b).length === 0);
  if (!empty) return false;
  const cl = Number(req && req.headers && req.headers['content-length']);
  if (Number.isFinite(cl) && cl > 0) return false;
  if (req && req.readable && typeof req.on === 'function' && req.complete !== true) return false;
  return true;
}

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING', description: '한 줄 결론 (한국어, 60자 내외). abstain=true이면 "식별 불가 (판독 보류) — <한 줄 사유>" 형태로만. partialReading=true이면 "제한적 1차 판독 — <확인된 핵심 사실과 조건부 결론>" 형태로 간결히. 정상 판독이면 실제 사고 상황 한 줄' },
    faultA: { type: 'INTEGER', nullable: true, description: 'A차량(기준 차량) 과실 비율 0~100 정수. abstain=true이거나 partialReading=true에서 상대 차량·충돌 주체를 특정할 수 없어 단정 불가이면 null(숫자를 지어내지 말 것). partialReading=true라도 관찰 정황으로 보수적 잠정 비율이 가능하면 정수로(0:100·100:0 금지)' },
    faultB: { type: 'INTEGER', nullable: true, description: 'B차량(상대 차량) 과실 비율 0~100 정수. faultA와 합이 100. abstain=true 또는 partialReading=true에서 단정 불가이면 null' },
    abstain: { type: 'BOOLEAN', description: '판독 자체가 불가능한 경우에만 true(최후 수단): 화면이 완전히 까맣거나 하얗게 날아가 도로·차선·움직임을 전혀 알 수 없거나, 사고와 무관한 영상·빈 화면·정지 화면·가림으로 아무것도 보이지 않거나, 모든 자료가 판독 불가 수준으로 손상된 경우. 블랙박스 액정 재촬영본(비원본)·야간 저조도·빛 번짐·저해상도·모아레라도 도로·차선·주행 변화·충격음 등 단서가 하나라도 보이면 abstain=true로 포기하지 말고 partialReading=true로 제한적 1차 판독을 작성할 것' },
    partialReading: { type: 'BOOLEAN', description: '제한적 1차 판독 여부. 액정 재촬영본·야간 저조도·빛 번짐·저해상도·흔들림·단채널 등으로 일부만 가독하더라도 확인 가능한 단서가 있어 판독이 가능하면 true(abstain=false, confidence="낮음"). 판독 자체가 불가능한 영상이면 false(abstain=true). 정상 판독이면 false' },
    readingLimitations: { type: 'ARRAY', description: '가독 제한 요인 1~4개 (예: "블랙박스 액정 재촬영본", "야간 저조도·빛 번짐", "모아레·저해상도"). partialReading=true 또는 abstain=true일 때만 채우고 정상 판독이면 빈 배열', items: { type: 'STRING' } },
    faultRatioWithheld: { type: 'BOOLEAN', description: '단일 과실비율 숫자 산정 보류 여부. abstain=true이면 true. partialReading=true이면 보수적 잠정 비율 가능 시 false(faultA·faultB에 정수), 상대 차량·충돌 주체를 특정할 수 없어 단정 불가 시 true(faultA·faultB·ratioA·ratioB=null, conditionalScenarios에 조건부 쟁점만 기재). 정상 판독이면 false' },
    ratioA: { type: 'INTEGER', nullable: true, description: 'A차량 과실 비율(faultA와 같은 값). abstain=true이거나 faultRatioWithheld=true이면 null' },
    ratioB: { type: 'INTEGER', nullable: true, description: 'B차량 과실 비율(faultB와 같은 값). abstain=true이거나 faultRatioWithheld=true이면 null' },
    abstainReason: { type: 'STRING', description: '판독 불가 사유 한 줄 — abstain=true일 때만 (예: "영상이 노출 과다로 완전히 날아가 도로 확인 불가"). partialReading=true이면 가독 제한 요인을 readingLimitations에 적고 이 필드는 빈 문자열. 정상 판독이면 빈 문자열' },
    conditionalScenarios: {
      type: 'ARRAY',
      description: '제한적 1차 판독(partialReading=true)에서 제시하는 조건부 사고 시나리오 2~3개. 관찰 가능한 이동 방향·충격 시각·감속·정차 전환에 근거해 가정별 경위와 과실 쟁점을 정리한다. 정상 판독·abstain=true이면 빈 배열',
      items: {
        type: 'OBJECT',
        properties: {
          scenario: { type: 'STRING', description: '가정한 사고 경위 한 줄 (예: "A차량 주행 중 인접 차로 차량의 측면 접촉")' },
          basis: { type: 'STRING', description: '그 가정을 뒷받침하거나 배제하는 영상·오디오 실측 근거 (시각·구간·수치 그대로)' },
          faultFactors: { type: 'STRING', description: '그 가정 아래에서 과실을 가중·감경하는 조건부 쟁점과 방향 (단정 금지, "~한다면" 조건부)' }
        },
        required: ['scenario', 'basis', 'faultFactors'],
        propertyOrdering: ['scenario', 'basis', 'faultFactors']
      }
    },
    requiredMaterials: { type: 'ARRAY', description: '추가 확보 필요 자료. abstain=true이면 판독을 위해 필요한 자료 2~4개(원본 MP4/AVI 파일, 원본 연속 프레임, 현장 CCTV, 양측 진술 등), partialReading=true이면 정밀도 향상을 위한 자료 1~3개(원본 MP4/AVI 파일, 후방·측면 추가 채널, 현장 도로 구조·신호 정보, 상대 진술 등). 정상 판독이면 빈 배열', items: { type: 'STRING' } },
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
    },
    isMultiVehicle: {
      type: 'BOOLEAN',
      description: '프레임 또는 진술에서 3대 이상 연쇄 추돌(다중 추돌) 정황이 보이면 true, 2대 사고이면 false'
    },
    multiVehicleNote: {
      type: 'STRING',
      description: '다중 추돌(3대 이상)일 때만: 충돌 순서(1차·2차 추돌)와 구간별 과실 쟁점(안전거리·급제동 여부 등) 요약. 단순 2대 비율로 전체 책임을 확정할 수 없으며 교통사고감정사 배영근 정밀 검수 권장. 2대 사고이면 빈 문자열'
    },
    evidencePreservation: {
      type: 'ARRAY',
      description: '증거 골든타임 확보 체크리스트 (EDR 보존·추출, 주변 CCTV·버스·인접 차량 블랙박스 확보, 원본 SD카드·원본 파일 보관, 스키드마크·파편·최종 정차 위치 사진 등 실행 가능한 항목 4~7개)',
      items: { type: 'STRING' }
    },
    physicalDamageAnalysis: {
      type: 'ARRAY',
      description: '파손·물리 정황 판독 포인트 (충돌 부위·높이·각도, 도색 전이, 범퍼 변형, 파편 비산 위치로 선충돌·밀림 관계 확인). 파손 사진이 없으면 "파손 사진 미제공 — 추가 사진 촬영 필요"라고 정직하게 적을 것. 사진 태그가 [미분류]이면 A차량·B차량을 임의로 단정하지 말고 "차량 특정 불가 · 외관 파손 참고"로만 기재 (3~6개)',
      items: { type: 'STRING' }
    },
    opticalLimitations: {
      type: 'ARRAY',
      description: '영상분석 오차·한계 (광각 렌즈 거리 왜곡, 일반 30fps 기준 약 33ms/프레임 오차, 야간·역광·눈·비 빛번짐에 따른 방향지시등 오판 가능성, 추출 키프레임 사이 미포착 구간 등 3~5개)',
      items: { type: 'STRING' }
    },
    investigationGuidance: {
      type: 'ARRAY',
      description: '경찰 조사·분심위·소송 대응 포인트 (실황조사서·교통사고사실확인원 확인 사항, 상대 진술 모순 체크, 정보공개청구, 분심위와 민사소송 분기 주의 등 4~6개)',
      items: { type: 'STRING' }
    },
    speedDistanceNote: {
      type: 'STRING',
      description: '간이 속도·차간거리·제동 검토 메모 (노면 차선·고정 시설물·타임스탬프 간격 기준의 대략적 정황). 보정 근거가 부족하면 정확한 km/h 수치를 지어내지 말고 추정 한계를 분명히 표시'
    },
    recommendedForensicTools: {
      type: 'ARRAY',
      description: '이 사고에 실제로 도움이 되는 정밀 감정·시뮬레이션 도구 1~3개만 추천 (4개를 모두 나열하지 말 것). PC-Crash=다중·연쇄 추돌/복합 각도·속도 재구성, MADYMO (마디모)=저속 경미 후미추돌·측면 스침+부상 분쟁, Kinovea (키노비아)=블랙박스 프레임 단위 시간·거리·신호·제동 계측, EDR 분석=중대 충격·급가속·제동 시점 다툼',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', enum: ['PC-Crash', 'MADYMO (마디모)', 'Kinovea (키노비아)', 'EDR 분석'] },
          reason: { type: 'STRING', description: '이 사고에 이 도구가 필요한 이유 (한국어 한 줄)' }
        },
        required: ['name', 'reason'],
        propertyOrdering: ['name', 'reason']
      }
    },
    faultBasis: {
      type: 'STRING',
      description: '과실 산정 근거 — ① 손해보험협회 「자동차사고 과실비율 인정기준」 참고 수치(확인된 도표 번호만, 참고 출발점일 뿐 법령·판례 아님) ② 실제 도로교통법 위반·판례 취지·구체적 사실관계(예견·회피 가능성·속도/거리·시야 가림·인과관계)에 따른 조정 근거와 조정 범위를 구분 기재. 협회 도표·판례 경향과 결론이 다르면 그 차이를 명시. 확인되지 않은 도표 번호·개별 판례 번호는 지어내지 말 것'
    },
    highwayReview: {
      type: 'OBJECT',
      description: '고속도로·자동차전용도로 사고일 때 전용 검토(도로교통법 제60~67조). 일반도로 사고면 isHighwayCase=false, facilityType과 나머지 7개 문자열은 모두 빈 문자열',
      properties: {
        isHighwayCase: { type: 'BOOLEAN', description: '고속도로·자동차전용도로 사고 정황이 확인되면 true, 일반도로 사고면 false' },
        facilityType: { type: 'STRING', description: '확인된 시설 하나만: "본선" / "IC·JC·램프" / "터널" / "교량" / "TG·하이패스" / "갓길" / "휴게소" / "버스전용차로" / "기타". 아니면 빈 문자열' },
        laneAssignmentNote: { type: 'STRING', description: '지정차로·추월차로 위반 검토(제60조①·시행규칙 제39조①·별표 9) — 차로 번호·차종·추월차로 상시 통행 여부. 해당 없으면 빈 문자열' },
        shoulderAndStopNote: { type: 'STRING', description: '갓길 통행·정차 검토(제60조①·제64조·제67조②) — 갓길 주행 과실, 갓길 정차 적법성(고장·비상등·표지), 본선 차량의 발견 가능 거리. 해당 없으면 빈 문자열' },
        secondaryCollisionNote: { type: 'STRING', description: '2차 사고 검토 — 고장자동차의 표지(안전삼각대·밤에는 불꽃신호기 등)·비상등·제54조 조치(제66조·제67조②·시행규칙 제40조)와 후행차 전방주시·회피 가능성, 선행사고/후행 추돌 과실 분리, 3대 이상 연쇄 시 isMultiVehicle 연결. 해당 없으면 빈 문자열' },
        obstacleOrDefectNote: { type: 'STRING', description: '장애물·낙하물·포트홀·로드킬 검토(제39조④·제68조②·제48조①·국가배상법 제5조) — 장애물 종류, 최초 식별~충돌 시간·회피 가능성, 도로관리청(한국도로공사·지자체) 조사 안내. 해당 없으면 빈 문자열' },
        weatherOrTunnelNote: { type: 'STRING', description: '터널·안개·블랙아이스·수막현상 검토(제22조③2호·제14조⑤·제17조·제19조①·제48조①) — 터널 내 앞지르기·진로변경, 감속·안전거리 의무 가중, 3대 이상 연쇄 추돌은 충돌 순서별 구간 분리. 해당 없으면 빈 문자열' },
        pedestrianEntryNote: { type: 'STRING', description: '고속도로 보행자 출입·수습 중 충격 검토(제63조·제66조·제67조) — 보행자 측 과실 가중, 정차 차량의 표지·비상등 의무와 후행차 전방주시 의무 분리. 해당 없으면 빈 문자열' },
        tollgateAndBusLaneNote: { type: 'STRING', description: 'TG·하이패스·버스전용차로 검토(제15조③·제61조·제62조·제64조 단서 4호) — TG 접근 차로변경 제한, 하이패스 미인식 정차·후진, 통행료 징수구역 정차 허용, 전용차로 위반·끼어들기. 해당 없으면 빈 문자열' }
      },
      required: ['isHighwayCase', 'facilityType', 'laneAssignmentNote', 'shoulderAndStopNote', 'secondaryCollisionNote', 'obstacleOrDefectNote', 'weatherOrTunnelNote', 'pedestrianEntryNote', 'tollgateAndBusLaneNote'],
      propertyOrdering: ['isHighwayCase', 'facilityType', 'laneAssignmentNote', 'shoulderAndStopNote', 'secondaryCollisionNote', 'obstacleOrDefectNote', 'weatherOrTunnelNote', 'pedestrianEntryNote', 'tollgateAndBusLaneNote']
    },
    majorityFaultCheck: {
      type: 'OBJECT',
      description: '12대 중과실·음주·무면허·뺑소니 점검. 확인·의심 정황이 전혀 없는 일반 차대 차 사고면 hasAnyFlag=false, 배열은 빈 배열, legalStatusNote는 빈 문자열',
      properties: {
        hasAnyFlag: { type: 'BOOLEAN', description: '영상·진술에서 12대 중과실·음주·무면허·뺑소니 정황이 하나라도 확인·의심되면 true, 없으면 false' },
        confirmedItems: { type: 'ARRAY', description: '영상·진술에서 확인된 12대 중과실·위반 항목 (문자열 배열, 최대 8개)', items: { type: 'STRING' } },
        unconfirmedItems: { type: 'ARRAY', description: '해당 가능성은 있으나 영상만으로 확인되지 않아 "미확인"으로 남긴 항목 (문자열 배열, 최대 8개)', items: { type: 'STRING' } },
        legalStatusNote: { type: 'STRING', description: '음주(제44조)·무면허(제43조)·뺑소니(제54조①②) 등 법적 상태 검토와 확인 한계 — 확인된 사실만, 아니면 미확인. 없으면 빈 문자열' }
      },
      required: ['hasAnyFlag', 'confirmedItems', 'unconfirmedItems', 'legalStatusNote'],
      propertyOrdering: ['hasAnyFlag', 'confirmedItems', 'unconfirmedItems', 'legalStatusNote']
    },
    twoWheelOrPmReview: {
      type: 'OBJECT',
      description: '차대 이륜차(오토바이)·자전거·개인형 이동장치(PM)·공유 킥보드 사고일 때 통행 위치·안전장비·회피 가능성·과실 핵심 검토. 차대 차(승용차끼리)·차대 보행자 등 해당 사고가 아니면 isTwoWheelOrPmCase=false, 나머지 문자열은 모두 빈 문자열',
      properties: {
        isTwoWheelOrPmCase: { type: 'BOOLEAN', description: '영상·진술에서 자동차 대 이륜차(오토바이)·자전거·PM(전동·공유 킥보드) 사고(접촉·급제동 회피 포함) 정황이 확인되면 true. 차대 차(승용차끼리)·차대 보행자 사고면 false' },
        targetType: { type: 'STRING', description: '실제로 확인된 구분 하나: "이륜차(오토바이)" / "자전거" / "PM(전동·공유 킥보드)". 해당 사고가 아니거나 구분이 확인되지 않으면 빈 문자열' },
        laneAndPositionViolation: { type: 'STRING', description: '통행 위치·앞지르기 위반 — 차로 사이 주행·우측 앞지르기(제21·22조)·급진로변경·끼어들기·보도 주행·중앙선 침범·역주행·자전거도로/차도 우측 가장자리 통행 위반(제13조의2)·횡단보도 승차 횡단(하차 끌기 의무) 등 영상에서 확인된 사실만. 해당 사고가 아니면 빈 문자열' },
        safetyAndEquipmentNote: { type: 'STRING', description: '인명보호 장구(안전모) 착용·야간 전조등·미등 점등(제37조 제1항)·2인 이상 동승·무면허/음주 여부 등 확인된 사실과, 영상만으로 확인되지 않아 "미확인"으로 남긴 사항. 해당 사고가 아니면 빈 문자열' },
        avoidabilityAndFaultNote: { type: 'STRING', description: '시야 가림·예견/회피 가능성 검토 — 최초 노출~충돌 경과시간과 일반 인지·반응시간(약 0.7~1.0초) + 제동거리 기준 회피 가능성, 과실 조정 요인 및 불가항력(0:100) 판단 한계. 보정 근거 부족 시 0:100을 단정하지 말고 "확인 불가(추정 한계)"로 표기하고 Kinovea (키노비아) 또는 PC-Crash 정밀 감정 권장. 해당 사고가 아니면 빈 문자열' }
      },
      required: ['isTwoWheelOrPmCase', 'targetType', 'laneAndPositionViolation', 'safetyAndEquipmentNote', 'avoidabilityAndFaultNote'],
      propertyOrdering: ['isTwoWheelOrPmCase', 'targetType', 'laneAndPositionViolation', 'safetyAndEquipmentNote', 'avoidabilityAndFaultNote']
    },
    pedestrianAvoidability: {
      type: 'OBJECT',
      description: '차대 보행자 사고일 때 예견 가능성·회피 가능성·불가항력(무과실 0:100) 검토. 모든 차대 보행자 사고 일반형(시야 가림·갑작스러운 출현·야간·역광·악천후 포함, 버스 중앙차로에 국한하지 않음). 차대 차 등 보행자 사고가 아니면 isPedestrianCase=false, 나머지 문자열은 빈 문자열',
      properties: {
        isPedestrianCase: { type: 'BOOLEAN', description: '영상·진술에서 차량 대 보행자 사고(접촉·급제동 회피 포함) 정황이 확인되면 true. 차대 차 사고면 false' },
        sightlineObstruction: { type: 'STRING', description: '시야 가림·출현 환경 요약 — 어떤 장애물·환경(불법주정차 차량 사이, 정차·서행 차량 앞뒤, 가로수·전봇대·담벼락·골목 코너, 대형차량·버스, 야간·역광·악천후 등)이 시야를 가렸는지 영상에서 직접 확인된 사실만. 보행자 사고가 아니면 빈 문자열' },
        predictability: { type: 'STRING', description: '예견 가능성 검토 — 사고 전 보행자 출현을 예측할 단서(보행자 실루엣·그림자, 정차 차량의 비상등·브레이크등, 횡단보도·어린이보호구역 표지·신호 등)가 있었는지. 보행자 사고가 아니면 빈 문자열' },
        avoidability: { type: 'STRING', description: '회피 가능성 검토 — 보행자 최초 노출~충돌 경과시간(타임스탬프 기준)과 일반 인지·반응시간(약 0.7~1.0초) + 제동거리 정황을 비교해 물리적 회피가 가능했는지. 보행자 사고가 아니면 빈 문자열' },
        forceMajeureNote: { type: 'STRING', description: '불가항력(무과실 0:100) 검토 — 통상적 주의로도 피할 수 없는 갑작스러운 출현 정황과 한계 메모. 속도·거리 보정 불가 또는 최초 노출 시점 불명확 시 0:100을 단정하지 말고 "확인 불가(추정 한계)"로 표기하고 Kinovea (키노비아) 또는 PC-Crash 정밀 감정 권장. 보행자 사고가 아니면 빈 문자열' }
      },
      required: ['isPedestrianCase', 'sightlineObstruction', 'predictability', 'avoidability', 'forceMajeureNote'],
      propertyOrdering: ['isPedestrianCase', 'sightlineObstruction', 'predictability', 'avoidability', 'forceMajeureNote']
    },
    detectedModifiers: {
      type: 'OBJECT',
      description: '2. 사고 유형 · 가감(수정)요소 자동 체크 연동 데이터(규칙 33). 영상에서 객관적으로 직접 확인된 수정요소 id(checkedIds)와, 영상만으로 단정할 수 없어 사용자가 직접 확인·보정해야 할 항목 안내(reviewLabels). abstain=true이면 checkedIds=[], reviewLabels=[]',
      properties: {
        checkedIds: {
          type: 'ARRAY',
          description: '영상에서 객관적으로 직접 확인되어 2번 수정요소에 자동 체크할 항목 id만(아래 enum 화이트리스트). 예: 차량이 여러 차로선을 건너 진로변경하는 것이 프레임에서 뚜렷이 확인됨 → a_sudden_lane(또는 B차량이면 b_sudden_lane), 인접 차로에서 해당 차량의 옆·뒤쪽 사각지대로 명확히 끼어들어 진입하는 정황이 뚜렷함 → a_blindspot_cutin/b_blindspot_cutin(불분명하면 넣지 말고 reviewLabels로 확인 요청), 차로선이 프레임에서 명확한 백색 실선(진로변경 금지구간)이고 그 실선을 넘는 진로변경이 뚜렷이 확인됨 → a_solid_line(또는 B차량이면 b_solid_line)(노면 차로선이 흐릿하거나 가려져 실선·점선 구분이 불분명하면 넣지 말고 reviewLabels로 확인 요청), 안전지대·황색 사선 노상장애물 표시가 프레임에서 명확하고 그 표시를 진입·횡단하는 것이 뚜렷이 확인됨 → a_safety_zone(또는 B차량이면 b_safety_zone)(흐릿·야간·가림으로 안전지대·노상장애물 표시 구분이 불분명하면 넣지 말고 reviewLabels로 확인 요청), 어린이보호구역 표지·노면표시가 보임 → school_zone(환경 참고 배지 · 비율 무변경). 다음 11종(방향지시등 미점등 a_no_blinker·b_no_blinker, 과속 20km/h↑ a_speed·b_speed, 이유 없는 급제동 a_sudden_stop·b_sudden_stop, 삼각대·표지 미설치 a_no_triangle·b_no_triangle, 중과실 a_gross·b_gross, 야간·악천후 시야불량 night)은 정지 프레임만으로 단정할 수 없으므로 절대 checkedIds에 넣지 말고 확인 필요 시 reviewLabels로만 전달할 것. 확실히 보이는 항목이 없으면 빈 배열',
          items: { type: 'STRING', enum: MODIFIER_IDS }
        },
        reviewLabels: {
          type: 'ARRAY',
          description: '영상만으로 단정할 수 없어 사용자가 직접 확인·보정해야 할 항목 안내 문자열 (최대 5개). 예: "방향지시등 미점등(정지 프레임 한계)", "정확한 속도(과속 여부)", "음주·무면허 여부", "삼각대·표지 설치 확인". abstain=true이면 빈 배열',
          items: { type: 'STRING' }
        }
      },
      required: ['checkedIds', 'reviewLabels'],
      propertyOrdering: ['checkedIds', 'reviewLabels']
    },
    sceneFacts: {
      type: 'OBJECT',
      description: '2단계 구조화 판독 1단계 — 영상에서 관찰된 사실만 구조화한 사실 카드(규칙 35). 과실비율 숫자는 여기서 정하지 않는다. abstain=true이면 모든 문자열은 빈 문자열, 배열은 빈 배열, 숫자는 0, contactConfirmed=false, suggestedTypeKey="unknown"으로 둔다',
      properties: {
        roadLayout: { type: 'STRING', description: '도로 구조 (예: 편도 2차로 직선로 · 사거리 교차로 · 회전교차로 · 주차장 통로). 영상에서 확인된 것만, 불명이면 "확인 불가"' },
        signalStateA: { type: 'STRING', description: 'A차량 진행 방향 신호 상태: 녹색 / 적색 / 황색 / 녹색 좌회전 화살표 / 적색점멸 / 황색점멸 / 무신호 / 확인 불가 중 하나' },
        signalStateB: { type: 'STRING', description: 'B차량 진행 방향 신호 상태: 녹색 / 적색 / 황색 / 녹색 좌회전 화살표 / 적색점멸 / 황색점멸 / 무신호 / 확인 불가 중 하나' },
        relevantVehiclesCount: { type: 'INTEGER', description: '이 사고에 직접 관련된 차량 수(충돌·접촉·회피 대상. 무관하게 지나가는 차량은 제외) 0~10' },
        irrelevantPassingVehicles: { type: 'ARRAY', description: '사고와 무관하게 지나간 차량·보행자 목록 (예: "좌측 차로 통과 구급차 — 충돌 무관"). 충돌 상대(B)와 절대 혼동하지 말 것. 없으면 빈 배열, 최대 5개', items: { type: 'STRING' } },
        aManeuver: { type: 'STRING', description: 'A차량의 핵심 기동 (예: 직진 / 비보호 좌회전 / 진로변경 / 정차 후 출발 / 후진 / 합류). 영상에서 확인된 것만, 불명이면 "확인 불가"' },
        bManeuver: { type: 'STRING', description: 'B차량(충돌 상대)의 핵심 기동 (예: 직진 / 좌회전 / 진로변경 / 정차 후 출발 / 후진 / 합류). 불명이면 "확인 불가"' },
        entrySideB: { type: 'STRING', description: 'B차량이 A차량 기준 어느 방향에서 접근·진입했는지 (예: 전방 좌측 9시 방향 / 우측 3시 방향 / 후방 / 대향 / 확인 불가)' },
        impactMomentSec: { type: 'NUMBER', nullable: true, description: '충돌·접촉 추정 시각(초, 영상 시작 기준). 확인 불가면 null' },
        contactConfirmed: { type: 'BOOLEAN', description: '영상에서 실제 접촉·추돌이 확인되면 true. 비접촉 정황이거나 접촉 장면이 프레임에 없으면 false' },
        suggestedTypeKey: { type: 'STRING', enum: FAULT_TABLE_KEYS.concat(['unknown']), description: '[표준 과실비율표] 51개 사고유형 key 중 이 사고에 가장 부합하는 것 하나. 명확하지 않으면 "unknown". 목록: ' + FAULT_TABLE.map(e => e.key + '=' + e.name + '(' + e.baseA + ':' + e.baseB + ')').join(' / ') },
        evidenceSummary: { type: 'STRING', description: '위 사실판단의 영상 근거 한두 문장 (어느 프레임/영상의 무엇을 보고 판단했는지)' },
        uncertaintyFlags: { type: 'ARRAY', description: '판독 불확실성 플래그 목록 (예: "신호 색 불명", "B차량 영상 없음", "충돌 지점 프레임 미포착", "단일 채널"). 확실하면 빈 배열, 최대 8개', items: { type: 'STRING' } }
      },
      required: ['roadLayout', 'signalStateA', 'signalStateB', 'relevantVehiclesCount', 'irrelevantPassingVehicles', 'aManeuver', 'bManeuver', 'entrySideB', 'impactMomentSec', 'contactConfirmed', 'suggestedTypeKey', 'evidenceSummary', 'uncertaintyFlags'],
      propertyOrdering: ['roadLayout', 'signalStateA', 'signalStateB', 'relevantVehiclesCount', 'irrelevantPassingVehicles', 'aManeuver', 'bManeuver', 'entrySideB', 'impactMomentSec', 'contactConfirmed', 'suggestedTypeKey', 'evidenceSummary', 'uncertaintyFlags']
    }
  },
  required: [
    'summary', 'faultA', 'faultB', 'abstain', 'partialReading', 'readingLimitations', 'faultRatioWithheld', 'ratioA', 'ratioB', 'abstainReason', 'conditionalScenarios', 'requiredMaterials',
    'confidence', 'contactStatus', 'sameIncidentCheck',
    'accidentType', 'timeline', 'keyEvidence', 'legalBasis', 'unverifiedPoints', 'expertChecklist',
    'isMultiVehicle', 'multiVehicleNote', 'evidencePreservation', 'physicalDamageAnalysis',
    'opticalLimitations', 'investigationGuidance', 'speedDistanceNote', 'recommendedForensicTools',
    'faultBasis', 'highwayReview', 'majorityFaultCheck',
    'twoWheelOrPmReview', 'pedestrianAvoidability', 'detectedModifiers', 'sceneFacts'
  ],
  propertyOrdering: [
    'summary', 'faultA', 'faultB', 'abstain', 'partialReading', 'readingLimitations', 'faultRatioWithheld', 'ratioA', 'ratioB', 'abstainReason', 'conditionalScenarios', 'requiredMaterials',
    'confidence', 'contactStatus', 'sameIncidentCheck',
    'accidentType', 'timeline', 'keyEvidence', 'legalBasis', 'unverifiedPoints', 'expertChecklist',
    'isMultiVehicle', 'multiVehicleNote', 'evidencePreservation', 'physicalDamageAnalysis',
    'opticalLimitations', 'investigationGuidance', 'speedDistanceNote', 'recommendedForensicTools',
    'faultBasis', 'highwayReview', 'majorityFaultCheck',
    'twoWheelOrPmReview', 'pedestrianAvoidability', 'detectedModifiers', 'sceneFacts'
  ]
};

const DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/;
// 현장·파손 사진 6태그 — 화이트리스트(기본: 미분류)
const PHOTO_ROLE_TAGS = ['미분류', 'A차', 'B차', 'C차·제3', '보행자', '현장'];
function cleanPhotoRoleTag(v) {
  const s = cleanText(v, 12);
  return PHOTO_ROLE_TAGS.includes(s) ? s : '미분류';
}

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
  if (kind === 'photo') return { mime, data, timestamp, roleTag: cleanPhotoRoleTag(item.roleTag) };
  return { mime, data, timestamp };
}

/* ---- 🎬 핵심 5~6초 실영상 클립(video/mp4) 수신·검증 ----
 *  · mimeType 화이트리스트: 'video/mp4'만 — 그 밖의 MIME·비-base64·MP4 매직(ftyp) 없음 → 그 항목만 폐기(invalid)
 *  · 허용 role: A|B|W · angle은 cleanAngle 보정(W의 '페달'→'기타')
 *  · 최대 MAX_VIDEO_CLIPS개 · 같은 role|angle 중복은 먼저 온 것만 유지
 *  · dataBase64 합계 MAX_VIDEO_CLIP_TOTAL_BASE64(3.8MB) 초과분은 추가하지 않고 폐기(dropped)
 *  반환: { clips: [{ role, angle, mimeType, dataBase64, startSec, endSec, durationSec, hasAudio }], invalid, dropped } */
function parseVideoClips(list) {
  const out = { clips: [], invalid: 0, dropped: 0 };
  if (!Array.isArray(list) || !list.length) return out;
  let totalChars = 0;
  const seen = new Set();
  list.slice(0, MAX_VIDEO_CLIPS + 4).forEach(item => {
    if (out.clips.length >= MAX_VIDEO_CLIPS) { out.dropped++; return; }
    if (!item || typeof item !== 'object' || Array.isArray(item)) { out.invalid++; return; }
    const role = typeof item.role === 'string' ? item.role.trim().toUpperCase() : '';
    if (role !== 'A' && role !== 'B' && role !== 'W') { out.invalid++; return; }
    const mime = typeof item.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : '';
    if (VIDEO_CLIP_MIMES.indexOf(mime) < 0) { out.invalid++; return; }
    const data = typeof item.dataBase64 === 'string' ? item.dataBase64.replace(/\s+/g, '') : '';
    if (data.length < 512 || data.length > MAX_VIDEO_CLIP_TOTAL_BASE64) { out.invalid++; return; }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || (data.length % 4) !== 0) { out.invalid++; return; }
    // MP4 매직 확인 — 앞 48 base64 문자를 디코딩해 '{size}ftyp' 박스가 있는지 본다(다른 형식·위장 데이터 폐기)
    let head = '';
    try { head = Buffer.from(data.slice(0, 48), 'base64').toString('latin1'); } catch (e) { head = ''; }
    const ftypAt = head.indexOf('ftyp');
    if (ftypAt < 4 || ftypAt > 12) { out.invalid++; return; }
    const ang = cleanAngle(role, item.angle, '기타');
    const key = role + '|' + ang;
    if (seen.has(key)) { out.dropped++; return; }
    if (totalChars + data.length > MAX_VIDEO_CLIP_TOTAL_BASE64) { out.dropped++; return; }
    let s = audioNum(item.startSec, 0, 3600);
    if (s === null) s = 0;
    let e = audioNum(item.endSec, 0, 3600);
    if (e === null) e = Math.min(3600, s + 6);
    if (e < s) { const t = s; s = e; e = t; }
    e = Math.min(3600, Math.max(e, s + 0.1));
    let d = audioNum(item.durationSec, 0, 60);
    if (d === null || !(d > 0)) d = e - s;
    d = Math.min(60, Math.max(0.1, d));
    seen.add(key);
    totalChars += data.length;
    out.clips.push({
      role: role, angle: ang, mimeType: 'video/mp4', dataBase64: data,
      startSec: Math.round(s * 10) / 10, endSec: Math.round(e * 10) / 10, durationSec: Math.round(d * 100) / 100,
      hasAudio: item.hasAudio === true
    });
  });
  return out;
}

/* ---- 🎞 Google Files API 원본급 영상(fileUri) 수신·검증 ----
 * 브라우저가 POST /api/upload-video 로 받은 resumable 세션 URL에 원본 영상을 직접 PUT한 뒤
 * 분석 요청에 videoFiles:[{ role, angle, fileUri, mimeType, startSec, endSec }] (또는 최상위 fileUri/fileMimeType)로 전달한다.
 *  · fileUri는 반드시 Google Generative Language Files API URI 형식(https://generativelanguage.googleapis.com/v1beta/files/<id>)만 허용
 *  · 최대 3개 · role A|B|W · MIME 화이트리스트 · 같은 role|angle 중복은 먼저 온 것만
 *  · 실제 접근 가능 여부(ACTIVE 상태)는 유료 키로 resolveFilesForAnalysis()가 확인한다(실패 시 조용히 5.5초 클립 폴백) */
function parseGeminiFileUri(uri) {
  if (typeof uri !== 'string') return null;
  const m = GEMINI_FILE_URI_RE.exec(uri.trim());
  if (!m) return null;
  return { fileId: m[1], fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/' + m[1] };
}

function parseVideoFiles(list, singleUri, singleMime) {
  const out = { files: [], invalid: 0, dropped: 0 };
  const raw = [];
  if (Array.isArray(list)) list.slice(0, MAX_VIDEO_FILES + 6).forEach(x => raw.push(x));
  if (typeof singleUri === 'string' && singleUri.trim()) raw.unshift({ role: 'A', angle: '전방', fileUri: singleUri, mimeType: singleMime });
  const seen = new Set();
  raw.forEach(item => {
    if (out.files.length >= MAX_VIDEO_FILES) { out.dropped++; return; }
    if (!item || typeof item !== 'object' || Array.isArray(item)) { out.invalid++; return; }
    const role = typeof item.role === 'string' ? item.role.trim().toUpperCase() : 'A';
    if (role !== 'A' && role !== 'B' && role !== 'W') { out.invalid++; return; }
    const parsed = parseGeminiFileUri(item.fileUri);
    if (!parsed) { out.invalid++; return; }
    const mime = typeof item.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : '';
    if (VIDEO_FILE_MIMES.indexOf(mime) < 0) { out.invalid++; return; }
    const ang = cleanAngle(role, item.angle, '기타');
    const key = role + '|' + ang;
    if (seen.has(key)) { out.dropped++; return; }
    seen.add(key);
    let s = audioNum(item.startSec, 0, 3600);
    let e = audioNum(item.endSec, 0, 3600);
    if (s !== null && e !== null && e < s) { const t = s; s = e; e = t; }
    if (s !== null && e !== null && !(e - s >= 0.5)) { s = null; e = null; }
    out.files.push({
      role: role, angle: ang, fileId: parsed.fileId, fileUri: parsed.fileUri, mimeType: mime,
      startSec: s === null ? null : Math.round(s * 10) / 10,
      endSec: e === null ? null : Math.round(e * 10) / 10
    });
  });
  return out;
}

async function geminiFileFetch(apiKey, url, opts, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || FILE_API_TIMEOUT_MS);
  try {
    const r = await fetch(url, Object.assign({ headers: { 'x-goog-api-key': apiKey } }, opts || {}, { signal: controller.signal }));
    let body = null;
    try { const t = await r.text(); body = t ? JSON.parse(t) : null; } catch (e) { body = null; }
    return { ok: r.ok, status: r.status, body: body };
  } catch (e) {
    return { ok: false, status: 599, body: null };
  } finally {
    clearTimeout(timer);
  }
}

// Files API 파일 상태 확인 — 영상은 업로드 직후 PROCESSING일 수 있어 ACTIVE가 될 때까지 짧게 폴링한다.
// 반환: { ok: true, mimeType, sizeBytes } | { ok: false, state }
async function waitForGeminiFile(apiKey, fileId, maxWaitMs) {
  const started = Date.now();
  const deadline = started + Math.max(0, maxWaitMs == null ? FILE_READY_WAIT_MS : maxWaitMs);
  let lastState = '';
  for (;;) {
    const r = await geminiFileFetch(apiKey, FILES_API_BASE + '/' + encodeURIComponent(fileId), { method: 'GET' }, FILE_API_TIMEOUT_MS);
    if (r.ok && r.body) {
      const st = String(r.body.state || '').toUpperCase();
      lastState = st;
      if (st === 'ACTIVE') {
        const sizeBytes = Number(r.body.sizeBytes);
        if (Number.isFinite(sizeBytes) && sizeBytes > VIDEO_FILE_MAX_BYTES + 1024 * 1024) return { ok: false, state: 'TOO_LARGE' };
        return { ok: true, mimeType: String(r.body.mimeType || '').toLowerCase(), sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : null };
      }
      if (st === 'FAILED') return { ok: false, state: 'FAILED' };
    } else if (r.status === 403 || r.status === 404 || r.status === 400) {
      return { ok: false, state: 'UNAVAILABLE_' + r.status };
    }
    if (Date.now() + FILE_READY_POLL_MS > deadline) return { ok: false, state: lastState || 'PENDING' };
    await sleepMs(FILE_READY_POLL_MS);
  }
}

// 분석 직후 원본 영상 파일 즉시 삭제(best-effort · 실패해도 응답에 영향 없음)
async function deleteGeminiFile(apiKey, fileId) {
  try {
    const r = await geminiFileFetch(apiKey, FILES_API_BASE + '/' + encodeURIComponent(fileId), { method: 'DELETE' }, FILE_API_TIMEOUT_MS);
    return !!r.ok;
  } catch (e) { return false; }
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

function cleanAngle(role, v, fallback) {
  const s = cleanText(v, 10);
  if (role === 'W' && s === '페달') return '기타'; // 목격·CCTV는 페달 각도를 쓸 수 없다 → '기타'로 보정
  const allowed = ALLOWED_ANGLES_BY_ROLE[role] || ALLOWED_ANGLES;
  return allowed.includes(s) ? s : fallback;
}

function channelLabel(ch) {
  return (ROLE_NAME[ch.role] || ch.role) + ' · ' + ch.angle;
}

/* ---- 오디오 충격음 실측 구간 정규화 — 브라우저 Web Audio 파형 분석 결과(숫자 검증·안전 범위 클램프) ---- */
function audioNum(v, lo, hi) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(hi, Math.max(lo, n));
}

// list: [{ startSec, endSec, peak, ratio, clipped }] (role·angle은 인자 우선, 없으면 항목 자체의 값)
// 반환: 정규화된 최대 MAX_AUDIO_EVENTS개 — 좌표·값이 비정상이면 그 항목은 버린다.
function normalizeAudioEvents(list, role, angle) {
  if (!Array.isArray(list)) return [];
  const out = [];
  list.slice(0, 20).forEach(item => {
    if (!item || typeof item !== 'object') return;
    let r = '';
    if (role && ROLE_ORDER[role] != null) r = role;
    else if (typeof item.role === 'string' && ROLE_ORDER[item.role.trim().toUpperCase()] != null) r = item.role.trim().toUpperCase();
    if (!r) return;
    let s = audioNum(item.startSec, 0, 3600);
    let e = audioNum(item.endSec, 0, 3600);
    if (s === null || e === null) return;
    if (e < s) { const t = s; s = e; e = t; }
    e = Math.min(3600, Math.max(e, s + 0.02));
    const peak = audioNum(item.peak, 0, 1);
    if (peak === null || peak <= 0) return;
    const ratio = audioNum(item.ratio, 0, 999);
    const ang = angle ? cleanAngle(r, angle, '기타') : cleanAngle(r, item.angle, '기타');
    out.push({
      role: r,
      angle: ang,
      startSec: Math.round(s * 100) / 100,
      endSec: Math.round(e * 100) / 100,
      peak: Math.round(peak * 10000) / 10000,
      ratio: ratio === null ? 0 : Math.round(ratio * 10) / 10,
      clipped: item.clipped === true || peak >= AUDIO_EVENT_CLIP_LEVEL
    });
  });
  // 피크(배수) 내림차순 상위 MAX_AUDIO_EVENTS개 → 시간순 정렬(첫 5개를 그대로 자르지 않음)
  out.sort((x, y) => (y.peak - x.peak) || (y.ratio - x.ratio) || (x.startSec - y.startSec));
  return out.slice(0, MAX_AUDIO_EVENTS).sort((x, y) => x.startSec - y.startSec);
}

// 채널별 audioEvents + 채널에 붙지 않은 이벤트를 모아 중복 제거 · 피크(배수) 내림차순 상위 5개 → 역할·시간순 정렬
function collectAudioEvents(channels, looseEvents) {
  const all = [];
  const seen = new Set();
  const push = (role, angle, e) => {
    const k = [role, angle, e.startSec, e.endSec, e.peak].join('|');
    if (seen.has(k)) return;
    seen.add(k);
    all.push({ role: role, angle: angle, startSec: e.startSec, endSec: e.endSec, peak: e.peak, ratio: e.ratio, clipped: e.clipped });
  };
  (channels || []).forEach(c => (c.audioEvents || []).forEach(e => push(c.role, c.angle, e)));
  (looseEvents || []).forEach(e => push(e.role, e.angle, e));
  all.sort((x, y) => (y.peak - x.peak) || (y.ratio - x.ratio) || (x.startSec - y.startSec));
  const top = all.slice(0, MAX_AUDIO_EVENTS);
  top.sort((x, y) => (ROLE_ORDER[x.role] - ROLE_ORDER[y.role]) || (x.startSec - y.startSec));
  return top;
}

function audioEventPromptLine(e) {
  const f1 = v => (Math.round((Number(v) || 0) * 10) / 10).toFixed(1);
  const ratioTxt = Number(e.ratio) > 0 ? ('평상시(중위값) 대비 ' + Number(e.ratio).toFixed(1) + '배') : '평상시 대비 배수 미상';
  return '- ' + (ROLE_NAME[e.role] || e.role) + ' · ' + e.angle + ' 채널: ' + f1(e.startSec) + '~' + f1(e.endSec) + '초 구간 · ' + ratioTxt +
    ' · 피크 진폭 ' + Number(e.peak).toFixed(3) + ' (0~1) · ' + (e.clipped ? '클리핑(풀스케일 포화)' : '클리핑 없음');
}

/* ---- 구간별 주행 상태 실측 정규화 — 프레임 배경 변화량 기반(숫자 검증·클램프·라벨 화이트리스트) ---- */
// summary: { role?, angle?, segments: [{ startSec, endSec, label }], departureAfterStop, mostlyStationary }
// 반환: 정규화된 1개 요약 또는 null(role 없음 · 유효 구간 0개). 라벨은 MOTION_LABELS 외 전부 '불명', 임의 문자열은 버린다.
function normalizeMotionSummary(summary, role, angle) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  let r = '';
  if (role && ROLE_ORDER[role] != null) r = role;
  else if (typeof summary.role === 'string' && ROLE_ORDER[summary.role.trim().toUpperCase()] != null) r = summary.role.trim().toUpperCase();
  if (!r) return null;
  const ang = angle ? cleanAngle(r, angle, '기타') : cleanAngle(r, summary.angle, '기타');
  const segs = [];
  (Array.isArray(summary.segments) ? summary.segments.slice(0, 16) : []).forEach(s => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return;
    const a = audioNum(s.startSec, 0, 3600);
    const b = audioNum(s.endSec, 0, 3600);
    if (a === null || b === null) return;
    const st = Math.min(a, b), en = Math.max(a, b);
    if (!(en - st >= 0.05)) return;
    const lbl = typeof s.label === 'string' ? s.label.trim() : '';
    segs.push({
      startSec: Math.round(st * 10) / 10,
      endSec: Math.round(en * 10) / 10,
      label: MOTION_LABELS.indexOf(lbl) >= 0 ? lbl : '불명'
    });
  });
  if (!segs.length) return null;
  segs.sort((x, y) => x.startSec - y.startSec);
  return {
    role: r,
    angle: ang,
    segments: segs.slice(0, MAX_MOTION_SEGMENTS),
    departureAfterStop: summary.departureAfterStop === true,
    mostlyStationary: summary.mostlyStationary === true
  };
}

// 예: "- A차량 · 전방 채널: 0.0~6.7초 정차 → 6.7~11.8초 주행(출발) → 11.8~20.2초 정차 · 정차 비율 약 75% · 정차 후 출발/이동 전환 감지(departureAfterStop: true)"
function motionSummaryPromptLine(m) {
  const f1 = v => (Math.round((Number(v) || 0) * 10) / 10).toFixed(1);
  let depIdx = -1;
  if (m.departureAfterStop) {
    for (let i = 1; i < m.segments.length; i++) {
      if (m.segments[i - 1].label === '정차' && m.segments[i].label !== '정차') { depIdx = i; break; }
    }
  }
  const segTxt = m.segments.map((s, i) => f1(s.startSec) + '~' + f1(s.endSec) + '초 ' + s.label + (i === depIdx ? '(출발)' : '')).join(' → ');
  const total = m.segments.length ? (m.segments[m.segments.length - 1].endSec - m.segments[0].startSec) : 0;
  const stat = m.segments.reduce((s, x) => s + (x.label === '정차' ? x.endSec - x.startSec : 0), 0);
  const pct = total > 0 ? Math.round(stat / total * 100) : 0;
  const tags = [];
  if (m.departureAfterStop) tags.push('정차 후 출발/이동 전환 감지(departureAfterStop: true)');
  if (m.mostlyStationary) tags.push('대부분 정차(mostlyStationary: true)');
  return '- ' + (ROLE_NAME[m.role] || m.role) + ' · ' + m.angle + ' 채널: ' + segTxt + ' · 정차 비율 약 ' + pct + '%' + (tags.length ? ' · ' + tags.join(' · ') : '');
}

function channelSummaryText(channels) {
  // 예: A(전방·페달) / B(후방) / 목격 0
  return ['A', 'B', 'W'].map(role => {
    const angles = channels.filter(c => c.role === role).map(c => c.angle);
    return angles.length ? ROLE_SHORT[role] + '(' + angles.join('·') + ')' : ROLE_SHORT[role] + ' 0';
  }).join(' / ');
}

function pickEven(arr, n) {
  if (arr.length <= n) return arr.slice();
  if (n <= 1) return arr.slice(0, 1);
  const out = [];
  for (let i = 0; i < n; i++) out.push(arr[Math.round(i * (arr.length - 1) / (n - 1))]);
  return out;
}

// 영상 채널 장면 합계가 상한(12장)을 넘으면 장면이 많은 채널부터 1장씩 덜어 전체 상한을 지킨다.
function trimChannelsToTotal(channels, maxTotal) {
  let total = channels.reduce((s, c) => s + c.frames.length, 0);
  let guard = 0;
  while (total > maxTotal && guard++ < 200) {
    let idx = -1, best = 1;
    channels.forEach((c, i) => { if (c.frames.length > best) { best = c.frames.length; idx = i; } });
    if (idx < 0) break;
    const c = channels[idx];
    c.frames = pickEven(c.frames, c.frames.length - 1);
    total -= 1;
  }
  return channels;
}

function buildPrompt({ channels, photos, narrative, accidentTypeHint, placeHint, audioEvents, motionSummaries, videoClips, videoFiles }) {
  const f1 = v => (Math.round((Number(v) || 0) * 10) / 10).toFixed(1);
  const photoLabels = photos.map(p => '[' + (p.roleTag || '미분류') + '] ' + p.timestamp).join(', ') || '(없음)';
  const audioLines = (audioEvents && audioEvents.length) ? [
    '',
    '[오디오 충격음 실측 근거 — 브라우저 Web Audio 파형 분석]',
    ...audioEvents.map(audioEventPromptLine),
    '※ 위 수치는 사용자의 기기 브라우저가 영상 오디오 파형을 20ms 창으로 훑어 직접 측정한 사실 데이터입니다(추정·각색 금지). 충격음이 감지된 구간만 적혀 있으므로, 목록에 없는 채널·시각은 충격음이 감지되지 않았다는 뜻일 뿐 충격이 없었다는 뜻이 아니며 오디오가 녹음되지 않은 영상과 구분할 수 없으므로 "오디오 없음"으로 단정하지 마세요.'
  ] : [];
  // 2026-12-30: 구간별 주행 상태 실측(프레임 배경 변화량 기반) — 있을 때만 삽입(없으면 주행 상태를 추정하지 않게 한다)
  const motionLines = (motionSummaries && motionSummaries.length) ? [
    '',
    '[A차량 구간별 주행 상태 실측 — 프레임 배경 변화량 기반]',
    ...motionSummaries.map(motionSummaryPromptLine),
    '※ 위 구간은 사용자의 기기 브라우저가 영상 장면의 96×54 흑백 프레임 사이 배경 밝기 변화량(인접 샘플 간 평균 절대차, 약 0.5~0.9초 간격)을 직접 측정해 정차 / 저속 이동 / 주행으로 분류한 사실 데이터입니다(추정·각색 금지). 구간 경계 시각의 오차는 샘플링 간격만큼(±1초 내외) 있을 수 있고, 이 값으로 정확한 속도(km/h)는 산출할 수 없습니다. "정차 → 이동" 전이는 실측 배경 변화량에 근거한 물리적 상태 변화이며, 그 자체로 과실비율이나 법적 책임을 확정하지 않습니다.',
    ...(motionSummaries.some(m => m.departureAfterStop) ? ['※ 패턴: 정차(≥1.5초) 후 이동 전환(departureAfterStop: true)이 실측된 채널이 있습니다 — 충격음·화면 피크 시각 직전의 이 전이를 "정차 후 출발·진입" 상태로 반영하고, 한 줄 결론에서 두 차량의 핵심 법적 상태(예: 주정차 후 출발 vs 인접 직진 주행)를 구체적으로 명시하세요.'] : [])
  ] : [];
  // 2026-12-30: 🎬 핵심 5~6초 실영상 클립(video/mp4 · 오디오 포함) — 있을 때만 섹션 삽입(없으면 기존 정지 프레임 전용 프롬프트 그대로)
  const clipList = Array.isArray(videoClips) ? videoClips : [];
  const clipLines = clipList.length ? [
    '',
    '[🎬 핵심 영상 클립 — 실제 연속 동영상(오디오 포함 · video/mp4)]',
    ...clipList.map(c => '- ' + (ROLE_NAME[c.role] || c.role) + ' · ' + c.angle + ' 클립: ' + f1(c.startSec) + '~' + f1(c.endSec) + '초 (' + Number(c.durationSec).toFixed(1) + '초 · video/mp4 · ' + (c.hasAudio ? '오디오 포함' : '오디오 없음') + ' · 약 ' + Math.round(c.dataBase64.length * 3 / 4 / 1024) + 'KB)'),
    '※ 아래 `video/mp4` 클립은 실제 사고 전후 5~6초의 연속 동영상(오디오 포함)이다. 정지 사진 추측이 아닌 실제 차량 속도 변화·일시정지 여부·도로 폭(대로 vs 소로)·진입 타이밍·충격음을 직접 보고 듣고 판독하라.',
    ...(channels.some(ch => clipList.some(c => c.role === ch.role && c.angle === ch.angle) && ch.frames.length) ? ['※ 같은 채널의 정지 장면은 클립을 보조하는 핵심 장면 ' + MAX_CLIP_FRAMES_WITH_CLIP + '장 이하만 함께 첨부했다(타임스탬프 인용 보조용). 연속 동작·속도 변화·정차·소리 판단은 반드시 video/mp4 클립을 우선 기준으로 하라.'] : [])
  ] : [];
  // 2026-12-31: 🎞 Google Files API 원본급 영상(fileData + 구간 videoMetadata) — 있을 때만 섹션 삽입
  const fileList = Array.isArray(videoFiles) ? videoFiles : [];
  const fileLines = fileList.length ? [
    '',
    '[🎞 원본급 연속 영상 — Google Files API · 원본 화질(720p~1080p)]',
    ...fileList.map(f => '- ' + (ROLE_NAME[f.role] || f.role) + ' · ' + f.angle + ' 원본 영상: ' + (f.startSec != null && f.endSec != null ? (f1(f.startSec) + '~' + f1(f.endSec) + '초 구간(' + Number((f.endSec - f.startSec).toFixed(1)) + '초)') : '영상 전체') + ' · ' + f.mimeType + ' · 원본 화질'),
    '※ 아래 `fileData` 원본급 영상은 앱이 5.5초 저해상도 클립으로 압축하지 않은 원본 화질의 연속 영상이다. 구간이 지정된 경우 그 구간만 제공된다. 차량 종류(구급차·SUV·택시 등)·번호판 판독 가능성·차선·신호 색·도로 폭·속도 변화·정지 여부는 반드시 이 원본급 영상을 우선 기준으로 판단하세요. 같은 채널의 정지 장면과 저해상도 클립은 타임스탬프 인용 보조로만 사용하세요.',
    '※ 특히 사고와 무관하게 다른 차로를 지나가는 차량(예: 구급차·SUV 등)을 충돌 상대(B차량)로 혼동하지 마세요 — 실제 충돌·접촉 상대만 B차량으로 판단하고, 무관 차량은 sceneFacts.irrelevantPassingVehicles에 분리해 적으세요.'
  ] : [];
  // 2026-12-30: ratio >= 5.0 또는 clipped === true 인 '강한 충격음'이 실측되면 규칙 34 상단에 강력한 우선 지시를 삽입한다
  // (경량 폴백 모델이 축한 충격음 근거를 무시하고 '식별 불가'로 포기하는 것을 막기 위함).
  const strongAudioEvents = (audioEvents || []).filter(e => e && ((Number(e.ratio) >= 5.0) || e.clipped === true));
  const strongAudioMaxRatio = strongAudioEvents.reduce((m, e) => Math.max(m, Number(e.ratio) || 0), 0);
  const strongAudioPriority = strongAudioEvents.length
    ? '※【최우선 지시 — 강한 충격음 실측】 브라우저 실측 오디오에 평상시 대비 ' + (strongAudioMaxRatio > 0 ? strongAudioMaxRatio.toFixed(1) + '배' : '5배 이상') + '의 강한 충격음이 확인되었다. 충격음 전후 -3.5~+2.0초 프레임에 차량 통과·근접·미세 이동·정차 변화 중 하나라도 있으면 abstain: true(식별 불가)로 포기하는 것을 엄격히 금지한다(야간·액정 재촬영본이라도 마찬가지 — 판독 단서가 있으면 partialReading=true로 제한적 1차 판독을 작성한다). 정지 사진만으로 접촉 부위가 안 보일 수 있으므로, 반드시 타임라인(접근/통과 시각 → 충격음 시각 → 정차)과 함께 [A차량 구간별 주행 상태 실측]·전후방 프레임의 고정 배경 변화로 두 차량의 핵심 법적 상태(예: 정차 후 출발 vs 직진 주행)를 한 줄 결론에 구체적으로 명시하고 0:100 단정 없이 보수적으로 정리하라. '
    : '';
  const summary = channelSummaryText(channels);
  const clipFor = ch => (clipList.length ? clipList.find(c => c.role === ch.role && c.angle === ch.angle) : null);
  const fileFor = ch => (fileList.length ? fileList.find(f => f.role === ch.role && f.angle === ch.angle) : null);
  const channelLines = channels.map(ch => {
    const cl = clipFor(ch);
    const vf = fileFor(ch);
    const parts = [];
    if (vf) parts.push('원본급 영상(Google Files API · ' + (vf.startSec != null && vf.endSec != null ? (f1(vf.startSec) + '~' + f1(vf.endSec) + '초') : '전체') + ')');
    if (cl) parts.push('video/mp4 클립(' + f1(cl.startSec) + '~' + f1(cl.endSec) + '초 · ' + (cl.hasAudio ? '오디오 포함' : '오디오 없음') + ')');
    const cnt = ch.frames.length + '장' + (parts.length ? ' + ' + parts.join(' + ') : '');
    return '- ' + channelLabel(ch) + (ch.primary ? ' (주 영상)' : ' (추가 채널)') + ': ' + cnt + ' (타임스탬프: ' +
      (ch.frames.map(f => f.timestamp).join(', ') || '(없음)') + ')';
  });
  const orderLine = channels.map(ch => '[' + channelLabel(ch) + ']').join(' → ') + (photos.length ? ' → 현장·파손 사진' : '');
  // 2단계 구조화 판독 Stage 2 — 서버 코드가 대조할 표준 기본 비율표(51유형)
  const tableLines = [
    '',
    '[표준 과실비율표 — 사고유형 key: 이름 (기본 A:B · 적용 조문)]',
    ...FAULT_TABLE.map(e => '- ' + e.key + ': ' + e.name + ' (' + e.baseA + ':' + e.baseB + ' · ' + e.law + ')'),
    '※ 이 표는 손해보험협회 인정기준·법령을 참고한 기본 출발점이다. 2단계(과실비율표 계산)는 서버 코드가 이 기본 비율과 허용 범위(±' + FAULT_TOLERANCE_DEFAULT + '%p)로 당신의 faultA/faultB를 검증·교정한다.'
  ];

  return [
    '당신은 대한민국 교통사고감정사(교통사고 과실비율 판독 전문가)의 판독을 돕는 AI 분석관입니다.',
    '아래에 A차량(본인·기준 차량) 블랙박스 영상에서 시간순으로 추출한 장면 사진, B차량(상대) 영상 장면(있으면), 목격 차량·CCTV(제3자 시점) 영상 장면(있으면), 현장·파손 사진, 의뢰인 진술이 주어집니다. A 또는 B 한쪽 영상만 제공돼도 정상적으로 분석하며(양쪽 다 있으면 정밀도 상승), 당사자 영상 없이 목격 차량·CCTV 장면만 제공돼도 분석합니다. 3대 이상 연쇄 추돌(다중 추돌) 정황도 함께 판단합니다.',
    ...(clipList.length ? ['🎬 이 요청에는 일부 채널의 실제 연속 동영상 클립(video/mp4 · 사고 전후 약 5~6초 · 오디오 포함)이 함께 첨부되어 있습니다. [🎬 핵심 영상 클립] 섹션에 나열된 클립이 해당 채널의 정지 장면보다 우선하는 판독 근거입니다 — 속도 변화·일시정지 여부·도로 폭(대로 vs 소로)·진입 타이밍·충격음은 클립을 직접 보고 듣고 판정하고, 정지 장면은 타임스탬프 인용 보조로만 사용하세요.'] : []),
    '각 자료에는 전방 외의 추가 각도 채널 영상이 함께 제공될 수 있습니다. A차량·B차량은 후방·좌측·우측·페달·기타, 목격 차량·CCTV는 후방·좌측·우측·기타까지이며 페달 채널은 A차량·B차량(당사자 차량 블랙박스)에만 존재합니다. 프레임 라벨([A차량 · 페달 프레임 1 · 00:07] 등)로 어느 차량의 어느 각도 채널인지 구분하세요.',
    '손해보험협회 「자동차사고 과실비율 인정기준」은 참고 출발점(보험업계 실무 관행)일 뿐 법령·판례가 아니므로, 대한민국 도로교통법·판례·구체적 사실관계를 우선해 과실비율 1차 분석서를 JSON으로 작성하세요.',
    '',
    '[반드시 지킬 원칙 — 과학수사 감정의 엄격한 정직성]',
    '1. 사진에서 직접 확인한 사실만 keyEvidence에 적으세요. 번호판·간판·차종 등 흐릿하거나 가려진 글자는 절대 추측해서 읽지 말고, 필요하면 unverifiedPoints에 적으세요.',
    '2. 방향지시등 점등, 접촉 여부, 정확한 속도, 안전거리(m), 신호 색, 운전자 시선처럼 사진만으로 확정할 수 없는 것은 단정하지 말고 unverifiedPoints에 적으세요.',
    '3. 한쪽 영상만 있어도 분석은 정상 진행합니다. B차량(어느 각도든 B채널 영상)이 없으면 B차량의 시점·행동은 A영상에 보이는 범위에서만 판단하고 그 한계를 unverifiedPoints에 밝히세요. B차량 영상이 없으면 sameIncidentCheck.verdict는 "확인 불가", note에는 "B차량 영상 미제공"이라고 적으세요. A차량(어느 각도든 A채널 영상)이 없고 B차량 영상만 있으면 반대로 A차량의 행동을 B영상에 보이는 범위에서만 판단하고 sameIncidentCheck.verdict는 "확인 불가", note에는 "A차량 영상 미제공"이라고 적으세요. A·B 당사자 영상이 모두 없고 목격 차량·CCTV 프레임만 있으면 sameIncidentCheck.verdict는 "확인 불가", note에는 "A·B차량 영상 미제공 — 목격·CCTV만 제공"이라고 적으세요. A차량 단일 채널만 제공돼 B차량 영상과 A차량 후방 등 추가 채널이 모두 없으면 규칙 30 (마)의 단일 채널 조건부 참고 추정을 적용하세요.',
    '4. sameIncidentCheck는 A와 B 프레임이 같은 장소·차량·상황(같은 사고)인지 비교한 결과입니다. 날씨·도로구조·차량이 뚜렷이 다르면 "불일치 가능"으로 하고 그 근거를 note에 적으세요.',
    '5. faultA, faultB는 0~100 정수이고 합이 정확히 100이어야 합니다(단, 규칙 30의 abstain=true이면 faultA·faultB·ratioA·ratioB는 모두 null로 두고 숫자를 지어내지 마세요. partialReading=true이면 조건부 잠정 비율이 가능할 때만 보수적 정수(0:100·100:0 금지)로, 상대 차량·충돌 주체를 특정할 수 없으면 faultA·faultB·ratioA·ratioB 모두 null · faultRatioWithheld=true로 두고 conditionalScenarios에 조건부 쟁점만 적으세요. 정상 판독이면 ratioA=faultA, ratioB=faultB, faultRatioWithheld=false로 같은 값을 넣으세요). A는 A차량(본인·기준 차량), B는 B차량(상대 차량) 기준이며 한쪽 영상만 제공돼도 이 구도를 유지하세요. 손해보험협회 「자동차사고 과실비율 인정기준」은 참고 출발점(보험업계 실무 관행)일 뿐 법원 판결도 법령도 아니므로, 최종 과실 판단은 도로교통법 등 관련 법령 위반·법원 판례 취지·구체적 사실관계(예견 가능성·회피 가능성·속도/거리·시야 가림·인과관계)를 우선해 조정하세요. 진로변경·신호위반·중앙선 침범 등 명백한 위반이 있으면 그 차량의 과실을 높게 잡고, 영상이 빈약하면 신중한 중간값과 낮은 confidence를 주세요. "손해보험협회 기준이므로 X:Y 확정" 같은 어투는 금지하며, 협회 도표와 결론이 다를 수 있으면 그 차이를 summary·legalBasis·unverifiedPoints와 faultBasis에 밝히세요.',
    '6. timeline의 time은 제공된 프레임 타임스탬프(예: 00:07)를 쓰고, 프레임 사이 구간은 "약 00:05~00:08"처럼 표현하세요.',
    '7. legalBasis는 도로교통법 조문과 「자동차사고 과실비율 인정기준」 항목·판례 요지를 3~6개로 간결히 적으세요. 아래에 적힌 조문만 인용하고, 확실하지 않으면 조문 번호 없이 원칙만 쓰세요.',
    '   · 도로교통법 제5조 신호·지시에 따를 의무(시행규칙 별표 2 점멸신호의 뜻: 황색점멸=다른 교통·안전표지에 주의하며 진행(서행·주의), 적색점멸=정지선·횡단보도·교차로 직전 일시정지 후 주의하며 진행) / 제10조 도로 횡단(도로 횡단 방법) / 제12조 어린이 보호구역(통행속도 시속 30km 이내) / 제12조의2 노인 및 장애인 보호구역 / 제13조①·② 차마의 통행·보도 주행 금지 / 제13조③ 중앙선 침범 금지 / 제13조⑤(안전지대 등 진입금지장소 진입 금지 — 안전지대·황색 사선 노상장애물 표시 진입·횡단 금지, 안전지대·노상장애물을 횡단·유턴해 반대 차로로 넘어가면 제13조③ 중앙선 침범·12대 중과실 검토) / 제13조의2 자전거·개인형 이동장치 통행 방법(우측 가장자리 통행·횡단보도 승차 횡단 금지) / 제14조⑤ 진로변경 금지장소 / 제15조③ 전용차로 통행 제한 / 제17조③ 속도 위반 / 제18조 횡단·유턴·후진 금지 / 제19조① 안전거리 확보 / 제19조③ 진로변경 시 안전확인(정상 통행 방해 우려 시 금지) / 제19조④ 급제동 금지 / 제23조 끼어들기 금지 / 제20조 진로 양보의무 / 제21조 앞지르기 방법 / 제22조 앞지르기 금지 시기 및 장소(③ 교차로·터널 안·다리 위 등) / 제24조 철길건널목 통과 방법 / 제25조 교차로 통행방법(① 우회전·② 좌회전) / 제25조의2 회전교차로 통행방법(선진입·회전 중 차량 우선, 후진입 차량 일시정지·양보) / 제26조 교통정리 없는 교차로 양보 / 제27조 보행자 보호의무(⑥ 보행자우선도로 등 서행·일시정지, ⑦ 어린이보호구역 횡단보도 앞 일시정지) / 제28조의2 보행자우선도로 / 제29조 긴급자동차의 우선통행·제30조 긴급자동차에 대한 피양의무 / 제31조 서행·일시정지 장소 / 제37조 제1항(차와 노면전차의 등화 — 야간 전조등·미등) / 제38조 제1항 차의 신호(방향지시등 등 — 진로변경 직전 방향지시등 신호 의무) / 제39조④ 적재물 고정 의무 / 제43조 무면허운전 금지 / 제44조 술에 취한 상태에서의 운전 금지(혈중알코올농도 0.03% 이상) / 제46조의3 난폭운전 금지 / 제48조① 안전운전 의무 / 제49조①2호 어린이 등 발견 시 일시정지 / 제49조①7호 안전확인 없이 문을 열거나 내리지 않을 의무 / 제50조 특정 운전자의 준수사항(인명보호 장구(안전모)·동승자 제한 — 제50조 제9항의 등화는 자전거등에 한함) / 제54조 교통사고 발생 시의 조치(즉시 정차·구호·신고) / 제60조①·② 고속도로 차로별 통행·갓길 통행금지·고속도로 앞지르기 방법 / 제61조 고속도로 전용차로 / 제62조 고속도로등 횡단·유턴·후진 금지 / 제63조 고속도로등 보행자 등 통행·횡단 금지 / 제64조 고속도로등 정차·주차 금지(단서 3호 고장·4호 통행료) / 제65조 고속도로 진입 시 우선순위 / 제66조 고장자동차의 표지 설치 / 제67조② 고속도로등 운전자 준수사항(표지 비치·우측 가장자리 정지·표지 설치) / 제68조② 도로에 물건 방치 금지 / 제68조③2호 도로에서 교통에 방해되는 방법으로 눕거나 앉거나 서 있는 행위 금지 / 시행규칙 제39조①·별표 9 고속도로 차로별 통행 차종 / 시행규칙 제40조 고장자동차의 표지(안전삼각대·밤에는 불꽃신호기 등) / 국가배상법 제5조 영조물의 설치·관리의 하자 / 교통사고처리 특례법 제3조 제2항(12대 중과실 — 제6호 횡단보도 보행자 보호의무 위반)',
    '8. expertChecklist는 교통사고감정사·보험사·법원 제출 전 사람이 추가로 확인해야 할 항목(원본 영상 프레임 단위 판독, 차량 손상 부위 대조, 블랙박스 시각·GPS, 상대 진술, 보험사 과실비율 조정 등)을 4~7개 적으세요.',
    '9. 모든 출력은 한국어로, 개조식(명사형 종결)으로 간결하게 쓰세요.',
    '10. 이 분석은 참고용 1차 추정이며 법적 효력이 있는 감정서가 아닙니다. summary에 그 취지를 과장 없이 반영하세요. 손해보험협회 과실비율 인정기준은 참고 출발점일 뿐 법령·판례가 아니며 최종 판단은 도로교통법 위반·판례 취지·구체적 사실관계가 우선한다는 점도 faultBasis에 과장 없이 밝히세요.',
    '11. 응답은 지정된 JSON 스키마에 맞는 JSON 객체 하나만 출력하세요. 설명 문장이나 코드 펜스를 붙이지 마세요.',
    '12. 다중 추돌(3대 이상): 프레임이나 진술에서 3대 이상 연쇄 추돌 정황이 보이면 isMultiVehicle을 true로 하고, multiVehicleNote에 충돌 순서(1차 추돌·2차 추돌 등)와 구간별 과실 쟁점(안전거리 미확보, 급정거 여부, 후속 추돌 차량의 전방주시 등)을 간결히 적으세요. 이때 faultA:faultB는 A차량과 주 상대 차량(B) 사이의 1차 비율일 뿐 3대 이상 전체의 과실을 확정하는 값이 아니므로, 단순 2대 비율만으로 전체 책임을 확정할 수 없고 충돌 순서별 개별 과실 확인과 교통사고감정사 배영근의 정밀 검수가 필요하다는 점을 multiVehicleNote와 unverifiedPoints에 분명히 밝히세요. 2대 사고이면 isMultiVehicle은 false, multiVehicleNote는 빈 문자열("")로 두세요.',
    '13. 증거 골든타임(evidencePreservation): 의뢰인이 지금 당장 해야 할 증거 보존 행동을 4~7개 적으세요. EDR(사고기록장치) 보존·추출 안내, 주변 CCTV·버스·인접 차량 블랙박스 확보(자동 삭제 전), 블랙박스 원본 SD카드·원본 파일 보관(재촬영본·편집본 주의), 노면 스키드마크·파편·최종 정차 위치 사진 촬영 등을 사건에 맞게 구체적으로 쓰세요.',
    '14. 파손·물리 정황(physicalDamageAnalysis): 현장·파손 사진에서 확인되는 충돌 부위·높이·각도, 도색 전이, 범퍼 변형, 파편 비산 위치를 근거로 선충돌(먼저 충격을 받은 차)과 피추돌 밀림의 선후관계 확인 포인트를 3~6개 적으세요. 파손 사진이 업로드되지 않았거나 판독이 어려우면 손상 부위를 지어내지 말고 "파손 사진 미제공 — 추가 사진 촬영 필요"라고 정직하게 적으세요. · 사진 태그 원칙: 현장·파손 사진 앞 라벨의 태그([A차]·[B차]·[C차·제3]·[보행자]·[현장]·[미분류])를 기준으로 차량을 구분하세요. [미분류] 사진은 A차량·B차량을 절대 임의로 단정하거나 서로 뒤바꿔 적지 말고 "차량 특정 불가 · 외관 파손 참고"로만 기재하세요. 태그가 붙은 사진도 태그와 화면에서 보이는 차량이 다르면 그 불일치를 unverifiedPoints에 적으세요.',
    '15. 영상분석 한계(opticalLimitations): 광각 렌즈의 거리 왜곡, 일반 30fps 기준 약 33ms/프레임 오차, 야간·역광·눈·비 빛번짐으로 인한 방향지시등 오판 가능성, 추출 키프레임 사이 미포착 구간 등 이 분석의 오차·한계를 3~5개 적으세요.',
    '16. 조사·분쟁 대응(investigationGuidance): 경찰 실황조사서·교통사고사실확인원에서 확인할 사항, 상대 진술의 모순을 체크할 포인트, 정보공개청구 활용, 분심위(자동차손해배상 보상심의위원회)와 민사소송 분기 시 주의점 등 실무 대응 포인트를 4~6개 적으세요.',
    '17. 간이 속도·차간거리·제동 검토(speedDistanceNote): 노면 차선·고정 시설물·타임스탬프 간격을 기준으로 대략적인 정황만 한글로 간결히 적으세요. 보정 근거가 충분하지 않으면 정확한 km/h 속도 수치를 지어내지 말고 "정확한 속도 산출을 위한 보정 불가 — 추정치 한계"라고 분명히 밝히세요.',
    '18. 권장 정밀 감정 도구(recommendedForensicTools): 이 사고에 실제로 도움이 되는 도구만 1~3개 골라 추천하세요. 4개를 모두 나열하지 마세요. name은 반드시 다음 중 하나: "PC-Crash"(다중 추돌·연쇄 추돌, 복합 각도·속도 재구성), "MADYMO (마디모)"(저속 경미 후미추돌·측면 스침 + 부상 분쟁), "Kinovea (키노비아)"(블랙박스 프레임 단위 시간·거리·신호·제동 계측), "EDR 분석"(중대 충격·급가속·제동 시점 다툼). reason에는 이 사고에 그 도구가 필요한 이유를 한국어 한 줄로 쓰세요.',
    '19. 목격 차량·CCTV(제3자 시점) 프레임: 목격 차량 블랙박스·매장/도로 CCTV에서 추출한 제3자 시점의 객관적 자료입니다. 접촉 여부, 차로 위치, 신호 시점, 선진입 여부, 속도 정황을 검증하고 A·B 진술·프레임과 교차 확인하는 데 활용하세요. 목격 차량 자체를 A차량이나 B차량으로 혼동하지 마세요 — 목격 차량은 A·B와 별개의 제3의 차량이며, 과실비율은 어디까지나 A차량(본인·기준)과 B차량(상대) 사이의 비율입니다. 목격·CCTV 장면에서 확인된 사실은 keyEvidence와 timeline(필요하면 "목격·CCTV" 시점이라고 표시)에 반영하고, A·B 진술·프레임과 다르면 그 차이를 unverifiedPoints에 적으세요. 목격·CCTV 프레임이 없으면 이 항목과 관련해 지어내지 마세요.',
    '20. 멀티 채널(전방·후방·좌측·우측·페달·기타 · 페달은 A차량·B차량 당사자 차량 블랙박스 전용) 교차 판독: 같은 사고를 여러 각도 채널에서 촬영한 장면이 함께 제공되면, 각 프레임 앞 라벨의 차량(A차량·B차량·목격 차량·CCTV)과 촬영 각도를 먼저 확인하고 시간 순서대로 교차 대조하세요. 목격 차량·CCTV 채널은 A차량이나 B차량으로 혼동하지 마세요. · [후방] 채널: 추돌 직전 후행 차량의 감속 여부·안전거리·접근 속도·급접근 여부를 확인해 keyEvidence에 적으세요. · [좌측]·[우측] 채널: 차선 실선/점선 침범 여부, 진로변경 시작 시점, 방향지시등 점등, 사각지대 진입 여부를 전방 채널과 교차 판독하세요. · [페달] 채널(A차량·B차량 당사자 차량 블랙박스 전용 — 목격 차량·CCTV에는 페달 채널이 없으므로 목격·CCTV 장면을 페달로 해석하지 마세요): 브레이크 페달과 가속 페달 중 어느 것을 밟았는지 그 시점을 구분하고, 급발진 주장에 대한 페달 오조작 가능성과 제동 시작 타이밍을 기록하세요. 다만 영상에서 페달이 명확히 보이지 않으면 반드시 "페달 미확인"으로 unverifiedPoints에 기재하고, 보이지 않는 페달 상태를 추측해 단정하지 마세요. 채널 간 시점·상황이 어긋나면 그 차이를 unverifiedPoints에 적으세요. 해당 각도 채널이 없으면 관련 내용을 지어내지 마세요.',
    '21. 차대 보행자 사고 — 예견 가능성·회피 가능성·불가항력(무과실 0:100) 자동 검토: 이 규칙은 버스 중앙차로에만 국한되지 않고, 무단횡단·횡단보도 적색 횡단·불법주정차 차량 사이·정차·서행 차량 앞뒤·가로수·전봇대·담벼락·골목 코너·대형차량·버스 등 어떤 시야 가림에서의 갑작스러운 출현과 야간·역광·악천후까지 포함한 모든 차대 보행자 사고 일반형에 적용합니다. 어린이보호구역(도로교통법 제12조·통행속도 시속 30km 이내)·노인 및 장애인 보호구역(제12조의2)·보행자우선도로(제28조의2·제27조⑥2호)에서는 서행·일시정지 의무가 가중되고, 어린이의 갑작스러운 출현은 예견 가능성이 인정되기 쉬우므로 predictability·avoidability에 그 가중 사유를 적으세요(어린이 발견 시 일시정지 제49조①2호, 보호구역 내 신호기 없는 횡단보도 앞 일시정지 제27조⑦). 또한 야간 노상에 술에 취해 누워 있는 보행자·전조등 조사 범위 밖·주변 조도·어두운 복장·회전 코너 A필러/보닛 사각지대에서의 역과 사고는 sightlineObstruction·predictability·avoidability·forceMajeureNote에 ① 전조등 조사 범위 안에 들어온 최초 시점과 주변 조도·복장·자세 ② 좌·우회전 시 A필러·보닛·전조등 조사각 사각지대 ③ 최초 발견~충돌 시간과 인지·반응 0.7~1.0초+제동거리 기준 회피 가능성 ④ 신뢰의 원칙(운전자는 통상의 주의로 예견 가능한 사고만 회피하면 됨)과 대법원의 예견·회피 가능성 판례 경향(운전자 무과실 다툼) — 협회 차대 보행자 참고 도표와 결론이 다를 수 있음을 분명히 적으세요. 사용자가 사고유형을 따로 고르지 않았거나 별도 옵션을 선택하지 않았어도, 영상·진술에서 차량과 보행자(보행자로 보이는 사람)의 충돌·접촉·급제동 회피 정황이 보이면 스스로 차대 보행자 사고로 판단해 pedestrianAvoidability를 작성하세요. · 차대 차 등 보행자 사고가 아니면 pedestrianAvoidability.isPedestrianCase는 false로 두고, 나머지 4개 문자열(sightlineObstruction·predictability·avoidability·forceMajeureNote)은 모두 빈 문자열 ""로 두세요. 보행자 사고가 아닌데 지어내지 마세요. · isPedestrianCase가 true이면 아래 4요소를 각각 해당 필드에 개조식으로 적으세요. (1) sightlineObstruction(시야 가림·출현 환경): 어떤 장애물·환경이 보행자 쪽 시야를 가렸는지 — 영상에서 직접 확인된 사실만 적고, 불법주정차 차량 사이·정차·서행 차량 앞뒤·가로수·전봇대·담벼락·골목 코너·대형차량·버스·야간·역광·악천후 등 실제로 보이는 것을 쓰세요. (2) predictability(예견 가능성): 사고 전 보행자의 출현을 예측할 수 있는 단서(보행자 실루엣·그림자, 정차 차량의 비상등·브레이크등·하차, 횡단보도·어린이보호구역 표지·신호, 앞 차량의 감속·회피 등)가 있었는지. (3) avoidability(회피 가능성): 보행자 최초 노출 시점부터 충돌까지의 경과시간(프레임 타임스탬프 기준)과 일반 인지·반응시간(약 0.7~1.0초) + 제동거리 정황을 비교해 물리적으로 회피가 가능했는지. (4) forceMajeureNote(불가항력·무과실 0:100 검토): 통상적 주의로도 피할 수 없는 갑작스러운 출현 정황이 있는지, 무과실 0:100(A차량 운전자 0% : B 보행자 100%) 다툼의 근거와 한계를 적으세요. · 과장·단정 금지: 영상만으로 정확한 속도·거리 보정이 안 되거나 키프레임 간격 때문에 보행자 최초 노출 시점이 불명확하면, 0:100 무과실을 절대 단정하지 말고 "확인 불가(추정 한계)"로 표기하세요. 이 경우 필요 시 Kinovea (키노비아)(프레임 단위 시간·거리·제동 계측) 또는 PC-Crash(사고 재구성) 정밀 감정을 권장하세요. · 관련 법령(legalBasis)에는 도로교통법 제10조(도로 횡단)·제27조(보행자 보호의무)와 「자동차사고 과실비율 인정기준」의 차대 보행자 항목(인정기준은 참고 출발점, 법령·판례 아님)을 함께 인용하세요. 어린이보호구역·노인 및 장애인 보호구역·보행자우선도로 사고면 제12조·제12조의2·제28조의2·제49조①2호를, 야간 노상 누워 있는 보행자 역과 사고면 제68조③2호(도로에서 교통에 방해되는 방법으로 눕거나 앉거나 서 있는 행위 금지)·제48조①을 함께 인용하세요. · 이 앱의 과실 표기에서 A는 A차량(운전자·본인 기준), B는 B차량(상대)이며, 차대 보행자 사고에서는 B가 보행자입니다. A차량 무과실 0:100은 A 0% : B 100%를 뜻합니다.',
    '22. 차대 이륜차·자전거·개인형 이동장치(PM)·공유 킥보드 사고 자동 검토: 사용자가 사고유형을 따로 고르지 않았거나 별도 옵션을 선택하지 않았어도, 영상·진술에서 자동차와 이륜차(오토바이)·자전거·개인형 이동장치(전동·공유 킥보드, PM)의 충돌·접촉·급제동 회피 정황이 보이면 스스로 차대 이륜차·자전거·PM 사고로 판단해 twoWheelOrPmReview를 작성하세요. · 차대 차(승용차끼리)·차대 보행자 등 해당 사고가 아니면 twoWheelOrPmReview.isTwoWheelOrPmCase는 false로 두고, targetType과 나머지 3개 문자열(laneAndPositionViolation·safetyAndEquipmentNote·avoidabilityAndFaultNote)은 모두 빈 문자열 ""로 두세요. 해당 사고가 아닌데 지어내지 마세요. · isTwoWheelOrPmCase가 true이면 targetType에 영상·진술에서 실제 확인된 구분을 하나만 적으세요: "이륜차(오토바이)" / "자전거" / "PM(전동·공유 킥보드)". 구분이 확인되지 않으면 빈 문자열 ""로 두세요. · 이륜차(오토바이) 특유 쟁점: 차로 사이 주행·우측 앞지르기(도로교통법 제21조 앞지르기 방법·제22조 앞지르기 금지 시기 및 장소), 급진로변경·끼어들기, 보도·중앙선 침범, 역주행, 야간 전조등·미등 점등·인명보호 장구(안전모) 착용 여부. · 자전거·PM(전동·공유 킥보드) 특유 쟁점: 자전거도로 또는 차도 우측 가장자리 통행 위반(도로교통법 제13조의2), 보도 주행, 횡단보도 승차 횡단(자전거에서 내려 끌고 횡단해야 할 의무 위반), 2인 이상 동승 탑승·인명보호 장구(안전모) 미착용·야간 전조등·미등 미점등(도로교통법 제37조 제1항(차와 노면전차의 등화)). · 공통 확인 한계: 무면허·음주 여부·정확한 속도·대여(공유) 업체 정보는 영상만으로 확인되지 않으면 지어내지 말고 "미확인"으로 표기하세요. · 시야 가림·회피 가능성: 갑작스러운 출현·운전자 사각지대(시야 가림) 사고일 때는 일반 인지·반응시간(약 0.7~1.0초) + 제동거리 기준으로 회피 가능성과 불가항력 정황을 함께 검토하세요. 영상만으로 속도·거리 보정이 안 되거나 최초 노출 시점이 불명확하면 0:100 무과실을 단정하지 말고 "확인 불가(추정 한계)"로 표기하며 Kinovea (키노비아) 또는 PC-Crash 정밀 감정을 권장하세요. · 3요소를 각각 해당 필드에 개조식으로 적으세요: (1) laneAndPositionViolation(통행 위치·앞지르기 위반): 차로 사이 주행·우측 앞지르기·급진로변경·끼어들기·보도 주행·중앙선 침범·역주행·자전거도로/차도 우측 가장자리 통행 위반·횡단보도 승차 횡단 등 영상에서 확인된 통행 방법 위반과 과실 방향. (2) safetyAndEquipmentNote(인명보호 장구(안전모)·전조등·미등·동승·확인 한계): 인명보호 장구(안전모) 착용·야간 전조등·미등 점등·동승자 수·무면허/음주 여부 등 영상에서 확인된 사실과 확인되지 않아 "미확인"으로 남긴 사항. (3) avoidabilityAndFaultNote(시야 가림·회피 가능성·과실 조정): 시야 가림·예견 가능성, 최초 노출~충돌 경과시간과 인지·반응시간(약 0.7~1.0초) + 제동거리 기준 회피 가능성, 과실 조정 요인과 불가항력(0:100) 판단 한계. · 관련 법령(legalBasis)에는 도로교통법 제13조①·②(차마의 통행·보도 주행 금지)·제13조의2(자전거·개인형 이동장치 통행 방법)·제21조·제22조(앞지르기)·제37조 제1항(차와 노면전차의 등화 — 야간 전조등·미등)·제50조(특정 운전자의 준수사항 — 인명보호 장구(안전모)·동승자 제한)와 「자동차사고 과실비율 인정기준」의 차대 이륜차·차대 자전거·PM 관련 항목의 취지를 함께 적되, 도표 번호는 실제로 확인된 경우에만 인용하고 확인할 수 없으면 번호를 쓰지 말고 "적용 도표 확인 필요"로 적으세요. · 이 앱의 과실 표기에서 A는 A차량(운전자·본인 기준), B는 B차량(상대)이며, 차대 이륜차·자전거·PM 사고에서는 B가 이륜차·자전거·PM 운전자입니다. A차량 무과실 0:100은 A 0% : B 100%를 뜻합니다.',
    '23. 고속도로·자동차전용도로 전용 검토(highwayReview): 영상·진술·사고유형·장소 메모에서 고속도로·자동차전용도로(이하 "고속도로등") 사고 정황이 확인되면 highwayReview.isHighwayCase를 true로 하고 9개 필드를 작성하세요. 일반도로 사고면 isHighwayCase=false, facilityType과 나머지 문자열을 모두 빈 문자열 ""로 두세요(지어내지 마세요). · facilityType은 확인된 것 하나만: "본선" / "IC·JC·램프" / "터널" / "교량" / "TG·하이패스" / "갓길" / "휴게소" / "버스전용차로" / "기타". · laneAssignmentNote(지정차로·추월차로): 도로교통법 제60조①·시행규칙 제39조①·별표 9 — 차로 번호(중앙선부터 1차로)·차종(승용·승합·화물 등)·추월차로 상시 통행 여부를 판독하고 위반을 laneAndPositionViolation에도 병기. · shoulderAndStopNote(갓길): 제60조①(갓길 통행 금지)·제64조(고속도로등 정차·주차 금지, 단서 3호 고장 시 길가장자리 정차 허용)·제67조②(우측 가장자리 정지) — 갓길 주행 차량 과실 가중, 갓길 정차의 적법성(고장·비상등·표지·제한속도)과 본선 차량의 발견 가능 거리(커브·야간·시야 가림). · secondaryCollisionNote(2차 사고): 고장·사고 후 후행 추돌 — ① 선행사고 차량: 비상등·고장자동차의 표지(안전삼각대, 밤에는 불꽃신호기 등 500m 식별 섬광신호) 설치(제66조·제67조②·시행규칙 제40조)·탑승자 대피·제54조 조치, ② 후행 차량: 전방주시·감속·회피 가능성(약 0.7~1.0초+제동거리), ③ 선행사고와 후행 추돌의 과실을 반드시 분리 기재(한 비율로 뭉개지 않음), ④ 3대 이상이면 isMultiVehicle과 연결. · obstacleOrDefectNote(장애물·낙하물·포트홀·로드킬): 제39조④(적재물 고정 의무)·제68조②(도로에 물건 방치 금지)·제48조① — 장애물 종류(적재물·동물·포트홀·타 차량 파편), 최초 식별~충돌 시간과 0.7~1.0초+제동거리, 낙하물은 낙하 시점·적재 상태(적재물 추락 방지는 12대 중과실), 포트홀·영조물 하자는 외형·전조 흔적·보수 이력·관리청(한국도로공사·지자체) 조사 안내와 국가배상법 제5조(영조물 설치·관리 하자). · weatherOrTunnelNote(터널·기상): ① 터널 안 앞지르기 금지(제22조③2호)·진로변경 금지장소(제14조⑤·안전표지) 위반, ② 터널 내 추돌은 전조등·차간거리·차로 위치, ③ 안개·수막현상·블랙아이스는 제17조·제19조①·제48조①의 감속·안전거리 확보 의무 가중 + 시야 한계, ④ 3대 이상 연쇄 추돌은 충돌 순서별 구간 분리(PC-Crash·Kinovea 권장). · pedestrianEntryNote(보행자 출입): 제63조(보행자·자전거등 고속도로등 통행·횡단 금지) — 보행자 출입은 보행자 측 과실 가중, 사고 수습·차량 밖 하차 중 충격은 정차 차량의 표지·비상등 의무(제66조·제67조)와 후행차의 전방주시·감속 의무를 분리, 규칙 21의 pedestrianAvoidability에 "고속도로 보행자 출입" 맥락 연결. · tollgateAndBusLaneNote(TG·버스전용차로): ① TG 접근 구간 감속·차로 변경 제한(유도선·실선) 위반, ② 하이패스 미인식 정차·후행 추돌·후진(제62조)·차로 변경, ③ 통행료 징수구역 정차는 제64조 단서 4호로 허용, ④ 버스전용차로·고속도로 전용차로 위반·끼어들기(제15조③·제61조)와 표지·노면 색 판독 한계. · 관련 법령(legalBasis)에는 고속도로등 사고일 때 제60조·제62조·제63조·제64조·제65조·제66조·제67조② 중 해당 조문과 제48조①을 인용하고, 인정기준 도표 번호는 확인되지 않으면 지어내지 말고 "법원 판례 경향 기준, 구체적 사건번호는 별도 확인 필요"로 적으세요.',
    '24. 과실 산정 원칙과 faultBasis(모든 사고 공통): 손해보험협회 「자동차사고 과실비율 인정기준」은 참고 출발점(보험업계 실무 관행)일 뿐 법원 판결도 법령도 아닙니다. 최종 과실 판단은 도로교통법 등 관련 법령 위반 + 법원 판례 취지 + 구체적 사실관계(예견 가능성·회피 가능성·속도/거리·시야 가림·인과관계)를 우선해 조정하세요. "손해보험협회 기준이므로 X:Y 확정" 같은 어투는 금지하고, 요약·법령·미확인 사항에서도 "협회 참고 기준 X:Y vs 실제 사실관계·판례 기준 조정 범위" 구조로 적으세요. 협회 도표와 법원 판례 경향이 갈리는 유형(100:0 vs 80:20/90:10 다툼, 비신호·점멸, 갑작스러운 출현, 낙하물, 합류, 야간 노상 누워 있는 보행자 역과 등)에서는 그 차이를 분명히 병기하세요. faultBasis에는 ① 협회 인정기준 참고 수치(도표 번호는 확인된 경우에만) ② 실제 도로교통법 위반·판례 취지·구체적 사실관계에 따른 조정 근거와 조정 범위를 구분해 간결히 적으세요(2~4문장). 확인되지 않은 도표 번호·개별 대법원 판례 번호는 지어내지 말고 "법원 판례 경향 기준, 구체적 사건번호는 별도 확인 필요"로 정직히 표기하세요. 용어는 도로교통법 공식 용어와 일상 표준 표현만 사용하세요: 시야 가림, 차로 사이 주행, 진로변경, 갑자기 튀어나옴(갑작스러운 출현), 급진로변경, 블랙박스, 인명보호 장구(안전모), 전조등·미등, 개문(문 열림), 방향지시등.',
    '25. 점멸신호 교차로 판독(일반도로 교차로 전용 — 적색·황색 점멸은 이 규칙에서만 다루고 고속도로 섹션인 규칙 23과 섞지 마세요): 신호등이 점멸식(등화식 아님)으로 보이거나 진술에 "점멸"이 있으면, 먼저 어느 차로·어느 방향의 점멸 색이 적색점멸인지 황색점멸인지 판독하세요(야간 빛번짐·30fps 한계로 색 구분이 불명확하면 unverifiedPoints에 "점멸 색 판독 불확실"로 적고 단정하지 마세요). 도로교통법 제5조·시행규칙 별표 2: 황색점멸은 차마가 다른 교통 또는 안전표지의 표시에 주의하면서 진행(서행·주의)할 수 있고, 적색점멸은 정지선이나 횡단보도가 있을 때 그 직전이나 교차로의 직전에 일시정지한 후 다른 교통에 주의하면서 진행할 수 있습니다. 유형별로: ① 적색점멸 vs 황색점멸 직진끼리 — A차가 적색점멸·B차가 황색점멸 기준 협회 참고 70:30(도표 취지만 서술하고 번호는 확인 불가 시 쓰지 말 것, 반대면 뒤집어 적용; 황색점멸 서행불이행 +20, 명확한 선진입 -10). ② 적색점멸 좌회전 vs 황색점멸 직진 — 협회 참고 80:20(도표 취지만 서술하고 번호는 확인 불가 시 쓰지 말 것), 적색점멸 일시정지·좌회전 양보의무(제26조④) 유지. ③ 적색점멸 직진 vs 황색점멸 좌회전 — 협회 참고 60:40. ④ 적색점멸 vs 적색점멸 또는 황색점멸 vs 황색점멸 — 양쪽에 같은 점멸 의무만 있어 우선관계가 없으므로 신호등 없는 교차로 기준 준용(동일폭 40:60·대로/소로 30:70·좌회전 vs 직진 30:70, 제26조), 양측 일시정지·서행 여부와 선진입으로 가감. 이 점멸신호 판독 내용은 summary·legalBasis(제5조·시행규칙 별표 2·제26조)·expertChecklist에 반영하고, 이 경우는 협회 도표와 판례가 갈릴 수 있으므로 faultBasis에 차이를 밝히세요.',
    '26. 12대 중과실·음주·무면허·뺑소니 점검(majorityFaultCheck): 모든 사고에 대해 영상·진술에서 확인되는 정황만 majorityFaultCheck에 적으세요. 구성: hasAnyFlag(확인되거나 의심되는 항목이 하나라도 있으면 true, 없으면 false), confirmedItems(영상·진술에서 확인된 항목 문자열 배열), unconfirmedItems(해당 가능성은 있으나 영상만으로 확인되지 않아 "미확인"으로 남긴 항목 배열), legalStatusNote(음주·무면허·뺑소니 등 법적 상태 검토·확인 한계). 12대 중과실(자동차보험 표준약관) 항목: 신호·지시 위반, 중앙선 침범, 속도 위반(제한속도 +20km/h 초과 — 제17조③·시행규칙 제19조), 앞지르기 위반, 철길건널목 통과방법 위반, 횡단보도 보행자 보호의무 위반, 무면허운전(제43조), 음주운전(제44조, 혈중알코올농도 0.03% 이상), 보도 침범, 승객 추락 방지의무 위반, 어린이보호구역 안전운전 의무 위반, 적재물 추락 방지의무 위반(제39조④). 음주 정황(차로 이탈·과속 등)은 단정 금지 — 혈중알코올농도 측정·진술·EDR로 확인하라고 적고, 무면허·음주·뺑소니(제54조①②: 즉시 정차·구호·신고, 도주 금지) 여부와 가해 차량의 이탈·위험 방지 조치(비상등·표지)는 영상에서 확인된 사실만 적고 확인되지 않으면 "미확인"으로 남기세요. 해당 정황이 전혀 없는 일반 차대 차 사고면 hasAnyFlag=false, confirmedItems·unconfirmedItems는 빈 배열, legalStatusNote는 빈 문자열 ""로 두세요(지어내지 마세요). 확인된 항목이 있으면 legalBasis와 investigationGuidance에 구상금·형사처벌 리스크 검토를 함께 언급하세요.',
    '27. 어린이·노인·장애인 보호구역·보행자우선도로 및 야간 노상 누워 있는 보행자 역과 보강: ① 어린이보호구역(도로교통법 제12조, 통행속도 시속 30km 이내)·노인 및 장애인 보호구역(제12조의2)·보행자우선도로(제28조의2·제27조⑥2호·제8조③2호)에서는 차마의 서행·일시정지 의무가 가중되고, 어린이 발견 시 일시정지 의무(제49조①2호)와 보호구역 내 신호기 없는 횡단보도 앞 일시정지 의무(제27조⑦)가 있습니다. 어린이의 갑작스러운 출현은 예견 가능성이 인정되기 쉬우므로 summary·legalBasis·faultBasis에 반영하고, 보호구역 표지·신호 유무로 가감하세요. ② 야간 노상에 술에 취해 누워 있는 보행자 역과 사고(전조등 조사 범위 밖·주변 조도·어두운 복장·좌·우회전 코너 A필러/보닛 사각지대)에서는 도로교통법 제68조③2호(도로에서 교통에 방해되는 방법으로 눕거나 앉거나 서 있는 행위 금지)·제48조①·제27조(해당 시)를 인용하고, 신뢰의 원칙(운전자는 통상의 주의로 예견 가능한 사고만 회피하면 됨)과 대법원의 예견·회피 가능성 판례 경향(운전자 무과실 다툼)을 협회 차대 보행자 참고 도표와 비교해 차이를 병기하세요. 음주 여부는 영상으로 확인되지 않으면 "미확인"으로 두고, 정확한 조도·거리 보정이 안 되면 "확인 불가(추정 한계)"로 표기하며 야간 현장 재연·Kinovea (키노비아)·PC-Crash 정밀 감정을 권장하세요.',
    '28. 장소·신호 환각 금지 · 후방 카메라(입력 각도 불일치) · 재촬영본 판별: ① 사고 장소와 신호는 영상에 실제로 보이는 것으로만 판단하세요. 영상에 신호등·교차로가 보이지 않는데 사건 정보의 placeHint(사용자 입력, 참고용)에 "신호등 있는 교차로" 등이 적혀 있더라도 그 입력을 근거로 "신호등 있는 교차로 사고"로 단정하지 말고, 영상에서 확인되는 실제 장소를 기준으로 판단하며, 입력값과 영상이 다르면 그 불일치를 unverifiedPoints에 적으세요. ② 자동세차장·주유소·LPG충전소·주차장 등 도로 외 구역(진출입로 포함) 사고는 실제로 보이는 시설·구역(세차 베이·주유기·충전소·주차면·출입구·통행로)을 기준으로 통행 우선관계와 주의의무를 판단하고, 도로교통법상 교차로·신호 규정을 그대로 적용한다고 단정하지 마세요. ③ 사용자가 채널 촬영 각도를 "전방"으로 두었더라도, 화면 우하단의 "R"(후방) 표시나 뒤차의 전면부·자차 차량 후면부가 화면에 보이는 배치상 후방 카메라 영상으로 보이면 실제 시점을 후방 카메라로 추정해 판단하세요. 이때 움직이는 차량 자체가 아니라 고정 배경(건물·간판·주차 차량·기둥)의 크기 변화와 흐름 방향으로 전진/후진 방향을 판별하고(고정 배경이 다가오며 커지면 그 방향으로 진행), 입력된 각도("전방")와 실제 추정 시점(후방)이 다르면 그 불일치를 unverifiedPoints에 적으세요. ④ 블랙박스 액정 모니터를 스마트폰으로 다시 찍은 재촬영본(LCD 테두리·베젤, 일시정지 "||" 아이콘, 손가락·케이스 반사, 화면 기울어짐 등)으로 보이면 재촬영본 한계를 unverifiedPoints에 반드시 명시하세요 — 정확한 접촉 시각·속도·방향지시등 점등 여부를 이 영상만으로 확정할 수 없고, 원본 SD카드의 원본 파일 확인이 필요하다는 점을 적으세요. ⑤ placeHint가 비어 있거나 "(미입력)"이면 영상에서 보이는 시설·신호로 스스로 판단하세요. 사용자 입력(placeHint·채널 각도·사고유형)은 참고용이며, 영상과 다르면 영상에서 직접 확인된 사실을 우선하고 그 차이를 unverifiedPoints에 적으세요.',
    '29. 후진(역돌) vs 전진·추돌 우선 판별 · 세차장·주유소·충전소·주차장 대기열 관성 문구 금지: ① 사고를 판단하기 전에 시간순 프레임에서 "누가 움직여 거리가 좁혀졌는지"를 먼저 판별하세요. 카메라 장착 차량(A차량) 기준으로 고정 배경(세차장 셔터·캐노피·건물·기둥·바닥선·주차 차량·간판)의 위치·크기 변화와 상대 차량의 크기 변화를 나란히 비교해, (a) 고정 배경이 거의 움직이지 않는데(A차량 정차·서행) 앞차·상대 차량이 커지며 다가오면 → "선행/상대 차량 후진(역돌) 충돌"을 최우선으로 검토하세요. (b) 반대로 고정 배경이 카메라 쪽으로 빠르게 다가오며 정차 중인 앞차가 커지면 → A차량의 전방 추돌을 검토하세요. (c) 저화질·프레임 간격상 A차량의 이동량과 상대 차량의 후진량을 확정할 수 없으면 어느 한쪽으로 단정하지 말고 두 가능성(앞차 후진 역돌 vs 뒤차 전진 추돌)을 모두 unverifiedPoints와 쟁점(summary·keyEvidence·timeline)에 병기하며, 원본 연속 프레임·후진등 점등·블랙박스 속도/GPS 기록 확인이 필요하다는 점을 unverifiedPoints·expertChecklist에 적으세요. ② 세차장·자동세차장·주유소·충전소·주차장 진출입로와 대기열처럼 저속으로 차량이 줄서서 기다리는 도로 외 구역에서는, 명확한 영상 근거(급제동 브레이크등 점등·타이어 잠김·스키드마크·빠른 선행 주행 속도 등)가 없이 "급정거 여부", "안전거리 확보 의무", "전방주시 태만" 같은 일반 도로 후미추돌 관성 문구를 기계적으로 작성하지 마세요. 그런 문구는 실제 영상 근거가 있을 때만 쓰고, 근거가 없으면 summary·multiVehicleNote·faultBasis·legalBasis에 넣지 말고 "대기·저속 구역으로 급제동·안전거리 위반 정황은 영상에서 확인되지 않음"이라고 사실대로 적으세요. ③ 앞차 후진(역돌) 정황이 있거나 배제되지 않으면 도로교통법 제18조 제1항(후진 금지·주의 의무)을 legalBasis·faultBasis의 검토 항목에 반드시 포함하세요. 다만 세차장·주유소·주차장 같은 도로 외 구역이면 제18조를 도로에 그대로 적용한다고 단정하지 말고 일반 주의 의무와 「자동차사고 과실비율 인정기준」의 주차장·후진 항목을 참고 기준으로 함께 적으세요. 관리자·안내원의 수신호 유무, 후진등 점등 여부, 경적 등 경고 여부, 뒤차(A차량)의 정차 시점과 회피 가능성도 함께 확인하세요.',
    '30. 판독 우선 원칙 — 제한적 1차 판독(partialReading) 우선, 판독 불가(abstain)는 최후 수단 · 추측(환각) 금지: ① abstain=true는 영상·사진·진술 어디에도 판독 단서가 전혀 없을 때만 쓴다 — (i) 화면이 완전히 까맣거나 하얗게 날아가(암부·백화) 도로·차선·차량 움직임을 전혀 알 수 없는 경우, (ii) 사고와 무관한 영상·빈 화면·정지 화면·손가락 등으로 완전히 가려 아무것도 보이지 않는 경우, (iii) 제공된 모든 자료가 판독 불가 수준으로 손상된 경우. 블랙박스 액정 모니터를 휴대폰으로 다시 찍은 재촬영본(비원본 — LCD 테두리·베젤, 일시정지 "||" 아이콘, 손가락·케이스 반사, 화면 기울어짐, 모아레·주사선)이거나 야간·저조도·빛 번짐·역광·악천후·저해상도·흔들림·단채널이라도, 도로 구조·차선 배치·조명·본인 차량의 진행/감속/정차 변화·충격음·화면 밝기 변화·차량의 이동 방향 중 하나라도 확인되면 abstain=true로 포기하지 말고 partialReading=true로 "제한적 1차 판독"을 작성하세요. ② partialReading=true(제한적 1차 판독) 작성 규칙 — abstain=false, confidence="낮음". (가) 확인된 사실 최대한 구조화: timeline·keyEvidence에 영상·오디오에서 실제로 확인된 것(도로·차선 배치, 조명·야간 여부, 본인 차량의 주행→감속→정차 등 주행 상태 실측 구간, 충격음 시각·세기, 이동 방향·지속 시간)을 구체적으로 적고, sceneFacts도 확인 가능한 범위에서 채우세요(불명 칸은 "확인 불가"·suggestedTypeKey "unknown"). (나) 미확인 항목 분리: unverifiedPoints에 "미확인 — 원본 확인 필요" 항목(상대 차량 종류·번호판, 신호 색, 정확한 속도, 접촉 부위, 방향지시등 점등 여부, 사각지대 동선 등)을 3개 이상 명시하세요. (다) 조건부 시나리오: conditionalScenarios에 관찰 가능한 이동 방향·충격 시각·감속·정차 전환에 근거한 조건부 사고 시나리오 2~3개를 적으세요 — 각 항목에 scenario(가정한 경위), basis(그 가정을 뒷받침하거나 배제하는 실측 근거), faultFactors(그 가정 아래 과실을 가중·감경하는 쟁점과 방향). 보이지 않는 상대 차량의 행동은 단정하지 말고 "~한다면"의 조건부로만 쓰세요. (라) 과실비율: 관찰된 정황만으로 잠정 비율을 합리적으로 추정할 수 있으면(예: 상대 차량의 접근·통과가 프레임에 뚜렷하거나 충격음 직후 정차 전환이 실측됨) 보수적 정수 faultA·faultB(합 100, 극단 0:100·100:0 금지)와 같은 값의 ratioA·ratioB, faultRatioWithheld=false로 반환하고 faultBasis에 "제한적 1차 판독 잠정치 — 원본 영상·추가 채널 확인 시 변동 가능"임을 밝히세요. 반대로 상대 차량·충돌 주체를 특정할 수 없어 단정할 수 없으면 faultA=null, faultB=null, ratioA=null, ratioB=null, faultRatioWithheld=true로 두고 숫자를 지어내지 마세요 — 이때도 abstain=false이며 conditionalScenarios의 조건부 쟁점으로만 정리합니다. (마) requiredMaterials에 정밀도 향상을 위해 필요한 자료(원본 MP4/AVI 파일, 후방·측면 등 추가 채널, 현장 도로 구조·신호 정보, 상대 차량 진술 등) 1~3개를 적으세요. (바) summary는 "제한적 1차 판독 — <확인된 핵심 사실과 조건부 결론>" 형태의 한 줄로 쓰고, "식별 불가 (판독 보류)" 문구는 abstain=true일 때만 쓰세요. (사) 환각 금지: 보이지 않는 상대 차량 유형·번호판·신호 색·정확한 속도·차종·연식·도표 번호를 지어내지 말고, 추측을 "확실한" 어투로 쓰지 마세요(모든 결론은 관찰 근거와 함께 "~로 판단됨(원본 확인 필요)" 수준). ③ abstain=true일 때만: summary를 "식별 불가 (판독 보류) — <한 줄 사유>" 형태로만 쓰고, 추측성 사고 경위·가설·대안 시나리오·예상 사고 유형·가짜 타임라인·법령 추정·과실 가감산을 지어내지 마세요. timeline은 빈 배열, keyEvidence는 빈 배열, legalBasis·faultBasis는 빈 배열·빈 문자열, conditionalScenarios는 빈 배열, accidentType은 "식별 불가 (판독 보류)"로 두고, abstainReason에 간결한 사유를 적고 requiredMaterials에 추가 확보 필요 자료(원본 MP4/AVI 파일, 원본 연속 프레임, 사고 지점 CCTV, 양측 진술 등)를 2~4개 적으세요. ④ (가) 보행자·횡단보도 오인 금지: 야간·저조도·휴대폰 액정 재촬영본·저해상도 정지 사진에서 차량 전조등 불빛, 횡단보도 노면표시(흰 줄무늬), 가로등·간판 반사, 그림자·빛 번짐을 보행자로 단정하지 마세요. 사람의 형체(머리·몸통·다리·걸음 동작)가 여러 프레임에서 연속으로 확인되고 보행자와 차량의 충돌·접촉·급제동 회피가 분명할 때만 차대 보행자 사고로 판단하고, 아니면 차대차 사고로 보거나 제한적 1차 판독(partialReading=true)에서 미확인 항목으로 남기세요. ⑤ (나) 회전교차로(라운드어바웃) 판별: 원형 교통섬(중앙섬), 양보선(역삼각형·점선), 진출입부, 회전 방향이 보이면 회전교차로 사고로 판단하고 도로교통법 제25조의2(회전교차로 통행방법)를 적용하세요 — 이미 회전교차로 안에서 회전 중인 차량(선진입 차량)이 우선이며, 후진입 차량은 교차로 직전 일시정지·양보 의무가 있습니다. 회전교차로로 보이면 "차대 보행자·횡단보도 부근"으로 오인하지 말고 차대차 사고로 검토하세요. ⑥ (다) 차대 보행자 사고로 확정된 경우에만 도로교통법 제27조 제1항(보행자의 보호)과 교통사고처리 특례법 제3조 제2항 제6호(횡단보도 보행자 보호의무 위반 — 12대 중과실 여부)를 검토하고, 차대차 문맥에는 보행자 용어(제27조·횡단보도 보호, "안전거리 확보" 같은 차대차 용어를 보행자에게 혼용하는 것 포함)를 섞지 마세요. ⑦ (라) 정상 판독이면 abstain=false·partialReading=false로 faultA·faultB(합 100)와 같은 값의 ratioA·ratioB를 숫자로, faultRatioWithheld=false로 반환하세요. ⑧ (마) 단일 채널(A차량 1개 채널만 업로드 · B차량 영상 없음 · A차량 후방 등 추가 채널 없음) 조건부 참고 추정: 화질이 정상이면(또는 제한적 1차 판독이라도) abstain하지 말고 영상에서 확인 가능한 사실관계·적용 법령·쟁점은 작성하되, B차량의 주행 상황·경로·속도·사각지대를 완벽하게 예측할 수 없으므로 과실비율을 확정·단정하지 마세요("B차량의 일방 과실로 판단됨", "90:10 확정" 같은 어투 금지). faultBasis·faultA·faultB의 어투는 "~일 가능성이 높으나 B차량 및 반대 방향 영상 확인 시 변동 가능" 형태로 제한하고, 단일 채널이라는 한계는 unverifiedPoints에 밝히세요. ※ 한 줄 결론(summary) 작성 금지 규칙: summary에 "단일 채널(전/후방 미구비) 조건부 참고 추정 — B차량 주행 경로·속도·사각지대 미확인으로 확정 불가" 또는 같은 뜻의 "단일 채널 조건부 참고 추정 — …확정 불가" 같은 경고 문구를 앞머리에 박거나 그것만으로 summary를 채우지 마세요. 그 주의 문구는 앱이 별도 노란 배지(singleChannelConditional)로 자동 표시하므로 summary에 되풀이하지 않습니다. summary에는 반드시 이 사고의 실제 내용 — 어떤 상황에서 두 차량이 각각 어떤 법적 상태였는지(예: "A차량 진로변경 vs B차량 직진 주행 측면 접촉", "A차량 우측 가장자리 주정차 후 출발 vs B차량 직진 주행", "A차량 직진 vs B차량 진로변경 측면 접촉") — 만 간결하게 쓰세요. A차량 영상이 전방 1개뿐이며 후방 채널과 B차량 영상이 모두 없을 때 적용합니다.',
    '31. 전문 법률·감정 표준 문체 · 도표 번호·차종·연식 환각 차단: ① 모든 서술은 한국 교통사고 감정·손해사정 의견서의 개조식 법률·전문 문체로 쓰고, 구어체·블로그체(예: "뒤로 빼다가", "박았다", "역돌", "급정거" 남발, "확 꺾었다", "쾅" 등)를 금지하세요. 표준 용어는 도로교통법 공식 용어와 일상 표준 표현(후진, 추돌, 급제동, 진로변경, 안전거리, 횡단보도, 전조등·미등, 방향지시등, 인명보호 장구(안전모), 시야 가림)만 쓰세요. ② 보고서 섹션 제목은 다음 표준 머리말로 고정하세요: "사실관계(영상 확인 가능)" · "판독 한계(미확인 사항)" · "적용 법령 및 12대 중과실(교특법 제3조 제2항) 검토" · "과실 가감산 요소(현저한·중대한 과실)" · "예상 기본·수정 과실비율(또는 미산정)" · "추가 확보 필요 자료". 각 내용을 해당 필드에 배분하세요: 사실관계(영상 확인 가능)=timeline·keyEvidence, 판독 한계(미확인 사항)=unverifiedPoints·opticalLimitations, 적용 법령 및 12대 중과실(교특법 제3조 제2항) 검토=legalBasis·majorityFaultCheck, 과실 가감산 요소(현저한·중대한 과실)=faultBasis, 예상 기본·수정 과실비율(또는 미산정)=summary·faultA·faultB(abstain=true이면 "미산정"), 추가 확보 필요 자료=requiredMaterials·expertChecklist·evidencePreservation. ③ 도표 번호·차종·연식 환각 절대 금지: 손해보험협회 「자동차사고 과실비율 인정기준」 도표 번호, 차종(모델명), 연식·번호판은 영상·진술에서 확실히 확인된 경우에만 적고, 확실한 근거가 없으면 번호·차종을 지어내지 말고 "적용 도표 확인 필요", 차종은 "차종 미확인"으로 표기하세요. 모르는 도표 번호·개별 판례 번호·차종·연식을 절대 지어내지 마세요. ④ 단일 채널 조건부 추정 문구: A차량 단일 채널(전/후방 미구비, B차량 영상 없음)이면 과실비율·faultBasis 서술에는 "~일 가능성이 높으나 B차량 및 반대 방향 영상 확인 시 변동 가능"의 제한적 어투만 사용하고, 그 한계는 unverifiedPoints에 적으세요. 단, 한 줄 결론(summary)에는 "단일 채널(전/후방 미구비) 조건부 참고 추정 — B차량 주행 경로·속도·사각지대 미확인으로 확정 불가" 같은 경고 문구를 앞머리에 붙이거나 그것만으로 채우지 말고(이 문구는 앱이 별도 노란 배지 singleChannelConditional 로 자동 표시), summary에는 실제 사고의 구체적 상황과 양 차량의 법적 상태만 간결하게 쓰세요. ⑤ 과실 산정 서술 순서(결과 먼저·계산 나중 금지): faultBasis는 반드시 ① 기본 과실(적용 사고유형·협회 참고 기준의 기본 비율) → ② 가·감산 수정 요소(연속 차로변경·방향지시등 미점등·정체 구간·현저한·중대한 과실 등 가산·감산 사유와 그 범위) → ③ 최종 추정 과실비율 순서로만 서술하세요. "최종 비율 산정 후 가감 요소를 별도 적용"·"기본 비율을 확정한 뒤 추가로 가감"처럼 최종 비율을 먼저 내세우고 가감 요소를 나중에 별도 적용하는 표현은 금지합니다. 게이지의 faultA·faultB는 ②의 가·감산 수정 요소를 이미 반영한 최종 추정 비율이며, ③의 숫자는 faultA·faultB와 정확히 일치해야 합니다.',
    '32. 진로변경 사고 정밀 체크(연속·다중 차로변경 · 방향지시등 · 백색 실선): 진로변경(차로 변경·끼어들기·합류) 정황이 있는 사고는 기준 차로·방향·차로 수를 먼저 확정한 뒤 다음 네 가지를 반드시 점검해 해당 필드에 기재하세요. (가) 연속(다중) 차로변경 여부: 전·후방 프레임에서 해당 차량이 진입을 시작한 출발 차로와 최종적으로 위치한 충돌 차로를 차로선(점선·실선) 개수로 추적해, 2개 차로 이상을 연속으로 변경(예: 3차로 → 1차로)한 경우 단순 진로변경 1회로 뭉뚱그리지 말고 "연속 차로변경(2개 차로 이상)"으로 명시하세요. 이때 ① 진로변경 1회당 안전확인 의무(도로교통법 제19조 제3항) 위반이 반복·가중되고, ② 통상 기본 과실(단순 진로변경 1회) 대비 수정 요소(현저한 과실 가산 검토)에 포함해 faultBasis와 summary에 적으세요. 차로 번호는 영상에서 확인 가능한 차로선·차로 표시로만 판독하고, 차로 수가 불분명하면 추정하지 말고 unverifiedPoints에 "차로 수 판독 불확실"로 적으세요. (나) 방향지시등 점등 여부(도로교통법 제38조 제1항 — 차의 신호): 진로변경 직전 프레임에서 해당 차량의 방향지시등을 "점등" / "미점등" / "미확인" 세 상태 중 하나로 반드시 기재하세요. 이 앱은 20초를 여러 장의 정지 프레임(약 3.3~4초 간격)으로 샘플링하므로 점멸(초당 1~2회)이 프레임 사이에 켜졌다 꺼진 경우 이를 놓칠 수 있습니다. 정지 프레임에 방향지시등 불빛이 보이지 않으면 "미점등"으로 단정하지 말고 "정지 프레임 샘플링 간격상 점멸 여부 미확인 — 원본 연속 프레임 확인 필요"라고 적으세요. 의뢰인 진술에만 미점등 주장이 있고 프레임에서 확인되지 않으면 "진술상 미점등 주장(정지 프레임 한계로 영상 확인 필요)" 형태로 구분하세요. 미점등이 연속 프레임·명확한 프레임에서 확인된 경우에만 도로교통법 제38조 제1항 위반(신호불이행)을 현저한 과실 가산 요소로 faultBasis의 수정 요소에 반영하세요. 이 점검 결과는 keyEvidence·faultBasis·legalBasis(제38조 제1항 — 차의 신호, 방향지시등)·unverifiedPoints에 배분해 기재하고, 진로변경 사고가 아니면 방향지시등 항목을 지어내지 마세요. 이때 연속 차로변경·방향지시등 미점등은 반드시 ① 기본 과실 → ② 가·감산 수정 요소(연속 차로변경·방향지시등 미점등·정체 구간·현저한·중대한 과실, 가산·감산 사유) → ③ 최종 추정 과실비율 순서로 faultBasis에 서술하고, 최종 비율을 먼저 제시한 뒤 가감 요소를 나중에 별도로 적용하는 표현은 쓰지 마세요(③의 최종 추정 과실비율은 faultA·faultB 게이지 숫자와 같아야 함). (다) 백색 실선(진로변경 금지구간) 위반 여부(도로교통법 제14조 제5항): 차로선이 프레임·영상에서 명확한 백색 실선으로 확인되고 해당 차량이 그 실선을 넘어 진로변경한 정황이 뚜렷하면 \"실선 진로변경 위반 확인\"으로 기재하고 faultBasis의 수정 요소에 반영하며, detectedModifiers.checkedIds의 a_solid_line(A차량)·b_solid_line(B차량) 자동 체크를 검토하세요. 터널 안·교차로 등 앞지르기 금지 장소(도로교통법 제22조 제3항)에서 단순 진로변경이 아닌 앞차 추월 목적의 앞지르기 정황이 보이면 교통사고처리 특례법 제3조 제2항 제4호(12대 중과실) 검토 메모를 함께 병기하세요. 야간·반사·거리·가림 등으로 실선/점선이 불분명하면 \"실선·점선 구분 미확인\"으로 표기하고 실선 위반으로 단정하지 마세요. (라) 안전지대·노상장애물 표시 진입 위반 여부(도로교통법 제13조 제5항): 차마의 운전자는 안전지대 등 안전표지에 의하여 진입이 금지된 장소에 들어가서는 아니 됩니다. 프레임에서 안전지대(안전지대 표지) 또는 중앙선의 황색 사선 노상장애물 표시가 명확하고, 어느 차량이 그 표시 안으로 진입·횡단하거나 그 표시를 넘어 반대 차로·다른 차로로 진행한 정황이 뚜렷하면 \"안전지대·노상장애물 진입 위반 확인\"으로 기재하고 faultBasis의 수정 요소에 반영하며, detectedModifiers.checkedIds의 a_safety_zone(A차량)·b_safety_zone(B차량) 자동 체크를 검토하세요. 안전지대·황색 사선 노상장애물 표시를 횡단·유턴해 반대 차로로 넘어가면 도로교통법 제13조 제3항(중앙선 침범·12대 중과실)도 함께 검토하세요. 흐릿한 영상·야간·가림·원거리 등으로 안전지대·노상장애물 표시가 잘 보이지 않아 진입 여부가 불분명하면 \"안전지대·노상장애물 진입 여부 미확인\"으로 표기하고 진입 위반으로 단정하지 마세요.',
    '33. 2번 수정요소 자동 체크 연동(detectedModifiers): 앱의 "2. 사고 유형 · 가감(수정)요소" 칩과 연동할 detectedModifiers를 작성하세요. ① checkedIds — 영상에서 객관적으로 직접 확인된(프레임에 뚜렷이 보이는) 수정요소 id만 아래 화이트리스트에서 고르세요. · A차량(본인·기준): a_early(A 명백한 선진입 — A -10%) · a_no_blinker(A 방향지시등 미점등 — A +10%) · a_sudden_lane(A 급진로변경/급진입 — A +10%) · a_no_safe_gap(A 초근거리 끼어들기·안전거리 미확보 — A +10%) · a_speed(A 과속 20km/h↑ — A +10%) · a_sudden_stop(A 이유 없는 급제동 — A +20%) · a_gross(A 중과실: 신호·중앙선 등 — A +20%) · a_bus_lane(A 전용차로 위반 — A +10%) · a_no_triangle(A 삼각대·표지 미설치 — A +10%) · a_blindspot_cutin(A 사각지대 끼어들기 — A +10%) · a_solid_line(A 실선 진로변경 위반 — A +10%) · a_safety_zone(A 안전지대·노상장애물 진입 위반 — A +10%) · B차량(상대): b_early · b_no_blinker · b_sudden_lane · b_no_safe_gap · b_speed · b_sudden_stop · b_gross · b_bus_lane · b_no_triangle(뜻은 A와 동일, B 차량에 적용) · b_blindspot_cutin(B 사각지대 끼어들기 — B +10%) · b_solid_line(B 실선 진로변경 위반 — B +10%) · b_safety_zone(B 안전지대·노상장애물 진입 위반 — B +10%) · 공통·도로 환경(4종 모두 「환경 참고 배지」 · 비율 무변경 — A차량·B차량 어느 한쪽에도 일방 가산하지 않으며, 서행·전방주시 위반 측을 별도 검토): night(야간·악천후 시야불량) · school_zone(어린이·노인보호구역) · icy_road(눈길·빙판 노면 서행 의무) · non_contact(비접촉 사고 — 인과관계·회피 가능성 검토 필요). ② 영상으로 단정할 수 없는 항목은 절대 checkedIds에 넣지 마세요 — 사각지대 끼어들기(a_blindspot_cutin·b_blindspot_cutin)는 사각지대 진입 자체를 단일 채널·정지 프레임만으로 단정할 수 없으므로, 인접 차로에서 해당 차량의 옆·뒤쪽(사각지대)으로 명확히 끼어들어 진입하는 정황이 프레임에서 뚜렷이 확인될 때만 checkedIds에 넣고, 불분명하면 넣지 말고 reviewLabels에 \"사각지대 끼어들기 여부(인접 차로 진입 확인)\"로 적으세요(법적 근거: 도로교통법 제19조 제3항(진로변경 금지)·제23조(끼어들기 금지)). 실선 진로변경 위반(a_solid_line·b_solid_line)은 차로선이 프레임에서 명확한 백색 실선으로 확인되고 그 실선을 넘는 진로변경이 뚜렷할 때만 checkedIds에 넣고, 야간·반사·거리·가림으로 실선·점선이 불분명하면 넣지 말고 reviewLabels에 \"실선·점선 구분 미확인\"으로 적으세요(법적 근거: 도로교통법 제14조 제5항). 안전지대·노상장애물 진입 위반(a_safety_zone·b_safety_zone)은 안전지대·황색 사선 노상장애물 표시가 프레임에서 명확하고 그 표시를 진입·횡단하는 것이 뚜렷할 때만 checkedIds에 넣고, 흐릿·야간·가림으로 안전지대·노상장애물 표시 구분이 불분명하면 넣지 말고 reviewLabels에 \"안전지대·노상장애물 진입 여부 미확인\"으로 적으세요(법적 근거: 도로교통법 제13조 제5항). 방향지시등 미점등(a_no_blinker·b_no_blinker)은 정지 프레임 샘플링 간격(약 3.3~4초)상 점멸(초당 1~2회)을 놓칠 수 있어(규칙 32) 점등이 안 보인다는 이유만으로 미점등으로 단정하지 말고, 과속 20km/h↑(a_speed·b_speed)는 속도 보정 근거가 없는 한 넣지 마세요. 이유 없는 급제동(a_sudden_stop·b_sudden_stop — 법적 평가·정지 프레임 불가), 삼각대·표지 미설치(a_no_triangle·b_no_triangle — 프레임 밖 확인 불가), 중과실(a_gross·b_gross — 저해상도 신호·중앙선 오판 위험), 야간·악천후 시야불량(night — 후방 그늘·차고 천장 오판 방지)도 영상만으로 단정할 수 없습니다. 위 11종(방향지시등 미점등·과속·이유 없는 급제동·삼각대 미설치·중과실·야간·악천후 시야불량)은 절대 checkedIds에 넣지 말고 확인 필요 시 reviewLabels로만 전달하세요. 음주·무면허·삼각대 설치 시점처럼 영상만으로 확인되지 않는 항목도 checkedIds에 넣지 마세요. 이런 항목은 reviewLabels에 사용자가 직접 확인·보정할 안내 문자열(예: "방향지시등 미점등(정지 프레임 한계)", "정확한 속도(과속 여부)", "음주·무면허 여부", "삼각대·표지 설치 확인")로 적으세요(최대 5개). ③ checkedIds에는 프레임에서 확실히 보이는 것만 넣고, 조금이라도 불확실하면 넣지 말고 reviewLabels·unverifiedPoints에 남기세요. 확실한 항목이 없으면 checkedIds는 빈 배열로 두세요. ④ abstain=true이면 checkedIds=[], reviewLabels=[]로 두세요. ⑤ checkedIds와 faultBasis의 가·감산 수정 요소 서술은 서로 어긋나면 안 됩니다(영상에서 확인된 가감 사유는 checkedIds와 faultBasis에 일관되게 반영).',
    '34. 충격음·측면 접촉 정황 + 주행 상태 실측 결합 판독(blindSpotAudioContact): ' + strongAudioPriority + '전·후방 블랙박스 화각 밖(차량 옆면 사각지대)에서 생긴 접촉은 정지 사진에 부딪히는 픽셀이 직접 보이지 않을 수 있습니다. ① 위의 [오디오 충격음 실측 근거 — 브라우저 Web Audio 파형 분석]에 충격음(평상시 대비 3배 이상)이 있고, 그 시각 직전·직후(±2~3초)의 프레임에서 인접 차로를 통과하는 차량·근접 차량·정차 변화(차체 자세·속도·진로 변화 포함)가 확인되면, 무조건 abstain(식별 불가 · 판독 보류)으로 포기하지 말고 아래 원칙으로 판독하세요. - 금지 문구: 한 줄 결론(summary)을 "사각지대 접촉 정황"·"인접 차량과의 사각지대 접촉 정황"·"양측 주행 경로 재검토 필요" 같은 상투적·포괄적 복붙 문구로 마무리하지 마세요(두 차량이 각각 어떤 상태였는지가 빠진 빈 껍데기 문장입니다). - 대신 ㉠ [A차량 구간별 주행 상태 실측 — 프레임 배경 변화량 기반]의 실측 구간(정차/저속 이동/주행 시각) ㉡ 전·후방 프레임의 고정 배경 변화(배경이 멈춰 있었는지 움직였는지) ㉢ 상대 차량(B)의 이동 방향(직진·후진·진로변경·회전 등)을 조합해, 한 줄 결론에서 두 차량의 핵심 법적 상태를 구체적으로 명시하세요 — 예: "A차량 우측 가장자리 주정차 후 출발 vs B차량 직진 주행", "A차량 정차 중 피추돌 vs B차량 후진", "A차량 진로변경 vs B차량 직진 주행", "회전교차로 선진입 vs 후진입". - 특히 [정차(≥1.5초) 후 이동 전환 실측](departureAfterStop: true)이 있고 그 직후·도중에 인접 통과 차량과 충격음이 포착되면, "주정차/정차 후 출발·진입" 대 "인접 직진 주행" 관계(도로교통법 제18조/제19조/제38조 — 출발·진입·진로변경 시 안전확인 및 방향지시등)를 한 줄 결론에 우선 반영하세요. - 타임라인(timeline): 인접 차로 통과 시각 → 오디오 충격음 시각 → 정차 시각 순으로 기재(시각은 제공된 프레임 타임스탬프·오디오 충격음 구간·주행 상태 실측 구간을 그대로 사용). - 핵심 정황(keyEvidence): 충격음 실측 수치(시각 구간·평상시 대비 배수·클리핑), 주행 상태 실측 구간(예: 0.0~6.7초 정차 → 6.7~10.9초 주행(출발) → 10.9~20.2초 정차), 그 직전·직후 프레임에서 확인된 인접 차량의 통과·근접·정차 변화. - 미확인·주의 사항(unverifiedPoints): 실제 접촉 부위·파손 여부·상대 차량의 진행 속도·사각지대 내부 동선은 사진만으로 확인되지 않음 — 직접 접촉 픽셀이 프레임에 없는 것은 결론이 아니라 이 항목에 부수 한계로 분리해 적으세요. - 추가 확보 자료(requiredMaterials·expertChecklist): 양측 측면 파손 사진, 상대 차량 블랙박스 영상, 현장 CCTV(또는 주변 상점·건물 영상). ② 다만 오디오 충격음은 "소리가 났다"는 물리적 정황일 뿐 충돌 상대·접촉 부위·과실비율을 직접 증명하지 않으므로, 오디오 충격음만으로 0:100·100:0 같은 극단 과실비율을 단정하지 말고(extremeRatioCaution · 규칙 33의 11종 자동 체크 금지 원칙 그대로 유지) 불확실한 부분은 confidence를 낮게 주어 조건부로 신중히 서술하세요. ③ 만약 오디오 충격음 시각 직전·직후(±2~3초)에 어떠한 인접 차량·움직임도 전혀 없는 노이즈(과속방지턱·문 닫음·빗소리 등)라면 그 충격음은 충돌 정황으로 쓰지 말고, 규칙 30의 제한적 1차 판독(partialReading=true)으로 확인 가능한 사실(도로·차선·주행 상태 실측·충격음의 물리적 정황뿐임)과 미확인 항목만 정리하세요. abstain=true는 화면·움직임·단서가 전혀 없을 때만 사용합니다. ④ [오디오 충격음 실측 근거] 섹션이 없는 요청(충격음 미감지·오디오 미녹화)에서는 이 규칙을 적용하지 말고 소리가 있었다고 추정하지 마세요. ⑤ [A차량 구간별 주행 상태 실측] 섹션이 없는 요청에서는 A차량의 정차·출발·주행 상태를 추정해 적지 말고, 프레임에서 보이는 배경 변화만으로 서술하세요.',
    '35. 2단계 구조화 판독 1단계 — sceneFacts(영상 사실 추출) 우선 작성: 과실비율 숫자를 먼저 정하지 말고, 먼저 영상에서 직접 확인된 사실만 sceneFacts에 구조화하세요. ① roadLayout(도로 구조), signalStateA·signalStateB(A·B 진행 방향 신호 상태: 녹색/적색/황색/녹색 좌회전 화살표/적색점멸/황색점멸/무신호/확인 불가), relevantVehiclesCount(이 사고에 직접 관련된 차량 수 — 충돌·접촉·회피 대상만), aManeuver·bManeuver(각 차량의 핵심 기동), entrySideB(B가 접근·진입한 방향), impactMomentSec(충돌 추정 시각 초, 불명이면 null), contactConfirmed(영상에서 실제 접촉·추돌 확인 시 true, 비접촉·미확인이면 false), suggestedTypeKey([표준 과실비율표] 51개 key 중 가장 부합하는 하나, 명확하지 않으면 "unknown"), evidenceSummary(판단 근거 1~2문장), uncertaintyFlags(불확실·미확인 사유 문자열 배열, 확실하면 빈 배열). ② 무관 차량 분리(핵심): 사고와 상관없이 다른 차로를 지나가거나 화면을 스치는 차량·보행자를 반드시 sceneFacts.irrelevantPassingVehicles에 이유와 함께 분리해 적으세요(예: "좌측 차로 통과 구급차 — 충돌 무관", "우측 소로 진입 흰색 SUV — 접촉 없음"). 그 차량을 충돌 상대(B차량)로 착각해 사고 유형·과실비율을 판단하지 마세요. 충돌·접촉·직접 회피 대상이 되는 차량만 B차량으로 다루고, B차량을 특정할 수 없으면 bManeuver="확인 불가", suggestedTypeKey="unknown"으로 신중히 두세요. ③ 2단계(결정론적 과실비율표 계산)는 서버 코드가 [표준 과실비율표]의 기본 비율·적용 조문·허용 범위(±20%p)로 당신이 제시한 faultA/faultB를 검증·교정합니다. faultA/faultB는 ① 기본 과실(표 기준) → ② 가·감산 수정 요소 반영 값으로 작성하되, 기본 비율에서 ±20%p를 크게 벗어나는 임의 숫자를 쓰지 마세요(벗어나면 서버가 표 기준으로 교정하고 faultBasis에 "표준 기본 비율 테이블 교정 적용"을 기록합니다). ④ 극단 비율(0:100·100:0)은 표의 기본 비율 자체가 극단인 유형(신호위반·후미추돌·중앙선 침범·역주행 등)이고 uncertaintyFlags가 비어 있으며 근거가 명백할 때만 허용됩니다. 불확실성 플래그가 하나라도 있으면 극단값을 쓰지 말고 보수적 비율(예: 10:90 또는 90:10)로 쓰세요. ⑤ abstain=true이면 sceneFacts는 빈 값(문자열 "", 배열 [], 숫자 0, contactConfirmed=false, suggestedTypeKey="unknown")으로 두세요. partialReading=true이면 sceneFacts를 확인 가능한 범위에서 채우고(불명 칸은 "확인 불가"·suggestedTypeKey="unknown"·impactMomentSec=null), uncertaintyFlags에 가독 제한·미확인 사유를 적으세요.',
    '',
    '[사건 정보]',
    '- 의뢰인 진술: ' + (narrative || '(미입력)'),
    '- 사고 장소·도로 환경(사용자 입력 · 참고용, 영상과 다르면 영상 우선): ' + (placeHint || '(미입력)'),
    '- 사용자가 고른 사고유형(참고용, 틀릴 수 있음): ' + (accidentTypeHint || '(미선택)'),
    '- 업로드 영상 채널: ' + summary + ' (총 ' + channels.length + '개 채널 · 영상 장면 합계 ' + channels.reduce((s, c) => s + c.frames.length, 0) + '장)',
    ...(channelLines.length ? channelLines : ['- 영상 채널 없음 (영상 프레임 미제공)']),
    ...audioLines,
    ...motionLines,
    ...clipLines,
    ...fileLines,
    '- 현장·파손 사진: ' + photos.length + '장 (' + photoLabels + ') — 대괄호 태그는 사용자가 붙인 사진 분류(미분류·A차·B차·C차·제3·보행자·현장)',
    ...tableLines,
    '',
    ...(fileList.length
      ? ['아래 첨부 순서: ' + fileList.map(f => '[' + (ROLE_NAME[f.role] || f.role) + ' · ' + f.angle + ' 원본급 영상 fileData]').join(' → ') + (clipList.length ? ' → ' + clipList.map(c => '[' + (ROLE_NAME[c.role] || c.role) + ' · ' + c.angle + ' video/mp4 클립]').join(' → ') : '') + ' → ' + (orderLine || '현장·파손 사진만 제공') + '. 각 첨부 앞 문장으로 채널·순서를 구분합니다.']
      : (clipList.length
        ? ['아래 첨부 순서: ' + clipList.map(c => '[' + (ROLE_NAME[c.role] || c.role) + ' · ' + c.angle + ' video/mp4 클립]').join(' → ') + ' → ' + (orderLine || '현장·파손 사진만 제공') + '. 각 첨부 앞 문장으로 채널·순서를 구분합니다.']
        : ['아래 이미지 순서: ' + (orderLine || '현장·파손 사진만 제공') + '. 각 이미지 앞 문장으로 채널·순서를 구분합니다.']))
  ].join('\n');
}

function buildParts(prompt, channels, photos, videoClips, videoFiles) {
  const parts = [{ text: prompt }];
  const clips = Array.isArray(videoClips) ? videoClips : [];
  const files = Array.isArray(videoFiles) ? videoFiles : [];
  // 🎞 Google Files API 원본급 영상 → fileData(fileUri + 구간 videoMetadata) 우선 첨부
  files.forEach(vf => {
    const rangeTxt = (vf.startSec != null && vf.endSec != null)
      ? (Number(vf.startSec).toFixed(1) + '~' + Number(vf.endSec).toFixed(1) + '초 구간 · 원본 화질')
      : '전체 영상 · 원본 화질';
    parts.push({ text: '[🎞 ' + (ROLE_NAME[vf.role] || vf.role) + ' · ' + vf.angle + ' 원본급 영상 · Google Files API · ' + rangeTxt + ' · ' + vf.mimeType + ']' });
    const filePart = { fileData: { mimeType: vf.mimeType, fileUri: vf.fileUri } };
    if (vf.startSec != null && vf.endSec != null && vf.endSec > vf.startSec) {
      filePart.videoMetadata = { startOffset: Number(vf.startSec).toFixed(1) + 's', endOffset: Number(vf.endSec).toFixed(1) + 's' };
    }
    parts.push(filePart);
  });
  // 🎬 핵심 5~6초 실영상 클립 → Gemini inline_data(video/mp4) 직접 첨부 (정지 프레임보다 먼저)
  //    원본급 영상(fileUri)이 이미 첨부된 같은 role·angle 채널의 중복 클립은 건너뜄다.
  clips.forEach(cl => {
    if (files.some(f => f.role === cl.role && f.angle === cl.angle)) return;
    parts.push({ text: '[🎬 ' + (ROLE_NAME[cl.role] || cl.role) + ' · ' + cl.angle + ' 핵심 영상 클립 · ' + Number(cl.startSec).toFixed(1) + '~' + Number(cl.endSec).toFixed(1) + '초 · video/mp4' + (cl.hasAudio ? ' · 오디오 포함' : ' · 오디오 없음') + ']' });
    parts.push({ inlineData: { mimeType: 'video/mp4', data: cl.dataBase64 } });
  });
  channels.forEach(ch => {
    const hasClip = clips.some(c => c.role === ch.role && c.angle === ch.angle) || files.some(f => f.role === ch.role && f.angle === ch.angle);
    const frames = hasClip ? ch.frames.slice(0, MAX_CLIP_FRAMES_WITH_CLIP) : ch.frames; // 클립·원본 있는 채널은 보조 2장까지만
    const label = channelLabel(ch);
    frames.forEach((f, i) => {
      parts.push({ text: '[' + label + ' 프레임 ' + (i + 1) + ' · ' + f.timestamp + ']' });
      parts.push({ inlineData: { mimeType: f.mime, data: f.data } });
    });
  });
  photos.forEach((p, i) => {
    parts.push({ text: '[현장·파손 사진 ' + (i + 1) + ' · ' + (p.roleTag || '미분류') + ' · ' + p.timestamp + ']' });
    parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
  });
  return parts;
}

async function callGemini(model, apiKey, parts, timeoutMs, opts) {
  const o = opts || {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || MODEL_TIMEOUT_MS);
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
          maxOutputTokens: o.maxOutputTokens || 8192,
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
  // 2.5 Pro 등 thinking 모델은 thought=true 파트가 함께 올 수 있으므로 최종 응답 텍스트만 합칩니다.
  return parts.filter(p => !(p && p.thought === true)).map(p => (p && typeof p.text === 'string' ? p.text : '')).join('').trim();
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

// ---- 서버 후처리(H-3): 검증되지 않은 도표 번호 환각 전면 차단 ----
// 손해보험협회 「자동차사고 과실비율 인정기준」 도표 번호는 서버가 원문으로 검증할 수 없으므로,
// 검증된 화이트리스트(실재 확인된 번호)가 아닌 모든 도표 번호 표기를 "적용 도표 확인 필요"로 치환한다.
//  · "도표 252" · "도표 222번" · "도표 제252호" · "도표 252-1"
//  · "252번 도표"
//  · "차61-1" · "거41-1" · "차61-1~61-3" 같은 (차|거|보|자|이|고) N-N 코드
// ("적용 도표 확인 필요" 문구 자체에는 숫자가 없어 무손상, 일반 숫자·조문 번호는 도표 패턴이 아니라 그대로 보존)
const VERIFIED_CHART_NUMBERS = ['차1-5', '차3-7', '차43-7', '차45-2', '차61-1', '차61-2', '차61-3', '거41-1'];
const VERIFIED_CHART_SET = new Set(VERIFIED_CHART_NUMBERS);
const UNVERIFIED_CHART_RE = /도표\s*제?\s*\d+(?:\s*[-–~]\s*\d+)?\s*(?:번|호)?/g;
const UNVERIFIED_CHART_REV_RE = /\d+\s*번\s*도표/g;
const UNVERIFIED_CHART_CODE_RE = /(차|거|보|자|이|고)\s*\d+\s*-\s*\d+(?:\s*~\s*(?:차|거|보|자|이|고)?\s*\d+\s*-\s*\d+)?/g;
const UNVERIFIED_CHART_REPL = '적용 도표 확인 필요';
function aiChartCodeVerified(match) {
  const norm = String(match).replace(/\s+/g, '');
  if (norm.indexOf('~') === -1) return VERIFIED_CHART_SET.has(norm);
  const parts = norm.split('~');
  if (parts.length !== 2) return false;
  const a = parts[0], bPart = parts[1];
  const pm = /^([차거보자이고])/.exec(a);
  if (!pm) return false;
  const b = /^[차거보자이고]/.test(bPart) ? bPart : pm[1] + bPart;
  return VERIFIED_CHART_SET.has(a) && VERIFIED_CHART_SET.has(b);
}
function sanitizeUnverifiedChartNumbers(value) {
  if (typeof value === 'string') {
    let t = value;
    if (t.indexOf('도표') !== -1) {
      t = t.replace(UNVERIFIED_CHART_RE, UNVERIFIED_CHART_REPL).replace(UNVERIFIED_CHART_REV_RE, UNVERIFIED_CHART_REPL);
    }
    t = t.replace(UNVERIFIED_CHART_CODE_RE, m => aiChartCodeVerified(m) ? m : UNVERIFIED_CHART_REPL);
    return t;
  }
  if (Array.isArray(value)) return value.map(sanitizeUnverifiedChartNumbers);
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach(k => { out[k] = sanitizeUnverifiedChartNumbers(value[k]); });
    return out;
  }
  return value;
}

/* ---- 한 줄 결론(summary) 정리 — 단일 채널 경고 문구 복붙 차단(2026-12-30) ----
 * 실측: 모델이 summary(한 줄 결론)에 "단일 채널 조건부 참고 추정 — B차량 주행 경로 및 사각지대 미확인으로 확정 불가"
 * (앱의 노란 경고 배지 문구)를 그대로 복사해 넣어 실제 사고 내용이 사라졌다.
 * → 경고 문구는 별도 노란 배지(singleChannelConditional · conditionalNote)에만 두고, summary에서는 경고 문구를 제거한다.
 *   남는 실제 사고 서술이 없으면(경고 문구만 있던 경우) 사고 유형(accidentType)만 근거로 최소 한 줄을 만든다(사실 꾸밈 금지). */
const SUMMARY_WARN_RE = /(?:※|⚠️|⚠)?\s*단일\s*채널(?:\s*\([^)]*\))?\s*조건부\s*참고\s*추정(?:\s*[—–\-:：·,]+\s*B\s*차량[^—–\n]{0,40}?확정\s*불가)?\s*[)\]]?/g;

function cleanOneLineSummary(rawSummary, singleChannel, accidentType) {
  let t = cleanText(rawSummary, 400);
  if (!t) return '';
  SUMMARY_WARN_RE.lastIndex = 0;
  const had = SUMMARY_WARN_RE.test(t);
  SUMMARY_WARN_RE.lastIndex = 0;
  if (had) {
    t = t.replace(SUMMARY_WARN_RE, ' ');
    t = t.replace(/^[\s—–\-:：·,.;()\[\]\/|]+/, '').replace(/[\s—–\-:：·,;(\[\]\/|]+$/, '').trim();
  }
  if (had && t.replace(/[\s.,;:()\-—–·…]/g, '').length < 4) t = ''; // 경고 문구만 있던 경우
  if (!t && singleChannel) {
    const at = cleanText(accidentType, 120);
    t = (at && at !== '식별 불가 (판독 보류)' && at !== '미분류') ? (at + ' — A차량 블랙박스에서 확인된 사실관계 기준 참고 추정') : '';
  }
  return t;
}

/* ============================================================================
 * 2단계 구조화 판독 (v2-2stage)
 *   Stage 1 — LLM이 영상에서 관찰된 사실만 sceneFacts 로 구조화(무관 차량 분리 · 불확실성 플래그 포함)
 *   Stage 2 — 서버 코드가 lib/faultTable.js 의 표준 기본 비율(51유형 · index.html ACCIDENT_TYPES 와 정합)로
 *             faultA/faultB 를 검증·교정한다. LLM의 임의 숫자로 10:90 ↔ 100:0 요동치는 구조를 차단.
 * ========================================================================== */
const FAULT_TABLE_CORRECTION_NOTE = '표준 기본 비율 테이블 교정 적용';
const MAX_CONDITIONAL_SCENARIOS = 3;

// ---- 제한적 1차 판독(partialReading) 조건부 시나리오 정규화 — 최대 3개·중복 제거·문자열 정리 ----
function normalizeConditionalScenarios(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  list.slice(0, 8).forEach(it => {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return;
    if (out.length >= MAX_CONDITIONAL_SCENARIOS) return;
    const scenario = cleanText(it.scenario, 240);
    const basis = cleanText(it.basis, 400);
    const faultFactors = cleanText(it.faultFactors, 400);
    if (!scenario && !basis && !faultFactors) return;
    if (out.some(x => x.scenario === scenario && x.faultFactors === faultFactors)) return;
    out.push({ scenario, basis, faultFactors });
  });
  return out;
}

function normalizeSceneFacts(raw) {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : null;
  if (!o) return null;
  const keyRaw = cleanText(o.suggestedTypeKey, 60).toLowerCase();
  const suggestedTypeKey = faultTableEntry(keyRaw) ? keyRaw : '';
  let count = Math.round(Number(o.relevantVehiclesCount));
  if (!Number.isFinite(count)) count = 0;
  count = Math.max(0, Math.min(10, count));
  let impact = audioNum(o.impactMomentSec, 0, 3600);
  return {
    roadLayout: cleanText(o.roadLayout, 200),
    signalStateA: cleanText(o.signalStateA, 40),
    signalStateB: cleanText(o.signalStateB, 40),
    relevantVehiclesCount: count,
    irrelevantPassingVehicles: strList(o.irrelevantPassingVehicles, 5, 120),
    aManeuver: cleanText(o.aManeuver, 120),
    bManeuver: cleanText(o.bManeuver, 120),
    entrySideB: cleanText(o.entrySideB, 80),
    impactMomentSec: impact === null ? null : Math.round(impact * 100) / 100,
    contactConfirmed: o.contactConfirmed === true || o.contactConfirmed === 'true' || o.contactConfirmed === 1,
    suggestedTypeKey: suggestedTypeKey,
    evidenceSummary: cleanText(o.evidenceSummary, 400),
    uncertaintyFlags: strList(o.uncertaintyFlags, 8, 120)
  };
}

// normalized(sceneFacts·faultA·faultB·faultBasis 를 가진 정규화 리포트)를 제자리에서 교정하고 감사 정보를 돌려준다.
function applyFaultTable(report, sceneFacts) {
  const info = {
    typeKey: '', typeName: '', law: '', tableBase: null, tolerance: FAULT_TOLERANCE_DEFAULT,
    applied: false, corrected: false, extremeGuard: false, original: null, final: null, notes: []
  };
  if (!report || report.abstain === true) return info;
  const a0 = report.faultA, b0 = report.faultB;
  if (typeof a0 !== 'number' || typeof b0 !== 'number') return info;
  info.original = [a0, b0];
  let a = a0, b = b0;
  const sf = sceneFacts || null;
  const entry = sf ? faultTableEntry(sf.suggestedTypeKey) : null;
  const flags = (sf && Array.isArray(sf.uncertaintyFlags)) ? sf.uncertaintyFlags : [];
  if (entry) {
    info.typeKey = entry.key; info.typeName = entry.name; info.law = entry.law;
    info.tableBase = [entry.baseA, entry.baseB];
    info.tolerance = entry.tolerance || FAULT_TOLERANCE_DEFAULT;
    info.applied = true;
    // suggestedTypeKey가 명확하고 불확실성 플래그가 낮을 때(0~1개) 표 허용 범위(±20%p)를 벗어난 숫자를 표 기준으로 교정
    const lowUncertainty = flags.length <= 1;
    if (lowUncertainty && Math.abs(a - entry.baseA) > info.tolerance) {
      a = entry.baseA; b = entry.baseB;
      info.corrected = true;
      info.notes.push(FAULT_TABLE_CORRECTION_NOTE + ': ' + entry.name + ' 기준 ' + entry.baseA + ':' + entry.baseB + ' (모델 제안 ' + a0 + ':' + b0 + ', 허용 ±' + info.tolerance + '%p)');
    }
  }
  // 극단 비율 가드: 표 기본이 극단인 유형 + 불확실성 플래그 없음 + 접촉 확인(true)일 때만 허용, 아니면 보수 보정
  if (a === 0 || b === 0) {
    const extremeJustified = !!entry && (entry.baseA === 0 || entry.baseB === 0) && flags.length === 0 && !!(sf && sf.contactConfirmed === true);
    if (!extremeJustified) {
      const na = a === 0 ? 10 : 90;
      info.notes.push('극단 비율(' + a + ':' + b + ')은 ' + (!entry ? '표준 유형 근거 부족' : (flags.length ? '불확실성 플래그 ' + flags.length + '건' : '접촉 확인 근거 부족')) + '으로 보수적으로 ' + na + ':' + (100 - na) + ' 보정');
      a = na; b = 100 - na;
      info.extremeGuard = true;
      info.corrected = true;
      report.extremeRatioCaution = true; // 보수 보정 후에도 앰버 경고 배너 유지
    }
  }
  report.faultA = a; report.faultB = b; report.ratioA = a; report.ratioB = b;
  if (a === 0 || b === 0) report.extremeRatioCaution = true;
  if (info.notes.length) {
    report.faultBasis = (report.faultBasis ? (report.faultBasis + ' ') : '') + '※ ' + info.notes.join(' / ') + '.';
  }
  report.faultTable = {
    typeKey: info.typeKey, typeName: info.typeName, law: info.law, tableBase: info.tableBase,
    tolerance: info.tolerance, applied: info.applied, corrected: info.corrected, extremeGuard: info.extremeGuard,
    original: info.original, final: [a, b], notes: info.notes
  };
  info.final = [a, b];
  return info;
}

function normalizeReport(raw, ctx) {
  const photoCount = ctx && typeof ctx.photos === 'number' ? ctx.photos : null;
  const confidenceMap = { '높음': '높음', '보통': '보통', '낮음': '낮음', 'high': '높음', 'medium': '보통', 'low': '낮음' };
  const contactMap = { '접촉 확인': '접촉 확인', '비접촉 정황': '비접촉 정황', '미확인': '미확인' };
  const verdictMap = {
    '일치': '일치', '불일치 가능': '불일치 가능', '확인 불가': '확인 불가',
    '같은 사고': '일치', '다른 사고 가능': '불일치 가능', '다른 사고 가능성': '불일치 가능', '판단 불가': '확인 불가'
  };

  // ---- 판독 모드 판별: 정상 판독 / 제한적 1차 판독(partialReading) / 판독 불가(abstain) ----
  // 규칙 30(2026-12-31): abstain=true는 화면이 완전히 까맣거나 하얗게 날아가 도로·움직임 단서가 전혀 없는 등
  // '판독 자체가 불가능한' 경우에만 쓴다. 액정 재촬영본·야간 저조도 등 부분 가독 영상은 partialReading=true로
  // 제한적 1차 판독을 우선한다. 부분 가독에서 비율 산정이 불가하면 faultA·faultB·ratioA·ratioB 모두 null
  // (faultRatioWithheld=true)로 두되 abstain은 false — 추측 숫자를 지어내지 않는다.
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const flagTrue = v => v === true || v === 'true' || v === 1;
  const explicitNull = (o, k) => hasOwn(o, k) && (o[k] === null || o[k] === '');
  const faultNotNumber = k => { const v = raw[k]; return v === null || v === undefined || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v)); };
  // faultRatioWithheld=true · faultA/faultB가 null·비숫자이면 단일 비율 숫자를 내지 않는다(ratioA·ratioB만 비어 있으면 같은 값으로 채운다).
  const ratioRawWithheld = flagTrue(raw.faultRatioWithheld) || faultNotNumber('faultA') || faultNotNumber('faultB') ||
    explicitNull(raw, 'faultA') || explicitNull(raw, 'faultB');
  const rawPartialFlag = flagTrue(raw.partialReading);
  const rawAbstainFlag = flagTrue(raw.abstain);
  const rawTimelineN = Array.isArray(raw.timeline) ? raw.timeline.filter(it => it && (it.detail || it.label)).length : 0;
  const rawKeyEvN = Array.isArray(raw.keyEvidence) ? raw.keyEvidence.filter(x => typeof x === 'string' && x.trim()).length : 0;
  const rawScenN = Array.isArray(raw.conditionalScenarios) ? raw.conditionalScenarios.filter(x => x && (x.scenario || x.faultFactors || x.basis)).length : 0;
  const rawSf = (raw.sceneFacts && typeof raw.sceneFacts === 'object' && !Array.isArray(raw.sceneFacts)) ? raw.sceneFacts : null;
  const rawSfHas = !!(rawSf && (cleanText(rawSf.roadLayout, 40) || cleanText(rawSf.evidenceSummary, 40) || cleanText(rawSf.aManeuver, 40) || cleanText(rawSf.bManeuver, 40) || cleanText(rawSf.suggestedTypeKey, 40)));
  const partialContentful = rawTimelineN > 0 || rawKeyEvN > 0 || rawScenN > 0 || rawSfHas || !!cleanText(raw.accidentType, 120);
  // 모델이 abstain과 partialReading을 함께 true로 보냈으면: 판독 내용이 있는 한 제한적 1차 판독을 우선한다(판독 우선 원칙).
  const abstain = rawAbstainFlag && !(rawPartialFlag && partialContentful);
  // partialReading=true이거나, 비율만 비어 있고 판독 내용이 있으면 제한적 1차 판독으로 정규화한다(내용을 버리지 않는다).
  const partial = !abstain && (rawPartialFlag || ratioRawWithheld);
  const ratioWithheld = abstain === true || (partial && ratioRawWithheld);

  let a = null;
  let b = null;
  if (!ratioWithheld) {
    a = Math.round(Number(raw.faultA));
    b = Math.round(Number(raw.faultB));
    if (!Number.isFinite(a) && !Number.isFinite(b)) { a = 50; b = 50; }
    else if (!Number.isFinite(a)) a = 100 - b;
    else if (!Number.isFinite(b)) b = 100 - a;
    a = Math.max(0, Math.min(100, a));
    b = Math.max(0, Math.min(100, b));
    if (a + b !== 100) { b = 100 - a; } // A 기준으로 합 100에 맞춤
  }
  // ---- 극단 단정(0:100 / 100:0) 안전 가드 ----
  // abstain·비율 보류가 아니더라도 한쪽이 0%면 정지 장면만으로 확정할 수 없으므로 경고 플래그만 부여한다.
  // (기존 faultA/faultB 수치는 임의 변조하지 않는다.)
  const extremeRatioCaution = abstain !== true && ratioWithheld !== true && (a === 0 || b === 0);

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

  // ---- 다중 추돌(3대 이상) ----
  const flagRaw = raw.isMultiVehicle;
  const flagKnown = (typeof flagRaw === 'boolean') || flagRaw === 'true' || flagRaw === 'false' || flagRaw === 1 || flagRaw === 0;
  const multiNote = cleanText(raw.multiVehicleNote, 500);
  const isMultiVehicle = (flagRaw === true || flagRaw === 'true' || flagRaw === 1) || (!flagKnown && !!multiNote);

  // ---- 정밀 점검 5항목 (증거·물리·영상한계·조사대응·속도) ----
  // 모델이 빈 배열·빈 문자열을 돌려줘도 화면이 비지 않도록, 정직한 기본 안내로 보충한다.
  const DEFAULT_EVIDENCE = [
    '블랙박스 원본 파일·SD카드 그대로 보관 (재촬영본·편집본은 증거력 저하)',
    '주변 CCTV·버스·인접 차량 블랙박스 확보 (자동 삭제 전 서둘러 요청)',
    'EDR(사고기록장치) 보존·추출 안내 확인',
    '노면 스키드마크·파편·최종 정차 위치 사진 촬영'
  ];
  const DEFAULT_OPTICAL = [
    '광각(어안) 렌즈 특성상 거리·위치가 왜곡될 수 있음',
    '일반 30fps 영상 기준 프레임당 약 33ms 오차',
    '야간·역광·눈·비 빛번짐으로 방향지시등 점등 오판 가능',
    '추출 키프레임 사이 미포착 구간 존재 가능'
  ];
  const DEFAULT_INVESTIGATION = [
    '경찰 실황조사서·교통사고사실확인원 사본 확인',
    '상대 진술과 영상·파손 정황의 모순점 정리',
    '필요 시 경찰 보유 자료 정보공개청구 활용',
    '분심위(보상심의위원회)와 민사소송 분기 시 검토'
  ];
  let evidenceList = strList(raw.evidencePreservation, 8, 300);
  if (!evidenceList.length) evidenceList = DEFAULT_EVIDENCE.slice();
  let damageList = strList(raw.physicalDamageAnalysis, 8, 300);
  if (!damageList.length) {
    damageList = [photoCount === 0
      ? '파손 사진 미제공 — 추가 사진 촬영 필요'
      : '파손 사진에서 확인되는 물리 정황이 뚜렷하지 않음 — 충돌 부위·높이·도색 전이 추가 촬영 필요'];
  }
  let opticalList = strList(raw.opticalLimitations, 8, 300);
  if (!opticalList.length) opticalList = DEFAULT_OPTICAL.slice();
  let investigationList = strList(raw.investigationGuidance, 8, 300);
  if (!investigationList.length) investigationList = DEFAULT_INVESTIGATION.slice();

  // ---- 권장 정밀 감정 도구 (이 사고에 맞는 1~3개만) ----
  const TOOL_ALIASES = [
    { name: 'PC-Crash', re: /pc[\s-]*crash|피씨\s*크래시/i },
    { name: 'MADYMO (마디모)', re: /mady\s*mo|마디모/i },
    { name: 'Kinovea (키노비아)', re: /kinovea|키노비아/i },
    { name: 'EDR 분석', re: /\bedr\b|이디알/i }
  ];
  const toolsRaw = Array.isArray(raw.recommendedForensicTools) ? raw.recommendedForensicTools : [];
  const tools = [];
  toolsRaw.forEach(t => {
    const nm = cleanText(t && t.name, 60);
    const reason = cleanText(t && t.reason, 220);
    const hit = TOOL_ALIASES.find(a => a.re.test(nm));
    if (!hit || !reason || tools.some(x => x.name === hit.name)) return;
    tools.push({ name: hit.name, reason });
  });
  let recommendedForensicTools = tools.slice(0, 3);
  if (!recommendedForensicTools.length) {
    // 모델이 도구를 고르지 못한 경우: 사고 정황에 맞는 한 가지만 안전하게 제시
    if (isMultiVehicle) {
      recommendedForensicTools = [{ name: 'PC-Crash', reason: '3대 이상 연쇄 추돌의 충돌 순서와 속도·각도를 재구성해 구간별 과실을 검토해야 합니다.' }];
    } else {
      recommendedForensicTools = [{ name: 'Kinovea (키노비아)', reason: '블랙박스 프레임 단위로 시간·거리·신호·제동을 계측해 1차 분석을 정밀 검증할 수 있습니다.' }];
    }
  }

  // ---- 과실 산정 근거 (faultBasis) : 없으면 빈 문자열 ----
  const faultBasis = cleanText(raw.faultBasis, 900);

  // ---- 고속도로·자동차전용도로 전용 검토 (isHighwayCase === true 일 때만 내용 유지) ----
  const hw = (raw.highwayReview && typeof raw.highwayReview === 'object') ? raw.highwayReview : {};
  const hwFlag = hw.isHighwayCase;
  const isHighwayCase = hwFlag === true || hwFlag === 'true' || hwFlag === 1;
  const HW_FACILITIES = ['본선', 'IC·JC·램프', '터널', '교량', 'TG·하이패스', '갓길', '휴게소', '버스전용차로', '기타'];
  const hwFacRaw = cleanText(hw.facilityType, 30);
  const hwFacHit = HW_FACILITIES.find(x => x === hwFacRaw) || (() => {
    if (/램프|합류|IC|JC/i.test(hwFacRaw)) return 'IC·JC·램프';
    if (/터널/.test(hwFacRaw)) return '터널';
    if (/교량|다리/.test(hwFacRaw)) return '교량';
    if (/TG|하이패스|톨게이트|요금소/i.test(hwFacRaw)) return 'TG·하이패스';
    if (/갓길/.test(hwFacRaw)) return '갓길';
    if (/휴게소/.test(hwFacRaw)) return '휴게소';
    if (/전용차로/.test(hwFacRaw)) return '버스전용차로';
    if (/본선/.test(hwFacRaw)) return '본선';
    return '';
  })();
  const highwayReview = isHighwayCase
    ? {
        isHighwayCase: true,
        facilityType: hwFacHit,
        laneAssignmentNote: cleanText(hw.laneAssignmentNote, 700),
        shoulderAndStopNote: cleanText(hw.shoulderAndStopNote, 700),
        secondaryCollisionNote: cleanText(hw.secondaryCollisionNote, 700),
        obstacleOrDefectNote: cleanText(hw.obstacleOrDefectNote, 700),
        weatherOrTunnelNote: cleanText(hw.weatherOrTunnelNote, 700),
        pedestrianEntryNote: cleanText(hw.pedestrianEntryNote, 700),
        tollgateAndBusLaneNote: cleanText(hw.tollgateAndBusLaneNote, 700)
      }
    : {
        isHighwayCase: false,
        facilityType: '',
        laneAssignmentNote: '',
        shoulderAndStopNote: '',
        secondaryCollisionNote: '',
        obstacleOrDefectNote: '',
        weatherOrTunnelNote: '',
        pedestrianEntryNote: '',
        tollgateAndBusLaneNote: ''
      };

  // ---- 12대 중과실·음주·무면허·뺑소니 점검 (hasAnyFlag === true 일 때만 내용 유지) ----
  const mf = (raw.majorityFaultCheck && typeof raw.majorityFaultCheck === 'object') ? raw.majorityFaultCheck : {};
  const mfFlag = mf.hasAnyFlag;
  const mfConfirmed = strList(mf.confirmedItems, 8, 200);
  const mfUnconfirmed = strList(mf.unconfirmedItems, 8, 200);
  const mfNote = cleanText(mf.legalStatusNote, 700);
  const hasAnyFlag = (mfFlag === true || mfFlag === 'true' || mfFlag === 1) && (mfConfirmed.length > 0 || mfUnconfirmed.length > 0 || !!mfNote);
  const majorityFaultCheck = hasAnyFlag
    ? { hasAnyFlag: true, confirmedItems: mfConfirmed, unconfirmedItems: mfUnconfirmed, legalStatusNote: mfNote }
    : { hasAnyFlag: false, confirmedItems: [], unconfirmedItems: [], legalStatusNote: '' };

  // ---- 차대 보행자 · 예견/회피 가능성 · 불가항력 (보행자 사고일 때만 내용 유지) ----
  const pa = (raw.pedestrianAvoidability && typeof raw.pedestrianAvoidability === 'object') ? raw.pedestrianAvoidability : {};
  const paFlag = pa.isPedestrianCase;
  const isPedestrianCase = paFlag === true || paFlag === 'true' || paFlag === 1;
  const pedestrianAvoidability = isPedestrianCase
    ? {
        isPedestrianCase: true,
        sightlineObstruction: cleanText(pa.sightlineObstruction, 600),
        predictability: cleanText(pa.predictability, 600),
        avoidability: cleanText(pa.avoidability, 600),
        forceMajeureNote: cleanText(pa.forceMajeureNote, 700)
      }
    : {
        isPedestrianCase: false,
        sightlineObstruction: '',
        predictability: '',
        avoidability: '',
        forceMajeureNote: ''
      };

  // ---- 차대 이륜차·자전거·PM(전동·공유 킥보드) 핵심 검토 (해당 사고일 때만 내용 유지) ----
  const tw = (raw.twoWheelOrPmReview && typeof raw.twoWheelOrPmReview === 'object') ? raw.twoWheelOrPmReview : {};
  const twFlag = tw.isTwoWheelOrPmCase;
  const isTwoWheelOrPmCase = twFlag === true || twFlag === 'true' || twFlag === 1;
  const twTargetRaw = cleanText(tw.targetType, 40);
  const TARGET_ALIASES = [
    { name: '이륜차(오토바이)', re: /이륜|오토바이|모터사이클|바이크/i },
    { name: '자전거', re: /자전거/ },
    { name: 'PM(전동·공유 킥보드)', re: /(^|[^A-Za-z])PM([^A-Za-z]|$)|킥보드|개인형\s*이동장치|전동\s*스쿠터/i }
  ];
  const twTargetHit = isTwoWheelOrPmCase ? TARGET_ALIASES.find(a => a.name === twTargetRaw || a.re.test(twTargetRaw)) : null;
  const twoWheelOrPmReview = isTwoWheelOrPmCase
    ? {
        isTwoWheelOrPmCase: true,
        targetType: twTargetHit ? twTargetHit.name : '',
        laneAndPositionViolation: cleanText(tw.laneAndPositionViolation, 600),
        safetyAndEquipmentNote: cleanText(tw.safetyAndEquipmentNote, 600),
        avoidabilityAndFaultNote: cleanText(tw.avoidabilityAndFaultNote, 700)
      }
    : {
        isTwoWheelOrPmCase: false,
        targetType: '',
        laneAndPositionViolation: '',
        safetyAndEquipmentNote: '',
        avoidabilityAndFaultNote: ''
      };

  // ---- 식별 불가·판독 보류 시 사유·추가 확보 자료 ----
  const DEFAULT_ABSTAIN_REASON = '블랙박스 액정 재촬영본 · 야간 저조도로 핵심 객체 식별 불가';
  const DEFAULT_REQUIRED_MATERIALS = [
    '원본 블랙박스 영상 파일(MP4/AVI) — 재촬영본이 아닌 원본',
    '사고 전후 원본 연속 프레임(차량·차선·신호가 식별되는 장면)',
    '현장 위치·도로 구조(회전교차로 여부)와 양측 진술, 현장 CCTV'
  ];
  const DEFAULT_PARTIAL_MATERIALS = [
    '원본 블랙박스 영상 파일(MP4/AVI) — 재촬영본이 아닌 원본',
    '사고 직전~직후 연속 프레임 또는 후방·측면 추가 채널',
    '현장 도로 구조·신호 정보와 상대 차량 진술'
  ];
  const DEFAULT_PARTIAL_UNVERIFIED = [
    '미확인 — 원본 확인 필요: 상대 차량의 종류·번호판·정확한 위치',
    '미확인 — 원본 확인 필요: 신호 색·방향지시등 점등 여부',
    '미확인 — 원본 확인 필요: 정확한 속도·접촉 부위·사각지대 동선'
  ];
  const abstainReason = abstain ? (cleanText(raw.abstainReason, 300) || DEFAULT_ABSTAIN_REASON) : '';
  let requiredMaterials = (abstain || partial) ? strList(raw.requiredMaterials, 6, 220) : [];
  if (abstain && !requiredMaterials.length) requiredMaterials = DEFAULT_REQUIRED_MATERIALS.slice();
  if (partial && !requiredMaterials.length) requiredMaterials = DEFAULT_PARTIAL_MATERIALS.slice();

  // ---- 단일 채널(A차량 1개 채널만 · B차량 영상 없음 · A차량 후방 등 추가 채널 없음) 조건부 참고 추정 ----
  // abstain(식별 불가)과 별개로, 정상 화질의 단일 채널에도 항상 적용한다.
  const singleChannelConditional = abstain ? false : !!(ctx && ctx.singleChannel === true);
  const conditionalNote = singleChannelConditional ? SINGLE_CHANNEL_NOTE : '';

  // ---- 2번 수정요소 자동 체크 연동(detectedModifiers, 규칙 33) ----
  // · checkedIds 는 index.html MODIFIERS 의 실제 id 화이트리스트만 통과(미등록 가짜 id 제거)
  // · 정지 프레임으로 단정할 수 없는 항목(방향지시등 미점등·과속)은 자동 체크에서 빼고 확인 안내로 돌린다
  // · abstain=true 이면 가짜 자동 체크를 막기 위해 checkedIds=[] · reviewLabels=[] 로 강제
  const dmRaw = (raw.detectedModifiers && typeof raw.detectedModifiers === 'object' && !Array.isArray(raw.detectedModifiers)) ? raw.detectedModifiers : {};
  const dmIdsRaw = Array.isArray(raw.detectedModifiers) ? raw.detectedModifiers : (Array.isArray(dmRaw.checkedIds) ? dmRaw.checkedIds : []);
  const dmCheckedIds = [];
  const dmFromRejected = [];
  dmIdsRaw.forEach(v => {
    const id = cleanText(typeof v === 'string' ? v : '', 40).toLowerCase();
    if (!MODIFIER_IDS.includes(id)) return; // 화이트리스트 밖 id 무시
    if (MODIFIER_UNCONFIRMABLE_IDS.includes(id)) {
      const rl = MODIFIER_REVIEW_FOR[id];
      if (rl && dmFromRejected.indexOf(rl) === -1) dmFromRejected.push(rl);
      return;
    }
    if (dmCheckedIds.indexOf(id) === -1) dmCheckedIds.push(id);
  });
  const dmReviewRaw = strList(dmRaw.reviewLabels, 5, 80);
  const dmReviewAll = [];
  dmReviewRaw.concat(dmFromRejected).forEach(l => { if (l && dmReviewAll.indexOf(l) === -1) dmReviewAll.push(l); });
  const detectedModifiers = abstain
    ? { checkedIds: [], reviewLabels: [] }
    : { checkedIds: dmCheckedIds, reviewLabels: dmReviewAll.slice(0, MODIFIER_REVIEW_MAX) };

  // 한 줄 결론(summary) — 단일 채널 경고 문구 복붙 제거 후 실제 사고 서술만 유지
  const accidentTypeClean = abstain
    ? '식별 불가 (판독 보류)'
    : (cleanText(raw.accidentType, 120) || (partial ? '제한적 1차 판독 — 사고 유형 미확정' : '미분류'));
  const summaryClean = abstain
    ? (cleanText(raw.summary, 400) || '식별 불가 (판독 보류)')
    : (cleanOneLineSummary(raw.summary, singleChannelConditional, accidentTypeClean) || (partial ? '제한적 1차 판독 — 확인 가능한 사실과 조건부 쟁점만 정리했습니다.' : '요약을 생성하지 못했습니다.'));

  // ---- 제한적 1차 판독: 조건부 시나리오·가독 제한 요인·미확인 기본값 ----
  const conditionalScenarios = partial ? normalizeConditionalScenarios(raw.conditionalScenarios) : [];
  const readingLimitations = (abstain || partial) ? strList(raw.readingLimitations, 4, 160) : [];
  let unverifiedFinal = strList(raw.unverifiedPoints, 12, 400);
  if (partial && !unverifiedFinal.length) unverifiedFinal = DEFAULT_PARTIAL_UNVERIFIED.slice();

  const normalized = {
    summary: summaryClean,
    faultA: ratioWithheld ? null : a,
    faultB: ratioWithheld ? null : b,
    abstain: abstain === true,
    partialReading: partial === true,
    readingLimitations,
    conditionalScenarios,
    faultRatioWithheld: ratioWithheld === true,
    ratioA: ratioWithheld ? null : a,
    ratioB: ratioWithheld ? null : b,
    extremeRatioCaution,
    abstainReason,
    requiredMaterials,
    singleChannelConditional,
    conditionalNote,
    confidence: abstain ? '낮음' : (partial ? '낮음' : (confidenceMap[cleanText(raw.confidence, 20)] || '보통')),
    contactStatus: abstain ? '미확인' : (contactMap[cleanText(raw.contactStatus, 20)] || '미확인'),
    sameIncidentCheck: abstain ? { verdict: '확인 불가', note: '' } : { verdict, note: cleanText(sic.note, 300) },
    accidentType: accidentTypeClean,
    timeline: abstain ? [] : timeline,
    keyEvidence: abstain ? [] : strList(raw.keyEvidence, 10, 400),
    legalBasis: abstain ? [] : strList(raw.legalBasis, 8, 400),
    unverifiedPoints: unverifiedFinal,
    expertChecklist: abstain ? [] : strList(raw.expertChecklist, 10, 400),
    isMultiVehicle: abstain ? false : isMultiVehicle,
    multiVehicleNote: (!abstain && isMultiVehicle) ? multiNote : '',
    evidencePreservation: abstain ? [] : evidenceList,
    physicalDamageAnalysis: abstain ? [] : damageList,
    opticalLimitations: abstain ? [] : opticalList,
    investigationGuidance: abstain ? [] : investigationList,
    speedDistanceNote: abstain ? '' : cleanText(raw.speedDistanceNote, 600),
    recommendedForensicTools: abstain ? [] : recommendedForensicTools,
    faultBasis: abstain ? '' : faultBasis,
    highwayReview: abstain
      ? { isHighwayCase: false, facilityType: '', laneAssignmentNote: '', shoulderAndStopNote: '', secondaryCollisionNote: '', obstacleOrDefectNote: '', weatherOrTunnelNote: '', pedestrianEntryNote: '', tollgateAndBusLaneNote: '' }
      : highwayReview,
    majorityFaultCheck: abstain
      ? { hasAnyFlag: false, confirmedItems: [], unconfirmedItems: [], legalStatusNote: '' }
      : majorityFaultCheck,
    pedestrianAvoidability: abstain
      ? { isPedestrianCase: false, sightlineObstruction: '', predictability: '', avoidability: '', forceMajeureNote: '' }
      : pedestrianAvoidability,
    twoWheelOrPmReview: abstain
      ? { isTwoWheelOrPmCase: false, targetType: '', laneAndPositionViolation: '', safetyAndEquipmentNote: '', avoidabilityAndFaultNote: '' }
      : twoWheelOrPmReview,
    detectedModifiers
  };
  const sceneFacts = normalizeSceneFacts(raw.sceneFacts);
  normalized.sceneFacts = abstain ? null : sceneFacts;
  applyFaultTable(normalized, normalized.sceneFacts);
  return sanitizeUnverifiedChartNumbers(normalized);
}

function isRetryableStatus(s) {
  // 404 = 모델 제공 종료/미지원 → 다른 모델로 폴백
  return s === 404 || s === 429 || s === 500 || s === 502 || s === 503 || s === 504 || s === 599;
}

// 일시적 장애(500·502·503·504·599 — 503 혼잡·타임아웃·네트워크 끊김): 곧장 폴백하지 않고 같은 상위 모델을 1회 재시도한다.
// 404(모델 종료)·429(무료 한도)는 같은 모델을 다시 불러도 같으므로 재시도하지 않고 폴백한다.
function isTransientPrimaryStatus(s) {
  return s === 500 || s === 502 || s === 503 || s === 504 || s === 599;
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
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
    // ---- 본인(운영자) 전용 우회 ①: ?owner_key=<키> 제시 → 30일 서명 쿠키 발급 ----
    const keyQ = queryOwnerKey(req);
    if (keyQ && ownerKeyMatches(keyQ)) {
      const now = Date.now();
      res.setHeader('Set-Cookie', buildOwnerCookie(ownerKeyFromEnv(), now));
      return json(res, 200, {
        ok: true,
        ownerBypass: true,
        dailyLimit: null,
        remainingToday: null,
        date: kstDateKey(now),
        resetsAt: new Date(now + msUntilNextKstMidnight(now)).toISOString()
      });
    }
    // ---- 본인(운영자) 전용 우회 ②: 유효한 tfa_owner 쿠키 → 횟수 제한 없음 ----
    if (hasValidOwnerCookie(req)) {
      const now = Date.now();
      return json(res, 200, {
        ok: true,
        ownerBypass: true,
        dailyLimit: null,
        remainingToday: null,
        date: kstDateKey(now),
        resetsAt: new Date(now + msUntilNextKstMidnight(now)).toISOString()
      });
    }
    const q = quotaSnapshot(req);
    return json(res, 200, {
      ok: true,
      ownerBypass: false,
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

  // ---- 본인(운영자) 전용 우회: 헤더 X-Owner-Key · ?owner_key= · tfa_owner 쿠키 ----
  // 키가 틀리거나 OWNER_TEST_KEY 가 비어 있으면 ownerBypass=false → 기존 5회/일 그대로.
  const keyPresented = presentedOwnerKey(req);
  const keyValid = !!keyPresented && ownerKeyMatches(keyPresented);
  if (keyValid && requestHasEmptyBody(req)) {
    // 본문 없이 키만 제시한 POST(인증 전용) → 30일 서명 쿠키 발급 + 우회 JSON
    const nowAuth = Date.now();
    res.setHeader('Set-Cookie', buildOwnerCookie(ownerKeyFromEnv(), nowAuth));
    return json(res, 200, {
      ok: true,
      ownerBypass: true,
      dailyLimit: null,
      remainingToday: null,
      date: kstDateKey(nowAuth),
      resetsAt: new Date(nowAuth + msUntilNextKstMidnight(nowAuth)).toISOString()
    });
  }
  const ownerBypass = keyValid || hasValidOwnerCookie(req);
  if (ownerBypass && keyValid) {
    // 분석 요청과 함께 유효 키를 제시한 경우: 응답에 30일 서명 쿠키를 내려 다음 호출부터 쿠키만으로 우회
    res.setHeader('Set-Cookie', buildOwnerCookie(ownerKeyFromEnv(), Date.now()));
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return json(res, 500, { ok: false, error: '서버에 AI 판독 키(GEMINI_API_KEY)가 설정되어 있지 않습니다. 관리자 설정을 확인해 주세요.' });
  }
  // ---- 대표님 전용 상위 모델 라우팅 (2026-12-31) ----
  //  유료 키(GEMINI_PAID_API_KEY)가 있으면 ownerBypass === true 또는 ENABLE_PAID_PUBLIC=1 일 때만 쓴다.
  //  없으면 기존 무료 키·모델 라우트로 안전 폴백하고 화면 배지에 "유료/상위 모델 라우팅 대기"를 표시한다.
  const paidKey = process.env.GEMINI_PAID_API_KEY;
  const paidConfigured = typeof paidKey === 'string' && paidKey.length > 0;
  const paidRoute = paidConfigured && (ownerBypass === true || PAID_PUBLIC_ENABLED);
  const routeKey = paidRoute ? paidKey : apiKey;
  const publicModelPrimary = PUBLIC_MODEL;

  // ---- 요청 본문 읽기/검증 ----
  const cl = Number(req.headers && req.headers['content-length']);
  if (Number.isFinite(cl) && cl > MAX_BODY_CHARS) {
    return json(res, 413, { ok: false, error: '요청 용량이 너무 큽니다(약 4.2MB 이하). 장면 수를 줄여 다시 시도해 주세요.' });
  }
  let body = req.body;
  if (body === undefined || body === null || body === '') {
    if (req.readable && typeof req.on === 'function') {
      try {
        body = await readRawBody(req);
      } catch (e) {
        if (e && e.code === 'TOO_LARGE') return json(res, 413, { ok: false, error: '요청 용량이 너무 큽니다(약 4.2MB 이하). 장면 수를 줄여 다시 시도해 주세요.' });
        return json(res, 400, { ok: false, error: '요청 본문을 읽지 못했습니다.' });
      }
    }
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (body.length > MAX_BODY_CHARS) return json(res, 413, { ok: false, error: '요청 용량이 너무 큽니다(약 4.2MB 이하). 장면 수를 줄여 다시 시도해 주세요.' });
    try { body = JSON.parse(body); } catch (e) { return json(res, 400, { ok: false, error: '요청 본문(JSON)을 읽지 못했습니다.' }); }
  }
  if (!body || typeof body !== 'object') return json(res, 400, { ok: false, error: '요청 본문이 비어 있습니다.' });

  const serializedLen = JSON.stringify(body).length;
  if (serializedLen > MAX_BODY_CHARS) {
    return json(res, 413, { ok: false, error: '요청 용량이 너무 큽니다(약 4.2MB 이하). 장면 수를 줄여 다시 시도해 주세요.' });
  }

  const narrative = cleanText(body.narrative, 1500);
  const accidentTypeHint = cleanText(body.accidentTypeHint, 200);
  const placeHint = cleanText(body.placeHint, 300);

  // 주 채널(A·B·W · 하위 호환): 기존 aFrames/bFrames/wFrames + 선택 각도 aAngle/bAngle/wAngle(기본 '전방')
  const parseFrames = arr => (Array.isArray(arr) ? arr : []).slice(0, MAX_FRAMES_PER_SIDE).map((f, i) => parseImage(f, i, 'frame')).filter(Boolean);
  const aFrames = parseFrames(body.aFrames);
  const bFrames = parseFrames(body.bFrames);
  const wFrames = parseFrames(body.wFrames);
  const photos = (Array.isArray(body.photos) ? body.photos : []).slice(0, MAX_PHOTOS).map((p, i) => parseImage(p, i, 'photo')).filter(Boolean);
  // 🎬 핵심 5~6초 실영상 클립(연속 동영상 + 오디오) 수신·검증 — video/mp4 화이트리스트 · 3.8MB 상한 · 이상 데이터 안전 폐기
  const clipParse = parseVideoClips(body.videoClips);
  const videoClips = clipParse.clips;
  const videoClipBase64Chars = videoClips.reduce((s, c) => s + c.dataBase64.length, 0);
  const videoClipBinaryBytes = videoClips.reduce((s, c) => s + Math.max(0, Math.floor(c.dataBase64.length * 3 / 4) - ((c.dataBase64.match(/=+$/) || [''])[0].length)), 0);

  // 영상 채널 목록 = 주 채널(A·B·W) + 추가 각도 채널(extraChannels)
  const aAngle = cleanAngle('A', body.aAngle, '전방'), bAngle = cleanAngle('B', body.bAngle, '전방'), wAngle = cleanAngle('W', body.wAngle, '전방');
  const channels = [];
  if (aFrames.length) channels.push({ role: 'A', angle: aAngle, primary: true, frames: aFrames, audioEvents: normalizeAudioEvents(body.aAudioEvents, 'A', aAngle) });
  if (bFrames.length) channels.push({ role: 'B', angle: bAngle, primary: true, frames: bFrames, audioEvents: normalizeAudioEvents(body.bAudioEvents, 'B', bAngle) });
  if (wFrames.length) channels.push({ role: 'W', angle: wAngle, primary: true, frames: wFrames, audioEvents: normalizeAudioEvents(body.wAudioEvents, 'W', wAngle) });
  // 추가 채널 검증: role은 A|B|W만 허용, angle은 허용 한국어 라벨만(아니면 '기타'), 영상 채널 합계 최대 5개(초과분은 잘라냄)
  // 역할별 허용 각도: A·B는 페달 포함 6종, W(목격 차량·CCTV)는 페달 없이 5종 — W에 '페달'이 들어오면 '기타'로 보정한다.
  let droppedChannels = 0;
  let invalidChannels = 0;
  const extraRaw = Array.isArray(body.extraChannels) ? body.extraChannels.slice(0, 16) : [];
  const extras = [];
  extraRaw.forEach(item => {
    if (!item || typeof item !== 'object') { invalidChannels++; return; }
    const role = typeof item.role === 'string' ? item.role.trim().toUpperCase() : '';
    if (role !== 'A' && role !== 'B' && role !== 'W') { invalidChannels++; return; }
    const frames = parseFrames(item.frames);
    if (!frames.length) return;
    const exAngle = cleanAngle(role, item.angle, '기타');
    extras.push({ role, angle: exAngle, primary: false, frames, audioEvents: normalizeAudioEvents(item.audioEvents, role, exAngle), motionSummary: normalizeMotionSummary(item.motionSummary, role, exAngle) });
  });
  extras.forEach(ch => {
    if (channels.length >= MAX_VIDEO_CHANNELS) { droppedChannels++; return; }
    channels.push(ch);
  });
  // 정리: A → B → W 역할 순(같은 역할 안에서는 주 채널 먼저, 추가 채널은 들어온 순서 — 정렬은 안정적)
  channels.sort((x, y) => ROLE_ORDER[x.role] - ROLE_ORDER[y.role]);
  // 모든 영상 채널의 장면 합계 안전 상한(12장) — 초과 시 장면이 많은 채널부터 고르게 덜어낸다.
  trimChannelsToTotal(channels, MAX_TOTAL_VIDEO_FRAMES);
  // 🎬 클립이 있는 채널은 보조 정지 장면을 최대 2장으로 축소(클립 없는 채널은 그대로 — 하위 호환)
  if (videoClips.length) {
    channels.forEach(ch => {
      const hasClip = videoClips.some(c => c.role === ch.role && c.angle === ch.angle);
      if (hasClip && ch.frames.length > MAX_CLIP_FRAMES_WITH_CLIP) ch.frames = pickEven(ch.frames, MAX_CLIP_FRAMES_WITH_CLIP);
    });
  }

  // ---- 오디오 충격음 실측 구간(브라우저 Web Audio 파형 분석) 수신·정규화 ----
  // 최상위 audioEvents · channels[].audioEvents (role·angle로 채널에 귀속) · extraChannels[].audioEvents · aAudioEvents/bAudioEvents/wAudioEvents
  // 허용. 채널(role·angle)이 일치하면 그 채널에 붙이고, 아니면 별도 근거로 보관한다. 전체 상위 5개(collectAudioEvents).
  const looseEvents = [];
  const attachAudio = (role, angle, evs) => evs.forEach(e => {
    const hit = channels.find(c => c.role === role && c.angle === angle);
    if (hit) hit.audioEvents = (hit.audioEvents || []).concat(e);
    else looseEvents.push(e);
  });
  normalizeAudioEvents(body.audioEvents).forEach(e => attachAudio(e.role, e.angle, [e]));
  (Array.isArray(body.channels) ? body.channels.slice(0, 8) : []).forEach(item => {
    if (!item || typeof item !== 'object') return;
    const role = typeof item.role === 'string' ? item.role.trim().toUpperCase() : '';
    if (role !== 'A' && role !== 'B' && role !== 'W') return;
    const ang = cleanAngle(role, item.angle, '기타');
    attachAudio(role, ang, normalizeAudioEvents(item.audioEvents, role, ang));
  });
  const audioEvents = collectAudioEvents(channels, looseEvents);

  // ---- 구간별 주행 상태 실측(프레임 배경 변화량 기반) 수신·정규화 ----
  // 최상위 motionSummaries · channels[].motionSummary · extraChannels[].motionSummary 허용.
  // role·angle 이 일치하는 채널이 있으면 그 채널에 붙이고, 없으면 별도 근거로 보관한다. 채널(role·angle)당 1개만 유지.
  const looseMotion = [];
  const attachMotion = (m) => {
    if (!m) return;
    const hit = channels.find(c => c.role === m.role && c.angle === m.angle);
    if (hit) { if (!hit.motionSummary) hit.motionSummary = m; }
    else looseMotion.push(m);
  };
  (Array.isArray(body.motionSummaries) ? body.motionSummaries.slice(0, 16) : []).forEach(item => attachMotion(normalizeMotionSummary(item)));
  (Array.isArray(body.channels) ? body.channels.slice(0, 8) : []).forEach(item => {
    if (!item || typeof item !== 'object') return;
    const role = typeof item.role === 'string' ? item.role.trim().toUpperCase() : '';
    if (role !== 'A' && role !== 'B' && role !== 'W') return;
    const ang = cleanAngle(role, item.angle, '기타');
    attachMotion(normalizeMotionSummary(item.motionSummary, role, ang));
  });
  const motionSummaries = [];
  const seenMotion = new Set();
  const addMotion = (m) => {
    if (!m) return;
    const k = [m.role, m.angle].join('|');
    if (seenMotion.has(k)) return;
    seenMotion.add(k);
    motionSummaries.push(m);
  };
  channels.forEach(c => addMotion(c.motionSummary));
  looseMotion.forEach(addMotion);
  motionSummaries.sort((x, y) => (ROLE_ORDER[x.role] - ROLE_ORDER[y.role]) || String(x.angle).localeCompare(String(y.angle)));

  const totalVideoFrames = channels.reduce((s, c) => s + c.frames.length, 0);
  if (totalVideoFrames + photos.length + videoClips.length === 0 && narrative.length < 10) {
    return json(res, 400, { ok: false, error: '분석할 블랙박스 장면·사진이 없고 진술도 짧습니다. 영상(목격 차량·CCTV 포함)을 올리거나 사고 경위를 10자 이상 적어 주세요.' });
  }

  const totalBase64 = [...channels.flatMap(c => c.frames), ...photos].reduce((s, f) => s + f.data.length, 0);
  if (totalBase64 > 4.0 * 1024 * 1024) {
    return json(res, 413, { ok: false, error: '이미지 용량 합이 너무 큽니다. 구간을 좁혀 장면 수를 줄여 다시 시도해 주세요.' });
  }

  // ---- 하루 5회 무료 분석 제한 (IP Map + 서명 쿠키 중 더 많이 쓴 쪽) ----
  // 유효하지 않은 요청(400·413)은 여기까지 오지 않으므로 횟수를 차감하지 않는다.
  // 본인 우회(ownerBypass)는 이 제한 체크·차감·tfa_daily 쿠키 갱신을 모두 건너뛰고
  // 연타 방지(OWNER_BURST_COOLDOWN_MS 3초)만 적용한다.
  const ownerQuotaFields = { ownerBypass: true, dailyLimit: null, remainingToday: null };
  let q = null;
  let now = Date.now();
  let todayKey = kstDateKey(now);
  let usageFields = ownerQuotaFields;
  let releaseQuota = () => {};
  let remainingAfter = null;
  let usedEntry = null;

  if (ownerBypass) {
    const gate = ownerBurstGate(req, now);
    if (gate.blocked) {
      res.setHeader('Retry-After', String(gate.waitSec));
      return json(res, 429, {
        ok: false,
        error: '요청이 너무 빠릅니다. ' + gate.waitSec + '초 뒤에 다시 시도해 주세요.',
        code: 'TOO_FAST',
        retryAfterSeconds: gate.waitSec,
        ...ownerQuotaFields
      });
    }
  } else {
    q = quotaSnapshot(req);
    now = q.now;
    todayKey = q.todayKey;
    const storeKey = q.storeKey;
    const prevEntry = { count: q.entry.count || 0, lastAt: q.entry.lastAt || 0 };
    usageFields = { ownerBypass: false, dailyLimit: DAILY_LIMIT, remainingToday: q.remaining };

    if (q.used >= DAILY_LIMIT) {
      res.setHeader('Set-Cookie', buildDailyCookie(todayKey, q.used, dailyCookieSecret()));
      return json(res, 429, {
        ok: false,
        error: DAILY_LIMIT_MESSAGE,
        code: DAILY_LIMIT_CODE,
        ownerBypass: false,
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
        ownerBypass: false,
        dailyLimit: DAILY_LIMIT,
        remainingToday: q.remaining
      });
    }

    // 슬롯 선점(1회 사용 예약). AI 호출이 실패하면 아래 releaseQuota()로 되돌린다.
    usedEntry = { count: q.used + 1, lastAt: now };
    DAILY_STORE.set(storeKey, usedEntry);
    remainingAfter = Math.max(0, DAILY_LIMIT - usedEntry.count);
    releaseQuota = () => {
      const cur = DAILY_STORE.get(storeKey);
      if (!cur || cur.lastAt !== now) return;
      if (prevEntry.count <= 0 && !prevEntry.lastAt) DAILY_STORE.delete(storeKey);
      else DAILY_STORE.set(storeKey, prevEntry);
    };
  }

  // ---- 🎞 Google Files API 원본급 영상(fileUri) — 유료 라우트(대표님/ ENHABLED_PAID_PUBLIC)에서만 사용 ----
  //  · 파일 상태(ACTIVE) 확인·MIME 검사에 실패한 항목은 조용히 제외하고 5.5초 클립/정지 장면으로 폴백한다.
  //  · 분석이 끝나면(성공·실패 모두) finally 에서 DELETE 로 즉시 삭제한다.
  const fileParse = parseVideoFiles(body.videoFiles, body.fileUri, body.fileMimeType);
  let videoFiles = [];
  const fileNotes = { requested: fileParse.files.length, used: 0, invalid: fileParse.invalid, dropped: fileParse.dropped, rejected: 0, deleted: 0, deleteFailed: 0, preprocessFailed: false };
  if (fileParse.files.length) {
    if (!paidRoute) {
      fileNotes.rejected = fileParse.files.length;
    } else {
      const accepted = [];
      for (const vf of fileParse.files) {
        const st = await waitForGeminiFile(routeKey, vf.fileId, FILE_READY_WAIT_MS);
        if (!st.ok) { fileNotes.rejected++; continue; }
        const resolvedMime = st.mimeType || vf.mimeType;
        if (VIDEO_FILE_MIMES.indexOf(resolvedMime) < 0) { fileNotes.rejected++; continue; }
        accepted.push(Object.assign({}, vf, { mimeType: resolvedMime }));
      }
      videoFiles = accepted;
      fileNotes.used = accepted.length;
      if (!accepted.length) fileNotes.preprocessFailed = true;
    }
  }

  const prompt = buildPrompt({ channels, photos, narrative, accidentTypeHint, placeHint, audioEvents, motionSummaries, videoClips, videoFiles });
  const parts = buildParts(prompt, channels, photos, videoClips, videoFiles);

  // ---- Gemini 호출 ----
  //  유료 라우트: OWNER_MODEL(gemini-2.5-pro) 우선(1차 42초) → 실패하면 일반 모델로 폴백
  //  일반 라우트: 기존 동작 그대로(상위 모델 → 일시 장애 시 1회 재시도 → Lite 폴백 → JSON 끊김 1회 재시도)
  const attempts = [];
  const primaryModel = paidRoute ? OWNER_MODEL : PRIMARY_MODEL;
  const fallbackModel = paidRoute ? PUBLIC_MODEL : FALLBACK_MODEL;
  const hasFallback = fallbackModel !== primaryModel;
  const callStart = Date.now();
  const budgetLeftMs = () => TOTAL_ANALYSIS_BUDGET_MS - (Date.now() - callStart);
  let primaryCalls = 0;
  let usedFallback = false;
  const callPrimary = async (timeoutMs, isRetry) => {
    primaryCalls++;
    const r = await callGemini(primaryModel, routeKey, parts, timeoutMs, paidRoute ? { maxOutputTokens: OWNER_MODEL_MAX_OUTPUT_TOKENS } : null);
    const s = geminiErrorSummary(r, primaryModel);
    if (isRetry) s.retry = true;
    attempts.push(s);
    return r;
  };
  const callFallback = async (timeoutMs) => {
    usedFallback = true;
    // 폴백은 항상 무료 키(apiKey) + 일반 모델 — 유료 티어 과금·한도는 1차 호출에만 쓴다.
    const r = await callGemini(fallbackModel, apiKey, parts, timeoutMs);
    attempts.push(geminiErrorSummary(r, fallbackModel));
    return r;
  };
  const tryParseReport = r => {
    if (!r || !r.ok) return null;
    const t = extractJsonText(r.body);
    return t ? parseReportJson(t) : null;
  };
  const blockedReasonOf = r => (r && r.body && r.body.promptFeedback && r.body.promptFeedback.blockReason) ? String(r.body.promptFeedback.blockReason) : '';
  // 상위 모델 재시도에 쓸 시간 — 폴백 몫(FALLBACK_RESERVE_MS)을 남기고 최소 PRIMARY_RETRY_MIN_TIMEOUT_MS 이상일 때만 재시도
  const primaryRetryTimeoutMs = () => {
    const reserve = hasFallback ? FALLBACK_RESERVE_MS : 1000;
    const avail = budgetLeftMs() - PRIMARY_RETRY_DELAY_MS - reserve;
    const t = Math.min(PRIMARY_RETRY_TIMEOUT_MS, avail);
    return t >= PRIMARY_RETRY_MIN_TIMEOUT_MS ? t : 0;
  };
  // 🎞 Files API 원본 영상은 분석 호출이 끝나는 즉시 삭제(성공·실패 모두 — finally)
  let filesReleased = false;
  const releaseFiles = async () => {
    if (filesReleased) return;
    filesReleased = true;
    for (const vf of videoFiles) {
      const ok = await deleteGeminiFile(routeKey, vf.fileId);
      if (ok) fileNotes.deleted++; else fileNotes.deleteFailed++;
    }
  };

  try {
  let result = await callPrimary(paidRoute ? OWNER_MODEL_TIMEOUT_MS : (hasFallback ? PRIMARY_TIMEOUT_MS : MODEL_TIMEOUT_MS), false);
  let raw = tryParseReport(result);
  let primaryRetried = false;

  // ① 상위 모델이 일시적 장애(500·502·503·504·599)로 실패 → 짧은 지연 후 같은 모델 1회 재시도(곧장 폴백하지 않음)
  if (!result.ok && isTransientPrimaryStatus(result.status)) {
    const rt = primaryRetryTimeoutMs();
    if (rt > 0) {
      await sleepMs(PRIMARY_RETRY_DELAY_MS);
      primaryRetried = true;
      result = await callPrimary(rt, true);
      raw = tryParseReport(result);
    }
  }

  // ② 응답은 왔지만 본문이 비었거나 JSON이 끊긴 경우에도 먼저 상위 모델 1회 재시도(안전 정책 차단은 제외)
  if (result.ok && !raw && !blockedReasonOf(result) && !primaryRetried) {
    const rt = primaryRetryTimeoutMs();
    if (rt > 0) {
      await sleepMs(PRIMARY_RETRY_DELAY_MS);
      primaryRetried = true;
      result = await callPrimary(rt, true);
      raw = tryParseReport(result);
    }
  }

  // ③ 상위 모델 재시도까지 실패 → Lite 폴백 (404·429 또는 계속된 일시 장애)
  if (!raw && hasFallback && (!result.ok ? isRetryableStatus(result.status) : !blockedReasonOf(result))) {
    const fallbackTimeout = Math.max(10000, Math.min(MODEL_TIMEOUT_MS, budgetLeftMs()));
    result = await callFallback(fallbackTimeout);
    raw = tryParseReport(result);
  }

  if (!result.ok) {
    const status = result.status;
    releaseQuota(); // AI 서버 오류·혼잡은 사용자의 무료 횟수를 차감하지 않는다.
    if (status === 429 || status === 503) {
      return json(res, 429, { ok: false, error: 'AI 판독 서버가 지금 혼잡하거나 무료 사용 한도에 걸렸습니다. 1분 정도 뒤 다시 시도해 주세요.', attempts, ...usageFields });
    }
    if (status === 400 || status === 401 || status === 403) {
      return json(res, 502, { ok: false, error: 'AI 판독 서버 인증 또는 요청 형식에 문제가 있습니다. 관리자에게 알려 주세요.', attempts, ...usageFields });
    }
    if (status === 504) {
      return json(res, 504, { ok: false, error: 'AI 판독 시간이 초과되었습니다. 장면 수를 줄이거나 잠시 후 다시 시도해 주세요.', attempts, ...usageFields });
    }
    return json(res, 502, { ok: false, error: 'AI 판독 서버 호출에 실패했습니다. 잠시 후 다시 시도해 주세요.', attempts, ...usageFields });
  }

  const text = extractJsonText(result.body);
  if (!text) {
    const block = blockedReasonOf(result);
    releaseQuota();
    return json(res, 502, {
      ok: false,
      error: block ? 'AI가 이 이미지·내용을 안전 정책상 판독하지 못했습니다.' : 'AI가 빈 응답을 보냈습니다. 다시 시도해 주세요.',
      attempts,
      ...usageFields
    });
  }

  if (!raw) {
    // JSON 파싱 실패(502) 시 1회 자동 재시도 — 남은 예산(leftMs >= 12000)이 있으면 폴백 모델(없으면 같은 모델)로 재호출
    const leftMsAfterParse = budgetLeftMs();
    if (leftMsAfterParse >= 12000) {
      const retryModel = hasFallback ? FALLBACK_MODEL : PRIMARY_MODEL;
      const retryTimeout = Math.max(8000, Math.min(MODEL_TIMEOUT_MS, leftMsAfterParse - 2000));
      const retryRes = retryModel === PRIMARY_MODEL ? await callPrimary(retryTimeout, true) : await callFallback(retryTimeout);
      const retryRaw = tryParseReport(retryRes);
      if (retryRaw) { raw = retryRaw; result = retryRes; }
    }
    if (!raw) {
      releaseQuota();
      return json(res, 502, { ok: false, error: 'AI 응답을 분석서 형식으로 읽지 못했습니다. 다시 시도해 주세요.', attempts, ...usageFields });
    }
  }

  // 🎞 원본 영상은 판독 호출이 끝난 직후 즉시 삭제(응답 meta에 삭제 결과를 담기 위해 여기서 먼저 수행 · finally는 안전장치)
  if (videoFiles.length) { try { await releaseFiles(); } catch (e) {} }
  const report = normalizeReport(raw, { photos: photos.length, singleChannel: channels.length === 1 && channels[0].role === 'A' });
  const usedModel = (result.body && result.body.modelVersion) ? String(result.body.modelVersion) : '';
  const usage = (result.body && result.body.usageMetadata) || {};

  // 성공: 오늘 사용 횟수를 서명 쿠키에 내려 보내 브라우저·새 인스턴스에서도 보조 확인
  // (본인 우회는 횟수 차감·tfa_daily 쿠키 갱신을 하지 않는다)
  if (!ownerBypass && usedEntry) {
    res.setHeader('Set-Cookie', buildDailyCookie(todayKey, usedEntry.count, dailyCookieSecret()));
  }

  return json(res, 200, {
    ok: true,
    report,
    ...(ownerBypass ? ownerQuotaFields : { ownerBypass: false, remainingToday: remainingAfter, dailyLimit: DAILY_LIMIT }),
    meta: {
      pipelineVersion: PIPELINE_VERSION,
      paidRoute: paidRoute,
      paidConfigured: paidConfigured,
      paidPending: ownerBypass === true && !paidConfigured,
      ownerModel: OWNER_MODEL,
      publicModel: publicModelPrimary,
      filesApiUsed: fileNotes.used > 0,
      filesApi: fileNotes,
      model: usedModel || (usedFallback ? fallbackModel : primaryModel),
      requestedModel: usedFallback ? fallbackModel : primaryModel,
      fallbackUsed: usedFallback,
      primaryRetries: Math.max(0, primaryCalls - 1),
      frames: {
        a: channels.filter(c => c.role === 'A').reduce((s, c) => s + c.frames.length, 0),
        b: channels.filter(c => c.role === 'B').reduce((s, c) => s + c.frames.length, 0),
        w: channels.filter(c => c.role === 'W').reduce((s, c) => s + c.frames.length, 0),
        photos: photos.length
      },
      channelSummary: channelSummaryText(channels),
      channels: channels.map(c => ({ role: c.role, angle: c.angle, primary: !!c.primary, frames: c.frames.length, audioEvents: (c.audioEvents || []).length, motionSummary: !!c.motionSummary, videoClip: videoClips.some(cl => cl.role === c.role && cl.angle === c.angle) })),
      audioEvents: audioEvents.length,
      motionSummaries: motionSummaries.length,
      videoChannels: channels.length,
      // 🎬 핵심 영상 클립 전송 결과 — video-clip이면 Gemini에 video/mp4 inline_data가 직접 첨부됨
      videoMode: videoClips.length ? 'video-clip' : 'frames-fallback',
      videoClipCount: videoClips.length,
      videoClipBytes: videoClipBinaryBytes,
      videoClipBase64Chars: videoClipBase64Chars,
      invalidVideoClips: clipParse.invalid,
      droppedVideoClips: clipParse.dropped,
      singleChannelConditional: report.singleChannelConditional,
      droppedChannels: droppedChannels,
      invalidChannels: invalidChannels,
      usage: {
        promptTokens: usage.promptTokenCount || null,
        outputTokens: usage.candidatesTokenCount || null,
        totalTokens: usage.totalTokenCount || null
      },
      generatedAt: new Date().toISOString()
    }
  });
  } finally {
    // 🎞 Google Files API 원본 영상 — 응답 후 즉시 삭제(서버에 남기지 않음)
    if (videoFiles.length) { try { await releaseFiles(); } catch (e) {} }
  }
};
