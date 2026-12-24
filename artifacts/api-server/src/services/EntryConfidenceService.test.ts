import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateConfidence,
  GREEN_SCORE_THRESHOLD,
  ENTRY_READY_SCORE_THRESHOLD,
  isEntryReady,
  isGreen,
  splitConfidenceScores,
  type ChecklistItem,
} from "./EntryConfidenceService.js";
import type { TrendData } from "./MarketStructureService.js";
import type { NewsRisk } from "./NewsService.js";
import type { Candle } from "./TwelveDataService.js";

const TREND_WEIGHTS: Record<string, number> = {
  "Alignment H1/M15": 0.2,
  "Struktur HH-HL/LH-LL": 0.15,
  "DMI + ADX Mendukung": 0.15,
};

const ENTRY_WEIGHTS: Record<string, number> = {
  "Harga di Value Zone": 0.13,
  "Confirmation Candle": 0.13,
  "Momentum Sehat": 0.09,
  "Risk Reward Bagus": 0.05,
};

function item(label: string, passed: boolean): ChecklistItem {
  return { label, passed, weight: TREND_WEIGHTS[label] ?? ENTRY_WEIGHTS[label] ?? 0.1 };
}

function checklist(trendPassed: boolean, entryPassed: boolean): ChecklistItem[] {
  return [
    item("Alignment H1/M15", trendPassed),
    item("Struktur HH-HL/LH-LL", trendPassed),
    item("DMI + ADX Mendukung", trendPassed),
    item("Harga di Value Zone", entryPassed),
    item("Confirmation Candle", entryPassed),
    item("Momentum Sehat", entryPassed),
    item("Risk Reward Bagus", entryPassed),
    item("Risiko Berita Rendah", true),
  ];
}

function trendData(overrides: Partial<TrendData> = {}): TrendData {
  return {
    direction: "BUY",
    structure: "HH-HL",
    explanation: "test",
    strength: "strong",
    marketState: "TRENDING",
    rsi: 55,
    adx: 28,
    diPlus: 25,
    diMinus: 12,
    adxSlope: 1,
    emaFast: 1.1,
    emaSlow: 1.05,
    currentPrice: 1.12,
    candleTime: "2026-12-05T10:00:00.000Z",
    ...overrides,
  };
}

function candles(count = 60): Candle[] {
  return Array.from({ length: count }, (_, index) => {
    const base = 1 + index * 0.002;
    return {
      datetime: new Date(Date.UTC(2026, 11, 5, 10, index * 15)).toISOString(),
      open: base,
      high: base + 0.0015,
      low: base - 0.0005,
      close: base + 0.001,
      volume: 10,
    };
  });
}

const news: NewsRisk = {
  status: "CLEAR",
  riskScore: 0,
  headline: "test",
  source: "test",
  fetchedAt: "2026-12-05T10:00:00.000Z",
  windowMinutes: 180,
  items: [],
  upcomingEvents: [],
};

test("splitConfidenceScores normalises trend and entry independently", () => {
  const trendOnly = splitConfidenceScores(checklist(true, false));
  assert.equal(trendOnly.trendScore, 100);
  assert.equal(trendOnly.entryScore, 0);
  assert.equal(trendOnly.trendLevel, "High");
  assert.equal(trendOnly.entryLevel, "Low");
});

test("splitConfidenceScores can show a strong entry with a weak trend", () => {
  const entryOnly = splitConfidenceScores(checklist(false, true));
  assert.equal(entryOnly.trendScore, 0);
  assert.equal(entryOnly.entryScore, 100);
  assert.equal(entryOnly.trendLevel, "Low");
  assert.equal(entryOnly.entryLevel, "High");
});

test("splitConfidenceScores gives partial credit inside each group", () => {
  const mixed = splitConfidenceScores([
    item("Alignment H1/M15", true),
    item("Struktur HH-HL/LH-LL", true),
    item("DMI + ADX Mendukung", false),
    item("Harga di Value Zone", true),
    item("Confirmation Candle", false),
    item("Momentum Sehat", false),
    item("Risk Reward Bagus", true),
    item("Risiko Berita Rendah", true),
  ]);

  assert.equal(mixed.trendScore, 70); // (0.20 + 0.15) / 0.50
  assert.equal(mixed.entryScore, 45); // (0.13 + 0.05) / 0.40 = 45%
});

test("calculateConfidence exposes both scores and keeps the overall score", () => {
  const result = calculateConfidence(
    "EURUSD",
    trendData(),
    trendData(),
    candles(),
    2,
    news,
  );
  const breakdown = splitConfidenceScores(result.checklist);

  assert.equal(result.trendScore, breakdown.trendScore);
  assert.equal(result.trendLevel, breakdown.trendLevel);
  assert.equal(result.entryScore, breakdown.entryScore);
  assert.equal(result.entryLevel, breakdown.entryLevel);
  assert.ok(result.score >= 0 && result.score <= 100);
  assert.match(result.note, /tren \d+\/100, kualitas entry \d+\/100/);
  assert.equal(result.tradeAllowed, true);
  assert.equal(result.confluenceScore, result.score);
  assert.equal(result.confluenceLevel, result.level);
  assert.equal(result.scoreType, "confluence");
  assert.equal(result.probabilityCalibrated, false);
  assert.ok(result.checklist.every((c) => typeof c.scoreContribution === "number"));
  assert.equal(result.checklist.find((c) => c.label === "DMI + ADX Mendukung")?.components?.diDirectionOk, true);
});

