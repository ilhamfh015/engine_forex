/**
 * EntryConfidenceService
 *
 * Calculates a heuristic confluence score (0–100), not a win probability.
 *
 * Every factor is advisory: it can lower the score and add context, but cannot
 * prevent the app from returning a directional setup.
 */

import type { Candle } from "./TwelveDataService.js";
import {
  calcATR,
  calcEMA,
  findSwingHighPoints,
  findSwingLowPoints,
} from "./TwelveDataService.js";
import type { TrendData, TrendDirection } from "./MarketStructureService.js";
import { selectPlanDirection } from "./MarketStructureService.js";
import type { NewsRisk } from "./NewsService.js";

export interface ChecklistItem {
  label: string;
  passed: boolean;
  weight: number;
  /** Contribution already added to overall score, in score points. */
  scoreContribution?: number;
  maxContribution?: number;
  actualValue?: string | number | boolean;
  requiredThreshold?: string;
  reason?: string;
  timeframe?: string;
  /** Separate internals where a boolean would hide contradictory evidence. */
  components?: Record<string, string | number | boolean | null>;
}

export type ConfidenceLevel = "High" | "Medium" | "Low";
export type ConfluenceLevel = ConfidenceLevel;

export interface ConfidenceResult {
  /** Overall confluence score; not a calibrated win probability. */
  score: number;
  confluenceScore: number;
  level: ConfidenceLevel;
  confluenceLevel: ConfidenceLevel;
  scoreAvailable: boolean;
  scoreType: "confluence";
  probabilityCalibrated: false;
  dataQuality: "OK" | "INSUFFICIENT_DATA";
  /** How strong and aligned the H1/M15 trend is (0–100). */
  trendScore: number;
  trendLevel: ConfidenceLevel;
  /** How good the actual entry timing is (0–100). */
  entryScore: number;
  entryLevel: ConfidenceLevel;
  checklist: ChecklistItem[];
  scoreBreakdown: {
    checklistContributions: Array<{
      label: string;
      passed: boolean;
      contribution: number;
      maxContribution: number;
    }>;
    rawTotal: number;
    roundedScore: number;
    trendScore: number;
    entryScore: number;
    newsContribution: number;
    scoreAvailable: boolean;
  };
  passedChecks: string[];
  failedChecks: string[];
  /** Failed checks because required evidence is absent/insufficient. */
  missingChecks: string[];
  reasons: string[];
  warnings: string[];
  evidence: Record<string, string | number | boolean | null>;
  timeframeAligned: boolean;
  tradeAllowed: boolean;
  note: string;
}

export interface ScoreBreakdown {
  trendScore: number;
  trendLevel: ConfidenceLevel;
  entryScore: number;
  entryLevel: ConfidenceLevel;
}

// ─── Individual condition checks ──────────────────────────────────────────────

/**
 * Condition 1 — Price in value zone (near EMA20 or recent swing bounce).
 *
 * Swing proximity only counts for a recently confirmed pivot; stale swings
 * must not keep a value-zone condition passing indefinitely.
 */
function checkNearValueZone(
  candles: Candle[],
  direction: TrendDirection,
  atr: number,
): boolean {
  const n = candles.length;
  if (n === 0) return false;
  const current = candles[n - 1].close;
  const ema20arr = calcEMA(candles, 20);
  const ema20 = ema20arr[n - 1];

  const maxSwingAge = 24;
  const swingHighs = findSwingHighPoints(candles, 2, atr, 0.3)
    .filter((point) => n - 1 - point.index <= maxSwingAge);
  const swingLows = findSwingLowPoints(candles, 2, atr, 0.3)
    .filter((point) => n - 1 - point.index <= maxSwingAge);

  if (direction === "BUY") {
    // EMA20 proximity
    if (current >= ema20 && current - ema20 <= 1.0 * atr) return true;
    // Fresh swing low bounce
    if (swingLows.length > 0) {
      const lastLow = swingLows[swingLows.length - 1].price;
      if (current >= lastLow && current - lastLow <= 1.0 * atr) return true;
    }
  } else {
    // EMA20 proximity
    if (current <= ema20 && ema20 - current <= 1.0 * atr) return true;
    // Fresh swing high rejection
    if (swingHighs.length > 0) {
      const lastHigh = swingHighs[swingHighs.length - 1].price;
      if (current <= lastHigh && lastHigh - current <= 1.0 * atr) return true;
    }
  }
  return false;
}

