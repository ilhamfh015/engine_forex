/**
 * TradeSetupService
 *
 * Produces a plan, not a blind market order:
 *   - entry zone around the M15 EMA20/value area
 *   - stop beyond the latest confirmed structural swing plus ATR buffer
 *   - TP1/TP2/TP3 up to 1R/2R/3R, capped by the nearest opposing swing
 *
 * Readiness labels are advisory only: no market or news condition suppresses
 * the setup or blocks the response.
 */

import type { Candle } from "./TwelveDataService.js";
import {
  calcATR,
  calcEMA,
  findSwingHighPoints,
  findSwingHighs,
  findSwingLowPoints,
  findSwingLows,
  PIP_SIZE,
  PRICE_DECIMALS,
} from "./TwelveDataService.js";
import type { MarketState, TrendDirection, TrendLean } from "./MarketStructureService.js";
import type { ChecklistItem } from "./EntryConfidenceService.js";
import type { NewsRiskStatus } from "./NewsService.js";

export type { ChecklistItem } from "./EntryConfidenceService.js";

export type TradeSetupStatus = "READY" | "WAIT" | "CAUTION";

export interface TradeSetup {
  direction: TrendDirection;
  status: TradeSetupStatus;
  statusReason: string;
  currentPrice: number;
  entryZoneMin: number;
  entryZoneMax: number;
  entryPrice: number;
  entryZoneLabel: string;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number;
  /** Planned reward/risk from entry to TP1; riskRewardRatio remains TP2 for compatibility. */
  riskRewardRatioTp1: number;
  riskRewardRatioTp2: number;
  riskRewardRatioTp3: number;
  riskRewardRatio: number;
  riskPoints: number;
  pipSize: number;
  /** Planned risk distance in ATR multiples at plan time. */
  riskAtr?: number;
  /** Structural stop was wider than the ATR cap and was tightened. */
  riskCapped?: boolean;
}

export interface SetupAdvisory {
  score: number;
  timeframeAligned: boolean;
  checklist: ChecklistItem[];
  newsStatus: NewsRiskStatus;
  /** False when H1/M15 have no trustworthy, non-conflicting lean. Never blocks a plan. */
  directionValid?: boolean;
}

export interface BuildTradeSetupOptions {
  /** Higher-timeframe candles used for realistic TP structure. */
  h1Candles?: Candle[];
  /** From selectPlanDirection(); false keeps the plan in WAIT. */
  directionValid?: boolean;
  h1Lean?: TrendLean;
  m15Lean?: TrendLean;
  h1Structure?: string;
}

/**
 * Keep the plan visible in every market state. Statuses describe risk/readiness
 * for the user; they are not execution gates.
 */
