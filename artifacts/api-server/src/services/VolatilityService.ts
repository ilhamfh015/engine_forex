/**
 * VolatilityService
 *
 * Classifies whether a market is moving quietly or actively relative to its
 * own recent behaviour, using the ATR that the analysis services already rely on.
 */

import { calcATRSeries, type Candle } from "./TwelveDataService.js";

export type VolatilityRegime = "SEPI" | "NORMAL" | "AKTIF" | "EKSTREM";

export interface VolatilityAssessment {
  /** Current ATR(14) in price units. */
  atr: number;
  /** ATR as a percentage of the last close. */
  atrPct: number;
  /** Current ATR divided by the mean ATR of prior bars in the lookback window. */
  atrRatio: number;
  regime: VolatilityRegime;
}

/** Default lookback: 96 M15 bars ≈ one trading day; on H1 ≈ four days. */
export const VOLATILITY_LOOKBACK_BARS = 96;

const QUIET_BELOW = 0.6;
const ACTIVE_FROM = 1.4;
const EXTREME_ABOVE = 2.0;

export function volatilityRegime(atrRatio: number): VolatilityRegime {
  if (atrRatio > EXTREME_ABOVE) return "EKSTREM";
  if (atrRatio >= ACTIVE_FROM) return "AKTIF";
  if (atrRatio < QUIET_BELOW) return "SEPI";
  return "NORMAL";
}

export function assessVolatility(
  candles: Candle[],
  period = 14,
  lookback = VOLATILITY_LOOKBACK_BARS,
): VolatilityAssessment {
  const series = calcATRSeries(candles, period);
  if (series.length === 0) {
    return { atr: 0, atrPct: 0, atrRatio: 1, regime: "NORMAL" };
  }

  const atr = series[series.length - 1];
  const prior = series.slice(-lookback - 1, -1);
  const baseline = prior.reduce((sum, value) => sum + value, 0) / Math.max(prior.length, 1);
  const close = candles[candles.length - 1].close;
  const atrRatio = baseline > 0 ? atr / baseline : 1;

  return {
    atr: Number(atr.toFixed(5)),
    atrPct: Number((close > 0 ? (atr / close) * 100 : 0).toFixed(2)),
    atrRatio: Number(atrRatio.toFixed(2)),
    regime: volatilityRegime(atrRatio),
  };
}
