'use strict';

/**
 * 표준 과실비율 기본 테이블 — index.html 의 ACCIDENT_TYPES 51종(baseA/baseB)과 1:1 정합.
 * 2단계 구조화 판독의 Stage 2: LLM이 sceneFacts.suggestedTypeKey 로 고른 사고 유형에 대해
 * 코드가 기본 비율·적용 조문·허용 범위(±tolerance%p)를 고정해 과실비율 요동을 차단한다.
 * index.html ACCIDENT_TYPES 를 바꾸면 이 파일도 함께 맞춰야 한다(테스트가 51종 정합성을 검사).
 */
const FAULT_TABLE = [
  { key: 'cross_nosig', name: '신호등 없는 교차로 (직진 vs 직진 · 동일폭)', group: '교차로 · 신호', baseA: 40, baseB: 60, tolerance: 20, law: '도로교통법 제26조①·③(교통정리가 없는 교차로)' },
  { key: 'cross_wide_narrow', name: '신호등 없는 교차로 (대로 직진 vs 소로 직진)', group: '교차로 · 신호', baseA: 30, baseB: 70, tolerance: 20, law: '도로교통법 제26조②(교통정리가 없는 교차로 — 넓은 도로 차 우선)' },
  { key: 'cross_left', name: '신호등 있는 교차로 (직진 vs 비보호/좌회전)', group: '교차로 · 신호', baseA: 30, baseB: 70, tolerance: 20, law: '도로교통법 제25조②·제26조④(좌회전 시 직진차 양보)' },
  { key: 'cross_sigviol', name: '신호등 있는 교차로 (정상 직진 vs 신호위반)', group: '교차로 · 신호', baseA: 0, baseB: 100, tolerance: 20, law: '도로교통법 제5조(신호·지시에 따를 의무)' },
  { key: 'cross_right', name: '신호등 있는 교차로 (교차 직진 vs 우회전 진입)', group: '교차로 · 신호', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제25조①(우회전 방법)' },
  { key: 'roundabout', name: '회전교차로 (회전 중 차량 vs 진입 차량)', group: '교차로 · 신호', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제25조의2 제2항(회전교차로 통행방법)' },
  { key: 'cross_yellow', name: '교차로 황색신호 진입 (직진 vs 좌회전/직진)', group: '교차로 · 신호', baseA: 40, baseB: 60, tolerance: 20, law: '도로교통법 제5조·시행규칙 별표 2(황색신호 진입)' },
  { key: 'flashing_red_yellow', name: '점멸신호 교차로 (적색점멸 vs 황색점멸 직진)', group: '교차로 · 신호', baseA: 70, baseB: 30, tolerance: 20, law: '도로교통법 제5조·시행규칙 별표 2(점멸신호)' },
  { key: 'flashing_red_left', name: '점멸신호 교차로 (적색점멸 좌회전 vs 황색점멸 직진)', group: '교차로 · 신호', baseA: 80, baseB: 20, tolerance: 20, law: '도로교통법 제5조·시행규칙 별표 2·제26조④(적색점멸 좌회전)' },
  { key: 'flashing_same', name: '점멸신호 교차로 (적색점멸 vs 적색점멸 · 황색점멸 vs 황색점멸)', group: '교차로 · 신호', baseA: 40, baseB: 60, tolerance: 20, law: '도로교통법 제5조·시행규칙 별표 2·제26조(같은 점멸신호)' },
  { key: 'lane_change', name: '동일 방향 진로변경 사고', group: '진로변경 · 주행', baseA: 30, baseB: 70, tolerance: 20, law: '도로교통법 제19조③·제38조 제1항(진로변경 안전확인·방향지시등)' },
  { key: 'safety_zone_inside', name: '안전지대 통과 후행 직진 vs 선행 진로변경 (벗어나기 직전·직후)', group: '진로변경 · 주행', baseA: 100, baseB: 0, tolerance: 20, law: '도표 차43-7(가) · 도로교통법 제13조⑤·제19조③·제38조① · 대법원 95다44153' },
  { key: 'safety_zone_after', name: '안전지대 통과 후행 직진 vs 선행 진로변경 (완전히 벗어난 직후)', group: '진로변경 · 주행', baseA: 70, baseB: 30, tolerance: 20, law: '도표 차43-7(나) · 도로교통법 제13조⑤·제19조③·제38조① · 대법원 95다44153' },
  { key: 'lane_both', name: '동시 진로변경 (양차량 진로변경)', group: '진로변경 · 주행', baseA: 50, baseB: 50, tolerance: 20, law: '도로교통법 제19조③(동시 진로변경 안전확인)' },
  { key: 'rear_end', name: '동일 차로 선행차 후방 추돌', group: '진로변경 · 주행', baseA: 0, baseB: 100, tolerance: 20, law: '도로교통법 제19조①·④(안전거리 확보·급제동 금지)' },
  { key: 'center_line', name: '중앙선 침범 대향차 정면·측면 충돌', group: '진로변경 · 주행', baseA: 0, baseB: 100, tolerance: 20, law: '도로교통법 제13조③(중앙선 침범 금지)' },
  { key: 'overtake', name: '앞지르기(추월) 금지구역·추월 중 충돌', group: '진로변경 · 주행', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제21조·제22조(앞지르기 방법·금지)' },
  { key: 'wrong_way', name: '일방통행 역주행 충돌', group: '진로변경 · 주행', baseA: 0, baseB: 100, tolerance: 20, law: '도로교통법 제13조③·제5조(역주행)' },
  { key: 'door_open', name: '주·정차 차량 개문(문 열림) 사고', group: '진로변경 · 주행', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제49조①7호(개문 전 안전확인)' },
  { key: 'falling_cargo', name: '앞차 낙하물(적재물 떨어짐) 충돌', group: '진로변경 · 주행', baseA: 30, baseB: 70, tolerance: 20, law: '도로교통법 제39조④(적재물 고정 의무)' },
  { key: 'merge_ramp', name: '고속도로·램프 합류부 충돌 (IC·JC 합류·분류)', group: '고속도로 · 자동차전용도로', baseA: 30, baseB: 70, tolerance: 20, law: '도로교통법 제65조①·제60조①(합류 시 양보)' },
  { key: 'highway_lane_violation', name: '고속도로 지정차로 위반 충돌 (추월차로·지정차로)', group: '고속도로 · 자동차전용도로', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제60조①·시행규칙 제39조①·별표 9(지정차로)' },
  { key: 'highway_shoulder', name: '고속도로 갓길 정차·갓길 주행 충돌', group: '고속도로 · 자동차전용도로', baseA: 30, baseB: 70, tolerance: 20, law: '도로교통법 제60조①·제64조·제67조②(갓길 통행·정차)' },
  { key: 'highway_secondary', name: '고속도로 2차 사고 (고장·사고 후 후행 추돌)', group: '고속도로 · 자동차전용도로', baseA: 30, baseB: 70, tolerance: 20, law: '도로교통법 제66조·제67조②·시행규칙 제40조·제19조①·제48조①(고장자동차 표지·후행차 전방주시)' },
  { key: 'highway_obstacle', name: '고속도로 장애물·낙하물·파편 충돌', group: '고속도로 · 자동차전용도로', baseA: 30, baseB: 70, tolerance: 20, law: '도로교통법 제39조④·제68조②·제48조①(적재물·장애물)' },
  { key: 'roadkill', name: '로드킬(동물) 충돌', group: '고속도로 · 자동차전용도로', baseA: 60, baseB: 40, tolerance: 20, law: '도로교통법 제48조①·제68조② / 민법 제759조(동물 점유자 책임)' },
  { key: 'pothole', name: '포트홀·도로 영조물 하자 충돌', group: '고속도로 · 자동차전용도로', baseA: 50, baseB: 50, tolerance: 20, law: '국가배상법 제5조(영조물의 설치·관리 하자)' },
  { key: 'highway_wrong_way', name: '고속도로 역주행·후진·유턴·횡단 충돌', group: '고속도로 · 자동차전용도로', baseA: 0, baseB: 100, tolerance: 20, law: '도로교통법 제62조(고속도로등 횡단·유턴·후진 금지)' },
  { key: 'tunnel_rear_end', name: '터널 내 추돌 (앞지르기·진로변경 금지)', group: '고속도로 · 자동차전용도로', baseA: 0, baseB: 100, tolerance: 20, law: '도로교통법 제22조③2호·제14조⑤(터널 안 앞지르기·진로변경 금지)' },
  { key: 'fog_pileup', name: '안개·블랙아이스·수막현상 연쇄 추돌', group: '고속도로 · 자동차전용도로', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제17조·제19조①·제48조①(감속·안전거리)' },
  { key: 'tollgate', name: '톨게이트(TG)·하이패스 진입·정차 추돌', group: '고속도로 · 자동차전용도로', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제64조 단서4호·제62조(통행료 징수구역·후진 금지)' },
  { key: 'bus_lane', name: '버스전용차로 위반·진로변경 충돌', group: '고속도로 · 자동차전용도로', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제15조③·제61조(전용차로)' },
  { key: 'uturn', name: '유턴 구역 유턴 차량 vs 정상 직진 차량', group: '유턴 · 주차장 · 후진', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제18조·제38조 제1항(유턴 방법·신호)' },
  { key: 'illegal_uturn', name: '불법 유턴(중앙선·금지구간) vs 직진', group: '유턴 · 주차장 · 후진', baseA: 0, baseB: 100, tolerance: 20, law: '도로교통법 제18조②·제5조(금지구역 유턴)' },
  { key: 'parking_exit', name: '주차장·이면도로 출차 vs 도로 직진', group: '유턴 · 주차장 · 후진', baseA: 20, baseB: 80, tolerance: 20, law: '도로교통법 제48조①·제18조 제3항(노외 진출입 서행·일시정지)' },
  { key: 'parking_reverse', name: '주차장 통로 직진 vs 주차구획 출차·후진', group: '유턴 · 주차장 · 후진', baseA: 25, baseB: 75, tolerance: 20, law: '도로교통법 제18조①·제19조③(후진·안전확인)' },
  { key: 'reverse_both', name: '후진 vs 후진 충돌 (주차장·이면도로)', group: '유턴 · 주차장 · 후진', baseA: 50, baseB: 50, tolerance: 20, law: '도로교통법 제18조①(후진 금지·주의)' },
  { key: 'crosswalk_green', name: '횡단보도 보행자 (보행신호 녹색)', group: '보행자 · 이륜 · 자전거 · PM', baseA: 100, baseB: 0, tolerance: 20, law: '도로교통법 제27조①·교통사고처리 특례법 제3조 제2항 제6호(보행자 보호)' },
  { key: 'crosswalk_red', name: '횡단보도 보행자 (보행신호 적색)', group: '보행자 · 이륜 · 자전거 · PM', baseA: 30, baseB: 70, tolerance: 20, law: '도로교통법 제27조①(보행자 보호)' },
  { key: 'jaywalk', name: '비횡단보도 무단횡단 보행자 사고', group: '보행자 · 이륜 · 자전거 · PM', baseA: 70, baseB: 30, tolerance: 20, law: '도로교통법 제10조③(무단횡단 금지)' },
  { key: 'ped_blindspot', name: '차대 보행자 시야 가림·갑작스러운 출현 (피할 수 없음(불가항력) 0:100 쟁점)', group: '보행자 · 이륜 · 자전거 · PM', baseA: 50, baseB: 50, tolerance: 20, law: '도로교통법 제10조·제27조·제48조①(예견·회피 가능성)' },
  { key: 'alley_ped', name: '이면도로(보차혼용) 보행자 사고', group: '보행자 · 이륜 · 자전거 · PM', baseA: 80, baseB: 20, tolerance: 20, law: '도로교통법 제27조⑥·제28조의2(보행자우선도로)' },
  { key: 'car_bike', name: '차 vs 자전거 (도로 주행·횡단)', group: '보행자 · 이륜 · 자전거 · PM', baseA: 80, baseB: 20, tolerance: 20, law: '도로교통법 제13조의2(자전거 통행 방법)' },
  { key: 'car_pm_moto', name: '차 vs 전동킥보드(PM)·이륜차 끼어들기', group: '보행자 · 이륜 · 자전거 · PM', baseA: 40, baseB: 60, tolerance: 20, law: '도로교통법 제13조의2·제37조 제1항·제50조(PM·이륜차)' },
  { key: 'pm_crosswalk_ride', name: '차 vs 자전거·PM(킥보드) 횡단보도 승차 횡단', group: '보행자 · 이륜 · 자전거 · PM', baseA: 60, baseB: 40, tolerance: 20, law: '도로교통법 제13조의2(횡단보도 승차 횡단 금지)' },
  { key: 'moto_lane_split', name: '차 vs 이륜차 우측·차로 사이 앞지르기', group: '보행자 · 이륜 · 자전거 · PM', baseA: 25, baseB: 75, tolerance: 20, law: '도로교통법 제21조·제22조(앞지르기)' },
  { key: 'school_zone_ped', name: '어린이·노인·장애인 보호구역 보행자 사고', group: '보행자 · 이륜 · 자전거 · PM', baseA: 70, baseB: 30, tolerance: 20, law: '도로교통법 제12조·제12조의2·제49조①2호·제27조⑦(보호구역)' },
  { key: 'night_prone_ped', name: '야간 노상 누워 있는 보행자 역과 사고', group: '보행자 · 이륜 · 자전거 · PM', baseA: 50, baseB: 50, tolerance: 20, law: '도로교통법 제68조③2호·제48조①(노상 누움 금지·안전운전)' },
  { key: 'retaliate_brake', name: '보복운전 고의 급제동 후방 추돌', group: '난폭 · 보복운전 의심', baseA: 0, baseB: 100, tolerance: 20, law: '형법 제261조·제369조(고의 급제동)' },
  { key: 'retaliate_block', name: '보복운전 진로 막기·밀어붙이기 접촉', group: '난폭 · 보복운전 의심', baseA: 0, baseB: 100, tolerance: 20, law: '형법 제284조·제261조(고의 위협·접촉)' },
  { key: 'reckless_cut', name: '난폭운전(급진로변경·연쇄위반) 유발 충돌', group: '난폭 · 보복운전 의심', baseA: 0, baseB: 100, tolerance: 20, law: '도로교통법 제46조의3(난폭운전)' },
];

const FAULT_TABLE_MAP = Object.create(null);
FAULT_TABLE.forEach(e => { FAULT_TABLE_MAP[e.key] = e; });
const FAULT_TABLE_KEYS = FAULT_TABLE.map(e => e.key);
const FAULT_TOLERANCE_DEFAULT = 20;

function faultTableEntry(key) {
  if (typeof key !== 'string') return null;
  return FAULT_TABLE_MAP[key.trim()] || null;
}

// 표준 기본 비율 자체가 극단(0:100·100:0)인 유형 — 불확실성 플래그가 없을 때만 극단값을 허용한다.
function isExtremeBaseEntry(entry) {
  return !!entry && (entry.baseA === 0 || entry.baseB === 0);
}

module.exports = { FAULT_TABLE, FAULT_TABLE_MAP, FAULT_TABLE_KEYS, FAULT_TOLERANCE_DEFAULT, faultTableEntry, isExtremeBaseEntry };
