/**
 * MarketStructureService
 *
 * Conservative, closed-candle trend detection.
 *
 * The detector never treats one indicator as truth. It combines:
 *   1. Confirmed pivot structure (HH-HL / LH-LL)       — primary evidence
 *   2. EMA 20/50 position and slope                    — trend filter
 *   3. RSI(14)                                          — momentum filter
 *   4. ADX(14)                                          — trend-strength filter
 *
 * If the evidence conflicts, the response explicitly says TRANSITION or
 * RANGING so the UI can tell the trader not to force an entry.
 */

import {
  calcATR,
  calcEMA,
  calcDMI,
  calcRSI,
  findSwingHighPoints,
  findSwingLowPoints,
} from "./TwelveDataService.js";
import type { Candle } from "./TwelveDataService.js";

export type TrendDirection = "BUY" | "SELL";
export type TrendLean = TrendDirection | "NONE";
export type MarketState = "TRENDING" | "TRANSITION" | "RANGING" | "INSUFFICIENT_DATA";
export type SignalStrength = "strong" | "moderate" | "swing" | "weak" | "ranging";

export interface TrendEvidence {
  structureDirection: TrendDirection | null;
  emaDirection: TrendDirection | null;
  momentumDirection: TrendDirection | null;
  dmiDirection: TrendDirection | null;
  supportingSignals: number;
  hardConflict: boolean;
  score: number;
}

export interface TrendData {
  /** Legacy scan direction. Read `lean` + `directionValid` before calling it a trend. */
  direction: TrendDirection;
  /** Honest direction lean; NONE means no directional consensus. */
  lean?: TrendLean;
  directionValid?: boolean;
  directionSource?: "STRUCTURE_EMA_DMI_MOMENTUM" | "NONE" | "INSUFFICIENT_DATA";
  dataQuality?: "OK" | "INSUFFICIENT_DATA";
  structure: "HH-HL" | "LH-LL" | "RANGE";
  explanation: string;
  strength: SignalStrength;
  marketState: MarketState;
  rsi: number;
  adx: number;
  diPlus: number;
  diMinus: number;
  adxSlope: number;
  emaFast: number;
  emaSlow: number;
  currentPrice: number;
  candleTime: string;
  hardConflict?: boolean;
  supportingSignals?: number;
  evidence?: TrendEvidence;
  candleCount?: number;
  minimumRequiredCandles?: number;
}

export const SUPPORTED_PAIRS = ["EURUSD", "GBPUSD", "USDJPY", "BTCUSD"] as const;
export type SupportedPair = (typeof SUPPORTED_PAIRS)[number];

const MAX_ANALYSIS_CANDLES = 100;
const STRUCTURE_WINDOW = 64;
const MAX_PIVOT_AGE = 32;
const MIN_STRUCTURE_CHANGE_ATR = 0.2;
const MIN_EMA_SEPARATION_ATR = 0.15;
const MIN_EMA_SLOPE_ATR = 0.05;
const MIN_DI_SEPARATION = 3;
const MIN_TREND_ADX = 20;
/** Minimum warm-up for EMA50 + DMI + ATR; production requests 100 closed candles. */
export const MIN_REQUIRED_CANDLES = 50;

/**
 * Analyze only confirmed candles, ordered oldest → newest.
 *
 * A full structure requires two confirmed swing highs and two confirmed swing
 * lows. A pivot uses two candles on each side, so the newest 2 candles cannot
 * be used as pivots until they are confirmed.
 */
function isValidOhlc(candle: Candle): boolean {
  const { open, high, low, close } = candle;
  return [open, high, low, close].every(Number.isFinite) &&
    high >= Math.max(open, close) &&
    low <= Math.min(open, close) &&
    high >= low;
}

function insufficientData(candles: Candle[]): TrendData {
  const last = candles.at(-1);
  const currentPrice = last && Number.isFinite(last.close) ? last.close : 0;
  return {
    direction: "BUY", // legacy compatibility only; `lean=NONE` is authoritative
    lean: "NONE",
    directionValid: false,
    directionSource: "INSUFFICIENT_DATA",
    dataQuality: "INSUFFICIENT_DATA",
    structure: "RANGE",
    explanation: `INSUFFICIENT_DATA: diperlukan minimal ${MIN_REQUIRED_CANDLES} closed candle valid; tersedia ${candles.length}. Arah/scoring tidak dinyatakan tepat.`,
    strength: "ranging",
    marketState: "INSUFFICIENT_DATA",
    rsi: 0,
    adx: 0,
    diPlus: 0,
    diMinus: 0,
    adxSlope: 0,
    emaFast: currentPrice,
    emaSlow: currentPrice,
    currentPrice: Number(currentPrice.toFixed(5)),
    candleTime: last?.datetime ?? "",
    hardConflict: false,
    supportingSignals: 0,
    evidence: {
      structureDirection: null,
      emaDirection: null,
      momentumDirection: null,
      dmiDirection: null,
      supportingSignals: 0,
      hardConflict: false,
      score: 0,
    },
    candleCount: candles.length,
    minimumRequiredCandles: MIN_REQUIRED_CANDLES,
  };
}

