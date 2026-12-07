import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateConfidence,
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
});
