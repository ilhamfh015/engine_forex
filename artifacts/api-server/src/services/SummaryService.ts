/**
 * SummaryService
 *
 * Generates a human-readable market summary narrative
 * based on H1 trend, M15 trend, and entry confidence checklist.
 */

import type { TrendDirection, TrendLean } from "./MarketStructureService.js";
import type { MarketState } from "./MarketStructureService.js";
import type { ChecklistItem, ConfidenceLevel } from "./EntryConfidenceService.js";
import type { NewsRisk } from "./NewsService.js";

export interface MarketSummary {
  /** Legacy raw H1 scan direction; use `lean` + `tradableDirection`. */
  bias: TrendDirection;
  lean: TrendLean;
  /** Non-NONE only when H1 and M15 are confirmed and aligned. */
  tradableDirection: TrendLean;
  confidence: number;
  confidenceLevel: ConfidenceLevel;
  reason: string;
}

/**
 * Builds a multi-sentence reason string based on the analysis context.
 */
function buildReason(
  pair: string,
  h1Direction: TrendDirection,
  m15Direction: TrendDirection,
  checklist: ChecklistItem[],
  h1State: MarketState,
  m15State: MarketState,
  newsRisk: NewsRisk,
  h1Lean: TrendLean = h1Direction,
  m15Lean: TrendLean = m15Direction,
): string {
  void pair;
  const lines: string[] = [];
  const insufficientData = h1State === "INSUFFICIENT_DATA" || m15State === "INSUFFICIENT_DATA";
  const bothTrending = h1State === "TRENDING" && m15State === "TRENDING";
  const sameLean = h1Lean !== "NONE" && h1Lean === m15Lean;

  if (h1State !== "TRENDING" || m15State !== "TRENDING") {
    lines.push(`Perhatian: state tren belum kuat (H1 ${h1State}, M15 ${m15State}); ini konteks lean, bukan tren terkonfirmasi; skor konfluensi turun, setup tidak diblokir.`);
  }

  // Sentence 1: separate confirmed direction from mere lean/conflict.
  if (insufficientData) {
    lines.push(`Data tidak cukup untuk menilai trend; arah hanya sementara (H1 lean ${h1Lean}, M15 lean ${m15Lean}), bukan tren terkonfirmasi.`);
  } else if (sameLean && bothTrending) {
    lines.push(`Trend H1 dan M15 sama-sama ${h1Lean}. Konfluensi timeframe terkonfirmasi.`);
  } else if (sameLean) {
    lines.push(`Lean H1 dan M15 sama-sama ${h1Lean}, tetapi belum sama-sama TRENDING; ini bukan trend terkonfirmasi.`);
  } else if (h1Lean === "NONE" && m15Lean === "NONE") {
    lines.push("Tidak ada arah konsensus H1/M15; kondisi ranging, transisi, atau konflik tidak memberi sinyal trend.");
  } else if (h1Lean === "NONE" || m15Lean === "NONE") {
    lines.push(`Arah belum jelas: H1 lean ${h1Lean}; M15 lean ${m15Lean}; satu timeframe tidak memiliki konsensus.`);
  } else {
    lines.push(`Lean H1 ${h1Lean}; M15 ${m15Lean}; kedua timeframe tidak searah. Skor alignment lebih rendah.`);
  }

  // Sentence 2: price position context
  const inValueZone = checklist.find((c) => c.label === "Harga di Value Zone");
  if (inValueZone?.passed) {
    lines.push(`Harga mendekati value zone (EMA21 atau swing relevan); arah utama ${h1Lean === "NONE" ? h1Direction : h1Lean}.`);
  } else {
    lines.push(`Harga belum mencapai zona entry ideal. Tunggu retracement lebih dalam.`);
  }

  // Sentence 3: candle confirmation
  const confirmation = checklist.find((c) => c.label.includes("Confirmation"));
  if (confirmation?.passed) {
    const direction = h1Lean === "NONE" ? h1Direction : h1Lean;
    lines.push(`Salah satu dari 2 candle M15 tertutup terakhir konfirmasi arah ${direction}.`);
  } else {
    lines.push(`Belum ada konfirmasi candle yang kuat pada level ini.`);
  }

  // Sentence 4: risk/reward
  const rr = checklist.find((c) => c.label.includes("Risk Reward"));
  const actualRR = rr?.actualValue ?? "tidak tersedia";
  if (rr?.passed) {
    lines.push(`RR rencana ${actualRR} memenuhi acuan 1:1.5 (target rencana TP2).`);
  } else if (actualRR === "tidak tersedia" || actualRR === "NOT_AVAILABLE") {
    lines.push(`RR rencana tidak tersedia; faktor ini menurunkan skor.`);
  } else {
    lines.push(`RR rencana ${actualRR} di bawah acuan 1:1.5; faktor ini menurunkan skor.`);
  }

  if (newsRisk.status === "HIGH_RISK") {
    lines.push(`Risiko berita tinggi (mengurangi skor, bukan memblokir setup): ${newsRisk.headline}`);
  } else if (newsRisk.status === "CAUTION") {
    lines.push(`Risiko berita sedang: ${newsRisk.headline}`);
  } else if (newsRisk.status === "UNAVAILABLE") {
    lines.push("Data berita tidak lengkap; skor disesuaikan dan rencana tetap ditampilkan.");
  } else {
    lines.push("Tidak ada risiko berita utama yang terdeteksi pada sumber yang diperiksa.");
  }

  return lines.join(" ");
}

/**
 * Generates the full market summary for a given analysis context.
 *
 * @param pair - Currency pair string
 * @param h1Direction - Trend on H1
 * @param m15Direction - Trend on M15
 * @param confidence - Numeric confidence score 0-100
 * @param confidenceLevel - "High" | "Medium" | "Low"
 * @param checklist - Array of entry checklist items
 */
export function generateSummary(
  pair: string,
  h1Direction: TrendDirection,
  m15Direction: TrendDirection,
  confidence: number,
  confidenceLevel: ConfidenceLevel,
  checklist: ChecklistItem[],
  h1State: MarketState = "TRENDING",
  m15State: MarketState = "TRENDING",
  newsRisk: NewsRisk = {
    status: "CLEAR",
    riskScore: 0,
    headline: "Tidak ada headline relevan terbaru.",
    source: "internal",
    fetchedAt: new Date(0).toISOString(),
    windowMinutes: 180,
    items: [],
    upcomingEvents: [],
  },
  h1Lean: TrendLean = h1Direction,
  m15Lean: TrendLean = m15Direction,
): MarketSummary {
  const bias: TrendDirection = h1Direction;
  const bothTrending = h1State === "TRENDING" && m15State === "TRENDING";
  const tradableDirection: TrendLean = bothTrending && h1Lean !== "NONE" && h1Lean === m15Lean
    ? h1Lean
    : "NONE";

  return {
    bias,
    lean: h1Lean,
    tradableDirection,
    confidence,
    confidenceLevel,
    reason: buildReason(
      pair,
      h1Direction,
      m15Direction,
      checklist,
      h1State,
      m15State,
      newsRisk,
      h1Lean,
      m15Lean,
    ),
  };
}
