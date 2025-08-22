// upbit10mProb.js
// Node 18+ (전역 fetch). CommonJS 모듈 내보내기.
// 단일 요청: /v1/candles/minutes/10?count=4  (최근 4개 10분봉)

function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

/**
 * 10분봉 기반 상승 확률 추정 + 라벨
 * - API 1회 호출, 캐시/메모리 사용 안 함
 * - 휴리스틱(추정치) → 실거래 판단 근거로 과신 금지
 * @param {string} market 예: "KRW-BTC"
 * @returns {Promise<{ label: '상승'|'약간 상승'|'하락'|'약간 하락', prob: number, text: string }>}
 */
async function judgeMarketBy10mProb(market) {
    // miutes / 10 == 10분봉
  const url = `https://api.upbit.com/v1/candles/minutes/60?market=${market}&count=4`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('HTTP ' + res.status);

  const c = await res.json();
  // 업비트 분봉: [0]=가장 최근, 내림차순
  if (!Array.isArray(c) || c.length < 2) {
    throw new Error('캔들 데이터 부족');
  }

  const c0 = c[0]; // 최신
  const c1 = c[1];
  const c2 = c[2];
  const c3 = c[3];

  // ---- 특징치(Features) ----
  // (1) 모멘텀: 연속 10분 수익률 가중합
  const r = (a, b) => ((a.trade_price - b.trade_price) / b.trade_price) * 100; // %
  const r1 = r(c0, c1);              // 최근 10분
  const r2 = c2 ? r(c1, c2) : 0;     // -10~ -20분
  const r3 = c3 ? r(c2, c3) : 0;     // -20~ -30분
  const momentum = 0.5 * r1 + 0.3 * r2 + 0.2 * r3; // 최근일수록 가중↑

  // (2) 캔들 바디 방향/크기(최신봉)
  const body = (c0.trade_price - c0.opening_price);    // 원화 단위
  const range = Math.max(1e-9, c0.high_price - c0.low_price);
  // 바디가 전체 범위에서 차지하는 비율(0~1) * 방향(+/-)
  const bodyTerm = (body / range) * 12;                // 영향 -12 ~ +12 제한
  const bodyTermClamped = clamp(bodyTerm, -12, +12);

  // (3) 고저 대비 현재 위치(최신봉)
  const pos01 = range > 0 ? (c0.trade_price - c0.low_price) / range : 0.5; // 0~1
  const posTerm = (pos01 - 0.5) * 14;                 // -7 ~ +7 정도 영향

  // (4) 변동성에 따른 신뢰도 조정(너무 출렁이면 과신↓)
  const volPct = (range / Math.max(1e-9, c0.opening_price)) * 100; // %
  // 1% 이하는 페널티 거의 없음, 6% 이상부터 큰 페널티
  const confidence = 1 - clamp((volPct - 1) / 10, 0, 0.5); // 0.5 ~ 1.0

  // ---- 확률 산출(휴리스틱) ----
  // 베이스 50%에서 모멘텀/바디/포지션 합산 → 변동성으로 완화
  let raw = 50 + (momentum * 6) + bodyTermClamped + posTerm;
  // 변동성 완화: 50% 중심으로 수축
  let probRise = 50 + (raw - 50) * confidence;
  probRise = Math.round(clamp(probRise, 5, 95)); // 극단값 방지

  // ---- 라벨 매핑 ----
  let label;
  if (probRise >= 65) label = '상승';
  else if (probRise >= 55) label = '약간 상승';
  else if (probRise <= 35) label = '하락';
  else if (probRise <= 45) label = '약간 하락';
  else label = (r1 >= 0 ? '약간 상승' : '약간 하락'); // 애매 구간 타이브레이커

  return { label, prob: probRise, text: `${label} ${probRise}%` };
}

module.exports = { judgeMarketBy10mProb };

/*
요청 1번, 메모리 캐시 없음, 10분봉 4개만 써서 계산 → 가볍게 돌아감.

가중치/임계값은 네 성향대로 튜닝 가능:

더 보수적 → momentum 계수(6)를 4~5로 낮추고, 라벨 임계(65/55/45/35)를 68/58/42/32로 조정.

더 민감 → bodyTerm/posTerm 스케일을 +2~+4 범위로 키우기.
*/