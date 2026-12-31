'use strict';

/**
 * 로컬 목 테스트 — 실 Gemini 호출 0회.
 *  global.fetch 를 목으로 바꿔 api/analyze.js · api/upload-video.js 핸들러를 직접 호출하고,
 *  2단계 판독(sceneFacts → faultTable 교정) · 상위 모델/유료 키 라우팅 · Google Files API(fileUri → fileData → DELETE)
 *  경로를 검증한다. 네트워크는 절대 나가지 않는다(fetch 목이 모든 호출을 가로채고, 외부 호출은 즉시 실패시킨다).
 *
 * 실행: node tests/mock-pipeline.test.js
 */

const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

// ---- fetch 목 ------------------------------------------------------------
const calls = [];
let ipSeq = 1;
let geminiResponder = null;
let fileGetResponder = null;
let fileDeleteResponder = null;
let uploadSessionResponder = null;

global.fetch = async function mockFetch(url, opts) {
  const u = String(url);
  const method = (opts && opts.method) || 'GET';
  calls.push({ url: u, method: method, opts: opts || {} });
  if (u.indexOf('https://generativelanguage.googleapis.com/upload/v1beta/files') === 0) {
    return uploadSessionResponder(u, opts);
  }
  if (u.indexOf('https://generativelanguage.googleapis.com/v1beta/files/') === 0) {
    if (method === 'DELETE') return fileDeleteResponder(u, opts);
    return fileGetResponder(u, opts);
  }
  if (u.indexOf('https://generativelanguage.googleapis.com/v1beta/models/') === 0) {
    return geminiResponder(u, opts);
  }
  throw new Error('unexpected network call: ' + u);
};

function jsonResponse(status, payload, headers) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: {
      get: h => {
        const key = String(h).toLowerCase();
        const src = headers || {};
        for (const k of Object.keys(src)) if (k.toLowerCase() === key) return src[k];
        return null;
      }
    },
    text: async () => JSON.stringify(payload),
    json: async () => payload
  };
}

function geminiOk(report, model) {
  return jsonResponse(200, {
    modelVersion: model || 'gemini-test',
    candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(report) }] } }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 }
  });
}

function makeReq(overrides) {
  const o = overrides || {};
  const headers = Object.assign({ host: 'traffic-fault-analyzer.vercel.app', 'content-type': 'application/json' }, o.headers || {});
  return {
    method: o.method || 'POST',
    url: o.url || '/api/analyze',
    headers: Object.assign({ 'x-forwarded-for': '203.0.113.' + (ipSeq++ % 250) }, headers),
    query: {},
    body: o.body === undefined ? {} : o.body,
    socket: { remoteAddress: '203.0.113.7' }
  };
}

function makeRes() {
  const res = {
    statusCode: 0,
    headers: {},
    bodyText: '',
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    end(t) { this.bodyText = t || ''; },
    json() { try { return JSON.parse(this.bodyText); } catch (e) { return null; } }
  };
  return res;
}

const baseReport = (over) => Object.assign({
  summary: 'A차량 진로변경 vs B차량 직진 주행 측면 접촉',
  faultA: 30, faultB: 70,
  abstain: false, faultRatioWithheld: false, ratioA: 30, ratioB: 70,
  abstainReason: '', requiredMaterials: [],
  confidence: '보통', contactStatus: '접촉 확인',
  sameIncidentCheck: { verdict: '일치', note: '동일 사고' },
  accidentType: '동일 방향 진로변경 사고',
  timeline: [{ time: '00:07', label: '진로변경', detail: 'A차량이 좌측 차로로 이동' }],
  keyEvidence: ['A차량이 차로선을 넘어 진로변경'],
  legalBasis: ['도로교통법 제19조 제3항'],
  unverifiedPoints: ['방향지시등 점멸 여부'],
  expertChecklist: ['원본 프레임 확인'],
  isMultiVehicle: false, multiVehicleNote: '',
  evidencePreservation: ['원본 SD카드 보관'],
  physicalDamageAnalysis: ['파손 사진 미제공 — 추가 사진 촬영 필요'],
  opticalLimitations: ['광각 왜곡'],
  investigationGuidance: ['실황조사서 확인'],
  speedDistanceNote: '보정 불가',
  recommendedForensicTools: [{ name: 'Kinovea (키노비아)', reason: '프레임 단위 계측' }],
  faultBasis: '① 기본 과실 30:70 → ② 가감 요소 없음 → ③ 30:70',
  highwayReview: { isHighwayCase: false, facilityType: '', laneAssignmentNote: '', shoulderAndStopNote: '', secondaryCollisionNote: '', obstacleOrDefectNote: '', weatherOrTunnelNote: '', pedestrianEntryNote: '', tollgateAndBusLaneNote: '' },
  majorityFaultCheck: { hasAnyFlag: false, confirmedItems: [], unconfirmedItems: [], legalStatusNote: '' },
  twoWheelOrPmReview: { isTwoWheelOrPmCase: false, targetType: '', laneAndPositionViolation: '', safetyAndEquipmentNote: '', avoidabilityAndFaultNote: '' },
  pedestrianAvoidability: { isPedestrianCase: false, sightlineObstruction: '', predictability: '', avoidability: '', forceMajeureNote: '' },
  detectedModifiers: { checkedIds: [], reviewLabels: [] },
  sceneFacts: {
    roadLayout: '편도 2차로 직선로', signalStateA: '녹색', signalStateB: '녹색',
    relevantVehiclesCount: 2, irrelevantPassingVehicles: ['좌측 차로 통과 구급차 — 충돌 무관'],
    aManeuver: '진로변경', bManeuver: '직진', entrySideB: '전방 우측 3시 방향',
    impactMomentSec: 7.2, contactConfirmed: true, suggestedTypeKey: 'lane_change',
    evidenceSummary: 'A차량이 점선을 넘어 좌측 차로로 이동하는 장면 확인', uncertaintyFlags: []
  }
}, over || {});