export function analyzeTrendFromCandles(candles: Candle[]): TrendData {
  if (candles.length < MIN_REQUIRED_CANDLES || !candles.every(isValidOhlc)) {
    return insufficientData(candles);
  }

  const usable = candles.length > MAX_ANALYSIS_CANDLES
    ? candles.slice(-MAX_ANALYSIS_CANDLES)
    : candles;
  const n = usable.length;
  const last = usable[n - 1];
  const atr = calcATR(usable, 14);
  const emaFastSeries = calcEMA(usable, 20);
  const emaSlowSeries = calcEMA(usable, 50);
  const emaFast = emaFastSeries[n - 1];
  const emaSlow = emaSlowSeries[n - 1];
  const slopeIndex = Math.max(0, n - 6);
  // Normalize EMA slopes by ATR so the same thresholds work for FX,
  // JPY pairs, and crypto instead of using instrument-specific raw prices.
  const fastSlopeAtr = atr > 0 ? (emaFast - emaFastSeries[slopeIndex]) / atr : 0;
  const slowSlopeAtr = atr > 0 ? (emaSlow - emaSlowSeries[slopeIndex]) / atr : 0;
  const emaSpreadAtr = atr > 0 ? (emaFast - emaSlow) / atr : 0;
  const rsi = calcRSI(usable, 14);
  const dmi = calcDMI(usable, 14);
  const adx = dmi.adx;

  // Ignore old pivots from a previous regime. A trend is only valid when its
  // latest structural evidence is recent enough to describe current price.
  const swingHighs = findSwingHighPoints(usable, 2, atr, 0.3)
    .filter((point) => point.index >= n - STRUCTURE_WINDOW);
  const swingLows = findSwingLowPoints(usable, 2, atr, 0.3)
    .filter((point) => point.index >= n - STRUCTURE_WINDOW);
  const lastHigh = swingHighs.at(-1);
  const previousHigh = swingHighs.at(-2);
  const lastLow = swingLows.at(-1);
  const previousLow = swingLows.at(-2);
  const pivotsAreRecent =
    !!lastHigh &&
    !!lastLow &&
    lastHigh.index >= n - MAX_PIVOT_AGE &&
    lastLow.index >= n - MAX_PIVOT_AGE;

  const hhhl =
    pivotsAreRecent &&
    !!previousHigh &&
    !!previousLow &&
    lastHigh.price > previousHigh.price + MIN_STRUCTURE_CHANGE_ATR * atr &&
    lastLow.price > previousLow.price + MIN_STRUCTURE_CHANGE_ATR * atr;
  const lhll =
    pivotsAreRecent &&
    !!previousHigh &&
    !!previousLow &&
    lastHigh.price < previousHigh.price - MIN_STRUCTURE_CHANGE_ATR * atr &&
    lastLow.price < previousLow.price - MIN_STRUCTURE_CHANGE_ATR * atr;

  const structureDirection: TrendDirection | null = hhhl ? "BUY" : lhll ? "SELL" : null;
  const emaDirection: TrendDirection | null =
    emaSpreadAtr >= MIN_EMA_SEPARATION_ATR &&
    last.close > emaSlow &&
    fastSlopeAtr >= MIN_EMA_SLOPE_ATR &&
    slowSlopeAtr >= -0.02
      ? "BUY"
      : emaSpreadAtr <= -MIN_EMA_SEPARATION_ATR &&
        last.close < emaSlow &&
        fastSlopeAtr <= -MIN_EMA_SLOPE_ATR &&
        slowSlopeAtr <= 0.02
        ? "SELL"
        : null;
  const momentumDirection: TrendDirection | null =
    rsi >= 55 ? "BUY" : rsi <= 45 ? "SELL" : null;
  const dmiDirection: TrendDirection | null =
    dmi.plusDI >= dmi.minusDI + MIN_DI_SEPARATION
      ? "BUY"
      : dmi.minusDI >= dmi.plusDI + MIN_DI_SEPARATION
        ? "SELL"
        : null;

  const structureScore = structureDirection === "BUY" ? 2 : structureDirection === "SELL" ? -2 : 0;
  const emaScore = emaDirection === "BUY" ? 2 : emaDirection === "SELL" ? -2 : 0;
  const momentumScore = momentumDirection === "BUY" ? 1 : momentumDirection === "SELL" ? -1 : 0;
  const dmiScore = dmiDirection === "BUY" ? 1 : dmiDirection === "SELL" ? -1 : 0;
  const score = structureScore + emaScore + momentumScore + dmiScore;

  // `lean` never converts indecision into a direction. `direction` remains a
  // legacy BUY/SELL scan field and is authoritative only when directionValid.
  const lean: TrendLean = score > 0 ? "BUY" : score < 0 ? "SELL" : "NONE";
  const directionSource = lean === "NONE" ? "NONE" : "STRUCTURE_EMA_DMI_MOMENTUM";
  const direction: TrendDirection = lean === "NONE"
    ? emaFast >= emaSlow ? "BUY" : "SELL"
    : lean;

  const structuralEvidence = [structureDirection, emaDirection, dmiDirection];
  const supportingSignals = [structureDirection, emaDirection, momentumDirection, dmiDirection]
    .filter((value) => value === direction).length;
  const hardConflict = structuralEvidence.some(
    (value, index) => value !== null && structuralEvidence.slice(index + 1).some((other) => other !== null && other !== value),
  );
  const consensus =
    supportingSignals >= 3 &&
    !hardConflict &&
    (momentumDirection === null || momentumDirection === direction);
  const losingStrength = dmi.adxSlope <= -3 && adx < 25;

  let marketState: MarketState;
  let strength: SignalStrength;
  if (hardConflict) {
    marketState = "TRANSITION";
    strength = "weak";
  } else if (adx < MIN_TREND_ADX || Math.abs(score) < 2 || supportingSignals < 2) {
    marketState = "RANGING";
    strength = "ranging";
  } else if (losingStrength) {
    marketState = "TRANSITION";
    strength = "weak";
  } else {
    marketState = "TRENDING";
    strength = consensus || (adx >= 25 && Math.abs(score) >= 4 && supportingSignals >= 3)
      ? "strong"
      : Math.abs(score) >= 3 ? "moderate" : "swing";
  }

  const structure = hhhl ? "HH-HL" : lhll ? "LH-LL" : "RANGE";

  // A lean is only trustworthy when at least two independent factors agree, no
  // structural conflict exists, and the market is not ranging. EMA-only moves
  // stay usable as a legacy scan direction but must not drive an entry plan.
  const directionValid =
    lean !== "NONE" &&
    !hardConflict &&
    supportingSignals >= 2 &&
    marketState !== "RANGING";

  return {
    direction,
    lean,
    directionValid,
    directionSource,
    dataQuality: "OK",
    structure,
    explanation: buildExplanation({
      direction,
      structure,
      marketState,
      strength,
      rsi,
      adx,
       diPlus: dmi.plusDI,
       diMinus: dmi.minusDI,
      structureDirection,
      emaDirection,
      momentumDirection,
       dmiDirection,
    }),
    strength,
    marketState,
    rsi: Number(rsi.toFixed(1)),
    adx: Number(adx.toFixed(1)),
    diPlus: Number(dmi.plusDI.toFixed(1)),
    diMinus: Number(dmi.minusDI.toFixed(1)),
    adxSlope: Number(dmi.adxSlope.toFixed(1)),
    emaFast: Number(emaFast.toFixed(5)),
    emaSlow: Number(emaSlow.toFixed(5)),
    currentPrice: Number(last.close.toFixed(5)),
    candleTime: last.datetime,
    hardConflict,
    supportingSignals,
    evidence: {
      structureDirection,
      emaDirection,
      momentumDirection,
      dmiDirection,
      supportingSignals,
      hardConflict,
      score,
    },
    candleCount: usable.length,
    minimumRequiredCandles: MIN_REQUIRED_CANDLES,
  };
}

