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
  findSwingHighs,
  findSwingLows,
  PIP_SIZE,
  PRICE_DECIMALS,
} from "./TwelveDataService.js";
import type { MarketState, TrendDirection } from "./MarketStructureService.js";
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
}

export interface SetupAdvisory {
  score: number;
  timeframeAligned: boolean;
  checklist: ChecklistItem[];
  newsStatus: NewsRiskStatus;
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
  const coreChecks = [
    advisory.timeframeAligned,
    check("Struktur HH-HL/LH-LL"),
    check("DMI + ADX Mendukung"),
    rr,
  ];

  // Market/news context is advisory: it should never suppress the directional
  // plan. We still return WAIT when the user isn't at the planned entry
  // zone or lacks candle confirmation, but we do NOT downgrade readiness
  // because of newsStatus/overall advisory.score.
  const status: TradeSetupStatus = !inZone || !confirmation
    ? "WAIT"
    : coreChecks.some((passed) => !passed)
      ? "CAUTION"
      : "READY";

  const warnings = [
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
    entryZoneLabel: status === "READY"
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
  m15Direction: TrendDirection,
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

  // The zone is deliberately narrow: a pullback around EMA20, not the entire
  // distance to a swing. This avoids presenting an entry that is already late.
  const entryZoneMin = direction === "BUY"
    ? fix(ema20 - 0.35 * atr)
    : fix(ema20 - 0.15 * atr);
  const entryZoneMax = direction === "BUY"
    ? fix(ema20 + 0.15 * atr)
    : fix(ema20 + 0.35 * atr);
  const entryPrice = fix((entryZoneMin + entryZoneMax) / 2);

  // Structural invalidation. If no confirmed swing exists, use a conservative
  // ATR fallback rather than inventing a precise support/resistance level.
  const structuralStop = direction === "BUY"
    ? fix(Math.min(entryZoneMin - 0.2 * atr, (lastSwingLow ?? entryZoneMin - atr) - 0.2 * atr))
    : fix(Math.max(entryZoneMax + 0.2 * atr, (lastSwingHigh ?? entryZoneMax + atr) + 0.2 * atr));

  const minimumRiskDistance = 0.6 * atr;
  const stopLoss = direction === "BUY"
    ? fix(Math.min(structuralStop, entryPrice - minimumRiskDistance))
    : fix(Math.max(structuralStop, entryPrice + minimumRiskDistance));
  const risk = Math.abs(entryPrice - stopLoss);

  const scanReference = direction === "BUY"
    ? Math.max(entryPrice, currentPrice)
    : Math.min(entryPrice, currentPrice);
  const epsilon = 1e-12;
  const opposingHighs = direction === "BUY"
    ? swingHighs.filter((high) => high > scanReference + epsilon).sort((a, b) => a - b)
    : [];
  const opposingLows = direction === "SELL"
    ? swingLows.filter((low) => low < scanReference - epsilon).sort((a, b) => b - a)
    : [];

  // Cap EACH target by blocking structure encountered before that target.
  // Reusing one nearest swing for TP1+TP2+TP3 collapses all targets together.
  // Levels between previous targets are scanned separately for every leg;
  // ordered output is preserved without inventing targets beyond structure.
  const targets: number[] = [];
  let previousTarget = entryPrice;
  for (let multiple = 1; multiple <= 3; multiple += 1) {
    const rawTarget = direction === "BUY"
      ? entryPrice + multiple * risk
      : entryPrice - multiple * risk;
    let blockingLevel: number | undefined;

    if (direction === "BUY") {
      blockingLevel = opposingHighs.find((level) =>
        level > previousTarget + epsilon &&
        level < rawTarget - epsilon
      );
    } else {
      blockingLevel = opposingLows.find((level) =>
        level < previousTarget - epsilon &&
        level > rawTarget + epsilon
      );
    }

    const target = blockingLevel ?? rawTarget;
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

  const aligned = h1State === "TRENDING" && m15State === "TRENDING" && direction === m15Direction;
  const inZone = currentPrice >= entryZoneMin && currentPrice <= entryZoneMax;
  let status: TradeSetupStatus;
  let statusReason: string;

  if (!aligned) {
    status = "CAUTION";
    statusReason = "H1 dan M15 belum sama-sama trending dan searah. Rencana tetap ditampilkan dengan skor/peringatan.";
  } else if (inZone) {
    status = "READY";
    statusReason = "Harga berada di zona value. Periksa konfirmasi candle serta semua peringatan.";
  } else {
    status = "WAIT";
    statusReason = direction === "BUY"
      ? "Harga terlalu jauh di atas zona value. Tunggu pullback ke area entry."
      : "Harga terlalu jauh di bawah zona value. Tunggu rally ke area entry.";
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
  };
}
