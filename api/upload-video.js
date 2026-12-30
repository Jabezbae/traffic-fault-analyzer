'use strict';

const crypto = require('crypto');

/**
 * 🎞 Google Files API resumable 업로드 세션 발급 (Vercel Serverless Function)
 *
 * POST /api/upload-video
 *   body: { role?: 'A'|'B'|'W', angle?: '전방'|..., mimeType: 'video/mp4'|'video/quicktime'|..., sizeBytes: number }
 *   resp: { ok: true, fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/xxx',
 *           uploadUrl: 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=...',
 *           uploadHeaders: { 'Content-Type': <mime>, 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'upload, finalize' },
 *           maxBytes: 20971520 }
 *
 * 왜 필요한가
 *   Vercel 함수 요청 본문은 4.5MB로 제한되어 브라우저가 원본급 영상(720p~1080p, 수 MB~20MB)을
 *   /api/analyze로 직접 보낼 수 없다. 그래서 서버는 **키가 담긴 세션 URL만 발급**하고,
 *   브라우저가 Google Files API에 영상을 직접 PUT한다(영상 바이트는 우리 서버를 지나지 않는다).
 *   분석 요청에는 그 fileUri(Google Files API URI)만 실려 가고, /api/analyze가 유료 키로
 *   상태(ACTIVE)를 확인한 뒤 Gemini generateContent에 fileData로 첨부하고 분석 직후 DELETE한다.
 *
 * 접근 제어 (2026-12-31)
 *   · 대표님 전용(ownerBypass: OWNER_TEST_KEY 서명 쿠키 tfa_owner / X-Owner-Key / ?owner_key=) 또는
 *     ENABLE_PAID_PUBLIC=1 일 때만 세션을 발급한다.
 *   · 그 외 일반 방문자에게는 403 { code: 'FILES_API_OWNER_ONLY' } — 기존 5.5초 클립 경로를 그대로 쓴다.
 *   · 세션 발급에 쓰는 키는 GEMINI_PAID_API_KEY(유료 티어)만 — 없으면 503 { code: 'FILES_API_KEY_MISSING' }.
 *   · 키 원문은 응답·로그·오류 메시지 어디에도 담지 않는다(세션 URL 자체가 인증 정보이므로 no-store).
 */

const OWNER_COOKIE_NAME = 'tfa_owner';
const OWNER_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;
const OWNER_BURST_COOLDOWN_MS = 3000;
const OWNER_BURST_STORE = (globalThis.__tfaOwnerBurstStoreUpload = globalThis.__tfaOwnerBurstStoreUpload || new Map());
const CORS_ALLOWED_SUFFIXES = ['.vercel.app', '.github.io'];

const FILES_API_UPLOAD_BASE = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
const VIDEO_FILE_MIMES = ['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp', 'video/mov'];
const VIDEO_FILE_MAX_BYTES = 20 * 1024 * 1024;   // 원본급 영상 상한 20MB (파일앱 원본 MP4 720p~1080p 단편)
const FILE_SESSION_TIMEOUT_MS = 8000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function json(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function kstDateKey(ms) {
  const d = new Date(ms + KST_OFFSET_MS);
  const p = n => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

function parseCookies(req) {
  const raw = (req && req.headers && req.headers.cookie) || '';
  const out = {};
  raw.split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    if (!k) return;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { out[k] = part.slice(i + 1).trim(); }
  });
  return out;
}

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

function ownerCookieSig(expSec, secret) {
  return crypto.createHmac('sha256', secret).update('tfa_owner_v1|' + expSec).digest('base64url').slice(0, 22);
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
  return timingSafeStrEqual(parts[2], ownerCookieSig(expSec, secret));
}

function headerOwnerKey(req) {
  const h = (req && req.headers) || {};
  const v = h['x-owner-key'] !== undefined ? h['x-owner-key'] : h['X-Owner-Key'];
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0].trim() : '';
  return typeof v === 'string' ? v.trim() : '';
}