function frame(i) {
  return { timestamp: '00:0' + i, dataUrl: 'data:image/jpeg;base64,' + Buffer.from('frame' + i).toString('base64').padEnd(120, 'A') };
}

async function loadAnalyze() {
  delete require.cache[require.resolve(path.join(ROOT, 'api/analyze.js'))];
  return require(path.join(ROOT, 'api/analyze.js'));
}
async function loadUpload() {
  delete require.cache[require.resolve(path.join(ROOT, 'api/upload-video.js'))];
  return require(path.join(ROOT, 'api/upload-video.js'));
}

const results = [];
function ok(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || '' });
  if (!cond) console.error('FAIL: ' + name + (detail ? ' — ' + detail : ''));
}

(async () => {
  process.env.GEMINI_API_KEY = 'free-key-test';
  process.env.OWNER_TEST_KEY = 'owner-secret-test';
  process.env.GEMINI_PAID_API_KEY = '';
  process.env.GEMINI_PRIMARY_MODEL = 'gemini-test-primary';
  process.env.GEMINI_FALLBACK_MODEL = 'gemini-test-fallback';
  process.env.PUBLIC_GEMINI_MODEL = '';
  process.env.OWNER_GEMINI_MODEL = '';
  process.env.ENABLE_PAID_PUBLIC = '';

  fileGetResponder = async () => jsonResponse(200, { name: 'files/abc123', mimeType: 'video/mp4', state: 'ACTIVE', sizeBytes: 5 * 1024 * 1024 });
  fileDeleteResponder = async () => jsonResponse(200, {});
  geminiResponder = async (url) => geminiOk(baseReport(), 'gemini-test-primary');

  // ================= 1) 일반 방문자: 2단계 교정 + 무료 모델 =================
  {
    calls.length = 0;
    const handler = await loadAnalyze();
    const res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1), frame(2)], narrative: '편도 2차로 진로변경 사고', videoFiles: [{ role: 'A', angle: '전방', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123', mimeType: 'video/mp4' }] } }), res);
    const out = res.json();
    const modelCall = calls.find(c => c.url.indexOf('/v1beta/models/') >= 0);
    ok('1 응답 ok', out && out.ok === true, JSON.stringify(out && out.error));
    ok('1 무료 모델 사용', modelCall && modelCall.url.indexOf('gemini-test-primary') >= 0, modelCall && modelCall.url);
    ok('1 무료 키 사용', modelCall && modelCall.opts.headers['x-goog-api-key'] === 'free-key-test');
    ok('1 pipelineVersion', out && out.meta && out.meta.pipelineVersion === 'v2-2stage', out && out.meta && out.meta.pipelineVersion);
    ok('1 paidRoute=false', out && out.meta && out.meta.paidRoute === false);
    ok('1 일반 방문자 videoFiles 거부', out && out.meta && out.meta.filesApiUsed === false && out.meta.filesApi.rejected === 1, JSON.stringify(out && out.meta && out.meta.filesApi));
    ok('1 sceneFacts 보존', out && out.report && out.report.sceneFacts && out.report.sceneFacts.irrelevantPassingVehicles[0].indexOf('구급차') >= 0);
    ok('1 표 교정 없음(범위 내)', out && out.report && out.report.faultTable && out.report.faultTable.applied === true && out.report.faultTable.corrected === false);
    ok('1 faultA/B 유지', out && out.report.faultA === 30 && out.report.faultB === 70);
    ok('1 비소유자에게 Files API GET 없음', !calls.some(c => c.method === 'GET' && c.url.indexOf('/v1beta/files/') >= 0));
  }

  // ================= 2) 표 이탈 숫자 → 서버 교정 =================
  {
    calls.length = 0;
    const handler = await loadAnalyze();
    geminiResponder = async () => geminiOk(baseReport({ faultA: 5, faultB: 95, ratioA: 5, ratioB: 95 }), 'gemini-test-primary');
    const res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '진로변경 사고 상황 설명' } }), res);
    const out = res.json();
    ok('2 교정 적용', out && out.report && out.report.faultTable && out.report.faultTable.corrected === true, JSON.stringify(out && out.report && out.report.faultTable));
    ok('2 표 기준 30:70', out && out.report.faultA === 30 && out.report.faultB === 70 && out.report.ratioA === 30 && out.report.ratioB === 70);
    ok('2 교정 문구 기록', out && typeof out.report.faultBasis === 'string' && out.report.faultBasis.indexOf('표준 기본 비율 테이블 교정 적용') >= 0, out && out.report.faultBasis);
  }

  // ================= 3) 극단 비율 가드 =================
  {
    const handler = await loadAnalyze();
    // (a) 표 기본 0:100 + 불확실성 플래그 존재 → 10:90 보수 보정
    geminiResponder = async () => geminiOk(baseReport({
      summary: '동일 차로 후미 추돌', faultA: 0, faultB: 100, ratioA: 0, ratioB: 100,
      sceneFacts: Object.assign({}, baseReport().sceneFacts, { suggestedTypeKey: 'rear_end', uncertaintyFlags: ['B차량 영상 없음'], contactConfirmed: false })
    }), 'gemini-test-primary');
    let res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '후미 추돌 상황' } }), res);
    let out = res.json();
    ok('3a 극단 플래그 보정', out && out.report.faultA === 10 && out.report.faultB === 90, out && (out.report.faultA + ':' + out.report.faultB));
    ok('3a extremeRatioCaution', out && out.report.extremeRatioCaution === true);
    ok('3a 극단 가드 문구', out && out.report.faultTable && out.report.faultTable.extremeGuard === true);

    // (b) 표 기본 0:100 + 플래그 없음 + 접촉 확인 → 0:100 유지
    geminiResponder = async () => geminiOk(baseReport({
      summary: '동일 차로 후미 추돌', faultA: 0, faultB: 100, ratioA: 0, ratioB: 100,
      sceneFacts: Object.assign({}, baseReport().sceneFacts, { suggestedTypeKey: 'rear_end', uncertaintyFlags: [], contactConfirmed: true })
    }), 'gemini-test-primary');
    res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '후미 추돌 상황' } }), res);
    out = res.json();
    ok('3b 명백한 극단 유지', out && out.report.faultA === 0 && out.report.faultB === 100, out && (out.report.faultA + ':' + out.report.faultB));
  }

  // ================= 4) 대표님 모드 + 유료 키 + Files API =================
  {
    calls.length = 0;
    process.env.GEMINI_PAID_API_KEY = 'paid-key-test';
    process.env.OWNER_GEMINI_MODEL = '';
    geminiResponder = async (url) => geminiOk(baseReport({ faultA: 30, faultB: 70 }), 'gemini-2.5-pro');
    const handler = await loadAnalyze();
    const res = makeRes();
    const body = {
      aFrames: [frame(1), frame(2)],
      narrative: '진로변경 사고(대표님 테스트)',
      videoFiles: [{ role: 'A', angle: '전방', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123', mimeType: 'video/mp4', startSec: 6.0, endSec: 14.0 }]
    };
    await handler(makeReq({ body: body, headers: { 'x-owner-key': 'owner-secret-test' } }), res);
    const out = res.json();
    const modelCall = calls.find(c => c.url.indexOf('/v1beta/models/') >= 0);
    ok('4 ownerBypass 응답', out && out.ownerBypass === true);
    ok('4 gemini-2.5-pro 사용', modelCall && modelCall.url.indexOf('gemini-2.5-pro') >= 0, modelCall && modelCall.url);
    ok('4 유료 키 사용', modelCall && modelCall.opts.headers['x-goog-api-key'] === 'paid-key-test');
    ok('4 meta.paidRoute=true', out && out.meta.paidRoute === true);
    ok('4 maxOutputTokens 상향', modelCall && JSON.parse(modelCall.opts.body).generationConfig.maxOutputTokens === 16384, modelCall && JSON.parse(modelCall.opts.body).generationConfig.maxOutputTokens);
    const payload = modelCall ? JSON.parse(modelCall.opts.body) : null;
    const filePart = payload && payload.contents[0].parts.find(p => p.fileData);
    ok('4 fileData 첨부', filePart && filePart.fileData.fileUri === 'https://generativelanguage.googleapis.com/v1beta/files/abc123', JSON.stringify(filePart));
    ok('4 구간 videoMetadata', filePart && filePart.videoMetadata && filePart.videoMetadata.startOffset === '6.0s' && filePart.videoMetadata.endOffset === '14.0s', JSON.stringify(filePart && filePart.videoMetadata));
    ok('4 파일 ACTIVE 확인 GET', calls.some(c => c.method === 'GET' && c.url.indexOf('/v1beta/files/abc123') >= 0));
    ok('4 분석 후 DELETE', calls.some(c => c.method === 'DELETE' && c.url.indexOf('/v1beta/files/abc123') >= 0));
    const promptText = payload ? payload.contents[0].parts[0].text : '';
    ok('4 프롬프트: 원본급 영상 섹션', promptText.indexOf('[🎞 원본급 연속 영상') >= 0);
    ok('4 프롬프트: 표준 비율표 51유형', (promptText.match(/^- [a-z_0-9]+: /gm) || []).length >= 51, String((promptText.match(/^- [a-z_0-9]+: /gm) || []).length));
    ok('4 프롬프트: 규칙 35(sceneFacts)', promptText.indexOf('35. 2단계 구조화 판독 1단계') >= 0);
    ok('4 프롬프트: 무관 차량 분리 지시', promptText.indexOf('irrelevantPassingVehicles') >= 0 && promptText.indexOf('구급차') >= 0);
    ok('4 프롬프트 길이 합리적(<60KB)', promptText.length < 60000, String(promptText.length));
    ok('4 meta.filesApiUsed', out && out.meta.filesApiUsed === true && out.meta.filesApi.used === 1 && out.meta.filesApi.deleted === 1, JSON.stringify(out && out.meta.filesApi));
  }

  // ================= 5) 유료 키 없음 → 안전 폴백 + paidPending =================
  {
    calls.length = 0;
    process.env.GEMINI_PAID_API_KEY = '';
    geminiResponder = async () => geminiOk(baseReport(), 'gemini-test-primary');
    const handler = await loadAnalyze();
    const res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '대표님 모드 유료 키 없음' }, headers: { 'x-owner-key': 'owner-secret-test' } }), res);
    const out = res.json();
    const modelCall = calls.find(c => c.url.indexOf('/v1beta/models/') >= 0);
    ok('5 무료 키 폴백', modelCall && modelCall.opts.headers['x-goog-api-key'] === 'free-key-test');
    ok('5 paidPending=true', out && out.meta.paidRoute === false && out.meta.paidPending === true, JSON.stringify(out && { p: out.meta.paidRoute, pend: out.meta.paidPending }));
  }

  // ================= 6) 파일이 PROCESSING/실패 → 제외하고 진행 =================
  {
    calls.length = 0;
    process.env.GEMINI_PAID_API_KEY = 'paid-key-test';
    fileGetResponder = async () => jsonResponse(200, { name: 'files/busy1', state: 'FAILED' });
    geminiResponder = async () => geminiOk(baseReport(), 'gemini-2.5-pro');
    const handler = await loadAnalyze();
    const res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '파일 처리 실패 케이스', videoFiles: [{ role: 'A', angle: '전방', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/busy1', mimeType: 'video/mp4' }] }, headers: { 'x-owner-key': 'owner-secret-test' } }), res);
    const out = res.json();
    const modelCall = calls.find(c => c.url.indexOf('/v1beta/models/') >= 0);
    const payload = modelCall ? JSON.parse(modelCall.opts.body) : null;
    ok('6 실패 파일 제외', out && out.meta.filesApiUsed === false && out.meta.filesApi.rejected === 1, JSON.stringify(out && out.meta.filesApi));
    ok('6 fileData 없음', payload && !payload.contents[0].parts.some(p => p.fileData));
    ok('6 분석은 계속', out && out.ok === true);
  }

  // ================= 7) 잘못된 fileUri(외부 URL) 차단 =================
  {
    calls.length = 0;
    fileGetResponder = async () => jsonResponse(200, { name: 'files/abc123', mimeType: 'video/mp4', state: 'ACTIVE' });
    geminiResponder = async () => geminiOk(baseReport(), 'gemini-2.5-pro');
    const handler = await loadAnalyze();
    const res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '외부 URL 주입 시도', videoFiles: [{ role: 'A', angle: '전방', fileUri: 'https://evil.example.com/v1beta/files/x', mimeType: 'video/mp4' }] }, headers: { 'x-owner-key': 'owner-secret-test' } }), res);
    const out = res.json();
    ok('7 외부 URL 무효 처리', out && out.meta.filesApi.invalid === 1 && out.meta.filesApiUsed === false, JSON.stringify(out && out.meta.filesApi));
    ok('7 외부 호스트 호출 없음', !calls.some(c => c.url.indexOf('evil.example.com') >= 0));
  }

  // ================= 8) abstain 경로 회귀 =================
  {
    calls.length = 0;
    geminiResponder = async () => geminiOk(baseReport({
      summary: '식별 불가 (판독 보류) — 야간 저조도', faultA: null, faultB: null, ratioA: null, ratioB: null,
      abstain: true, faultRatioWithheld: true, abstainReason: '야간 저조도로 핵심 객체 식별 불가',
      sceneFacts: null
    }), 'gemini-test-primary');
    const handler = await loadAnalyze();
    const res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '야간 저조도 영상' } }), res);
    const out = res.json();
    ok('8 abstain 유지', out && out.report.abstain === true && out.report.faultA === null && out.report.faultB === null);
    ok('8 sceneFacts null', out && out.report.sceneFacts === null);
  }

  // ================= 9) upload-video 세션 발급 =================
  {
    calls.length = 0;
    uploadSessionResponder = async () => jsonResponse(200, {}, {
      'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=upl-1'
    });
    const upload = await loadUpload();
    let res = makeRes();
    await upload(makeReq({ url: '/api/upload-video', body: { role: 'A', angle: '전방', mimeType: 'video/mp4', sizeBytes: 8 * 1024 * 1024 }, headers: { 'x-owner-key': 'owner-secret-test' } }), res);
    let out = res.json();
    const sessCall = calls.find(c => c.url.indexOf('/upload/v1beta/files') >= 0);
    ok('9 세션 발급 ok', out && out.ok === true && out.uploadUrl.indexOf('upload_id=upl-1') >= 0, JSON.stringify(out));
    ok('9 유료 키로 세션 생성', sessCall && sessCall.opts.headers['x-goog-api-key'] === 'paid-key-test');
    ok('9 resumable 헤더', sessCall && sessCall.opts.headers['X-Goog-Upload-Protocol'] === 'resumable' && sessCall.opts.headers['X-Goog-Upload-Command'] === 'start');
    ok('9 content-length 전달', sessCall && sessCall.opts.headers['X-Goog-Upload-Header-Content-Length'] === String(8 * 1024 * 1024));

    // 비소유자 → 403 FILES_API_OWNER_ONLY (세션 생성 호출 없음)
    calls.length = 0;
    res = makeRes();
    await upload(makeReq({ url: '/api/upload-video', body: { role: 'A', mimeType: 'video/mp4', sizeBytes: 1024 } }), res);
    out = res.json();
    ok('9 비소유자 403', res.statusCode === 403 && out.code === 'FILES_API_OWNER_ONLY', JSON.stringify(out));
    ok('9 비소유자 세션 호출 없음', !calls.some(c => c.url.indexOf('/upload/') >= 0));

    // 20MB 초과 → 413
    res = makeRes();
    await upload(makeReq({ url: '/api/upload-video', body: { role: 'A', mimeType: 'video/mp4', sizeBytes: 21 * 1024 * 1024 }, headers: { 'x-owner-key': 'owner-secret-test' } }), res);
    out = res.json();
    ok('9 20MB 초과 413', res.statusCode === 413 && out.code === 'VIDEO_TOO_LARGE');

    // 유료 키 없음 → 503 FILES_API_KEY_MISSING
    process.env.GEMINI_PAID_API_KEY = '';
    const upload2 = await loadUpload();
    res = makeRes();
    await upload2(makeReq({ url: '/api/upload-video', body: { role: 'A', mimeType: 'video/mp4', sizeBytes: 1024 }, headers: { 'x-owner-key': 'owner-secret-test' } }), res);
    out = res.json();
    ok('9 유료 키 없음 503', res.statusCode === 503 && out.code === 'FILES_API_KEY_MISSING', JSON.stringify(out));
  }

  // ================= 10) 실선 진로변경 위반(a_solid_line·b_solid_line) · 안전지대·노상장애물 진입 위반(a_safety_zone·b_safety_zone) 감지·규칙 32 =================
  {
    calls.length = 0;
    process.env.GEMINI_PAID_API_KEY = '';
    geminiResponder = async () => geminiOk(baseReport({
      legalBasis: ['도로교통법 제13조 제5항(안전지대 등 진입금지장소 진입 금지)', '손해보험협회 도표 차43-7(가)', '도표 차99-9'],
      detectedModifiers: {
        checkedIds: ['b_solid_line', 'a_solid_line', 'a_safety_zone', 'b_safety_zone', 'not_a_real_id', 'b_no_blinker'],
        reviewLabels: []
      }
    }), 'gemini-test-primary');
    const handler = await loadAnalyze();
    const res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1), frame(2)], narrative: 'B차량이 백색 실선을 넘어 진로변경한 사고' } }), res);
    const out = res.json();
    const dm = out && out.report && out.report.detectedModifiers;
    const ids = (dm && dm.checkedIds) || [];
    const modelCall = calls.find(c => c.url.indexOf('/v1beta/models/') >= 0);
    const payload = modelCall ? JSON.parse(modelCall.opts.body) : null;
    const promptText = payload ? payload.contents[0].parts[0].text : '';
    const schemaProps = payload ? (((payload.generationConfig || {}).responseSchema || {}).properties || {}) : {};
    const dmSchema = schemaProps.detectedModifiers ? (schemaProps.detectedModifiers.properties || {}) : {};
    const enumIds = ((dmSchema.checkedIds || {}).items || {}).enum || [];
    ok('10 a_solid_line·b_solid_line 자동 체크 통과', ids.includes('a_solid_line') && ids.includes('b_solid_line'), JSON.stringify(ids));
    ok('10 화이트리스트 밖 id 제거', !ids.includes('not_a_real_id'), JSON.stringify(ids));
    ok('10 b_no_blinker는 자동 체크 제외(확인 안내로 전환)', !ids.includes('b_no_blinker'), JSON.stringify(ids));
    ok('10 스키마 enum 28개에 a_solid_line·b_solid_line 포함', enumIds.length === 28 && enumIds.includes('a_solid_line') && enumIds.includes('b_solid_line') && enumIds.includes('a_blindspot_cutin'), String(enumIds.length));
    ok('10 a_safety_zone·b_safety_zone 자동 체크 통과', ids.includes('a_safety_zone') && ids.includes('b_safety_zone'), JSON.stringify(ids));
    ok('10 스키마 enum 28개에 a_safety_zone·b_safety_zone 포함', enumIds.length === 28 && enumIds.includes('a_safety_zone') && enumIds.includes('b_safety_zone'), String(enumIds.length));
    ok('10 프롬프트 규칙 32(다) 백색 실선 지침 포함', promptText.indexOf('(다) 백색 실선(진로변경 금지구간) 위반 여부(도로교통법 제14조 제5항)') >= 0);
    ok('10 프롬프트 규칙 32(다) 실선·점선 구분 미확인 · 단정 금지 포함', promptText.indexOf('실선·점선 구분 미확인') >= 0 && promptText.indexOf('실선 위반으로 단정하지 마세요') >= 0);
    ok('10 프롬프트 규칙 32(다) 12대 중과실(제3조 제2항 제4호) 검토 메모 포함', promptText.indexOf('교통사고처리 특례법 제3조 제2항 제4호(12대 중과실)') >= 0);
    ok('10 프롬프트 규칙 32(라) 안전지대·노상장애물 표시 진입 위반(도로교통법 제13조 제5항) 포함', promptText.indexOf('(라) 안전지대·노상장애물 표시 진입 위반 여부(도로교통법 제13조 제5항)') >= 0 && promptText.indexOf('다음 네 가지를 반드시 점검') >= 0);
    ok('10 프롬프트 규칙 32(라) 미확인 시 단정 금지 문구 포함', promptText.indexOf('안전지대·노상장애물 진입 여부 미확인') >= 0 && promptText.indexOf('진입 위반으로 단정하지 마세요') >= 0);
    ok('10 프롬프트 규칙 32(라) 제13조 제3항(중앙선 침범·12대 중과실) 병기 검토 포함', promptText.indexOf('제13조 제3항(중앙선 침범·12대 중과실)도 함께 검토') >= 0);
    ok('10 프롬프트 규칙 33 화이트리스트 a_safety_zone·b_safety_zone 추가', promptText.indexOf('a_safety_zone(A 안전지대·노상장애물 진입 위반 — A +10%)') >= 0 && promptText.indexOf('b_safety_zone(B 안전지대·노상장애물 진입 위반 — B +10%)') >= 0);
    ok('10 프롬프트 법령 목록 제13조⑤(안전지대 등 진입금지장소 진입 금지)', promptText.indexOf('제13조⑤(안전지대 등 진입금지장소 진입 금지') >= 0);
    ok('10 프롬프트 표준 비율표 51유형 · safety_zone_inside/after key', (promptText.match(/^- [a-z_0-9]+: /gm) || []).length >= 51 && promptText.indexOf('safety_zone_inside:') >= 0 && promptText.indexOf('safety_zone_after:') >= 0, String((promptText.match(/^- [a-z_0-9]+: /gm) || []).length));
    ok('10 도표 차43-7 검증 화이트리스트 보존 · 미검증 도표는 치환', !!out && Array.isArray(out.report.legalBasis) && out.report.legalBasis.join('|').indexOf('차43-7') >= 0 && out.report.legalBasis.join('|').indexOf('차99-9') < 0 && out.report.legalBasis.join('|').indexOf('적용 도표 확인 필요') >= 0, out && JSON.stringify(out.report.legalBasis));
  }

  // ================= 11) 제한적 1차 판독(partialReading) 우선 · abstain 최후 수단 =================
  {
    calls.length = 0;
    process.env.GEMINI_PAID_API_KEY = '';
    const analyzeSrc = require('fs').readFileSync(path.join(ROOT, 'api/analyze.js'), 'utf8');
    const partialScenarios = [
      { scenario: 'A차량 주행 중 인접 차로 차량의 측면 접촉', basis: '충격음 6.8~8.1초(15.2배) · 0.0~5.0초 주행 → 5.0~11.6초 저속 이동', faultFactors: '상대 차량이 진로변경한 경우 상대 과실 가중 — 후방 영상 확인 필요' },
      { scenario: '야간 노면 단차·장애물 충격', basis: '충격음 3구간 · 접촉 차량 프레임 미확인', faultFactors: '회피 가능성에 따라 과실 조정 — 원본 필요' }
    ];
    const partialBase = {
      summary: '제한적 1차 판독 — 야간 액정 재촬영본, 주행 중 충격음 3구간 확인',
      faultA: 40, faultB: 60, ratioA: 40, ratioB: 60,
      abstain: false, partialReading: true, faultRatioWithheld: false,
      readingLimitations: ['블랙박스 액정 재촬영본', '야간 저조도·빛 번짐'],
      conditionalScenarios: partialScenarios,
      confidence: '보통',
      accidentType: '진로변경 추정(미확정)',
      timeline: [{ time: '00:05.0', label: '저속 이동', detail: '주행 상태 실측 0.0~5.0초 주행 → 5.0~11.6초 저속 이동' }, { time: '00:06.8', label: '충격음', detail: '충격음 실측 6.8~8.1초(15.2배)' }],
      keyEvidence: ['야간 다차로 도로, 가로등 점등', '충격음 6.8~8.1초(15.2배) · 9.2~9.4초(13.3배) · 9.7~10.8초(6.1배)'],
      unverifiedPoints: ['미확인 — 원본 확인 필요: 상대 차량 종류·번호판', '미확인 — 원본 확인 필요: 신호 색', '미확인 — 원본 확인 필요: 정확한 속도'],
      sceneFacts: Object.assign({}, baseReport().sceneFacts, { suggestedTypeKey: 'unknown', bManeuver: '확인 불가', uncertaintyFlags: ['야간 저조도', '액정 재촬영본', 'B차량 미확인'] })
    };

    // (a) 부분 가독 + 조건부 잠정 비율 숫자 있음
    geminiResponder = async () => geminiOk(baseReport(partialBase), 'gemini-test-primary');
    let handler = await loadAnalyze();
    let res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1), frame(2)], narrative: '야간 액정 재촬영본' } }), res);
    let out = res.json();
    let r = out && out.report;
    let modelCall = calls.find(c => c.url.indexOf('/v1beta/models/') >= 0);
    let payload = modelCall ? JSON.parse(modelCall.opts.body) : null;
    let promptText = payload ? payload.contents[0].parts[0].text : '';
    const schemaProps = payload ? (((payload.generationConfig || {}).responseSchema || {}).properties || {}) : {};
    ok('11a partialReading 유지 · abstain=false', r && r.partialReading === true && r.abstain === false, JSON.stringify({ p: r && r.partialReading, a: r && r.abstain }));
    ok('11a 조건부 잠정 비율 유지(40:60)', r && r.faultA === 40 && r.faultB === 60 && r.faultRatioWithheld === false && r.ratioA === 40 && r.ratioB === 60);
    ok('11a confidence는 낮음으로 고정', r && r.confidence === '낮음', r && r.confidence);
    ok('11a readingLimitations 2개 보존', r && Array.isArray(r.readingLimitations) && r.readingLimitations.length === 2);
    ok('11a conditionalScenarios 2개 보존', r && Array.isArray(r.conditionalScenarios) && r.conditionalScenarios.length === 2 && r.conditionalScenarios[0].scenario.indexOf('측면 접촉') >= 0);
    ok('11a timeline·keyEvidence 보존(내용을 버리지 않음)', r && r.timeline.length === 2 && r.keyEvidence.length === 2);
    const csProps = schemaProps.conditionalScenarios && schemaProps.conditionalScenarios.items && schemaProps.conditionalScenarios.items.properties ? Object.keys(schemaProps.conditionalScenarios.items.properties) : [];
    const schemaReq = payload ? (((payload.generationConfig || {}).responseSchema || {}).required || []) : [];
    ok('11a 스키마에 partialReading·readingLimitations·conditionalScenarios', !!schemaProps.partialReading && !!schemaProps.readingLimitations && !!schemaProps.conditionalScenarios && csProps.join(',') === 'scenario,basis,faultFactors' && ['partialReading', 'readingLimitations', 'conditionalScenarios'].every(k => schemaReq.includes(k)), csProps.join(','));
    ok('11a 프롬프트 규칙 30 — 판독 우선 원칙 · partialReading 우선', promptText.indexOf('30. 판독 우선 원칙 — 제한적 1차 판독(partialReading) 우선, 판독 불가(abstain)는 최후 수단') >= 0 && promptText.indexOf('partialReading=true로 "제한적 1차 판독"을 작성하세요') >= 0);
    ok('11a 프롬프트 규칙 30 — abstain은 단서가 전혀 없을 때만', promptText.indexOf('abstain=true는 영상·사진·진술 어디에도 판독 단서가 전혀 없을 때만 쓴다') >= 0);
    ok('11a 프롬프트 — 조건부 시나리오 · 미확인 분리 지시', promptText.indexOf('conditionalScenarios에 관찰 가능한 이동 방향·충격 시각·감속·정차 전환에 근거한 조건부 사고 시나리오 2~3개') >= 0 && promptText.indexOf('미확인 — 원본 확인 필요') >= 0);
    ok('11a 예전 즉시 포기 규칙 문구 제거', promptText.indexOf('식별 불가 · 판독 보류(abstain) 최우선 판정') < 0);
    ok('11a 클립 보조 정지 장면 상한 6', analyzeSrc.indexOf('const MAX_CLIP_FRAMES_WITH_CLIP = 6;') >= 0);

    // (b) 부분 가독 + 비율 숫자 보류(null) — abstain이 아니라 partial로 남아야 한다
    geminiResponder = async () => geminiOk(baseReport(Object.assign({}, partialBase, {
      faultA: null, faultB: null, ratioA: null, ratioB: null, faultRatioWithheld: true,
      summary: '제한적 1차 판독 — 야간 액정 재촬영본, 상대 차량 미확인으로 조건부 쟁점만 정리',
      requiredMaterials: []
    })), 'gemini-test-primary');
    handler = await loadAnalyze();
    res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1), frame(2)], narrative: '야간 액정 재촬영본' } }), res);
    out = res.json();
    r = out && out.report;
    ok('11b 비율 보류 partial — abstain=false · partialReading=true', r && r.abstain === false && r.partialReading === true);
    ok('11b 비율 보류 partial — faultA/B·ratioA/B null · faultRatioWithheld=true', r && r.faultA === null && r.faultB === null && r.ratioA === null && r.ratioB === null && r.faultRatioWithheld === true);
    ok('11b 비율 보류 partial — conditionalScenarios·timeline·unverifiedPoints 보존', r && r.conditionalScenarios.length === 2 && r.timeline.length === 2 && r.unverifiedPoints.length >= 3);
    ok('11b 비율 보류 partial — requiredMaterials 기본값 3개', r && Array.isArray(r.requiredMaterials) && r.requiredMaterials.length === 3 && r.requiredMaterials[0].indexOf('원본') >= 0);
    ok('11b 비율 보류 partial — extremeRatioCaution=false', r && r.extremeRatioCaution === false);

    // (c) abstain·partialReading 모두 true + 판독 내용 있음 → 제한적 1차 판독 우선
    geminiResponder = async () => geminiOk(baseReport(Object.assign({}, partialBase, { abstain: true })), 'gemini-test-primary');
    handler = await loadAnalyze();
    res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '야간 저조도' } }), res);
    out = res.json();
    r = out && out.report;
    ok('11c abstain+partial 동시 true → 판독 내용 있으면 partial 우선', r && r.partialReading === true && r.abstain === false, JSON.stringify({ p: r && r.partialReading, a: r && r.abstain }));

    // (d) partialReading 플래그 없이 fault null + 내용 있음 → abstain으로 내용을 버리지 않고 partial로 정규화
    const noFlag = Object.assign({}, partialBase, { partialReading: false, faultA: null, faultB: null, ratioA: null, ratioB: null, faultRatioWithheld: true });
    delete noFlag.partialReading;
    geminiResponder = async () => geminiOk(baseReport(noFlag), 'gemini-test-primary');
    handler = await loadAnalyze();
    res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '야간 저조도' } }), res);
    out = res.json();
    r = out && out.report;
    ok('11d 플래그 없이 fault null + 내용 → partial(내용 보존)', r && r.abstain === false && r.partialReading === true && r.timeline.length === 2, JSON.stringify({ a: r && r.abstain, p: r && r.partialReading }));

    // (e) 내용 전무 + abstain=true → 판독 불가(abstain) 유지 · partialReading=false
    geminiResponder = async () => geminiOk(baseReport({
      summary: '식별 불가 (판독 보류) — 화면이 완전히 백화되어 도로 확인 불가', faultA: null, faultB: null, ratioA: null, ratioB: null,
      abstain: true, partialReading: false, faultRatioWithheld: true, abstainReason: '노출 과다로 화면 백화 — 도로·차량 확인 불가',
      confidence: '낮음', accidentType: '', timeline: [], keyEvidence: [], legalBasis: [], unverifiedPoints: [],
      conditionalScenarios: [], readingLimitations: ['노출 과다·백화'], sceneFacts: null
    }), 'gemini-test-primary');
    handler = await loadAnalyze();
    res = makeRes();
    await handler(makeReq({ body: { aFrames: [frame(1)], narrative: '백화 영상' } }), res);
    out = res.json();
    r = out && out.report;
    ok('11e 판독 불가(abstain) 유지 · partialReading=false', r && r.abstain === true && r.partialReading === false && r.faultA === null && r.conditionalScenarios.length === 0);
    ok('11e abstain 사유·가독 제한 보존', r && r.abstainReason.indexOf('백화') >= 0 && r.readingLimitations.length === 1);
  }

  const failed = results.filter(r => !r.pass);
  console.log('');
  results.forEach(r => console.log((r.pass ? 'PASS  ' : 'FAIL  ') + r.name + (r.pass ? '' : '  [' + r.detail + ']')));
  console.log('');
  console.log(results.length - failed.length + '/' + results.length + ' passed');
  if (failed.length) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
