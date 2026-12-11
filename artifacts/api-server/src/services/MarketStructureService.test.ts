import assert from "node:assert/strict";
import test from "node:test";
import { applySetupAdvisory, buildTradeSetup } from "./TradeSetupService.js";
import {
  calcATR,
  calcDMI,
  calcEMA,
  getClosedCandles,
  type Candle,
} from "./TwelveDataService.js";
import { analyzeTrendFromCandles, selectPlanDirection, type TrendData } from "./MarketStructureService.js";

/**
 * Close-only fixtures with deliberate swing points:
 * - every fourth candle alternates between a swing and a pullback;
 * - the later swing highs and lows form HH-HL;
 * - mirroring prices around 200 forms LH-LL.
 *
 * Keeping OHLC bodies flat makes the fixture's high/low structure explicit
 * and avoids an opening price accidentally tying the preceding high/low.
 */
const BULLISH_CLOSES = [
  100, 100.1, 100.2, 100.1, 100.0,
  100.4, 100.8, 100.5, 100.3,
  100.9, 101.3, 101.0, 100.8,
  101.5, 101.9, 101.6, 101.4,
  102.1, 102.5, 102.2, 102.0,
  102.7, 103.1, 102.8, 102.6,
  103.3, 103.7, 103.4, 103.2,
  103.9, 104.3, 104.0, 103.8,
  104.5, 104.9, 104.6, 104.4,
  105.1, 105.5, 105.2, 105.0,
  105.7, 106.1, 105.8, 105.6,
  106.3, 106.7, 106.4, 106.2, 106.9,
];

const BEARISH_CLOSES = BULLISH_CLOSES.map((close) => 200 - (close - 100));

function makeCandles(closes: number[], prefix = "closed"): Candle[] {
  return closes.map((close, index) => ({
    datetime: `${prefix}-${String(index).padStart(3, "0")}`,
    open: close,
    high: close + 0.05,
    low: close - 0.05,
    close,
    volume: 1,
  }));
}

function makeTrend(overrides: Partial<TrendData> = {}): TrendData {
  return {
    direction: "BUY",
    lean: "BUY",
    directionValid: true,
    structure: "HH-HL",
    explanation: "test",
    strength: "moderate",
    marketState: "TRENDING",
    rsi: 60,
    adx: 26,
    diPlus: 25,
    diMinus: 15,
    adxSlope: 1,
    emaFast: 1.101,
    emaSlow: 1.099,
    currentPrice: 1.1,
    candleTime: "test",
    ...overrides,
  };
}

function assertFiniteNumbers(value: unknown, path = "result"): void {
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), `${path} should be finite`);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    assertFiniteNumbers(child, `${path}.${key}`);
  }
}

test("bullish HH-HL structure with aligned EMA and DMI is TRENDING BUY", () => {
  const candles = makeCandles(BULLISH_CLOSES);
  const trend = analyzeTrendFromCandles(candles);
  const dmi = calcDMI(candles);
  const emaFast = calcEMA(candles, 20).at(-1)!;
  const emaSlow = calcEMA(candles, 50).at(-1)!;

  assert.equal(trend.direction, "BUY");
  assert.equal(trend.structure, "HH-HL");
  assert.equal(trend.marketState, "TRENDING");
  assert.ok(emaFast > emaSlow);
  assert.ok(dmi.plusDI > dmi.minusDI);
  assertFiniteNumbers(trend);
});

test("bearish LH-LL structure with aligned EMA and DMI is TRENDING SELL", () => {
  const candles = makeCandles(BEARISH_CLOSES);
  const trend = analyzeTrendFromCandles(candles);
  const dmi = calcDMI(candles);
  const emaFast = calcEMA(candles, 20).at(-1)!;
  const emaSlow = calcEMA(candles, 50).at(-1)!;

  assert.equal(trend.direction, "SELL");
  assert.equal(trend.structure, "LH-LL");
  assert.equal(trend.marketState, "TRENDING");
  assert.ok(emaFast < emaSlow);
  assert.ok(dmi.minusDI > dmi.plusDI);
  assertFiniteNumbers(trend);
});

test("hard conflicting structure/EMA/DMI is TRANSITION, never TRENDING or RANGING", () => {
  const bearishTail = Array.from({ length: 15 }, (_, index) => 105.6 - (index + 1) * 0.45);
  const candles = makeCandles([...BULLISH_CLOSES, ...bearishTail]);
  const trend = analyzeTrendFromCandles(candles);

  // The last confirmed pivots still describe the prior HH-HL structure, while
  // the current EMA/DMI regime has turned bearish.
  assert.equal(trend.structure, "HH-HL");
  assert.equal(trend.direction, "SELL");
  assert.equal(trend.hardConflict, true);
  assert.equal(trend.evidence?.hardConflict, true);
  assert.equal(trend.marketState, "TRANSITION");
  assert.equal(trend.directionValid, false);
  assertFiniteNumbers(trend);
});