function queryOwnerKey(req) {
  try {
    const raw = (req && typeof req.url === 'string') ? req.url : '';
    const qi = raw.indexOf('?');
    if (qi < 0) return '';
    const v = new URLSearchParams(raw.slice(qi + 1)).get('owner_key');
    return typeof v === 'string' ? v.trim() : '';
  } catch (e) { return ''; }
}

function isOwner(req) {
  const expected = ownerKeyFromEnv();
  if (expected) {
    const presented = headerOwnerKey(req) || queryOwnerKey(req);
    if (presented && presented.length <= 512 && timingSafeStrEqual(presented, expected)) return true;
    if (hasValidOwnerCookie(req)) return true;
  }
  return process.env.ENABLE_PAID_PUBLIC === '1';
}

function getClientIp(req) {
  const h = (req && req.headers) || {};
  const xf = h['x-forwarded-for'];
  const first = Array.isArray(xf) ? xf[0] : (typeof xf === 'string' ? xf.split(',')[0] : '');
  return String(first || (req && req.socket && req.socket.remoteAddress) || 'unknown').trim();
}

function isAllowedOrigin(req) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname;
    const selfHost = (req.headers.host || '').split(':')[0];
    if (host === selfHost) return true;
    if (CORS_ALLOWED_SUFFIXES.some(s => host.endsWith(s))) return true;
    if (host === 'localhost' || host === '127.0.0.1') return true;
    return false;
  } catch (e) { return false; }
}

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').trim().slice(0, max || 200);
}

function cleanAngle(role, v) {
  const angles = role === 'W' ? ['전방', '후방', '좌측', '우측', '기타'] : ['전방', '후방', '좌측', '우측', '페달', '기타'];
  const s = cleanText(v, 10);
  return angles.includes(s) ? s : '기타';
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try { return JSON.parse(req.body); } catch (e) { return null; }
  }
  if (!req || typeof req.on !== 'function') return null;
  const chunks = [];
  let size = 0;
  return await new Promise((resolve, reject) => {
    req.on('data', c => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.length;
      if (size > 32 * 1024) { reject(new Error('too_large')); return; }
      chunks.push(buf);
    });
    req.on('end', () => {
      const t = Buffer.concat(chunks).toString('utf8').trim();
      if (!t) return resolve({});
      try { resolve(JSON.parse(t)); } catch (e) { resolve(null); }
    });
    req.on('error', err => reject(err));
  });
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
  if (OWNER_BURST_STORE.size > 500) {
    let i = 0;
    const excess = OWNER_BURST_STORE.size - 500;
    for (const k of OWNER_BURST_STORE.keys()) {
      OWNER_BURST_STORE.delete(k);
      if (++i >= excess) break;
    }
  }
  return { blocked: false, waitSec: 0 };
}