function buildExplanation(args: {
  direction: TrendDirection;
  structure: "HH-HL" | "LH-LL" | "RANGE";
  marketState: MarketState;
  strength: SignalStrength;
  rsi: number;
  adx: number;
  diPlus: number;
  diMinus: number;
  structureDirection: TrendDirection | null;
  emaDirection: TrendDirection | null;
  momentumDirection: TrendDirection | null;
  dmiDirection: TrendDirection | null;
}): string {
  const {
    direction,
    structure,
    marketState,
    strength,
    rsi,
    adx,
    diPlus,
    diMinus,
    structureDirection,
    emaDirection,
    momentumDirection,
    dmiDirection,
  } = args;

  if (marketState === "INSUFFICIENT_DATA") {
    return `INSUFFICIENT_DATA: data closed candle belum cukup/belum valid; arah dan score tidak dinyatakan tepat.`;
  }
  if (marketState === "RANGING") {
    return `Pasar RANGING, bukan tren bersih. Struktur ${structure}; ADX ${adx.toFixed(0)}, DI+ ${diPlus.toFixed(0)}, DI- ${diMinus.toFixed(0)}, RSI ${rsi.toFixed(0)}. State ini menurunkan skor; konfirmasi breakout dan retest dapat memperkuat sinyal.`;
  }
  if (marketState === "TRANSITION") {
    return `Pasar TRANSITION: struktur ${structureDirection ?? "belum jelas"}, EMA ${emaDirection ?? "netral"}, DMI ${dmiDirection ?? "netral"}. RSI ${rsi.toFixed(0)}, ADX ${adx.toFixed(0)}. Jangan mengejar harga; tunggu struktur, EMA, dan DMI kembali searah.`;
  }
  if (strength === "strong") {
    const structureText = structure === "RANGE"
      ? `struktur belum membentuk ${direction === "BUY" ? "HH-HL" : "LH-LL"}`
      : `struktur ${structure}`;
    return direction === "BUY"
      ? `Tren BUY kuat dari EMA/DMI: ${structureText}, EMA20 di atas EMA50, RSI ${rsi.toFixed(0)}, ADX ${adx.toFixed(0)}. Konfirmasi multi-faktor searah.`
      : `Tren SELL kuat dari EMA/DMI: ${structureText}, EMA20 di bawah EMA50, RSI ${rsi.toFixed(0)}, ADX ${adx.toFixed(0)}. Konfirmasi multi-faktor searah.`;
  }
  if (strength === "moderate") {
    return direction === "BUY"
      ? `Bias BUY moderat: EMA dan momentum mendukung. Struktur ${structure}; RSI ${rsi.toFixed(0)}, ADX ${adx.toFixed(0)}. Tunggu pullback dan candle konfirmasi.`
      : `Bias SELL moderat: EMA dan momentum mendukung. Struktur ${structure}; RSI ${rsi.toFixed(0)}, ADX ${adx.toFixed(0)}. Tunggu rally dan candle konfirmasi.`;
  }
  return direction === "BUY"
    ? `Struktur ${structure} mulai terlihat, tetapi konfirmasi belum lengkap. EMA: ${emaDirection ?? "netral"}, RSI: ${momentumDirection ?? "netral"}.`
    : `Struktur ${structure} mulai terlihat, tetapi konfirmasi belum lengkap. EMA: ${emaDirection ?? "netral"}, RSI: ${momentumDirection ?? "netral"}.`;
}