/**
 * Condition 2 — Confirmation Candle.
 * At least one of the last 2 closed candles confirms direction.
 */
function checkConfirmationCandle(candles: Candle[], direction: TrendDirection): boolean {
  if (candles.length < 2) return false;
  return candles.slice(-2).some((c) => {
    const range = Math.max(c.high - c.low, Number.EPSILON);
    const bodyRatio = Math.abs(c.close - c.open) / range;
    const closeNearExtreme = direction === "BUY"
      ? (c.high - c.close) / range <= 0.25
      : (c.close - c.low) / range <= 0.25;
    const directional = direction === "BUY" ? c.close > c.open : c.close < c.open;
    return directional && bodyRatio >= 0.45 && closeNearExtreme;
  });
}

/**
 * Condition 3 — Momentum Candle.
 * Any of last 5 closed candles has a strong body (≥55% of range) in the trend direction.
 */
function checkMomentumCandle(candles: Candle[], direction: TrendDirection): boolean {
  if (candles.length < 3) return false;
  const recent = candles.slice(-5);
  return recent.some((c) => {
    const body = Math.abs(c.close - c.open);
    const range = c.high - c.low;
    if (range === 0) return false;
    const strongBody = body / range >= 0.55;
    const correctDir = direction === "BUY" ? c.close > c.open : c.close < c.open;
    return strongBody && correctDir;
  });
}

function checkHealthyMomentum(candles: Candle[], direction: TrendDirection, atr: number): boolean {
  if (candles.length < 4 || atr <= 0) return false;
  const recent = candles.slice(-3);
  const directionalCloses = recent.filter((c) => direction === "BUY" ? c.close > c.open : c.close < c.open).length;
  const averageRange = recent.reduce((sum, candle) => sum + candle.high - candle.low, 0) / recent.length;
  const last = candles.at(-1)!;
  const lastBody = Math.abs(last.close - last.open);
  return directionalCloses >= 2 && averageRange <= atr * 1.8 && lastBody / Math.max(last.high - last.low, Number.EPSILON) >= 0.35;
}

function scoreToLevel(score: number): ConfidenceLevel {
  if (score >= 71) return "High";
  if (score >= 41) return "Medium";
  return "Low";
}

/** Green trend bias threshold on the combined confluence score. */
export const GREEN_SCORE_THRESHOLD = 60;

/** Green trend bias is only promoted to an actionable limit plan when entry timing clears this bar. */
export const ENTRY_READY_SCORE_THRESHOLD = 60;

/** Aligned H1/M15 trend with confluence above the green bar; a bias, not an entry trigger. */
export function isGreen(aligned: boolean, score: number): boolean {
  return aligned && score > GREEN_SCORE_THRESHOLD;
}

/** Green (aligned + confluence > 60) with a decent entry score; not a calibrated win probability. */
export function isEntryReady(aligned: boolean, score: number, entryScore: number): boolean {
  return isGreen(aligned, score) && entryScore >= ENTRY_READY_SCORE_THRESHOLD;
}

/**
 * Checklist groups used for the two separate reads. News risk is deliberately
 * left out of both: it is a separate risk input, not trend strength or entry
 * timing. The risk/reward check belongs to entry quality because it describes
 * the plan being taken, not the trend.
 */
const TREND_LABELS = new Set([
  "Alignment H1/M15",
  "Struktur HH-HL/LH-LL",
  "DMI + ADX Mendukung",
]);

const ENTRY_LABELS = new Set([
  "Harga di Value Zone",
  "Confirmation Candle",
  "Momentum Sehat",
  "Risk Reward Bagus",
]);

function weightedPercent(checklist: ChecklistItem[], labels: Set<string>): number {
  let earned = 0;
  let total = 0;
  for (const item of checklist) {
    if (!labels.has(item.label)) continue;
    total += item.weight;
    if (item.passed) earned += item.weight;
  }
  return total > 0 ? Math.max(0, Math.min(100, Math.round((earned / total) * 100))) : 0;
}

