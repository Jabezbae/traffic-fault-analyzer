'use strict';

/**
 * 프론트(index.html) 회귀 검사 — 실 브라우저 없이 정적 검사만 한다(실 Gemini 호출 0회).
 *  · 인라인 <script> 문법(node --check) 검증
 *  · 화면 순서(1 영상 → 2 유형 → 3 AI → 결과 보라 게이지 → 4 의뢰인 → 5 요약) 불변 확인
 *  · ACCIDENT_TYPES 49종 baseA/baseB ↔ lib/faultTable.js 1:1 정합
 *  · MODIFIERS 24개 id ↔ api/analyze.js MODIFIER_IDS, 11종 자동체크 금지 목록 정합
 *  · 중복 id 없음, 2단계/Files API/모델 메타 칩 문자열 존재
 *
 * 실행: node tests/frontend-checks.test.js
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const analyze = fs.readFileSync(path.join(ROOT, 'api/analyze.js'), 'utf8');
const table = require(path.join(ROOT, 'lib/faultTable.js'));

const results = [];
function ok(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || '' });
  if (!cond) console.error('FAIL: ' + name + (detail ? ' — ' + detail : ''));
}

// ---- 1) 인라인 스크립트 문법 ----
{
  const re = /<script([^>]*)>([\s\S]*?)<\/script>/g;
  let m, i = 0, bad = 0;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tfa-js-'));
  while ((m = re.exec(html))) {
    const attrs = m[1] || '';
    if (/\bsrc=/.test(attrs)) continue;
    const code = m[2] || '';
    if (!code.trim()) continue;
    i++;
    const f = path.join(tmp, 'script-' + i + '.js');
    fs.writeFileSync(f, code, 'utf8');
    try {
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    } catch (e) {
      bad++;
      ok('script#' + i + ' 문법', false, String((e.stderr || e.message || '')).slice(0, 400));
    }
  }
  ok('인라인 스크립트 ' + i + '개 문법 통과', i > 0 && bad === 0, bad + '개 실패');
}

// ---- 2) 화면 순서(STEP 01~05) ----
{
  const anchors = [
    '1. 블랙박스 영상',
    '2. 사고 유형',
    '3. AI 자동 판독',
    'id="aiReportHost"',
    'id="ratioPanel"',
    '4. 의뢰인 정보',
    '5. 진단 결과 요약'
  ];
  const idx = anchors.map(a => html.indexOf(a));
  ok('화면 순서 앵커 모두 존재', idx.every(x => x > 0), JSON.stringify(anchors.map((a, i) => a + '=' + idx[i])));
  let ordered = true;
  for (let i = 1; i < idx.length; i++) if (!(idx[i] > idx[i - 1])) ordered = false;
  ok('화면 순서 1→2→3→결과(분석서·보라 게이지)→4→5 유지', ordered, JSON.stringify(idx));
  ok('STEP 01~05 라벨 유지', ['STEP 01', 'STEP 02', 'STEP 03', 'STEP 04'].every(s => html.indexOf(s) > 0) && html.indexOf('5. 진단 결과 요약') > 0);
}

// ---- 3) ACCIDENT_TYPES ↔ lib/faultTable.js 정합 ----
{
  const re = /\{ group: '([^']+)', id: '([a-z_0-9]+)', name: '([^']+)', baseA: (\d+), baseB: (\d+),/g;
  let m; const rows = [];
  while ((m = re.exec(html))) rows.push({ id: m[2], a: Number(m[4]), b: Number(m[5]) });
  ok('ACCIDENT_TYPES 49종', rows.length === 49, String(rows.length));
  ok('faultTable 49종', table.FAULT_TABLE.length === 49, String(table.FAULT_TABLE.length));
  const diffs = [];
  rows.forEach(r => {
    const e = table.faultTableEntry(r.id);
    if (!e) diffs.push(r.id + ':표에 없음');
    else if (e.baseA !== r.a || e.baseB !== r.b) diffs.push(r.id + ':' + r.a + '/' + r.b + ' vs ' + e.baseA + '/' + e.baseB);
  });
  ok('사고유형 baseA/baseB 1:1 정합', diffs.length === 0, diffs.join(', '));
  ok('표의 모든 항목이 index.html 에 존재', table.FAULT_TABLE.every(e => rows.some(r => r.id === e.key)));
  ok('표 항목 합 100', table.FAULT_TABLE.every(e => e.baseA + e.baseB === 100));
}

// ---- 4) 수정요소 화이트리스트 정합 ----
{
  const modsBlock = html.slice(html.indexOf('const MODIFIERS = ['), html.indexOf('const MODIFIERS = [') + 4000);
  const ids = Array.from(modsBlock.matchAll(/\{ id: '([a-z_]+)'/g)).map(x => x[1]);
  ok('index.html MODIFIERS 24개', ids.length === 24, String(ids.length));
  const serverMatch = /const MODIFIER_IDS = \[([\s\S]*?)\];/.exec(analyze);
  const serverIds = Array.from((serverMatch ? serverMatch[1] : '').matchAll(/'([a-z_]+)'/g)).map(x => x[1]);
  ok('서버 MODIFIER_IDS 24개', serverIds.length === 24, String(serverIds.length));
  const missing = ids.filter(id => !serverIds.includes(id));
  ok('수정요소 id 서버·프론트 일치', missing.length === 0, missing.join(','));

  const unconfBlock = /const AI_MOD_UNCONFIRMABLE = \[([\s\S]*?)\];/.exec(html);
  const unconfClient = Array.from((unconfBlock ? unconfBlock[1] : '').matchAll(/'([a-z_]+)'/g)).map(x => x[1]);
  const unconfServerBlock = /const MODIFIER_UNCONFIRMABLE_IDS = \[([\s\S]*?)\];/.exec(analyze);
  const unconfServer = Array.from((unconfServerBlock ? unconfServerBlock[1] : '').matchAll(/'([a-z_]+)'/g)).map(x => x[1]);
  ok('11종 자동체크 금지 목록 일치', unconfClient.length === 11 && unconfServer.length === 11 && unconfClient.every(x => unconfServer.includes(x)), unconfClient.length + '/' + unconfServer.length);
}

// ---- 5) 2단계 판독 · Files API · 모델 메타 UI ----
{
  ok('결과 메타 칩: 2단계 구조화 판독', html.indexOf("'<span class=\"ai-pill info\">🧩 2단계 구조화 판독</span>'") >= 0);
  ok('결과 메타 칩: 원본급 Files API', html.indexOf('🎞 원본급 Files API') >= 0);
  ok('결과 메타 칩: 5.5초 클립', html.indexOf('🎬 5.5초 클립') >= 0);
  ok('결과 메타 칩: 모델명', html.indexOf("'<span class=\"ai-pill\">🤖 ' + escHtml(m.model)") >= 0);
  ok('대표님 전용 배지(유료/상위 모델 라우팅 대기)', html.indexOf('유료/상위 모델 라우팅 대기') >= 0);
  ok('대표님 전용 배지(gemini-2.5-pro 활성 텍스트)', html.indexOf("' 활성</span>'") >= 0 && html.indexOf("m.ownerModel || 'gemini-2.5-pro'") >= 0);
  ok('메타 칩 헬퍼 추출', html.indexOf('function aiMetaChipsHtml(meta)') >= 0 && (html.match(/aiMetaChipsHtml\(meta\)/g) || []).length >= 2);
  ok('ownerOnly 배지 기본 숨김(hidden)', /id="aiOwnerRoute" hidden/.test(html) && /id="aiOwnerFileNote" hidden/.test(html));
  ok('일반 방문자에게 노출되지 않게 ownerBypass 조건', html.indexOf('(AI_STATE.ownerBypass ? (m.paidRoute === true') >= 0);
  ok('sceneFacts 표시 섹션', html.indexOf('function aiSceneFactsHtml(') >= 0 && html.indexOf('1단계 영상 사실 카드') >= 0);
  ok('표 교정 표시', html.indexOf('표 기준 교정 적용') >= 0);
  ok('원본급 업로드 함수', html.indexOf('async function aiUploadOriginalVideo(') >= 0 && html.indexOf("const AI_UPLOAD_API_URL = '/api/upload-video'") >= 0);
  ok('Files API 업로드는 대표님 모드에서만', /if \(!AI_STATE\.ownerBypass \|\| AI_IS_STATIC_HOST\) return \[\]/.test(html));
  ok('원본 실패 시 클립 폴백 경로 존재', html.indexOf("const clips = await aiBuildVideoClips((liveChannels || []).filter(c => !hasFile(c)))") >= 0);
}

// ---- 6) 회귀 핵심 함수/동작 유지 ----
{
  ['function ratioOnAiResult(', 'function aiSyncModifiers(', 'function aiIsAbstainReport(', 'function aiAbstainBoxHtml(', 'function renderAiReport(',
   'function buildAiReportText(', 'function aiFirstImpactAnchor(', 'function aiMotionSummaryFromSamples(', 'function aiAudioEventsFromBuffer(',
   'function aiBuildVideoClips(', 'function sanitizeUnverifiedChartNumbers('].forEach(fn => {
    const target = fn.indexOf('sanitize') >= 0 ? analyze : html;
    ok('핵심 함수 유지: ' + fn, target.indexOf(fn) >= 0);
  });
  ok('서버 abstain 정규화 유지', analyze.indexOf("abstainReason = abstain ?") >= 0);
  ok('서버 극단 경고 유지', analyze.indexOf('extremeRatioCaution = abstain !== true && (a === 0 || b === 0)') >= 0);
  ok('서버 도표 환각 차단 유지', analyze.indexOf('UNVERIFIED_CHART_REPL') >= 0);
  ok('서버 단일 채널 안내 유지', analyze.indexOf('SINGLE_CHANNEL_NOTE') >= 0);
  ok('서버 ownerBypass 우회 유지', analyze.indexOf('hasValidOwnerCookie(req)') >= 0 && analyze.indexOf("OWNER_COOKIE_NAME = 'tfa_owner'") >= 0);
  ok('일반 방문자 5회/일 유지', analyze.indexOf('const DAILY_LIMIT = 5;') >= 0);
  ok('pipelineVersion v2-2stage', analyze.indexOf("const PIPELINE_VERSION = 'v2-2stage';") >= 0);
  ok('OWNER_GEMINI_MODEL 기본 gemini-2.5-pro', analyze.indexOf("process.env.OWNER_GEMINI_MODEL || 'gemini-2.5-pro'") >= 0);
  ok('GEMINI_PAID_API_KEY 분리', analyze.indexOf('process.env.GEMINI_PAID_API_KEY') >= 0 && analyze.indexOf('paidRoute') >= 0);
  ok('PUBLIC_GEMINI_MODEL 분리', analyze.indexOf('process.env.PUBLIC_GEMINI_MODEL') >= 0);
}

// ---- 7) 중복 id 없음 ----
{
  // <script> 안의 문자열(innerHTML 템플릿)은 정적 마크업이 아니므로 제외하고 비교한다
  const markup = html.replace(/<script[\s\S]*?<\/script>/g, '');
  const ids = Array.from(markup.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)).map(m => m[1]);
  const seen = new Map();
  ids.forEach(id => seen.set(id, (seen.get(id) || 0) + 1));
  // 동적으로 innerHTML 로 다시 그리는 요소(aiQuotaLeft 등)는 HTML 정적 마크업에 1회만 있어야 한다
  const dup = Array.from(seen.entries()).filter(([k, v]) => v > 1).map(([k, v]) => k + '×' + v);
  ok('정적 마크업 중복 id 없음', dup.length === 0, dup.join(', '));
}

const failed = results.filter(r => !r.pass);
console.log('');
results.forEach(r => console.log((r.pass ? 'PASS  ' : 'FAIL  ') + r.name + (r.pass ? '' : '  [' + r.detail + ']')));
console.log('');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
if (failed.length) process.exit(1);