// ─── Plan direction selection ─────────────────────────────────────────────────

export type PlanDirectionSource = "H1_LEAN" | "M15_LEAN" | "FALLBACK";

export interface PlanDirection {
  /** Direction the trade plan is built around. Always BUY/SELL for the UI. */
  direction: TrendDirection;
  /** False when no trustworthy multi-factor lean exists or timeframes conflict. */
  valid: boolean;
  source: PlanDirectionSource;
  /** H1 and M15 both have a lean, but they disagree. */
  conflict: boolean;
  h1Lean: TrendLean;
  m15Lean: TrendLean;
}

function leanIsUsable(trend: TrendData): boolean {
  const lean = trend.lean ?? trend.direction;
  if (lean === "NONE") return false;
  if (trend.directionValid === false) return false;
  return trend.marketState === "TRENDING" || trend.marketState === "TRANSITION";
}

/**
 * Pick the direction a trade plan should follow.
 *
 * Priority: H1 lean → M15 lean → legacy EMA fallback. A fallback direction is
 * returned so the UI can still show a reference plan, but `valid=false` keeps
 * the setup in WAIT instead of pretending the trend is confirmed.
 *
 * When H1 and M15 lean in opposite directions the plan follows H1 but remains
 * invalid, because a counter-H1 entry needs a fresh structure first.
 */
export function selectPlanDirection(trendH1: TrendData, trendM15: TrendData): PlanDirection {
  const h1Lean = trendH1.lean ?? trendH1.direction;
  const m15Lean = trendM15.lean ?? trendM15.direction;
  const conflict = h1Lean !== "NONE" && m15Lean !== "NONE" && h1Lean !== m15Lean;

  if (leanIsUsable(trendH1)) {
    return {
      direction: h1Lean as TrendDirection,
      valid: !conflict,
      source: "H1_LEAN",
      conflict,
      h1Lean,
      m15Lean,
    };
  }

  if (leanIsUsable(trendM15)) {
    return {
      direction: m15Lean as TrendDirection,
      valid: !conflict,
      source: "M15_LEAN",
      conflict,
      h1Lean,
      m15Lean,
    };
  }

  return {
    direction: trendH1.direction,
    valid: false,
    source: "FALLBACK",
    conflict,
    h1Lean,
    m15Lean,
  };
}