test("plan direction prefers H1 lean, falls back to M15, and rejects conflicts", () => {
  const h1Up = makeTrend({ direction: "BUY", lean: "BUY", directionValid: true });
  const m15Up = makeTrend({ direction: "BUY", lean: "BUY", directionValid: true });

  const aligned = selectPlanDirection(h1Up, m15Up);
  assert.equal(aligned.direction, "BUY");
  assert.equal(aligned.valid, true);
  assert.equal(aligned.source, "H1_LEAN");
  assert.equal(aligned.conflict, false);

  const conflict = selectPlanDirection(h1Up, makeTrend({ direction: "SELL", lean: "SELL", directionValid: true }));
  assert.equal(conflict.direction, "BUY");
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.valid, false);

  const h1Ranging = makeTrend({
    direction: "BUY",
    lean: "BUY",
    directionValid: false,
    marketState: "RANGING",
  });
  const fromM15 = selectPlanDirection(h1Ranging, makeTrend({ direction: "BUY", lean: "BUY", directionValid: true }));
  assert.equal(fromM15.source, "M15_LEAN");
  assert.equal(fromM15.valid, true);

  const fallback = selectPlanDirection(
    makeTrend({ direction: "SELL", lean: "NONE", directionValid: false, marketState: "RANGING" }),
    makeTrend({ direction: "BUY", lean: "NONE", directionValid: false, marketState: "RANGING" }),
  );
  assert.equal(fallback.source, "FALLBACK");
  assert.equal(fallback.direction, "SELL");
  assert.equal(fallback.valid, false);
});

test("invalid OHLC candles return INSUFFICIENT_DATA without throwing", () => {
  const invalid = makeCandles(BULLISH_CLOSES);
  invalid[10] = { ...invalid[10], high: invalid[10].low - 1 };
  const invalidNumber = makeCandles(BULLISH_CLOSES);
  invalidNumber[10] = { ...invalidNumber[10], close: Number.NaN };

  for (const candles of [invalid, invalidNumber]) {
    const trend = analyzeTrendFromCandles(candles);
    assert.equal(trend.marketState, "INSUFFICIENT_DATA");
    assert.equal(trend.lean, "NONE");
    assert.equal(trend.directionValid, false);
  }
});

test("empty or too-short series returns INSUFFICIENT_DATA instead of a false direction", () => {
  for (const candles of [[], makeCandles(BULLISH_CLOSES.slice(0, 49))]) {
    const trend = analyzeTrendFromCandles(candles);
    assert.equal(trend.marketState, "INSUFFICIENT_DATA");
    assert.equal(trend.lean, "NONE");
    assert.equal(trend.directionValid, false);
    assert.equal(trend.dataQuality, "INSUFFICIENT_DATA");
    assert.equal(trend.candleCount, candles.length);
    assert.ok((trend.minimumRequiredCandles ?? 0) >= 50);
  }
});

test("an unclosed last candle cannot change an already confirmed signal", () => {
  const confirmed = makeCandles(BULLISH_CLOSES);
  const forming = makeCandles([120], "forming")[0];
  const withFormingCandle = [...confirmed, {
    ...forming,
    open: confirmed.at(-1)!.close,
    high: 121,
    low: 99,
    close: 120,
  }];

  const confirmedTrend = analyzeTrendFromCandles(confirmed);
  const trendWithFormingCandle = analyzeTrendFromCandles(getClosedCandles(withFormingCandle));

  assert.deepEqual(trendWithFormingCandle, confirmedTrend);
  assert.equal(getClosedCandles(withFormingCandle).length, confirmed.length);
});

test("trade setup levels stay finite and ordered in the trade direction", () => {
  for (const [direction, closes] of [
    ["BUY", BULLISH_CLOSES],
    ["SELL", BEARISH_CLOSES],
  ] as const) {
    const setup = buildTradeSetup(
      "EURUSD",
      direction,
      makeCandles(closes),
      "TRENDING",
      "TRENDING",
      direction,
    );

    assertFiniteNumbers(setup);
    const atr = calcATR(makeCandles(closes), 14);
    assert.ok(
      setup.entryZoneMax - setup.entryZoneMin <= 1.35 * atr + 1e-6,
      `${direction} entry zone wider than 1.35 ATR`,
    );
    assert.ok(
      (setup.riskAtr ?? 0) >= 0.6 - 0.01 && (setup.riskAtr ?? 0) <= 1.8 + 0.01,
      `${direction} risk ${setup.riskAtr} ATR outside 0.6–1.8 ATR`,
    );
    assert.equal(
      setup.riskPoints,
      Number(Math.abs(setup.entryPrice - setup.stopLoss).toFixed(5)),
    );
    if (direction === "BUY") {
      assert.ok(setup.stopLoss < setup.entryPrice);
      assert.ok(setup.entryPrice < setup.tp1);
      assert.ok(setup.tp1 <= setup.tp2 && setup.tp2 <= setup.tp3);
    } else {
      assert.ok(setup.stopLoss > setup.entryPrice);
      assert.ok(setup.entryPrice > setup.tp1);
      assert.ok(setup.tp1 >= setup.tp2 && setup.tp2 >= setup.tp3);
    }
  }
});

