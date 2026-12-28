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
 *     photos:  [{ label, dataUrl }],       // 현장·파손 사진 (선택, 최대 4장)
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
// 2026-12 기준 이 API 키에서 동작 확인된 최신 Flash-Lite 모델.
// (gemini-2.5-flash 는 신규 사용자에게 제공 종료 안내가 내려오고, 일반 Flash 모델은 응답 지연이 커서 Lite 를 기본으로 쓴다.)
const PRIMARY_MODEL = process.env.GEMINI_PRIMARY_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.1-flash-lite';
const MAX_BODY_CHARS = 4.2 * 1024 * 1024; // Vercel 4.5MB 요청 제한보다 조금 아래
const MAX_FRAMES_PER_SIDE = 12;
const MAX_VIDEO_CHANNELS = 5;        // A + B + 목격·CCTV(추가 채널 포함) 합계 영상 채널 상한
const MAX_TOTAL_VIDEO_FRAMES = 12;   // 모든 영상 채널의 장면 합계 상한 (사진 제외)
const MAX_PHOTOS = 4;
const MODEL_TIMEOUT_MS = 48000;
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
    },
    isMultiVehicle: {
      type: 'BOOLEAN',
      description: '프레임 또는 진술에서 3대 이상 연쇄 추돌(다중 추돌) 정황이 보이면 true, 2대 사고이면 false'
    },
    multiVehicleNote: {
      type: 'STRING',
      description: '다중 추돌(3대 이상)일 때만: 충돌 순서(1차·2차 추돌)와 구간별 과실 쟁점(안전거리·급정거 여부 등) 요약. 단순 2대 비율로 전체 책임을 확정할 수 없으며 교통사고감정사 배영근 정밀 검수 권장. 2대 사고이면 빈 문자열'
    },
    evidencePreservation: {
      type: 'ARRAY',
      description: '증거 골든타임 확보 체크리스트 (EDR 보존·추출, 주변 CCTV·버스·인접 차량 블랙박스 확보, 원본 SD카드·원본 파일 보관, 스키드마크·파편·최종 정차 위치 사진 등 실행 가능한 항목 4~7개)',
      items: { type: 'STRING' }
    },
    physicalDamageAnalysis: {
      type: 'ARRAY',
      description: '파손·물리 정황 판독 포인트 (충돌 부위·높이·각도, 도색 전이, 범퍼 변형, 파편 비산 위치로 선충돌·밀림 관계 확인). 파손 사진이 없으면 "파손 사진 미제공 — 추가 사진 촬영 필요"라고 정직하게 적을 것 (3~6개)',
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
    twoWheelOrPmReview: {
      type: 'OBJECT',
      description: '차대 이륜차(오토바이)·자전거·개인형 이동장치(PM)·공유 킥보드 사고일 때 통행 위치·안전장비·회피 가능성·과실 핵심 검토. 차대 차(승용차끼리)·차대 보행자 등 해당 사고가 아니면 isTwoWheelOrPmCase=false, 나머지 문자열은 모두 빈 문자열',
      properties: {
        isTwoWheelOrPmCase: { type: 'BOOLEAN', description: '영상·진술에서 자동차 대 이륜차(오토바이)·자전거·PM(전동·공유 킥보드) 사고(접촉·급제동 회피 포함) 정황이 확인되면 true. 차대 차(승용차끼리)·차대 보행자 사고면 false' },
        targetType: { type: 'STRING', description: '실제로 확인된 구분 하나: "이륜차(오토바이)" / "자전거" / "PM(전동·공유 킥보드)". 해당 사고가 아니거나 구분이 확인되지 않으면 빈 문자열' },
        laneAndPositionViolation: { type: 'STRING', description: '통행 위치·앞지르기 위반 — 차로 사이 주행(스플릿팅)·우측 앞지르기(제21·22조)·급차로 변경·끼어들기·보도 주행·중앙선 침범·역주행·자전거도로/차도 우측 가장자리 통행 위반(제13조의2)·횡단보도 승차 횡단(하차 끌기 의무) 등 영상에서 확인된 사실만. 해당 사고가 아니면 빈 문자열' },
        safetyAndEquipmentNote: { type: 'STRING', description: '안전모 착용·야간 등화장치 점등(제50조)·2인 이상 동승·무면허/음주 여부 등 확인된 사실과, 영상만으로 확인되지 않아 "미확인"으로 남긴 사항. 해당 사고가 아니면 빈 문자열' },
        avoidabilityAndFaultNote: { type: 'STRING', description: '시야 차폐·예견/회피 가능성 검토 — 최초 노출~충돌 경과시간과 일반 인지·반응시간(약 0.7~1.0초) + 제동거리 기준 회피 가능성, 과실 조정 요인 및 불가항력(0:100) 판단 한계. 보정 근거 부족 시 0:100을 단정하지 말고 "확인 불가(추정 한계)"로 표기하고 Kinovea (키노비아) 또는 PC-Crash 정밀 감정 권장. 해당 사고가 아니면 빈 문자열' }
      },
      required: ['isTwoWheelOrPmCase', 'targetType', 'laneAndPositionViolation', 'safetyAndEquipmentNote', 'avoidabilityAndFaultNote'],
      propertyOrdering: ['isTwoWheelOrPmCase', 'targetType', 'laneAndPositionViolation', 'safetyAndEquipmentNote', 'avoidabilityAndFaultNote']
    },
    pedestrianAvoidability: {
      type: 'OBJECT',
      description: '차대 보행자 사고일 때 예견 가능성·회피 가능성·불가항력(무과실 0:100) 검토. 모든 차대 보행자 사고 일반형(시야 차폐·급출현·야간·역광·악천후 포함, 버스 중앙차로에 국한하지 않음). 차대 차 등 보행자 사고가 아니면 isPedestrianCase=false, 나머지 문자열은 빈 문자열',
      properties: {
        isPedestrianCase: { type: 'BOOLEAN', description: '영상·진술에서 차량 대 보행자 사고(접촉·급제동 회피 포함) 정황이 확인되면 true. 차대 차 사고면 false' },
        sightlineObstruction: { type: 'STRING', description: '시야 차폐·출현 환경 요약 — 어떤 장애물·환경(불법주정차 차량 사이, 정차·서행 차량 앞뒤, 가로수·전봇대·담벼락·골목 코너, 대형차량·버스, 야간·역광·악천후 등)이 시야를 가렸는지 영상에서 직접 확인된 사실만. 보행자 사고가 아니면 빈 문자열' },
        predictability: { type: 'STRING', description: '예견 가능성 검토 — 사고 전 보행자 출현을 예측할 단서(보행자 실루엣·그림자, 정차 차량의 비상등·브레이크등, 횡단보도·어린이보호구역 표지·신호 등)가 있었는지. 보행자 사고가 아니면 빈 문자열' },
        avoidability: { type: 'STRING', description: '회피 가능성 검토 — 보행자 최초 노출~충돌 경과시간(타임스탬프 기준)과 일반 인지·반응시간(약 0.7~1.0초) + 제동거리 정황을 비교해 물리적 회피가 가능했는지. 보행자 사고가 아니면 빈 문자열' },
        forceMajeureNote: { type: 'STRING', description: '불가항력(무과실 0:100) 검토 — 통상적 주의로도 피할 수 없는 급출현 정황과 한계 메모. 속도·거리 보정 불가 또는 최초 노출 시점 불명확 시 0:100을 단정하지 말고 "확인 불가(추정 한계)"로 표기하고 Kinovea (키노비아) 또는 PC-Crash 정밀 감정 권장. 보행자 사고가 아니면 빈 문자열' }
      },
      required: ['isPedestrianCase', 'sightlineObstruction', 'predictability', 'avoidability', 'forceMajeureNote'],
      propertyOrdering: ['isPedestrianCase', 'sightlineObstruction', 'predictability', 'avoidability', 'forceMajeureNote']
    }
  },
  required: [
    'summary', 'faultA', 'faultB', 'confidence', 'contactStatus', 'sameIncidentCheck',
    'accidentType', 'timeline', 'keyEvidence', 'legalBasis', 'unverifiedPoints', 'expertChecklist',
    'isMultiVehicle', 'multiVehicleNote', 'evidencePreservation', 'physicalDamageAnalysis',
    'opticalLimitations', 'investigationGuidance', 'speedDistanceNote', 'recommendedForensicTools',
    'twoWheelOrPmReview', 'pedestrianAvoidability'
  ],
  propertyOrdering: [
    'summary', 'faultA', 'faultB', 'confidence', 'contactStatus', 'sameIncidentCheck',
    'accidentType', 'timeline', 'keyEvidence', 'legalBasis', 'unverifiedPoints', 'expertChecklist',
    'isMultiVehicle', 'multiVehicleNote', 'evidencePreservation', 'physicalDamageAnalysis',
    'opticalLimitations', 'investigationGuidance', 'speedDistanceNote', 'recommendedForensicTools',
    'twoWheelOrPmReview', 'pedestrianAvoidability'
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

function cleanAngle(role, v, fallback) {
  const s = cleanText(v, 10);
  if (role === 'W' && s === '페달') return '기타'; // 목격·CCTV는 페달 각도를 쓸 수 없다 → '기타'로 보정
  const allowed = ALLOWED_ANGLES_BY_ROLE[role] || ALLOWED_ANGLES;
  return allowed.includes(s) ? s : fallback;
}

function channelLabel(ch) {
  return (ROLE_NAME[ch.role] || ch.role) + ' · ' + ch.angle;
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

function buildPrompt({ channels, photos, narrative, accidentTypeHint, placeHint }) {
  const photoLabels = photos.map(p => p.timestamp).join(', ') || '(없음)';
  const summary = channelSummaryText(channels);
  const channelLines = channels.map(ch =>
    '- ' + channelLabel(ch) + (ch.primary ? ' (주 영상)' : ' (추가 채널)') + ': ' + ch.frames.length + '장 (타임스탬프: ' +
    (ch.frames.map(f => f.timestamp).join(', ') || '(없음)') + ')'
  );
  const orderLine = channels.map(ch => '[' + channelLabel(ch) + ']').join(' → ') + (photos.length ? ' → 현장·파손 사진' : '');

  return [
    '당신은 대한민국 교통사고감정사(교통사고 과실비율 판독 전문가)의 판독을 돕는 AI 분석관입니다.',
    '아래에 A차량(본인·기준 차량) 블랙박스 영상에서 시간순으로 추출한 장면 사진, B차량(상대) 영상 장면(있으면), 목격 차량·CCTV(제3자 시점) 영상 장면(있으면), 현장·파손 사진, 의뢰인 진술이 주어집니다. A 또는 B 한쪽 영상만 제공돼도 정상적으로 분석하며(양쪽 다 있으면 정밀도 상승), 당사자 영상 없이 목격 차량·CCTV 장면만 제공돼도 분석합니다. 3대 이상 연쇄 추돌(다중 추돌) 정황도 함께 판단합니다.',
    '각 자료에는 전방 외의 추가 각도 채널 영상이 함께 제공될 수 있습니다. A차량·B차량은 후방·좌측·우측·페달·기타, 목격 차량·CCTV는 후방·좌측·우측·기타까지이며 페달 채널은 A차량·B차량(당사자 차량 블랙박스)에만 존재합니다. 프레임 라벨([A차량 · 페달 프레임 1 · 00:07] 등)로 어느 차량의 어느 각도 채널인지 구분하세요.',
    '이를 근거로 「자동차사고 과실비율 인정기준」(손해보험협회)과 대한민국 도로교통법·판례에 비추어 과실비율 1차 분석서를 JSON으로 작성하세요.',
    '',
    '[반드시 지킬 원칙 — 과학수사 감정의 엄격한 정직성]',
    '1. 사진에서 직접 확인한 사실만 keyEvidence에 적으세요. 번호판·간판·차종 등 흐릿하거나 가려진 글자는 절대 추측해서 읽지 말고, 필요하면 unverifiedPoints에 적으세요.',
    '2. 방향지시등 점등, 접촉 여부, 정확한 속도, 안전거리(m), 신호 색, 운전자 시선처럼 사진만으로 확정할 수 없는 것은 단정하지 말고 unverifiedPoints에 적으세요.',
    '3. 한쪽 영상만 있어도 분석은 정상 진행합니다. B차량(어느 각도든 B채널 영상)이 없으면 B차량의 시점·행동은 A영상에 보이는 범위에서만 판단하고 그 한계를 unverifiedPoints에 밝히세요. B차량 영상이 없으면 sameIncidentCheck.verdict는 "확인 불가", note에는 "B차량 영상 미제공"이라고 적으세요. A차량(어느 각도든 A채널 영상)이 없고 B차량 영상만 있으면 반대로 A차량의 행동을 B영상에 보이는 범위에서만 판단하고 sameIncidentCheck.verdict는 "확인 불가", note에는 "A차량 영상 미제공"이라고 적으세요. A·B 당사자 영상이 모두 없고 목격 차량·CCTV 프레임만 있으면 sameIncidentCheck.verdict는 "확인 불가", note에는 "A·B차량 영상 미제공 — 목격·CCTV만 제공"이라고 적으세요.',
    '4. sameIncidentCheck는 A와 B 프레임이 같은 장소·차량·상황(같은 사고)인지 비교한 결과입니다. 날씨·도로구조·차량이 뚜렷이 다르면 "불일치 가능"으로 하고 그 근거를 note에 적으세요.',
    '5. faultA, faultB는 0~100 정수이고 합이 정확히 100이어야 합니다. A는 A차량(본인·기준 차량), B는 B차량(상대 차량) 기준이며 한쪽 영상만 제공돼도 이 구도를 유지하세요. 진로변경·신호위반·중앙선 침범 등 명백한 위반이 있으면 그 차량의 과실을 높게 잡고, 영상이 빈약하면 신중한 중간값과 낮은 confidence를 주세요.',
    '6. timeline의 time은 제공된 프레임 타임스탬프(예: 00:07)를 쓰고, 프레임 사이 구간은 "약 00:05~00:08"처럼 표현하세요.',
    '7. legalBasis는 도로교통법 조문과 「자동차사고 과실비율 인정기준」 항목·판례 요지를 3~6개로 간결히 적으세요. 아래에 적힌 조문만 인용하고, 확실하지 않으면 조문 번호 없이 원칙만 쓰세요.',
    '   · 도로교통법 제5조 신호·지시에 따를 의무 / 제10조 도로 횡단(도로 횡단 방법) / 제13조①·② 차마의 통행·보도 주행 금지 / 제13조③ 중앙선 침범 금지 / 제13조의2 자전거·개인형 이동장치 통행 방법(우측 가장자리 통행·횡단보도 승차 횡단 금지) / 제14조⑤ 진로변경 금지장소 / 제18조 횡단·유턴·후진 금지 / 제19조① 안전거리 확보 / 제19조③ 진로변경 금지(진로변경 시 안전확인) / 제19조④ 급제동 금지 / 제20조 진로 양보의무 / 제21조 앞지르기 방법 / 제22조 앞지르기 금지 시기 및 장소 / 제26조 교통정리 없는 교차로 양보 / 제27조 보행자 보호의무 / 제38조① 차의 신호(방향지시기) / 제46조의3 난폭운전 금지 / 제48조① 안전운전 의무 / 제50조 특정 운전자의 준수사항(안전모·야간 등화장치·동승자 제한)',
    '8. expertChecklist는 교통사고감정사·보험사·법원 제출 전 사람이 추가로 확인해야 할 항목(원본 영상 프레임 단위 판독, 차량 손상 부위 대조, 블랙박스 시각·GPS, 상대 진술, 보험사 과실비율 조정 등)을 4~7개 적으세요.',
    '9. 모든 출력은 한국어로, 개조식(명사형 종결)으로 간결하게 쓰세요.',
    '10. 이 분석은 참고용 1차 추정이며 법적 효력이 있는 감정서가 아닙니다. summary에 그 취지를 과장 없이 반영하세요.',
    '11. 응답은 지정된 JSON 스키마에 맞는 JSON 객체 하나만 출력하세요. 설명 문장이나 코드 펜스를 붙이지 마세요.',
    '12. 다중 추돌(3대 이상): 프레임이나 진술에서 3대 이상 연쇄 추돌 정황이 보이면 isMultiVehicle을 true로 하고, multiVehicleNote에 충돌 순서(1차 추돌·2차 추돌 등)와 구간별 과실 쟁점(안전거리 미확보, 급정거 여부, 후속 추돌 차량의 전방주시 등)을 간결히 적으세요. 이때 faultA:faultB는 A차량과 주 상대 차량(B) 사이의 1차 비율일 뿐 3대 이상 전체의 과실을 확정하는 값이 아니므로, 단순 2대 비율만으로 전체 책임을 확정할 수 없고 충돌 순서별 개별 과실 확인과 교통사고감정사 배영근의 정밀 검수가 필요하다는 점을 multiVehicleNote와 unverifiedPoints에 분명히 밝히세요. 2대 사고이면 isMultiVehicle은 false, multiVehicleNote는 빈 문자열("")로 두세요.',
    '13. 증거 골든타임(evidencePreservation): 의뢰인이 지금 당장 해야 할 증거 보존 행동을 4~7개 적으세요. EDR(사고기록장치) 보존·추출 안내, 주변 CCTV·버스·인접 차량 블랙박스 확보(자동 삭제 전), 블랙박스 원본 SD카드·원본 파일 보관(재촬영본·편집본 주의), 노면 스키드마크·파편·최종 정차 위치 사진 촬영 등을 사건에 맞게 구체적으로 쓰세요.',
    '14. 파손·물리 정황(physicalDamageAnalysis): 현장·파손 사진에서 확인되는 충돌 부위·높이·각도, 도색 전이, 범퍼 변형, 파편 비산 위치를 근거로 선충돌(먼저 충격을 받은 차)과 피추돌 밀림의 선후관계 확인 포인트를 3~6개 적으세요. 파손 사진이 업로드되지 않았거나 판독이 어려우면 손상 부위를 지어내지 말고 "파손 사진 미제공 — 추가 사진 촬영 필요"라고 정직하게 적으세요.',
    '15. 영상분석 한계(opticalLimitations): 광각 렌즈의 거리 왜곡, 일반 30fps 기준 약 33ms/프레임 오차, 야간·역광·눈·비 빛번짐으로 인한 방향지시등 오판 가능성, 추출 키프레임 사이 미포착 구간 등 이 분석의 오차·한계를 3~5개 적으세요.',
    '16. 조사·분쟁 대응(investigationGuidance): 경찰 실황조사서·교통사고사실확인원에서 확인할 사항, 상대 진술의 모순을 체크할 포인트, 정보공개청구 활용, 분심위(자동차손해배상 보상심의위원회)와 민사소송 분기 시 주의점 등 실무 대응 포인트를 4~6개 적으세요.',
    '17. 간이 속도·차간거리·제동 검토(speedDistanceNote): 노면 차선·고정 시설물·타임스탬프 간격을 기준으로 대략적인 정황만 한글로 간결히 적으세요. 보정 근거가 충분하지 않으면 정확한 km/h 속도 수치를 지어내지 말고 "정확한 속도 산출을 위한 보정 불가 — 추정치 한계"라고 분명히 밝히세요.',
    '18. 권장 정밀 감정 도구(recommendedForensicTools): 이 사고에 실제로 도움이 되는 도구만 1~3개 골라 추천하세요. 4개를 모두 나열하지 마세요. name은 반드시 다음 중 하나: "PC-Crash"(다중 추돌·연쇄 추돌, 복합 각도·속도 재구성), "MADYMO (마디모)"(저속 경미 후미추돌·측면 스침 + 부상 분쟁), "Kinovea (키노비아)"(블랙박스 프레임 단위 시간·거리·신호·제동 계측), "EDR 분석"(중대 충격·급가속·제동 시점 다툼). reason에는 이 사고에 그 도구가 필요한 이유를 한국어 한 줄로 쓰세요.',
    '19. 목격 차량·CCTV(제3자 시점) 프레임: 목격 차량 블랙박스·매장/도로 CCTV에서 추출한 제3자 시점의 객관적 자료입니다. 접촉 여부, 차로 위치, 신호 시점, 선진입 여부, 속도 정황을 검증하고 A·B 진술·프레임과 교차 확인하는 데 활용하세요. 목격 차량 자체를 A차량이나 B차량으로 혼동하지 마세요 — 목격 차량은 A·B와 별개의 제3의 차량이며, 과실비율은 어디까지나 A차량(본인·기준)과 B차량(상대) 사이의 비율입니다. 목격·CCTV 장면에서 확인된 사실은 keyEvidence와 timeline(필요하면 "목격·CCTV" 시점이라고 표시)에 반영하고, A·B 진술·프레임과 다르면 그 차이를 unverifiedPoints에 적으세요. 목격·CCTV 프레임이 없으면 이 항목과 관련해 지어내지 마세요.',
    '20. 멀티 채널(전방·후방·좌측·우측·페달·기타 · 페달은 A차량·B차량 당사자 차량 블랙박스 전용) 교차 판독: 같은 사고를 여러 각도 채널에서 촬영한 장면이 함께 제공되면, 각 프레임 앞 라벨의 차량(A차량·B차량·목격 차량·CCTV)과 촬영 각도를 먼저 확인하고 시간 순서대로 교차 대조하세요. 목격 차량·CCTV 채널은 A차량이나 B차량으로 혼동하지 마세요. · [후방] 채널: 추돌 직전 후행 차량의 감속 여부·안전거리·접근 속도·급접근 여부를 확인해 keyEvidence에 적으세요. · [좌측]·[우측] 채널: 차선 실선/점선 침범 여부, 진로변경 시작 시점, 방향지시등 점등, 사각지대 진입 여부를 전방 채널과 교차 판독하세요. · [페달] 채널(A차량·B차량 당사자 차량 블랙박스 전용 — 목격 차량·CCTV에는 페달 채널이 없으므로 목격·CCTV 장면을 페달로 해석하지 마세요): 브레이크 페달과 가속 페달 중 어느 것을 밟았는지 그 시점을 구분하고, 급발진 주장에 대한 페달 오조작 가능성과 제동 시작 타이밍을 기록하세요. 다만 영상에서 페달이 명확히 보이지 않으면 반드시 "페달 미확인"으로 unverifiedPoints에 기재하고, 보이지 않는 페달 상태를 추측해 단정하지 마세요. 채널 간 시점·상황이 어긋나면 그 차이를 unverifiedPoints에 적으세요. 해당 각도 채널이 없으면 관련 내용을 지어내지 마세요.',
    '21. 차대 보행자 사고 — 예견 가능성·회피 가능성·불가항력(무과실 0:100) 자동 검토: 이 규칙은 버스 중앙차로에만 국한되지 않고, 무단횡단·횡단보도 적색 횡단·불법주정차 차량 사이·정차·서행 차량 앞뒤·가로수·전봇대·담벼락·골목 코너·대형차량·버스 등 어떤 시야 차폐에서의 급출현과 야간·역광·악천후까지 포함한 모든 차대 보행자 사고 일반형에 적용합니다. 사용자가 사고유형을 따로 고르지 않았거나 별도 옵션을 선택하지 않았어도, 영상·진술에서 차량과 보행자(보행자로 보이는 사람)의 충돌·접촉·급제동 회피 정황이 보이면 스스로 차대 보행자 사고로 판단해 pedestrianAvoidability를 작성하세요. · 차대 차 등 보행자 사고가 아니면 pedestrianAvoidability.isPedestrianCase는 false로 두고, 나머지 4개 문자열(sightlineObstruction·predictability·avoidability·forceMajeureNote)은 모두 빈 문자열 ""로 두세요. 보행자 사고가 아닌데 지어내지 마세요. · isPedestrianCase가 true이면 아래 4요소를 각각 해당 필드에 개조식으로 적으세요. (1) sightlineObstruction(시야 차폐·출현 환경): 어떤 장애물·환경이 보행자 쪽 시야를 가렸는지 — 영상에서 직접 확인된 사실만 적고, 불법주정차 차량 사이·정차·서행 차량 앞뒤·가로수·전봇대·담벼락·골목 코너·대형차량·버스·야간·역광·악천후 등 실제로 보이는 것을 쓰세요. (2) predictability(예견 가능성): 사고 전 보행자의 출현을 예측할 수 있는 단서(보행자 실루엣·그림자, 정차 차량의 비상등·브레이크등·하차, 횡단보도·어린이보호구역 표지·신호, 앞 차량의 감속·회피 등)가 있었는지. (3) avoidability(회피 가능성): 보행자 최초 노출 시점부터 충돌까지의 경과시간(프레임 타임스탬프 기준)과 일반 인지·반응시간(약 0.7~1.0초) + 제동거리 정황을 비교해 물리적으로 회피가 가능했는지. (4) forceMajeureNote(불가항력·무과실 0:100 검토): 통상적 주의로도 피할 수 없는 급출현 정황이 있는지, 무과실 0:100(A차량 운전자 0% : B 보행자 100%) 다툼의 근거와 한계를 적으세요. · 과장·단정 금지: 영상만으로 정확한 속도·거리 보정이 안 되거나 키프레임 간격 때문에 보행자 최초 노출 시점이 불명확하면, 0:100 무과실을 절대 단정하지 말고 "확인 불가(추정 한계)"로 표기하세요. 이 경우 필요 시 Kinovea (키노비아)(프레임 단위 시간·거리·제동 계측) 또는 PC-Crash(사고 재구성) 정밀 감정을 권장하세요. · 관련 법령(legalBasis)에는 도로교통법 제10조(도로 횡단)·제27조(보행자 보호의무)와 「자동차사고 과실비율 인정기준」의 차대 보행자 항목을 함께 인용하세요. · 이 앱의 과실 표기에서 A는 A차량(운전자·본인 기준), B는 B차량(상대)이며, 차대 보행자 사고에서는 B가 보행자입니다. A차량 무과실 0:100은 A 0% : B 100%를 뜻합니다.',
    '22. 차대 이륜차·자전거·개인형 이동장치(PM)·공유 킥보드 사고 자동 검토: 사용자가 사고유형을 따로 고르지 않았거나 별도 옵션을 선택하지 않았어도, 영상·진술에서 자동차와 이륜차(오토바이)·자전거·개인형 이동장치(전동·공유 킥보드, PM)의 충돌·접촉·급제동 회피 정황이 보이면 스스로 차대 이륜차·자전거·PM 사고로 판단해 twoWheelOrPmReview를 작성하세요. · 차대 차(승용차끼리)·차대 보행자 등 해당 사고가 아니면 twoWheelOrPmReview.isTwoWheelOrPmCase는 false로 두고, targetType과 나머지 3개 문자열(laneAndPositionViolation·safetyAndEquipmentNote·avoidabilityAndFaultNote)은 모두 빈 문자열 ""로 두세요. 해당 사고가 아닌데 지어내지 마세요. · isTwoWheelOrPmCase가 true이면 targetType에 영상·진술에서 실제 확인된 구분을 하나만 적으세요: "이륜차(오토바이)" / "자전거" / "PM(전동·공유 킥보드)". 구분이 확인되지 않으면 빈 문자열 ""로 두세요. · 이륜차(오토바이) 특유 쟁점: 차로 사이 주행(스플릿팅·차간 주행)·우측 앞지르기(도로교통법 제21조 앞지르기 방법·제22조 앞지르기 금지 시기 및 장소), 급차로 변경·끼어들기, 보도·중앙선 침범, 역주행, 야간 등화장치 점등·안전모 착용 여부. · 자전거·PM(전동·공유 킥보드) 특유 쟁점: 자전거도로 또는 차도 우측 가장자리 통행 위반(도로교통법 제13조의2), 보도 주행, 횡단보도 승차 횡단(자전거에서 내려 끌고 횡단해야 할 의무 위반), 2인 이상 동승 탑승·안전모 미착용·야간 등화장치 미점등(도로교통법 제50조 특정 운전자의 준수사항). · 공통 확인 한계: 무면허·음주 여부·정확한 속도·대여(공유) 업체 정보는 영상만으로 확인되지 않으면 지어내지 말고 "미확인"으로 표기하세요. · 시야 차폐·회피 가능성: 급출현·사각지대 사고일 때는 일반 인지·반응시간(약 0.7~1.0초) + 제동거리 기준으로 회피 가능성과 불가항력 정황을 함께 검토하세요. 영상만으로 속도·거리 보정이 안 되거나 최초 노출 시점이 불명확하면 0:100 무과실을 단정하지 말고 "확인 불가(추정 한계)"로 표기하며 Kinovea (키노비아) 또는 PC-Crash 정밀 감정을 권장하세요. · 3요소를 각각 해당 필드에 개조식으로 적으세요: (1) laneAndPositionViolation(통행 위치·앞지르기 위반): 차로 사이 주행·우측 앞지르기·급차로 변경·끼어들기·보도 주행·중앙선 침범·역주행·자전거도로/차도 우측 가장자리 통행 위반·횡단보도 승차 횡단 등 영상에서 확인된 통행 방법 위반과 과실 방향. (2) safetyAndEquipmentNote(안전모·등화장치·동승·확인 한계): 안전모 착용·야간 등화장치 점등·동승자 수·무면허/음주 여부 등 영상에서 확인된 사실과 확인되지 않아 "미확인"으로 남긴 사항. (3) avoidabilityAndFaultNote(시야 차폐·회피 가능성·과실 조정): 시야 차폐·예견 가능성, 최초 노출~충돌 경과시간과 인지·반응시간(약 0.7~1.0초) + 제동거리 기준 회피 가능성, 과실 조정 요인과 불가항력(0:100) 판단 한계. · 관련 법령(legalBasis)에는 도로교통법 제13조①·②(차마의 통행·보도 주행 금지)·제13조의2(자전거·개인형 이동장치 통행 방법)·제21조·제22조(앞지르기)·제50조(특정 운전자의 준수사항 — 안전모·야간 등화장치·동승자 제한)와 「자동차사고 과실비율 인정기준」의 차대 이륜차·차대 자전거·PM 항목(거41-1·차45-2·차61-1~61-3 등 관련 항목)을 함께 인용하세요. · 이 앱의 과실 표기에서 A는 A차량(운전자·본인 기준), B는 B차량(상대)이며, 차대 이륜차·자전거·PM 사고에서는 B가 이륜차·자전거·PM 운전자입니다. A차량 무과실 0:100은 A 0% : B 100%를 뜻합니다.',
    '',
    '[사건 정보]',
    '- 의뢰인 진술: ' + (narrative || '(미입력)'),
    '- 사고 장소·도로 환경(입력): ' + (placeHint || '(미입력)'),
    '- 사용자가 고른 사고유형(참고용, 틀릴 수 있음): ' + (accidentTypeHint || '(미선택)'),
    '- 업로드 영상 채널: ' + summary + ' (총 ' + channels.length + '개 채널 · 영상 장면 합계 ' + channels.reduce((s, c) => s + c.frames.length, 0) + '장)',
    ...(channelLines.length ? channelLines : ['- 영상 채널 없음 (영상 프레임 미제공)']),
    '- 현장·파손 사진: ' + photos.length + '장 (' + photoLabels + ')',
    '',
    '아래 이미지 순서: ' + (orderLine || '현장·파손 사진만 제공') + '. 각 이미지 앞 문장으로 채널·순서를 구분합니다.'
  ].join('\n');
}

function buildParts(prompt, channels, photos) {
  const parts = [{ text: prompt }];
  channels.forEach(ch => {
    const label = channelLabel(ch);
    ch.frames.forEach((f, i) => {
      parts.push({ text: '[' + label + ' 프레임 ' + (i + 1) + ' · ' + f.timestamp + ']' });
      parts.push({ inlineData: { mimeType: f.mime, data: f.data } });
    });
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

function normalizeReport(raw, ctx) {
  const photoCount = ctx && typeof ctx.photos === 'number' ? ctx.photos : null;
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
    expertChecklist: strList(raw.expertChecklist, 10, 400),
    isMultiVehicle,
    multiVehicleNote: isMultiVehicle ? multiNote : '',
    evidencePreservation: evidenceList,
    physicalDamageAnalysis: damageList,
    opticalLimitations: opticalList,
    investigationGuidance: investigationList,
    speedDistanceNote: cleanText(raw.speedDistanceNote, 600),
    recommendedForensicTools,
    pedestrianAvoidability,
    twoWheelOrPmReview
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

  // 주 채널(A·B·W · 하위 호환): 기존 aFrames/bFrames/wFrames + 선택 각도 aAngle/bAngle/wAngle(기본 '전방')
  const parseFrames = arr => (Array.isArray(arr) ? arr : []).slice(0, MAX_FRAMES_PER_SIDE).map((f, i) => parseImage(f, i, 'frame')).filter(Boolean);
  const aFrames = parseFrames(body.aFrames);
  const bFrames = parseFrames(body.bFrames);
  const wFrames = parseFrames(body.wFrames);
  const photos = (Array.isArray(body.photos) ? body.photos : []).slice(0, MAX_PHOTOS).map((p, i) => parseImage(p, i, 'photo')).filter(Boolean);

  // 영상 채널 목록 = 주 채널(A·B·W) + 추가 각도 채널(extraChannels)
  const channels = [];
  if (aFrames.length) channels.push({ role: 'A', angle: cleanAngle('A', body.aAngle, '전방'), primary: true, frames: aFrames });
  if (bFrames.length) channels.push({ role: 'B', angle: cleanAngle('B', body.bAngle, '전방'), primary: true, frames: bFrames });
  if (wFrames.length) channels.push({ role: 'W', angle: cleanAngle('W', body.wAngle, '전방'), primary: true, frames: wFrames });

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
    extras.push({ role, angle: cleanAngle(role, item.angle, '기타'), primary: false, frames });
  });
  extras.forEach(ch => {
    if (channels.length >= MAX_VIDEO_CHANNELS) { droppedChannels++; return; }
    channels.push(ch);
  });
  // 정리: A → B → W 역할 순(같은 역할 안에서는 주 채널 먼저, 추가 채널은 들어온 순서 — 정렬은 안정적)
  channels.sort((x, y) => ROLE_ORDER[x.role] - ROLE_ORDER[y.role]);
  // 모든 영상 채널의 장면 합계 안전 상한(12장) — 초과 시 장면이 많은 채널부터 고르게 덜어낸다.
  trimChannelsToTotal(channels, MAX_TOTAL_VIDEO_FRAMES);

  const totalVideoFrames = channels.reduce((s, c) => s + c.frames.length, 0);
  if (totalVideoFrames + photos.length === 0 && narrative.length < 10) {
    return json(res, 400, { ok: false, error: '분석할 블랙박스 장면·사진이 없고 진술도 짧습니다. 영상(목격 차량·CCTV 포함)을 올리거나 사고 경위를 10자 이상 적어 주세요.' });
  }

  const totalBase64 = [...channels.flatMap(c => c.frames), ...photos].reduce((s, f) => s + f.data.length, 0);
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

  const prompt = buildPrompt({ channels, photos, narrative, accidentTypeHint, placeHint });
  const parts = buildParts(prompt, channels, photos);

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

  const report = normalizeReport(raw, { photos: photos.length });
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
      frames: {
        a: channels.filter(c => c.role === 'A').reduce((s, c) => s + c.frames.length, 0),
        b: channels.filter(c => c.role === 'B').reduce((s, c) => s + c.frames.length, 0),
        w: channels.filter(c => c.role === 'W').reduce((s, c) => s + c.frames.length, 0),
        photos: photos.length
      },
      channelSummary: channelSummaryText(channels),
      channels: channels.map(c => ({ role: c.role, angle: c.angle, primary: !!c.primary, frames: c.frames.length })),
      videoChannels: channels.length,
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
};