// Google Files API resumable 세션 시작 — 응답 헤더의 X-Goog-Upload-URL 이 실제 업로드 주소다.
async function startFileSession(apiKey, mimeType, sizeBytes, displayName) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FILE_SESSION_TIMEOUT_MS);
  try {
    const r = await fetch(FILES_API_UPLOAD_BASE, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(sizeBytes),
        'X-Goog-Upload-Header-Content-Type': mimeType,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ file: { display_name: displayName } }),
      signal: controller.signal
    });
    const uploadUrl = r.headers.get('x-goog-upload-url') || r.headers.get('X-Goog-Upload-URL') || '';
    let body = null;
    try { const t = await r.text(); body = t ? JSON.parse(t) : null; } catch (e) { body = null; }
    return { ok: r.ok && !!uploadUrl, status: r.status, uploadUrl: uploadUrl, body: body };
  } catch (e) {
    return { ok: false, status: 599, uploadUrl: '', body: null };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', 'POST, OPTIONS');
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return json(res, 405, { ok: false, error: 'POST 요청만 지원합니다.' });
  }
  if (!isAllowedOrigin(req)) {
    return json(res, 403, { ok: false, error: '허용되지 않은 출처에서의 요청입니다.' });
  }
  if (!isOwner(req)) {
    return json(res, 403, {
      ok: false,
      code: 'FILES_API_OWNER_ONLY',
      error: '원본급 영상(Files API) 업로드는 대표님(관리자 테스트 모드) 전용입니다. 일반 분석은 5.5초 핵심 영상 클립으로 자동 진행됩니다.'
    });
  }
  const apiKey = process.env.GEMINI_PAID_API_KEY;
  if (typeof apiKey !== 'string' || !apiKey) {
    return json(res, 503, {
      ok: false,
      code: 'FILES_API_KEY_MISSING',
      error: '유료 티어 키(GEMINI_PAID_API_KEY)가 아직 등록되지 않았습니다. Vercel 환경변수에 결제 활성 API 키를 등록해 주세요.'
    });
  }
  const gate = ownerBurstGate(req, Date.now());
  if (gate.blocked) {
    res.setHeader('Retry-After', String(gate.waitSec));
    return json(res, 429, { ok: false, code: 'TOO_FAST', error: '요청이 너무 빠릅니다. ' + gate.waitSec + '초 뒤에 다시 시도해 주세요.', retryAfterSeconds: gate.waitSec });
  }

  let body = null;
  try { body = await readJsonBody(req); } catch (e) {
    return json(res, 413, { ok: false, error: '요청 본문이 너무 큽니다.' });
  }
  if (body === null) return json(res, 400, { ok: false, error: '요청 본문(JSON)을 읽지 못했습니다.' });

  const roleRaw = cleanText(body.role, 4).toUpperCase();
  const role = (roleRaw === 'A' || roleRaw === 'B' || roleRaw === 'W') ? roleRaw : 'A';
  const angle = cleanAngle(role, body.angle);
  const mimeType = cleanText(body.mimeType, 40).toLowerCase();
  if (VIDEO_FILE_MIMES.indexOf(mimeType) < 0) {
    return json(res, 415, { ok: false, error: '지원하지 않는 영상 형식입니다(video/mp4 · video/quicktime · video/webm · video/3gpp 만 가능).' });
  }
  const sizeBytes = Math.round(Number(body.sizeBytes));
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return json(res, 400, { ok: false, error: '영상 크기(sizeBytes)가 없습니다.' });
  }
  if (sizeBytes > VIDEO_FILE_MAX_BYTES) {
    return json(res, 413, {
      ok: false,
      code: 'VIDEO_TOO_LARGE',
      error: '원본급 영상은 20MB까지 지원합니다(현재 ' + (sizeBytes / 1024 / 1024).toFixed(1) + 'MB). 구간을 좁히거나 핵심 구간만 잘라 다시 시도해 주세요.'
    });
  }

  const displayName = 'tfa-' + role + '-' + angle + '-' + Date.now();
  const s = await startFileSession(apiKey, mimeType, sizeBytes, displayName);
  if (!s.ok || !s.uploadUrl) {
    // 세션 발급 실패(유료 키 미승인·한도·네트워크) → 프론트는 조용히 5.5초 클립 폴백
    return json(res, 502, {
      ok: false,
      code: 'FILES_SESSION_FAILED',
      error: '원본급 영상 업로드 세션을 만들지 못했습니다. 5.5초 핵심 영상 클립 방식으로 자동 진행합니다.',
      upstreamStatus: s.status || null
    });
  }
  const uploadUrl = s.uploadUrl;
  // 세션 URL에 파일 리소스 이름이 쿼리(upload_id)로 들어가는 것이 정상 — fileUri 는 finalize 응답에서 확정된다.
  return json(res, 200, {
    ok: true,
    role: role,
    angle: angle,
    mimeType: mimeType,
    maxBytes: VIDEO_FILE_MAX_BYTES,
    uploadUrl: uploadUrl,
    uploadHeaders: {
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'upload, finalize',
      'X-Goog-Upload-Offset': '0',
      'Content-Type': mimeType
    },
    note: '브라우저가 유료 키가 담긴 이 세션 주소로 영상을 직접 PUT하면 응답 JSON의 file.name(fileUri의 접미사)을 /api/analyze 의 videoFiles[].fileUri 로 전달합니다.'
  });
};
