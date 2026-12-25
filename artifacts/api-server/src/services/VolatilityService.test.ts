import assert from "node:assert/strict";
import test from "node:test";
import { calcATR, type Candle } from "./TwelveDataService.js";
import { assessVolatility, volatilityRegime } from "./VolatilityService.js";

/** Constant-range candles: every bar spans `range` and closes at 1.1000. */
function flatCandles(count: number, range: number): Candle[] {
  return Array.from({ length: count }, (_, i) => ({
    datetime: `t-${String(i).padStart(3, "0")}`,
    open: 1.1,
    high: 1.1 + range / 2,
    low: 1.1 - range / 2,
    close: 1.1,
    volume: 1,
  }));
}

/** Quiet 60 bars (range 0.0004), then `activeBars` wide bars (range 0.002). */
function expandingCandles(activeBars: number): Candle[] {
  return [...flatCandles(60, 0.0004), ...flatCandles(activeBars, 0.002)];
}

test("regime thresholds follow atrRatio bands", () => {
  assert.equal(volatilityRegime(0.5), "SEPI");
  assert.equal(volatilityRegime(0.6), "NORMAL");
  assert.equal(volatilityRegime(1.39), "NORMAL");
  assert.equal(volatilityRegime(1.4), "AKTIF");
  assert.equal(volatilityRegime(2.0), "AKTIF");
  assert.equal(volatilityRegime(2.01), "EKSTREM");
});

test("flat volatility reports NORMAL with ratio 1", () => {
  const result = assessVolatility(flatCandles(80, 0.001));
  assert.equal(result.regime, "NORMAL");
  assert.equal(result.atrRatio, 1);
  assert.ok(Math.abs(result.atr - 0.001) < 1e-9);
  assert.ok(Math.abs(result.atrPct - (0.001 / 1.1) * 100) < 0.01);
});

test("a sudden expansion is flagged AKTIF or EKSTREM", () => {
  const result = assessVolatility(expandingCandles(5));
  assert.ok(result.atrRatio > 1.4, `expected ratio > 1.4, got ${result.atrRatio}`);
  assert.ok(result.regime === "AKTIF" || result.regime === "EKSTREM");
});

test("a sudden calm after wide bars is flagged SEPI", () => {
  const candles = [...flatCandles(60, 0.003), ...flatCandles(25, 0.0002)];
  const result = assessVolatility(candles);
  assert.equal(result.regime, "SEPI");
  assert.ok(result.atrRatio < 0.6, `expected ratio < 0.6, got ${result.atrRatio}`);
});

test("assessVolatility uses the same ATR as calcATR", () => {
  const candles = expandingCandles(5);
  assert.ok(Math.abs(assessVolatility(candles).atr - calcATR(candles, 14)) < 1e-5);
});

test("short series fall back to neutral without inventing a regime", () => {
  assert.deepEqual(assessVolatility([]), { atr: 0, atrPct: 0, atrRatio: 1, regime: "NORMAL" });
  assert.deepEqual(assessVolatility(flatCandles(1, 0.001)), { atr: 0, atrPct: 0, atrRatio: 1, regime: "NORMAL" });
});