test("DMI + ADX checks ADX strength + DI direction + slope separately", () => {
  const result = calculateConfidence(
    "EURUSD",
    trendData({ lean: "BUY", adx: 30, diPlus: 10, diMinus: 35, adxSlope: 2 }),
    trendData({ lean: "BUY", adx: 30, diPlus: 12, diMinus: 20, adxSlope: 2 }),
    candles(),
    2,
    news,
  );
  const dmi = result.checklist.find((c) => c.label === "DMI + ADX Mendukung")!;

  assert.equal(dmi.passed, false);
  assert.equal(dmi.components?.adxStrengthOk, true);
  assert.equal(dmi.components?.diDirectionOk, false);
  assert.equal(dmi.components?.adxSlopeOk, true);
  assert.equal(dmi.components?.h1StrengthOk, true);
  assert.equal(dmi.components?.m15StrengthOk, true);
  assert.match(dmi.reason ?? "", /DI=false/);
  assert.ok(result.failedChecks.includes("DMI + ADX Mendukung"));
});

test("DMI + ADX accepts correct DI direction on either H1 or M15", () => {
  const result = calculateConfidence(
    "EURUSD",
    trendData({ lean: "BUY", diPlus: 10, diMinus: 30 }),
    trendData({ lean: "BUY", diPlus: 30, diMinus: 10 }),
    candles(),
    2,
    news,
  );
  const dmi = result.checklist.find((c) => c.label === "DMI + ADX Mendukung")!;
  assert.equal(dmi.passed, true);
  assert.equal(dmi.components?.diDirectionSource, "M15");
});

test("score can be reconstructed from per-checklist contributions", () => {
  const result = calculateConfidence("EURUSD", trendData(), trendData(), candles(), 1.8, { ...news, riskScore: 42 });
  const checklistTotal = result.checklist.reduce((sum, item) => sum + (item.scoreContribution ?? 0), 0);
  const checklistMax = result.checklist.reduce((sum, item) => sum + (item.maxContribution ?? 0), 0);
  const checklistScore = Math.max(0, Math.min(100, Math.round(checklistTotal)));

  assert.ok(Math.abs(checklistTotal - result.scoreBreakdown.rawTotal) < 0.1, `${checklistTotal} vs ${result.scoreBreakdown.rawTotal}`);
  assert.equal(checklistScore, result.score);
  assert.equal(checklistMax, 100);
  assert.equal(result.scoreBreakdown.roundedScore, result.score);
  assert.equal(result.confluenceScore, result.score);
});

test("checklist exposes score contributions, failed checks and actual values", () => {
  const result = calculateConfidence("EURUSD", trendData(), trendData(), candles(), 1.2, news);
  const rr = result.checklist.find((c) => c.label === "Risk Reward Bagus")!;
  assert.equal(rr.passed, false);
  assert.equal(rr.actualValue, 1.2);
  assert.equal(rr.scoreContribution, 0);
  assert.equal(rr.maxContribution, 5);
  assert.ok(result.failedChecks.includes("Risk Reward Bagus"));
  assert.ok(result.passedChecks.includes("DMI + ADX Mendukung"));
  assert.ok(result.reasons.some((reason) => reason.includes("RR rencana")));
  assert.equal(result.scoreAvailable, true);
});

test("INSUFFICIENT_DATA marks score unavailable instead of inventing a market read", () => {
  const result = calculateConfidence(
    "EURUSD",
    trendData({ marketState: "INSUFFICIENT_DATA", lean: "NONE", directionValid: false }),
    trendData(),
    candles(),
    2,
    news,
  );
  assert.equal(result.score, 0);
  assert.equal(result.confluenceScore, 0);
  assert.equal(result.scoreAvailable, false);
  assert.equal(result.dataQuality, "INSUFFICIENT_DATA");
  assert.equal(result.trendScore, 0);
  assert.equal(result.entryScore, 0);
  assert.ok(result.checklist.every((c) => c.scoreContribution === 0));
  assert.match(result.note, /tidak tersedia/i);
});

test("isGreen requires alignment and score above the green threshold", () => {
  assert.equal(isGreen(true, GREEN_SCORE_THRESHOLD + 1), true);
  assert.equal(isGreen(true, GREEN_SCORE_THRESHOLD), false);
  assert.equal(isGreen(false, 100), false);
});

test("isEntryReady requires green plus entry score at the ready threshold", () => {
  assert.equal(isEntryReady(true, GREEN_SCORE_THRESHOLD + 1, ENTRY_READY_SCORE_THRESHOLD), true);
  assert.equal(isEntryReady(true, GREEN_SCORE_THRESHOLD + 1, ENTRY_READY_SCORE_THRESHOLD - 1), false);
  assert.equal(isEntryReady(false, 100, 100), false);
  assert.equal(isEntryReady(true, GREEN_SCORE_THRESHOLD - 1, ENTRY_READY_SCORE_THRESHOLD + 10), false);
});
