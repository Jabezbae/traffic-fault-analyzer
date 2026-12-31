'use strict';

/**
 * 프론트(index.html) 회귀 검사 — 실 브라우저 없이 정적 검사만 한다(실 Gemini 호출 0회).
 *  · 인라인 <script> 문법(node --check) 검증
 *  · 화면 순서(1 영상 → 2 유형 → 3 AI → 결과 보라 게이지 → 4 의뢰인 → 5 요약) 불변 확인
 *  · ACCIDENT_TYPES 51종 baseA/baseB ↔ lib/faultTable.js 1:1 정합
 *  · MODIFIERS 28개 id ↔ api/analyze.js MODIFIER_IDS, 11종 자동체크 금지 목록 정합
 *  · 실선 진로변경 위반(a_solid_line·b_solid_line) A·B 대칭 · 규칙 32(다) 실선 확인 지침
 *  · 안전지대·노상장애물 진입 위반(a_safety_zone·b_safety_zone) A·B 대칭 · 도표 차43-7 2종(safety_zone_inside·safety_zone_after) · 규칙 32(라)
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
  ok('ACCIDENT_TYPES 51종', rows.length === 51, String(rows.length));
  ok('faultTable 51종', table.FAULT_TABLE.length === 51, String(table.FAULT_TABLE.length));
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
  ok('index.html MODIFIERS 28개', ids.length === 28, String(ids.length));
  const serverMatch = /const MODIFIER_IDS = \[([\s\S]*?)\];/.exec(analyze);
  const serverIds = Array.from((serverMatch ? serverMatch[1] : '').matchAll(/'([a-z_]+)'/g)).map(x => x[1]);
  ok('서버 MODIFIER_IDS 28개', serverIds.length === 28, String(serverIds.length));
  const missing = ids.filter(id => !serverIds.includes(id));
  ok('수정요소 id 서버·프론트 일치', missing.length === 0, missing.join(','));

  // 실선 진로변경 위반(a_solid_line·b_solid_line) — 기존 사각지대 끼어들기와 동일 구조·대칭(+10% / -10%)
  const solidA = /^\s*\{ id: 'a_solid_line', group: 'A', text: '([^']+)', deltaA: (-?\d+) \}/m.exec(modsBlock);
  const solidB = /^\s*\{ id: 'b_solid_line', group: 'B', text: '([^']+)', deltaA: (-?\d+) \}/m.exec(modsBlock);
  ok('a_solid_line: A 그룹 · A 실선 진로변경 위반 · +10% · deltaA +10', !!solidA && solidA[2] === '10' && solidA[1] === 'A 실선 진로변경 위반 (A +10%)', solidA && solidA[0]);
  ok('b_solid_line: B 그룹 · B 실선 진로변경 위반 · +10% · deltaA -10', !!solidB && solidB[2] === '-10' && solidB[1] === 'B 실선 진로변경 위반 (B +10%)', solidB && solidB[0]);
  ok('실선 진로변경 위반 id 프론트·서버 모두 존재', ['a_solid_line', 'b_solid_line'].every(id => ids.includes(id) && serverIds.includes(id)));
  const aIds = ids.filter(id => id.indexOf('a_') === 0);
  const bIds = ids.filter(id => id.indexOf('b_') === 0);
  const asym = aIds.filter(id => !bIds.includes('b_' + id.slice(2))).concat(bIds.filter(id => !aIds.includes('a_' + id.slice(2))));
  ok('A차량 12 · B차량 12 대칭(대소문자 짝 일치)', aIds.length === 12 && bIds.length === 12 && asym.length === 0, aIds.length + '/' + bIds.length + ' asym=' + asym.join(','));
  ok('index.html 칩 법적 근거 안내: 도로교통법 제14조 제5항', html.indexOf('도로교통법 제14조 제5항') >= 0 && html.indexOf('A 실선 진로변경 위반 (A +10%)') >= 0 && html.indexOf('B 실선 진로변경 위반 (B +10%)') >= 0);

  // 안전지대·노상장애물 진입 위반(a_safety_zone·b_safety_zone) — 실선 진로변경 위반과 동일 구조·대칭(+10% / -10%)
  const szmA = /^\s*\{ id: 'a_safety_zone', group: 'A', text: '([^']+)', deltaA: (-?\d+) \}/m.exec(modsBlock);
  const szmB = /^\s*\{ id: 'b_safety_zone', group: 'B', text: '([^']+)', deltaA: (-?\d+) \}/m.exec(modsBlock);
  ok('a_safety_zone: A 그룹 · A 안전지대·노상장애물 진입 위반 · +10% · deltaA +10', !!szmA && szmA[2] === '10' && szmA[1] === 'A 안전지대·노상장애물 진입 위반 (A +10%)', szmA && szmA[0]);
  ok('b_safety_zone: B 그룹 · B 안전지대·노상장애물 진입 위반 · +10% · deltaA -10', !!szmB && szmB[2] === '-10' && szmB[1] === 'B 안전지대·노상장애물 진입 위반 (B +10%)', szmB && szmB[0]);
  ok('안전지대·노상장애물 진입 위반 id 프론트·서버 모두 존재', ['a_safety_zone', 'b_safety_zone'].every(id => ids.includes(id) && serverIds.includes(id)));
  ok('mod-sym-note에 안전지대·노상장애물 진입 위반 포함', /class="mod-sym-note">[^<]*안전지대·노상장애물 진입 위반/.test(html));
  ok('mod-law-note: 도로교통법 제13조 제5항(안전지대 등 진입금지장소 진입 금지) · 제13조 제3항(중앙선 침범·12대 중과실) 검토', html.indexOf('안전지대·노상장애물 진입 위반 법적 근거: 도로교통법 제13조 제5항(안전지대 등 진입금지장소 진입 금지)') >= 0 && html.indexOf('제13조 제3항(중앙선 침범·12대 중과실) 검토') >= 0);
  // 사고유형 2종(손해보험협회 공식 도표 차43-7) — index.html · faultTable 1:1
  const szIn = /\{ group: '진로변경 · 주행', id: 'safety_zone_inside', name: '([^']+)', baseA: (\d+), baseB: (\d+), labelA: '([^']+)', labelB: '([^']+)', note: '([^']+)' \}/.exec(html);
  const szAfter = /\{ group: '진로변경 · 주행', id: 'safety_zone_after', name: '([^']+)', baseA: (\d+), baseB: (\d+), labelA: '([^']+)', labelB: '([^']+)', note: '([^']+)' \}/.exec(html);
  ok('safety_zone_inside: 100:0 · 벗어나기 직전·직후 · 라벨 · 도표 차43-7(가) note', !!szIn && szIn[1] === '안전지대 통과 후행 직진 vs 선행 진로변경 (벗어나기 직전·직후)' && szIn[2] === '100' && szIn[3] === '0' && szIn[4] === 'A차 (안전지대 진입·후행 직진)' && szIn[5] === 'B차 (정상 선행 진로변경)' && szIn[6].indexOf('도표 차43-7(가) · 도로교통법 제13조⑤·제19조③·제38조① · 대법원 95다44153') >= 0, szIn && szIn[0]);
  ok('safety_zone_after: 70:30 · 완전히 벗어난 직후 · 라벨 · 도표 차43-7(나) note', !!szAfter && szAfter[1] === '안전지대 통과 후행 직진 vs 선행 진로변경 (완전히 벗어난 직후)' && szAfter[2] === '70' && szAfter[3] === '30' && szAfter[4] === 'A차 (안전지대 통과·후행 직진)' && szAfter[5] === 'B차 (정상 선행 진로변경)' && szAfter[6].indexOf('도표 차43-7(나) · 도로교통법 제13조⑤·제19조③·제38조① · 대법원 95다44153') >= 0, szAfter && szAfter[0]);
  ok('faultTable safety_zone_* 100:0 · 70:30 · law 차43-7(가)/(나) · 제13조⑤', !!table.faultTableEntry('safety_zone_inside') && table.faultTableEntry('safety_zone_inside').baseA === 100 && table.faultTableEntry('safety_zone_inside').baseB === 0 && table.faultTableEntry('safety_zone_inside').law.indexOf('도표 차43-7(가) · 도로교통법 제13조⑤·제19조③·제38조① · 대법원 95다44153') >= 0 && !!table.faultTableEntry('safety_zone_after') && table.faultTableEntry('safety_zone_after').baseA === 70 && table.faultTableEntry('safety_zone_after').baseB === 30 && table.faultTableEntry('safety_zone_after').law.indexOf('도표 차43-7(나) · 도로교통법 제13조⑤·제19조③·제38조① · 대법원 95다44153') >= 0);
  ok('49유형 표기 잔존 없음(51유형 4곳 일관)', html.indexOf('49유형') < 0 && html.split('51유형 과실비율').length - 1 === 4, String(html.split('51유형 과실비율').length - 1));

  const unconfBlock = /const AI_MOD_UNCONFIRMABLE = \[([\s\S]*?)\];/.exec(html);
  const unconfClient = Array.from((unconfBlock ? unconfBlock[1] : '').matchAll(/'([a-z_]+)'/g)).map(x => x[1]);
  const unconfServerBlock = /const MODIFIER_UNCONFIRMABLE_IDS = \[([\s\S]*?)\];/.exec(analyze);
  const unconfServer = Array.from((unconfServerBlock ? unconfServerBlock[1] : '').matchAll(/'([a-z_]+)'/g)).map(x => x[1]);
  ok('11종 자동체크 금지 목록 일치', unconfClient.length === 11 && unconfServer.length === 11 && unconfClient.every(x => unconfServer.includes(x)), unconfClient.length + '/' + unconfServer.length);
  ok('실선 진로변경 위반은 자동체크 금지 목록에 없음(시각 확인 가능)', ['a_solid_line', 'b_solid_line'].every(id => !unconfClient.includes(id) && !unconfServer.includes(id)));
  ok('안전지대·노상장애물 진입 위반은 자동체크 금지 목록에 없음(시각 확인 가능)', ['a_safety_zone', 'b_safety_zone'].every(id => !unconfClient.includes(id) && !unconfServer.includes(id)));

  // 규칙 32(다) — 백색 실선(진로변경 금지구간) 위반 여부 지침
  ok('규칙 32(다) 백색 실선 · 도로교통법 제14조 제5항 점검 항목', analyze.indexOf('(다) 백색 실선(진로변경 금지구간) 위반 여부(도로교통법 제14조 제5항)') >= 0);
  ok('규칙 32(다) 명확한 실선 → 실선 진로변경 위반 확인 · a_solid_line/b_solid_line 자동 체크 검토', analyze.indexOf('실선 진로변경 위반 확인') >= 0 && analyze.indexOf('a_solid_line(A차량)·b_solid_line(B차량) 자동 체크를 검토') >= 0);
  ok('규칙 32(다) 앞지르기 금지 장소(제22조 제3항) → 교특법 제3조 제2항 제4호(12대 중과실) 검토 메모', analyze.indexOf('도로교통법 제22조 제3항') >= 0 && analyze.indexOf('교통사고처리 특례법 제3조 제2항 제4호(12대 중과실) 검토 메모') >= 0);
  ok('규칙 32(다) 불분명하면 실선·점선 구분 미확인 · 단정 금지', analyze.indexOf('실선·점선 구분 미확인') >= 0 && analyze.indexOf('실선 위반으로 단정하지 마세요') >= 0);
  ok('규칙 33 화이트리스트 안내에 a_solid_line · b_solid_line 추가', analyze.indexOf('a_solid_line(A 실선 진로변경 위반 — A +10%)') >= 0 && analyze.indexOf('b_solid_line(B 실선 진로변경 위반 — B +10%)') >= 0);
  // 규칙 32(라) — 안전지대·노상장애물 표시 진입 위반(도로교통법 제13조 제5항) 지침
  ok('규칙 32 네 가지 점검으로 갱신', analyze.indexOf('다음 네 가지를 반드시 점검해 해당 필드에 기재하세요') >= 0);
  ok('규칙 32(라) 안전지대·노상장애물 표시 진입 위반(도로교통법 제13조 제5항) 점검 항목', analyze.indexOf('(라) 안전지대·노상장애물 표시 진입 위반 여부(도로교통법 제13조 제5항)') >= 0);
  ok('규칙 32(라) 명확한 표시 → 안전지대·노상장애물 진입 위반 확인 · a_safety_zone/b_safety_zone 자동 체크 검토', analyze.indexOf('안전지대·노상장애물 진입 위반 확인') >= 0 && analyze.indexOf('a_safety_zone(A차량)·b_safety_zone(B차량) 자동 체크를 검토') >= 0);
  ok('규칙 32(라) 중앙선 횡단·유턴 → 제13조 제3항(중앙선 침범·12대 중과실) 검토', analyze.indexOf('제13조 제3항(중앙선 침범·12대 중과실)도 함께 검토') >= 0);
  ok('규칙 32(라) 불분명하면 안전지대·노상장애물 진입 여부 미확인 · 단정 금지', analyze.indexOf('안전지대·노상장애물 진입 여부 미확인') >= 0 && analyze.indexOf('진입 위반으로 단정하지 마세요') >= 0);
  ok('규칙 33 화이트리스트 안내에 a_safety_zone · b_safety_zone 추가', analyze.indexOf('a_safety_zone(A 안전지대·노상장애물 진입 위반 — A +10%)') >= 0 && analyze.indexOf('b_safety_zone(B 안전지대·노상장애물 진입 위반 — B +10%)') >= 0);
  ok('규칙 33 ② 안전지대·노상장애물 진입 위반 미확인 reviewLabels 지침', analyze.indexOf('안전지대·노상장애물 진입 위반(a_safety_zone·b_safety_zone)은 안전지대·황색 사선 노상장애물 표시가 프레임에서 명확하고 그 표시를 진입·횡단하는 것이 뚜렷할 때만 checkedIds에 넣고') >= 0 && analyze.indexOf('reviewLabels에 \\"안전지대·노상장애물 진입 여부 미확인\\"으로 적으세요(법적 근거: 도로교통법 제13조 제5항)') >= 0);
  ok('법령 목록에 제13조⑤(안전지대 등 진입금지장소 진입 금지) 추가', analyze.indexOf('제13조⑤(안전지대 등 진입금지장소 진입 금지') >= 0);
  ok('도표 차43-7 검증 화이트리스트 포함', analyze.indexOf("'차43-7'") >= 0);
  ok('스키마 enum은 MODIFIER_IDS(28개) 참조', analyze.indexOf('items: { type: \'STRING\', enum: MODIFIER_IDS }') >= 0 && /const MODIFIER_IDS = \[([\s\S]*?)\];/.exec(analyze)[1].match(/'[a-z_]+'/g).length === 28);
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
  ok('서버 극단 경고 유지', analyze.indexOf('extremeRatioCaution = abstain !== true && ratioWithheld !== true && (a === 0 || b === 0)') >= 0);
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

// ---- 8) 충격음 앵커 점수제 회귀(32606 · 32094 실측 시나리오 · 실 Gemini 0회) ----
{
  const slice = (startMarker, endMarker) => {
    const a = html.indexOf(startMarker);
    if (a < 0) return '';
    const b = html.indexOf(endMarker, a);
    return b > a ? html.slice(a, b) : '';
  };
  const anchorCode = slice('const AI_IMPACT_ANCHOR = {', '\nfunction aiImpactAnchorTimestamps(');
  const motionCode = slice('const AI_MOTION_SUMMARY = {', '\n// 분석서·프롬프트 공용 요약 문자열');
  const clipCode = slice('const AI_CLIP = {', '\n/* ---- 🎞️ 블랙박스 원본') +
    '\n' + slice('function aiClipRangeFor(', '\nfunction aiVideoClipBadgeText(');
  let api = null;
  try {
    api = new Function(anchorCode + '\n' + motionCode + '\n' + clipCode +
      '\nreturn { aiFirstImpactAnchor: aiFirstImpactAnchor, aiMotionSummaryFromSamples: aiMotionSummaryFromSamples, aiClipRangeFor: aiClipRangeFor };')();
  } catch (e) {
    ok('앵커 점수 함수 추출', false, String(e && e.message || e));
  }
  ok('앵커 점수 함수 추출', !!(api && api.aiFirstImpactAnchor && api.aiMotionSummaryFromSamples && api.aiClipRangeFor));

  // 샘플 시각/디프로 모션 요약 생성(실측 파이프라인과 동일 함수)
  const buildMotion = (endSec, step, diffAt) => {
    const times = [];
    for (let t = 0; t < endSec - 1e-9; t = Math.round((t + step) * 100) / 100) times.push(t);
    times.push(endSec);
    const diffs = [];
    for (let i = 0; i < times.length - 1; i++) diffs.push(diffAt(times[i], times[i + 1]));
    return api.aiMotionSummaryFromSamples(times, diffs, { endSec: endSec });
  };

  if (api) {
    // 32606 실측: 2.4~2.6초(4.9배 비클리핑) vs 9.1~11.8초(6.1배 클리핑) · 0.0~11.7초 주행 → 11.7~20.0초 정차
    const ev32606 = [
      { startSec: 2.4, endSec: 2.6, peakSec: 2.5, peak: 0.6, ratio: 4.9, clipped: false },
      { startSec: 9.1, endSec: 11.8, peakSec: 10.2, peak: 1, ratio: 6.1, clipped: true },
      { startSec: 12.2, endSec: 12.2, peakSec: 12.2, peak: 1, ratio: 5.2, clipped: true },
      { startSec: 14.8, endSec: 15.4, peakSec: 15.0, peak: 1, ratio: 5.2, clipped: true },
      { startSec: 19.1, endSec: 19.3, peakSec: 19.2, peak: 0.5, ratio: 5.0, clipped: false }
    ];
    const ms32606 = buildMotion(20.0, 0.9, (a, b) => (b <= 11.7 ? 20 : 1));
    ok('32606 모션 요약: 0.0~11.7초 주행 → 11.7~20.0초 정차',
      !!ms32606 && ms32606.segments.length === 2 &&
      ms32606.segments[0].label === '주행' && ms32606.segments[0].startSec === 0 && ms32606.segments[0].endSec === 11.7 &&
      ms32606.segments[1].label === '정차' && ms32606.segments[1].startSec === 11.7 && ms32606.segments[1].endSec === 20,
      JSON.stringify(ms32606 && ms32606.segments));
    const a32606 = api.aiFirstImpactAnchor(ev32606, ms32606);
    ok('32606 앵커 = 9.1초 (2.4초 절대 선택 금지)', !!a32606 && a32606.t === 9.1 && a32606.ev.startSec === 9.1,
      JSON.stringify(a32606 && { t: a32606.t, score: a32606.score }));
    const a32606NoMotion = api.aiFirstImpactAnchor(ev32606, null);
    ok('32606 앵커: 모션 요약 없어도 9.1초', !!a32606NoMotion && a32606NoMotion.t === 9.1, String(a32606NoMotion && a32606NoMotion.t));
    const clip32606 = api.aiClipRangeFor({ duration: 20.0, audioEvents: ev32606, motionSummary: ms32606, impactInfo: null });
    ok('32606 클립 = 05.6~11.6초(9.1~11.8초 충돌음 구간 포함)', !!clip32606 && clip32606.startSec === 5.6 && clip32606.endSec === 11.6 && clip32606.anchorSource === 'audio-anchor',
      JSON.stringify(clip32606));

    // 32094 실측: 10.1~10.5초(58배 클리핑) vs 11.3~11.6초(58배 클리핑) · 0.0~6.7초 정차 → 6.7~10.9초 주행 → 10.9~20.2초 정차
    const ev32094 = [
      { startSec: 10.1, endSec: 10.5, peakSec: 10.3, peak: 1, ratio: 58, clipped: true },
      { startSec: 11.3, endSec: 11.6, peakSec: 11.5, peak: 1, ratio: 58, clipped: true }
    ];
    const ms32094 = buildMotion(20.2, 0.9, (a, b) => (b <= 6.3 ? 1 : (b <= 10.8 ? 20 : 1)));
    ok('32094 모션 요약: 정차 → 주행 → 정차',
      !!ms32094 && ms32094.segments.length === 3 &&
      ms32094.segments[0].label === '정차' && ms32094.segments[1].label === '주행' && ms32094.segments[2].label === '정차',
      JSON.stringify(ms32094 && ms32094.segments));
    const a32094 = api.aiFirstImpactAnchor(ev32094, ms32094);
    ok('32094 앵커 = 10.1초 (동급 클리핑 2개 중 가장 이른 시각 유지)', !!a32094 && a32094.t === 10.1 && a32094.ev.startSec === 10.1,
      JSON.stringify(a32094 && { t: a32094.t, score: a32094.score }));
    const a32094v = api.aiFirstImpactAnchor([
      { startSec: 10.1, endSec: 10.5, peakSec: 10.3, peak: 1, ratio: 64.9, clipped: true },
      { startSec: 11.3, endSec: 11.6, peakSec: 11.5, peak: 1, ratio: 60.1, clipped: true }
    ], ms32094);
    ok('32094(64.9배/60.1배) 앵커 = 10.1초', !!a32094v && a32094v.t === 10.1, String(a32094v && a32094v.t));
    const clip32094 = api.aiClipRangeFor({ duration: 20.2, audioEvents: ev32094, motionSummary: ms32094, impactInfo: null });
    ok('32094 클립 = 06.6~12.1초 유지', !!clip32094 && clip32094.startSec === 6.6 && clip32094.endSec === 12.1, JSON.stringify(clip32094));
  }
}

// ---- 9) 제한적 1차 판독(partialReading) 우선 · 클립 보조 6장 · 입력 완성도 · 야간 자동 감마 ----
{
  const slice = (startMarker, endMarker) => {
    const a = html.indexOf(startMarker);
    if (a < 0) return '';
    const b = html.indexOf(endMarker, a);
    return b > a ? html.slice(a, b) : '';
  };
  // (a) UI·문구 존재
  ['function aiPartialBoxHtml(', 'function aiPartialRatioBoxHtml(', 'function aiPartialScenariosHtml(', 'function aiPartialUpgradeHtml(',
   'function aiCompletenessHtml(', 'function aiComputeInputCompleteness(', 'function aiReRecordHint(', 'function aiIsPartialReport(',
   'function aiHasNumericRatio(', 'function aiAutoGammaDataUrl(', 'function aiMeanLuma(', 'function aiAutoGammaLut('].forEach(fn => {
    ok('신규 함수 유지: ' + fn, html.indexOf(fn) >= 0);
  });
  ok('결과 상단 제한적 1차 판독 안내 박스', html.indexOf('id=\"aiPartialBox\"') >= 0 && html.indexOf('제한적 1차 판독 · 신뢰도 낮음') >= 0);
  ok('조건부 시나리오·과실 쟁점 섹션', html.indexOf('id=\"aiPartialScenarios\"') >= 0 && html.indexOf('조건부 사고 시나리오 · 과실 쟁점 (제한적 1차 판독)') >= 0);
  ok('비율 보류 시 대체 박스(단일 비율 미산정)', html.indexOf('id=\"aiPartialRatioBox\"') >= 0 && html.indexOf('조건부 과실 쟁점 · 단일 비율 미산정') >= 0);
  ok('2차 업그레이드 배너(결과 대체 아님)', html.indexOf('id=\"aiUpgradeNote\"') >= 0 && html.indexOf('원본 MP4/AVI 파일을 추가하면 판독 정밀도가 올라갑니다') >= 0);
  ok('입력 정보 완성도 · 판독 한계 안내 박스', html.indexOf('id=\"aiCompletenessBox\"') >= 0 && html.indexOf('입력 정보 완성도 · 판독 한계 안내') >= 0 && html.indexOf('제공된 자료') >= 0 && html.indexOf('미입력 항목') >= 0);
  ok('입력 완성도 안내 문구(사용자 지정 원문)', html.indexOf('현재 제출된 자료와 미입력 조건을 기준으로 확인 가능한 범위 내에서 작성된 제한적 1차 판독입니다. 입력 자료가 부족한 경우 정밀한 과실비율 산정에는 한계가 있으므로, 보다 정확한 분석을 위해 원본 MP4/AVI 영상과 도로 환경·진술·가감요소를 함께 입력해 주세요.') >= 0);
  ok('renderAiReport에 completeness·partial 렌더 연결', html.indexOf('aiCompletenessHtml(meta.inputCompleteness)') >= 0 && html.indexOf('aiPartialBoxHtml(r) +') >= 0 && html.indexOf('aiPartialScenariosHtml(r) +') >= 0 && html.indexOf('aiPartialUpgradeHtml(r)) +') >= 0 && html.indexOf('partialWithheld ? aiPartialRatioBoxHtml(r)') >= 0);
  ok('상담 CTA 유지(교통사고감정사 배영근)', html.indexOf('교통사고감정사 배영근 · 검수 · 손해사정 · 소송 상담 카드로 이동') >= 0 && html.indexOf('참고용 AI 1차 분석') >= 0);
  // (b) 서버 프롬프트·상수
  ok('서버: 규칙 30 판독 우선 원칙 · old 즉시 포기 문구 제거', analyze.indexOf('30. 판독 우선 원칙 — 제한적 1차 판독(partialReading) 우선, 판독 불가(abstain)는 최후 수단') >= 0 && analyze.indexOf('식별 불가 · 판독 보류(abstain) 최우선 판정') < 0);
  ok('서버: 클립 보조 정지 장면 상한 6', analyze.indexOf('const MAX_CLIP_FRAMES_WITH_CLIP = 6;') >= 0);
  ok('서버: partialReading·readingLimitations·conditionalScenarios 스키마', analyze.indexOf('partialReading: { type: \'BOOLEAN\'') >= 0 && analyze.indexOf('readingLimitations: { type: \'ARRAY\'') >= 0 && analyze.indexOf('conditionalScenarios: {') >= 0);
  ok('서버: normalizeConditionalScenarios 헬퍼', analyze.indexOf('function normalizeConditionalScenarios(') >= 0 && analyze.indexOf('const partial = !abstain && (rawPartialFlag || ratioRawWithheld);') >= 0);
  // (c) aiPickClipSupportFrames — 10장 → 6장(충격 전·중·후 + 균등)
  try {
    const pickCode = slice('function aiPickEven(arr, n) {', '\nfunction aiPayloadToBody(') + '\n' +
      slice('/* 🎬 클립과 함께 보내는 보조 정지 장면', 'const AI_IS_STATIC_HOST =');
    const api = new Function(pickCode + '\nreturn { aiPickEven: aiPickEven, aiPickClipSupportFrames: aiPickClipSupportFrames, MAX: AI_CLIP_SUPPORT_MAX };')();
    ok('aiPickClipSupportFrames 상한 6', api.MAX === 6);
    const ts = [0, 1.3, 2.6, 3.9, 5.3, 6.8, 8.1, 9.4, 10.8, 11.6];
    const frames = ts.map((t, i) => ({ t: t, timestamp: '00:' + String(t).padStart(4, '0'), idx: i }));
    const out = api.aiPickClipSupportFrames(frames, 6.8);
    const ots = out.map(f => f.t);
    ok('클립 보조 장면 6장 추출', out.length === 6, JSON.stringify(ots));
    ok('충격 앵커(6.8초) 포함', ots.indexOf(6.8) >= 0, JSON.stringify(ots));
    ok('충격 직전(≤6.0초) · 직후(≥7.1초) 포함', ots.some(t => t <= 6.0) && ots.some(t => t >= 7.1), JSON.stringify(ots));
    ok('시간 오름차순 정렬 · 중복 없음', ots.every((t, i) => i === 0 || ots[i - 1] < t), JSON.stringify(ots));
    ok('구간 전체(초기·마지막) 포함', ots.indexOf(0) >= 0 && ots.indexOf(11.6) >= 0, JSON.stringify(ots));
    ok('프레임 ≤ 6이면 그대로 반환', api.aiPickClipSupportFrames(frames.slice(0, 4), 2.6).length === 4);
  } catch (e) {
    ok('클립 보조 장면 함수 추출', false, String(e && e.message || e));
  }
  // (d) 판독 모드 판별 헬퍼
  try {
    const modeCode = slice('function aiIsPartialReport(r) {', '// M-1 가드: 극단 단정(0:100 / 100:0) 안전 경고 문구');
    const m = new Function(modeCode + '\nreturn { aiIsPartialReport: aiIsPartialReport, aiHasNumericRatio: aiHasNumericRatio, aiIsAbstainReport: aiIsAbstainReport };')();
    const partialWithheld = { abstain: false, partialReading: true, faultRatioWithheld: true, ratioA: null, ratioB: null, faultA: null, faultB: null };
    const partialNumeric = { abstain: false, partialReading: true, faultRatioWithheld: false, ratioA: 40, ratioB: 60, faultA: 40, faultB: 60 };
    const abstainRep = { abstain: true, partialReading: false, faultRatioWithheld: true, ratioA: null, ratioB: null, faultA: null, faultB: null };
    const normal = { abstain: false, partialReading: false, faultRatioWithheld: false, ratioA: 30, ratioB: 70, faultA: 30, faultB: 70 };
    ok('부분 판독(비율 보류)은 abstain으로 분류되지 않는다', m.aiIsAbstainReport(partialWithheld) === false && m.aiIsPartialReport(partialWithheld) === true && m.aiHasNumericRatio(partialWithheld) === false);
    ok('부분 판독(잠정 비율)은 abstain 아님 · 숫자 있음', m.aiIsAbstainReport(partialNumeric) === false && m.aiIsPartialReport(partialNumeric) === true && m.aiHasNumericRatio(partialNumeric) === true);
    ok('판독 불가(abstain)는 abstain으로 분류', m.aiIsAbstainReport(abstainRep) === true && m.aiIsPartialReport(abstainRep) === false);
    ok('정상 판독은 partial·abstain 모두 아님', m.aiIsAbstainReport(normal) === false && m.aiIsPartialReport(normal) === false && m.aiHasNumericRatio(normal) === true);
  } catch (e) {
    ok('판독 모드 헬퍼 추출', false, String(e && e.message || e));
  }
  // (e) 입력 정보 완성도 — 실제 입력에서 동적 계산
  try {
    const compCode = slice('/* ===== 입력 정보 완성도 · 판독 한계 안내', 'function aiSceneFactsHtml(r) {');
    const c = new Function('const escHtml = s => String(s == null ? \'\' : s);\n' + compCode + '\nreturn { aiComputeInputCompleteness: aiComputeInputCompleteness, aiCompletenessHtml: aiCompletenessHtml, MSG: AI_COMPLETENESS_MSG };')();
    const minimal = c.aiComputeInputCompleteness({
      channels: [{ role: 'A', angle: '전방', isVideo: true, fileName: '32604.mp4', frames: [1, 2, 3] }],
      photos: [], narrative: '', roadType: '', addr: '', landmark: '', memo: '', accidentTypeName: '', modCount: 0,
      report: { partialReading: true, readingLimitations: ['블랙박스 액정 재촬영본', '야간 저조도'] }
    });
    ok('최소 입력 → "최소 입력 · 제한적 판독"', minimal.level === '최소 입력 · 제한적 판독' && minimal.levelClass === 'minimal', JSON.stringify({ l: minimal.level, m: minimal.missing }));
    ok('제공된 자료에 A차량 전방 영상 1건 · 액정 재촬영본 표시', minimal.provided[0].indexOf('A차량(본인) 전방 영상 1건') >= 0 && minimal.provided[0].indexOf('액정 재촬영본') >= 0 && minimal.provided[0].indexOf('32604.mp4') >= 0, minimal.provided[0]);
    ok('미입력 항목 동적 도출(B차량·사진·진술·도로·가감요소·원본)', ['B차량(상대방) 영상', '현장·파손 사진', '사고 상황·진술', '도로 유형·장소 정보', '가감요소(수정요소)', '원본 MP4/AVI 영상(재촬영본 대체)'].every(x => minimal.missing.indexOf(x) >= 0), JSON.stringify(minimal.missing));
    ok('안내 문구 사용자 지정 원문', minimal.message === c.MSG && c.MSG.indexOf('현재 제출된 자료와 미입력 조건을 기준으로') >= 0 && c.MSG.indexOf('원본 MP4/AVI 영상과 도로 환경·진술·가감요소를 함께 입력해 주세요.') >= 0);
    const full = c.aiComputeInputCompleteness({
      channels: [{ role: 'A', angle: '전방', isVideo: true, fileName: 'a.mp4', frames: [1] }, { role: 'B', angle: '전방', isVideo: true, fileName: 'b.mp4', frames: [1] }, { role: 'W', angle: '전방', isVideo: true, fileName: 'c.mp4', frames: [1] }],
      photos: [{ label: 'p1' }, { label: 'p2' }], narrative: '눈길 1차로 직진 중 2차로 택시가 급하게 진로변경을 하여 충돌했습니다.', roadType: '교차로', addr: '', landmark: '', memo: '', accidentTypeName: '동일 방향 진로변경 사고', modCount: 2,
      report: { partialReading: false, summary: 'A차량 진로변경 vs B차량 직진' }
    });
    ok('충분 입력 → "충분" · 누락 없음 · 숨김', full.level === '충분' && full.missing.length === 0 && full.show === false, JSON.stringify({ l: full.level, m: full.missing }));
    const boxHtml = c.aiCompletenessHtml(minimal);
    ok('완성도 박스 HTML 렌더(제목·칩·제공·미입력·문구)', boxHtml.indexOf('입력 정보 완성도 · 판독 한계 안내') >= 0 && boxHtml.indexOf('입력 완성도: 최소 입력 · 제한적 판독') >= 0 && boxHtml.indexOf('제공된 자료') >= 0 && boxHtml.indexOf('미입력 항목') >= 0 && boxHtml.indexOf('현재 제출된 자료와 미입력 조건을 기준으로') >= 0);
    ok('충분 입력 시 완성도 박스 숨김', c.aiCompletenessHtml(full) === '');
  } catch (e) {
    ok('완성도 함수 추출', false, String(e && e.message || e));
  }
  // (f) 야간 자동 감마(보수적 · hue 보존)
  ok('자동 감마 설정(임계 48·감마 0.72)', html.indexOf('const AI_AUTO_GAMMA = { lumaThreshold: 48, gamma: 0.72 };') >= 0 && html.indexOf('aiMeanLuma(img.data) >= AI_AUTO_GAMMA.lumaThreshold') >= 0);
  ok('보정 프레임에만 enhanced 표시', html.indexOf('enhanced: g.enhanced === true ? true : undefined') >= 0 && html.indexOf('ai-thumb-enh') >= 0);
}

const failed = results.filter(r => !r.pass);
console.log('');
results.forEach(r => console.log((r.pass ? 'PASS  ' : 'FAIL  ') + r.name + (r.pass ? '' : '  [' + r.detail + ']')));
console.log('');
console.log((results.length - failed.length) + '/' + results.length + ' passed');
if (failed.length) process.exit(1);