export function applySetupAdvisory(setup: TradeSetup, advisory: SetupAdvisory): TradeSetup {
  const check = (label: string) => advisory.checklist.find((item) => item.label === label)?.passed ?? false;
  const inZone = setup.currentPrice >= setup.entryZoneMin && setup.currentPrice <= setup.entryZoneMax;
  const confirmation = check("Confirmation Candle");
  const rr = check("Risk Reward Bagus");
  const directionOk = advisory.directionValid !== false;
  const coreChecks = [
    advisory.timeframeAligned,
    check("Struktur HH-HL/LH-LL"),
    check("DMI + ADX Mendukung"),
    rr,
  ];

  // Market/news context is advisory: it should never suppress the directional
  // plan. We still return WAIT when the user isn't at the planned entry
  // zone, lacks candle confirmation, or has no trustworthy direction, but we
  // do NOT downgrade readiness because of newsStatus/overall advisory.score.
  const status: TradeSetupStatus = !directionOk || !inZone || !confirmation
    ? "WAIT"
    : coreChecks.some((passed) => !passed)
      ? "CAUTION"
      : "READY";

  const warnings = [
    !directionOk ? "arah H1/M15 belum punya konsensus multi-faktor" : "",
    !advisory.timeframeAligned ? "H1/M15 belum searah dan sama-sama trending" : "",
    !check("Struktur HH-HL/LH-LL") ? "struktur swing belum mendukung penuh" : "",
    !check("DMI + ADX Mendukung") ? "DMI/ADX belum mendukung penuh" : "",
    !confirmation ? "tunggu candle konfirmasi yang lebih jelas" : "",
    !rr ? "RR rencana di bawah 1:1.5" : "",
    advisory.newsStatus === "HIGH_RISK" ? "risiko berita tinggi mengurangi skor, bukan memblokir setup" : "",
    advisory.newsStatus === "CAUTION" ? "ada risiko berita sedang" : "",
    advisory.newsStatus === "UNAVAILABLE" ? "data berita tidak lengkap; skor disesuaikan" : "",
    advisory.score < 70 ? `skor konfluensi ${advisory.score}/100` : "",
  ].filter(Boolean);

  const statusReason = status === "READY"
    ? [
        "Konfluensi dan konfirmasi memadai. Ini tetap rekomendasi, bukan eksekusi otomatis.",
        warnings.length > 0 ? `Perlu diperhatikan: ${warnings.join("; ")}.` : "",
      ].filter(Boolean).join(" ")
    : [
        !inZone ? "Harga di luar zona entry ideal" : "",
        warnings.join("; "),
        "Peringatan ini tidak memblokir setup.",
      ].filter(Boolean).join(". ");

  return {
    ...setup,
    status,
    statusReason,
    entryZoneLabel: !directionOk
      ? "WAIT — ARAH BELUM VALID"
      : status === "READY"
        ? "READY — RENCANA TERKONFIRMASI"
        : status === "CAUTION"
          ? "CAUTION — REVIEW RISIKO"
          : "WAIT — TUNGGU ZONA/KONFIRMASI",
  };
}