test("per-TP reward/risk matches actual TP levels and ordered targets are preserved", () => {
  for (const [direction, closes] of [
    ["BUY", BULLISH_CLOSES],
    ["SELL", BEARISH_CLOSES],
  ] as const) {
    const setup = buildTradeSetup("EURUSD", direction, makeCandles([...closes]), "TRENDING", "TRENDING", direction);
    const rewardRisk = (target: number) => Number(
      (Math.abs(target - setup.entryPrice) / setup.riskPoints).toFixed(2),
    );

    assert.equal(setup.riskRewardRatioTp1, rewardRisk(setup.tp1));
    assert.equal(setup.riskRewardRatioTp2, rewardRisk(setup.tp2));
    assert.equal(setup.riskRewardRatioTp3, rewardRisk(setup.tp3));
    assert.equal(setup.riskRewardRatio, setup.riskRewardRatioTp2);
    if (direction === "BUY") {
      assert.ok(setup.tp1 < setup.tp2 && setup.tp2 < setup.tp3, `${direction} targets collapsed`);
    } else {
      assert.ok(setup.tp1 > setup.tp2 && setup.tp2 > setup.tp3, `${direction} targets collapsed`);
    }
    // Targets must keep at least 0.35R spacing so minor structure cannot
    // collapse TP1/TP2/TP3 into the same level.
    assert.ok(
      setup.riskRewardRatioTp2 - setup.riskRewardRatioTp1 >= 0.34,
      `${direction} TP1→TP2 spacing collapsed: ${setup.riskRewardRatioTp1} → ${setup.riskRewardRatioTp2}`,
    );
    assert.ok(
      setup.riskRewardRatioTp3 - setup.riskRewardRatioTp2 >= 0.34,
      `${direction} TP2→TP3 spacing collapsed: ${setup.riskRewardRatioTp2} → ${setup.riskRewardRatioTp3}`,
    );
  }
});

test("nearby opposing structure caps TP2 and changes the planned reward/risk", () => {
  const candles = makeCandles([
    ...BULLISH_CLOSES,
    104,
    104.5,
    105,
    106,
    106.8,
    107.2,
    106.9,
    106.5,
    106.4,
  ]);
  const setup = buildTradeSetup("EURUSD", "BUY", candles, "TRENDING", "TRENDING", "BUY");

  assert.ok(setup.tp2 < setup.entryPrice + 2 * setup.riskPoints);
  assert.equal(
    setup.riskRewardRatio,
    Number(((setup.tp2 - setup.entryPrice) / setup.riskPoints).toFixed(2)),
  );
  assert.ok(setup.tp1 <= setup.tp2 && setup.tp2 <= setup.tp3);
});

test("a structural stop wider than the ATR cap is tightened and flagged", () => {
  const candles = makeCandles([
    ...BULLISH_CLOSES,
    104,
    104.5,
    105,
    106,
    106.8,
    107.2,
    106.9,
    106.5,
    106.4,
  ]);
  const setup = buildTradeSetup("EURUSD", "BUY", candles, "TRENDING", "TRENDING", "BUY");

  assert.equal(setup.riskCapped, true);
  assert.ok((setup.riskAtr ?? 0) <= 1.8 + 0.01, `riskAtr ${setup.riskAtr} exceeded cap`);
  assert.ok(setup.stopLoss < setup.entryPrice);
  assert.match(setup.statusReason, /1\.8 ATR/i);
});

test("an invalid plan direction keeps the setup in WAIT even when price is in the zone", () => {
  const candles = makeCandles(BULLISH_CLOSES);
  const setup = buildTradeSetup(
    "EURUSD",
    "BUY",
    candles,
    "TRENDING",
    "TRENDING",
    "BUY",
    { directionValid: false },
  );

  assert.equal(setup.status, "WAIT");
  assert.match(setup.entryZoneLabel, /ARAH BELUM VALID/);
  assert.match(setup.statusReason, /konsensus/i);
});

test("misaligned trends and high news risk produce a caution, not NO_TRADE", () => {
  const base = buildTradeSetup(
    "EURUSD",
    "BUY",
    makeCandles(BULLISH_CLOSES),
    "RANGING",
    "TRENDING",
    "SELL",
  );
  const inZone = {
    ...base,
    currentPrice: (base.entryZoneMin + base.entryZoneMax) / 2,
  };
  const advisory = applySetupAdvisory(inZone, {
    score: 35,
    timeframeAligned: false,
    checklist: [
      { label: "Struktur HH-HL/LH-LL", passed: false, weight: 0.15 },
      { label: "DMI + ADX Mendukung", passed: false, weight: 0.15 },
      { label: "Confirmation Candle", passed: true, weight: 0.13 },
      { label: "Risk Reward Bagus", passed: true, weight: 0.05 },
    ],
    newsStatus: "HIGH_RISK",
  });

  assert.equal(advisory.status, "CAUTION");
  assert.match(advisory.entryZoneLabel, /CAUTION/);
  assert.match(advisory.statusReason, /tidak memblokir setup/i);
  assert.ok(Number.isFinite(advisory.entryPrice));
});