/**
 * Split the existing checklist into two 0–100 reads without changing the
 * overall confluence score:
 *   - trendScore: H1/M15 alignment, swing structure, DMI/ADX
 *   - entryScore: value zone, confirmation candle, momentum, planned RR
 *
 * Each group is normalised to its own total weight, so both values are directly
 * comparable even though their original weights differ.
 */
export function splitConfidenceScores(checklist: ChecklistItem[]): ScoreBreakdown {
  const trendScore = weightedPercent(checklist, TREND_LABELS);
  const entryScore = weightedPercent(checklist, ENTRY_LABELS);
  return {
    trendScore,
    trendLevel: scoreToLevel(trendScore),
    entryScore,
    entryLevel: scoreToLevel(entryScore),
  };
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function calculateConfidence(
  pair: string,
  h1Trend: TrendData,
  m15Trend: TrendData,
  candles: Candle[],
  plannedRiskReward: number,
  newsRisk: NewsRisk,
): ConfidenceResult {
  const h1Lean = h1Trend.lean ?? h1Trend.direction;
  const m15Lean = m15Trend.lean ?? m15Trend.direction;
  const plan = selectPlanDirection(h1Trend, m15Trend);
  const bias = plan.direction;
  const atr = calcATR(candles, 14);
  const scoreAvailable =
    h1Trend.marketState !== "INSUFFICIENT_DATA" &&
    m15Trend.marketState !== "INSUFFICIENT_DATA" &&
    h1Trend.dataQuality !== "INSUFFICIENT_DATA" &&
    m15Trend.dataQuality !== "INSUFFICIENT_DATA";

  // Strict alignment drives READY/CAUTION gating in TradeSetupService.
  const timeframeAlignedStrict =
    plan.valid &&
    h1Trend.marketState === "TRENDING" &&
    m15Trend.marketState === "TRENDING" &&
    h1Lean !== "NONE" &&
    h1Lean === m15Lean;

  // Relaxed alignment is used ONLY for scoring/checklist (trendScore).
  // This helps the UI interpret TRANSITION regimes as still meaningful
  // direction context, while keeping entry gating strict.
  const timeframeAlignedForScore =
    plan.valid &&
    h1Lean !== "NONE" &&
    h1Lean === m15Lean &&
    h1Trend.marketState !== "RANGING" &&
    h1Trend.marketState !== "INSUFFICIENT_DATA" &&
    m15Trend.marketState !== "RANGING" &&
    m15Trend.marketState !== "INSUFFICIENT_DATA";
  const structureAligned =
    h1Trend.structure === (bias === "BUY" ? "HH-HL" : "LH-LL") &&
    m15Trend.structure === (bias === "BUY" ? "HH-HL" : "LH-LL");

  // Separate ADX strength, DI direction, slope, and overall DMI alignment.
  // ADX measures strength; DI+/DI- supplies direction. Accept either H1 or M15
  // strength without pretending that strength alone proves direction.
  const ADX_SUPPORT_MIN = 15;
  const ADX_SLOPE_MIN = -4;
  const h1AdxStrengthOk = h1Trend.adx >= ADX_SUPPORT_MIN;
  const m15AdxStrengthOk = m15Trend.adx >= ADX_SUPPORT_MIN;
  const h1AdxSlopeOk = h1Trend.adxSlope > ADX_SLOPE_MIN;
  const m15AdxSlopeOk = m15Trend.adxSlope > ADX_SLOPE_MIN;
  const h1StrengthOk = h1AdxStrengthOk && h1AdxSlopeOk;
  const m15StrengthOk = m15AdxStrengthOk && m15AdxSlopeOk;
  const h1DiPlusDominant = h1Trend.diPlus > h1Trend.diMinus;
  const h1DiMinusDominant = h1Trend.diMinus > h1Trend.diPlus;
  const m15DiPlusDominant = m15Trend.diPlus > m15Trend.diMinus;
  const m15DiMinusDominant = m15Trend.diMinus > m15Trend.diPlus;
  const h1DiDirectionOk = bias === "BUY" ? h1DiPlusDominant : h1DiMinusDominant;
  const m15DiDirectionOk = bias === "BUY" ? m15DiPlusDominant : m15DiMinusDominant;
  const diDirectionOk = h1DiDirectionOk || m15DiDirectionOk;
  const adxStrengthOk = h1AdxStrengthOk || m15AdxStrengthOk;
  const adxSlopeOk = h1AdxSlopeOk || m15AdxSlopeOk;
  const diDirectionSource = h1DiDirectionOk ? "H1" : m15DiDirectionOk ? "M15" : "NONE";
  const h1DmiAligned = h1StrengthOk && h1DiDirectionOk;
  const m15DmiAligned = m15StrengthOk && m15DiDirectionOk;
  const dmiAligned = h1DmiAligned || m15DmiAligned;
  const newsControlled = newsRisk.riskScore < 35 && newsRisk.status === "CLEAR";
  const newsRiskScore = Number.isFinite(newsRisk.riskScore)
    ? Math.max(0, Math.min(100, newsRisk.riskScore))
    : 100;

  const valueZone = checkNearValueZone(candles, bias, atr);
  const confirmation = checkConfirmationCandle(candles, bias);
  const healthyMomentum = checkHealthyMomentum(candles, bias, atr);
  const momentumCandle = checkMomentumCandle(candles, bias);
  const momentum = healthyMomentum && momentumCandle;
  const riskReward = Number.isFinite(plannedRiskReward) && plannedRiskReward >= 1.5;

  const rawChecklist: ChecklistItem[] = [
    {
      label: "Alignment H1/M15",
      passed: timeframeAlignedForScore,
      weight: 0.20,
      actualValue: `H1 ${h1Lean} ${h1Trend.marketState}; M15 ${m15Lean} ${m15Trend.marketState}`,
      requiredThreshold: "arah sama; TRENDING/TRANSITION (RANGING/INSUFFICIENT_DATA tidak); READY tetap strict TRENDING",
      reason: timeframeAlignedForScore ? "Arah H1/M15 searah." : "Arah/state H1/M15 tidak memberi alignment.",
      timeframe: "H1+M15",
    },
    {
      label: "Struktur HH-HL/LH-LL",
      passed: structureAligned,
      weight: 0.15,
      actualValue: `H1 ${h1Trend.structure}; M15 ${m15Trend.structure}`,
      requiredThreshold: bias === "BUY" ? "H1+M15 HH-HL" : "H1+M15 LH-LL",
      reason: structureAligned ? "Struktur swing mendukung arah." : "Struktur swing belum mendukung penuh atau konflik.",
      timeframe: "H1+M15",
    },
    {
      label: "DMI + ADX Mendukung",
      passed: dmiAligned,
      weight: 0.15,
      actualValue:
        `H1 ADX ${h1Trend.adx} DI+ ${h1Trend.diPlus} DI- ${h1Trend.diMinus} slope ${h1Trend.adxSlope}; ` +
        `M15 ADX ${m15Trend.adx} DI+ ${m15Trend.diPlus} DI- ${m15Trend.diMinus} slope ${m15Trend.adxSlope}`,
      requiredThreshold:
        `ADX >= ${ADX_SUPPORT_MIN}; slope > ${ADX_SLOPE_MIN}; ` +
        (bias === "BUY" ? "DI+ > DI-" : "DI- > DI+") + " pada H1 atau M15",
      reason: dmiAligned
        ? "ADX + slope + arah DI mendukung pada minimal satu timeframe."
        : `ADXStrength=${adxStrengthOk}; DI=${diDirectionOk}; slope=${adxSlopeOk}; per-timeframe strength=${h1StrengthOk || m15StrengthOk}.`,
      timeframe: "H1/M15",
      components: {
        adxStrengthOk,
        diDirectionOk,
        diDirectionSource,
        adxSlopeOk,
        h1StrengthOk,
        m15StrengthOk,
        h1AdxStrengthOk,
        h1AdxSlopeOk,
        h1DiPlusDominant,
        h1DiMinusDominant,
        m15AdxStrengthOk,
        m15AdxSlopeOk,
        m15DiPlusDominant,
        m15DiMinusDominant,
      },
    },
    {
      label: "Harga di Value Zone",
      passed: valueZone,
      weight: 0.13,
      actualValue: valueZone ? "near EMA20 / recent swing" : "outside value zone",
      requiredThreshold: "EMA20 1ATR; BUY recent swing-low bounce / SELL recent swing-high rejection",
      reason: valueZone ? "Harga mendekati value zone." : "Harga belum mendekati value zone.",
      timeframe: "M15",
    },
    {
      label: "Confirmation Candle",
      passed: confirmation,
      weight: 0.13,
      actualValue: confirmation ? "confirmed directional closed candle" : "no strong confirmation in last 2",
      requiredThreshold: "last 2 closed; bodyRatio >= 0.45; close near extreme; directional body",
      reason: confirmation ? "Candle konfirmasi kuat." : "Candle konfirmasi belum kuat.",
      timeframe: "M15",
    },
    {
      label: "Momentum Sehat",
      passed: momentum,
      weight: 0.09,
      actualValue: `healthyMomentum=${healthyMomentum}; momentumCandle=${momentumCandle}`,
      requiredThreshold: "healthy recent range + >=2 directional + momentum candle; last-body ratio >= 0.35; strong body >= 0.55",
      reason: momentum ? "Momentum sehat." : "Momentum belum sehat.",
      timeframe: "M15 last 5",
      components: { healthyMomentum, momentumCandle },
    },
    {
      label: "Risk Reward Bagus",
      passed: riskReward,
      weight: 0.05,
      actualValue: Number.isFinite(plannedRiskReward) ? Number(plannedRiskReward.toFixed(2)) : "NOT_AVAILABLE",
      requiredThreshold: "planned entry -> TP2 RR >= 1.5",
      reason: riskReward ? "RR rencana memenuhi 1:1.5." : "RR rencana di bawah 1:1.5 atau tidak tersedia.",
      timeframe: "setup",
    },
    {
      label: "Risiko Berita Rendah",
      passed: newsControlled,
      weight: 0.10,
      actualValue: `${Number.isFinite(newsRisk.riskScore) ? newsRisk.riskScore : "NOT_AVAILABLE"}; ${newsRisk.status}`,
      requiredThreshold: "checklist passed: riskScore < 35 + CLEAR; overall news uses continuous riskScore",
      reason: newsControlled ? "Risiko berita rendah." : `Berita: ${newsRisk.status}; riskScore=${newsRisk.riskScore}.`,
      timeframe: "session news",
    },
  ];

  // News is scored once, continuously by provider risk score. The checklist's
  // passed state is for display only; it is not subtracted a second time.
  const rawScore = rawChecklist.reduce((acc, item) => {
    if (item.label === "Risiko Berita Rendah") return acc + item.weight * (1 - newsRiskScore / 100);
    return acc + (item.passed ? item.weight : 0);
  }, 0);
  const checklist: ChecklistItem[] = rawChecklist.map((item) => {
    const contribution = !scoreAvailable
      ? 0
      : item.label === "Risiko Berita Rendah"
        ? item.weight * (1 - newsRiskScore / 100) * 100
        : item.passed ? item.weight * 100 : 0;
    return {
      ...item,
      scoreContribution: Number(contribution.toFixed(2)),
      maxContribution: Number((item.weight * 100).toFixed(2)),
    };
  });
  const score = scoreAvailable ? Math.max(0, Math.min(100, Math.round(rawScore * 100))) : 0;
  const level = scoreToLevel(score);
  const breakdown = scoreAvailable
    ? splitConfidenceScores(checklist)
    : { trendScore: 0, trendLevel: "Low" as const, entryScore: 0, entryLevel: "Low" as const };
  const scoreBreakdown = {
    checklistContributions: checklist.map((item) => ({
      label: item.label,
      passed: item.passed,
      contribution: item.scoreContribution ?? 0,
      maxContribution: item.maxContribution ?? Number((item.weight * 100).toFixed(2)),
    })),
    rawTotal: scoreAvailable ? Number((rawScore * 100).toFixed(4)) : 0,
    roundedScore: score,
    trendScore: breakdown.trendScore,
    entryScore: breakdown.entryScore,
    newsContribution: checklist.find((item) => item.label === "Risiko Berita Rendah")?.scoreContribution ?? 0,
    scoreAvailable,
  };
  const passedChecks = checklist.filter((item) => item.passed).map((item) => item.label);
  const failedChecks = checklist.filter((item) => !item.passed).map((item) => item.label);
  const missingChecks = scoreAvailable ? [] : failedChecks;
  const reasons = checklist.map((item) => `${item.passed ? "LULUS" : "GAGAL"} ${item.label}: ${item.reason ?? ""}`);
  // Deprecated compatibility field: the score is advisory and never a hard gate.
  const tradeAllowed = true;

  const checkPassed = (label: string) => checklist.find((item) => item.label === label)?.passed ?? false;
  const warnings = [
    !scoreAvailable ? "INSUFFICIENT_DATA: H1/M15 belum cukup; score tidak dinyatakan tersedia" : "",
    !timeframeAlignedStrict ? "arah/state H1-M15 belum selaras" : "",
    !structureAligned ? "struktur swing belum mendukung penuh" : "",
    !dmiAligned ? "DMI/ADX belum mendukung penuh" : "",
    !checkPassed("Harga di Value Zone") ? "harga belum dekat zona value" : "",
    !checkPassed("Confirmation Candle") ? "candle konfirmasi belum kuat" : "",
    !checkPassed("Risk Reward Bagus") ? "RR rencana di bawah 1:1.5" : "",
    newsRisk.status === "HIGH_RISK" ? `risiko berita tinggi: ${newsRisk.headline}` : "",
    newsRisk.status === "CAUTION" ? `risiko berita sedang: ${newsRisk.headline}` : "",
    newsRisk.status === "UNAVAILABLE" ? "data berita tidak lengkap; skor disesuaikan" : "",
  ].filter(Boolean);

  return {
    score,
    confluenceScore: score,
    level,
    confluenceLevel: level,
    scoreAvailable,
    scoreType: "confluence",
    probabilityCalibrated: false,
    dataQuality: scoreAvailable ? "OK" : "INSUFFICIENT_DATA",
    ...breakdown,
    checklist,
    scoreBreakdown,
    passedChecks,
    failedChecks,
    missingChecks,
    reasons,
    warnings,
    evidence: {
      h1Direction: h1Trend.direction,
      m15Direction: m15Trend.direction,
      h1Lean,
      m15Lean,
      planDirection: plan.direction,
      planDirectionValid: plan.valid,
      planDirectionSource: plan.source,
      planDirectionConflict: plan.conflict,
      h1State: h1Trend.marketState,
      m15State: m15Trend.marketState,
      h1Structure: h1Trend.structure,
      m15Structure: m15Trend.structure,
      h1StructureDirection: h1Trend.evidence?.structureDirection ?? null,
      m15StructureDirection: m15Trend.evidence?.structureDirection ?? null,
      h1EmaDirection: h1Trend.evidence?.emaDirection ?? null,
      m15EmaDirection: m15Trend.evidence?.emaDirection ?? null,
      h1MomentumDirection: h1Trend.evidence?.momentumDirection ?? null,
      m15MomentumDirection: m15Trend.evidence?.momentumDirection ?? null,
      h1DmiDirection: h1Trend.evidence?.dmiDirection ?? null,
      m15DmiDirection: m15Trend.evidence?.dmiDirection ?? null,
      hardConflictH1: h1Trend.hardConflict ?? h1Trend.evidence?.hardConflict ?? false,
      hardConflictM15: m15Trend.hardConflict ?? m15Trend.evidence?.hardConflict ?? false,
      adxStrengthOk,
      diDirectionOk,
      diDirectionSource,
      adxSlopeOk,
      newsRiskScore,
      newsStatus: newsRisk.status,
    },
    timeframeAligned: timeframeAlignedStrict,
    tradeAllowed,
    note: scoreAvailable
      ? `Skor konfluensi ${pair}: ${score}/100 (tren ${breakdown.trendScore}/100, kualitas entry ${breakdown.entryScore}/100; heuristik, bukan probabilitas menang; tidak terkalibrasi). Ini peringatan saja—sistem tidak memblokir setup.${warnings.length > 0 ? ` Perlu diperhatikan: ${warnings.join("; ")}.` : " Tidak ada peringatan utama; tetap kelola risiko."}`
      : `Skor konfluensi ${pair} tidak tersedia: INSUFFICIENT_DATA. Nilai score=0 kompatibilitas, bukan pembacaan pasar; sistem tidak memblokir setup.`,
  };
}