export function buildTradeSetup(
  pair: string,
  direction: TrendDirection,
  candles: Candle[],
  h1State: MarketState,
  m15State: MarketState,
  m15Direction: TrendLean,
  options: BuildTradeSetupOptions = {},
): TradeSetup {
  if (candles.length < 10) throw new Error("Not enough candles for a trade setup");

  const n = candles.length;
  const currentPrice = candles[n - 1].close;
  const atr = Math.max(calcATR(candles, 14), Number.EPSILON);
  const ema20 = calcEMA(candles, 20).at(-1)!;
  const decimals = PRICE_DECIMALS[pair] ?? 5;
  const pipSize = PIP_SIZE[pair] ?? 0.0001;
  const fix = (value: number) => Number(value.toFixed(decimals));

  const swingHighs = findSwingHighs(candles, 2, atr, 0.25);
  const swingLows = findSwingLows(candles, 2, atr, 0.25);
  const lastSwingLow = swingLows.at(-1);
  const lastSwingHigh = swingHighs.at(-1);

  // Entry zone = EMA20 value area, extended toward a nearby confirmed
  // support/resistance so a normal pullback can fill the limit instead of
  // requiring price to touch the EMA exactly. The zone is capped at 1.2 ATR
  // from EMA20 so it never turns into "entry anywhere".
  const MAX_PULLBACK_ATR = 1.2;
  const buyBaseMin = ema20 - 0.35 * atr;
  const buyBaseMax = ema20 + 0.15 * atr;
  const sellBaseMin = ema20 - 0.15 * atr;
  const sellBaseMax = ema20 + 0.35 * atr;
  let entryZoneMin: number;
  let entryZoneMax: number;

  if (direction === "BUY") {
    const supportFloor = lastSwingLow !== undefined && lastSwingLow > ema20 - MAX_PULLBACK_ATR * atr
      ? lastSwingLow + 0.1 * atr
      : undefined;
    entryZoneMin = fix(Math.max(
      ema20 - MAX_PULLBACK_ATR * atr,
      Math.min(buyBaseMin, supportFloor ?? buyBaseMin),
    ));
    entryZoneMax = fix(buyBaseMax);
  } else {
    const resistanceCap = lastSwingHigh !== undefined && lastSwingHigh < ema20 + MAX_PULLBACK_ATR * atr
      ? lastSwingHigh - 0.1 * atr
      : undefined;
    entryZoneMin = fix(sellBaseMin);
    entryZoneMax = fix(Math.min(
      ema20 + MAX_PULLBACK_ATR * atr,
      Math.max(sellBaseMax, resistanceCap ?? sellBaseMax),
    ));
  }

  // Defensive fallback: rounding or degenerate data must not invert the zone.
  if (!(entryZoneMax > entryZoneMin)) {
    entryZoneMin = fix(direction === "BUY" ? buyBaseMin : sellBaseMin);
    entryZoneMax = fix(direction === "BUY" ? buyBaseMax : sellBaseMax);
  }

  // Favour the better half of the zone slightly: a BUY fills a little lower,
  // a SELL fills a little higher, improving planned RR without chasing price.
  const entryPrice = fix(
    direction === "BUY"
      ? entryZoneMin + 0.45 * (entryZoneMax - entryZoneMin)
      : entryZoneMax - 0.45 * (entryZoneMax - entryZoneMin),
  );

  // Structural invalidation. If no confirmed swing exists, use a conservative
  // ATR fallback rather than inventing a precise support/resistance level.
  const structuralStop = direction === "BUY"
    ? Math.min(entryZoneMin - 0.2 * atr, (lastSwingLow ?? entryZoneMin - 0.6 * atr) - 0.2 * atr)
    : Math.max(entryZoneMax + 0.2 * atr, (lastSwingHigh ?? entryZoneMax + 0.6 * atr) + 0.2 * atr);

  // Stop distance is clamped so every plan has a meaningful but bounded risk.
  // A structure stop wider than 1.8 ATR is tightened and flagged, because an
  // oversized stop silently destroys the planned reward/risk.
  const MIN_RISK_ATR = 0.6;
  const MAX_RISK_ATR = 1.8;
  const stopDistance = direction === "BUY" ? entryPrice - structuralStop : structuralStop - entryPrice;
  let stopLoss: number;
  let riskCapped = false;
  if (!(stopDistance > 0) || stopDistance < MIN_RISK_ATR * atr) {
    stopLoss = direction === "BUY" ? entryPrice - MIN_RISK_ATR * atr : entryPrice + MIN_RISK_ATR * atr;
  } else if (stopDistance > MAX_RISK_ATR * atr) {
    stopLoss = direction === "BUY" ? entryPrice - MAX_RISK_ATR * atr : entryPrice + MAX_RISK_ATR * atr;
    riskCapped = true;
  } else {
    stopLoss = structuralStop;
  }
  stopLoss = fix(stopLoss);
  const risk = Math.abs(entryPrice - stopLoss);

  const scanReference = direction === "BUY"
    ? Math.max(entryPrice, currentPrice)
    : Math.min(entryPrice, currentPrice);
  const epsilon = 1e-12;

  // TP structure uses confirmed major M15 pivots plus H1 pivots when supplied.
  // Minor M15 noise is ignored so a single small swing cannot collapse TP2/TP3.
  const majorHighs = findSwingHighs(candles, 3, atr, 0.45);
  const majorLows = findSwingLows(candles, 3, atr, 0.45);
  const h1Levels: number[] = [];
  if (options.h1Candles && options.h1Candles.length >= 20) {
    const h1Atr = Math.max(calcATR(options.h1Candles, 14), Number.EPSILON);
    if (direction === "BUY") {
      h1Levels.push(...findSwingHighPoints(options.h1Candles, 2, h1Atr, 0.4).map((point) => point.price));
    } else {
      h1Levels.push(...findSwingLowPoints(options.h1Candles, 2, h1Atr, 0.4).map((point) => point.price));
    }
  }

  const opposingLevels = direction === "BUY"
    ? [...majorHighs, ...h1Levels]
      .filter((level) => level > scanReference + epsilon)
      .sort((a, b) => a - b)
    : [...majorLows, ...h1Levels]
      .filter((level) => level < scanReference - epsilon)
      .sort((a, b) => b - a);

  // TP1 is always the planned 1R so a first target exists even in noisy
  // structure. TP2/TP3 may be capped by structure, but only when the level is
  // at least 0.35R beyond the previous target. Otherwise the raw target wins.
  const minimumTargetSpacing = 0.35 * risk;
  const targets: number[] = [];
  let previousTarget = entryPrice;
  for (let multiple = 1; multiple <= 3; multiple += 1) {
    const rawTarget = direction === "BUY"
      ? entryPrice + multiple * risk
      : entryPrice - multiple * risk;
    let target = rawTarget;

    if (multiple > 1) {
      const blockingLevel = opposingLevels.find((level) => direction === "BUY"
        ? level >= previousTarget + minimumTargetSpacing && level < rawTarget - epsilon
        : level <= previousTarget - minimumTargetSpacing && level > rawTarget + epsilon);
      if (blockingLevel !== undefined) target = blockingLevel;

      const spacing = direction === "BUY" ? target - previousTarget : previousTarget - target;
      if (spacing < minimumTargetSpacing) target = rawTarget;
    }

    targets.push(fix(target));
    previousTarget = target;
  }

  const [tp1, tp2, tp3] = targets;
  const rewardRisk = (target: number) => Number(
    ((direction === "BUY" ? target - entryPrice : entryPrice - target) / risk).toFixed(2),
  );

  const riskRewardRatioTp1 = rewardRisk(tp1);
  const riskRewardRatioTp2 = rewardRisk(tp2);
  const riskRewardRatioTp3 = rewardRisk(tp3);
  // Backward-compatible name: RR describes entry midpoint to TP2.
  const riskRewardRatio = riskRewardRatioTp2;

  const m15Lean: TrendLean = options.m15Lean ?? m15Direction;
  const h1Lean: TrendLean = options.h1Lean ?? direction;
  const directionValid = options.directionValid ?? true;
  const htfStructureOpposes =
    options.h1Structure === (direction === "BUY" ? "LH-LL" : "HH-HL");
  const aligned =
    directionValid &&
    h1State === "TRENDING" &&
    m15State === "TRENDING" &&
    h1Lean === direction &&
    m15Lean === direction;
  const inZone = currentPrice >= entryZoneMin && currentPrice <= entryZoneMax;
  let status: TradeSetupStatus;
  let statusReason: string;

  if (!directionValid) {
    status = "WAIT";
    statusReason = "Arah H1/M15 belum punya konsensus multi-faktor. Rencana ini referensi saja; tunggu struktur, EMA, dan DMI kembali searah.";
  } else if (!aligned) {
    status = "CAUTION";
    statusReason = "H1 dan M15 belum sama-sama trending dan searah. Rencana tetap ditampilkan dengan skor/peringatan.";
  } else if (htfStructureOpposes) {
    status = "CAUTION";
    statusReason = "Struktur H1 masih berlawanan dengan arah rencana. Tunggu perbaikan struktur atau kurangi ukuran posisi.";
  } else if (inZone) {
    status = "READY";
    statusReason = "Harga berada di zona value. Periksa konfirmasi candle serta semua peringatan.";
  } else {
    status = "WAIT";
    statusReason = direction === "BUY"
      ? "Harga terlalu jauh di atas zona value. Tunggu pullback ke area entry."
      : "Harga terlalu jauh di bawah zona value. Tunggu rally ke area entry.";
  }
  if (riskCapped) {
    statusReason += " Stop struktural lebih lebar dari 1.8 ATR sehingga dipangkas; periksa apakah level stop masih masuk akal.";
  }

  return {
    direction,
    status,
    statusReason,
    currentPrice: fix(currentPrice),
    entryZoneMin,
    entryZoneMax,
    entryPrice,
    entryZoneLabel: status === "CAUTION"
      ? "CAUTION — REVIEW KONFLUENSI"
      : status === "READY"
        ? "READY — REVIEW KONFIRMASI"
        : !directionValid
          ? "WAIT — ARAH BELUM VALID"
          : direction === "BUY"
            ? "WAIT — TUNGGU PULLBACK"
            : "WAIT — TUNGGU RALLY",
    stopLoss,
    tp1,
    tp2,
    tp3,
    riskRewardRatioTp1,
    riskRewardRatioTp2,
    riskRewardRatioTp3,
    riskRewardRatio,
    riskPoints: fix(risk),
    pipSize,
    riskAtr: Number((risk / atr).toFixed(2)),
    riskCapped,
  };
}
