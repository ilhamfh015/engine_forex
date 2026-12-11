import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildLedgerRecord,
  computeDirectionHorizons,
  ledgerToCsv,
  readLedgerRecords,
  recordAnalysisSnapshot,
  simulatePlanOutcome,
  summarizeLedger,
  type AnalysisLedgerRecord,
  type BuildLedgerInput,
} from "./AnalysisLedgerService.js";
import type { Candle } from "./TwelveDataService.js";
import type { TrendData } from "./MarketStructureService.js";
import type { ConfidenceResult } from "./EntryConfidenceService.js";
import type { TradeSetup } from "./TradeSetupService.js";
import type { NewsRisk } from "./NewsService.js";

const ISO = (minute: number) => new Date(Date.UTC(2026, 11, 11, 1, minute)).toISOString();

function bar(minute: number, open: number, high: number, low: number, close: number): Candle {
  return { datetime: ISO(minute), open, high, low, close, volume: 0 };
}

const plan = {
  direction: "BUY" as const,
  entryPrice: 1.1,
  stopLoss: 1.095,
  tp1: 1.105,
  tp2: 1.11,
  tp3: 1.115,
};

test("plan outcome fills a limit, hits TP2, and reports 2R", () => {
  const bars = [
    bar(0, 1.101, 1.102, 1.099, 1.1005),
    bar(15, 1.1005, 1.101, 1.0995, 1.100),
    bar(30, 1.100, 1.111, 1.0998, 1.1105),
  ];
  const outcome = simulatePlanOutcome(bars, 0, plan, 8, 32);
  assert.equal(outcome.filled, true);
  assert.equal(outcome.fillBarsWaited, 1);
  assert.equal(outcome.exitReason, "TP2");
  assert.equal(outcome.grossR, 2);
  assert.equal(outcome.tp1Hit, true);
  assert.equal(outcome.tp2Hit, true);
  assert.equal(outcome.tp3Hit, false);
});

test("same-bar stop and target resolves as a stop", () => {
  const bars = [
    bar(0, 1.101, 1.102, 1.099, 1.1005),
    bar(15, 1.1005, 1.112, 1.094, 1.105),
  ];
  const outcome = simulatePlanOutcome(bars, 0, plan, 8, 32);
  assert.equal(outcome.exitReason, "SL");
  assert.equal(outcome.grossR, -1);
});

test("unfilled limit expires inside the pending window", () => {
  const bars = [
    bar(0, 1.101, 1.102, 1.099, 1.1005),
    bar(15, 1.101, 1.103, 1.1005, 1.102),
    bar(30, 1.102, 1.104, 1.101, 1.103),
  ];
  const outcome = simulatePlanOutcome(bars, 0, plan, 2, 32);
  assert.equal(outcome.filled, false);
  assert.equal(outcome.exitReason, "UNFILLED");
  assert.equal(outcome.grossR, null);
});

test("timeout exits at the close in R", () => {
  const bars = [
    bar(0, 1.101, 1.102, 1.099, 1.1005),
    bar(15, 1.1005, 1.101, 1.0995, 1.100),
    bar(30, 1.100, 1.108, 1.0998, 1.1075),
    bar(45, 1.1075, 1.1085, 1.106, 1.108),
  ];
  const outcome = simulatePlanOutcome(bars, 0, plan, 8, 2);
  assert.equal(outcome.exitReason, "TIMEOUT");
  assert.equal(outcome.grossR, 1.6);
});

test("direction horizons score the plan direction and lean", () => {
  const bars = [
    bar(0, 1.1, 1.101, 1.099, 1.1),
    bar(15, 1.1, 1.102, 1.099, 1.101),
    bar(30, 1.101, 1.103, 1.1, 1.102),
  ];
  const buy = computeDirectionHorizons(bars, 0, "BUY", [1, 2], "M15", "plan");
  assert.equal(buy.length, 2);
  assert.equal(buy[0].hit, true);
  assert.equal(buy[1].hit, true);
  const sell = computeDirectionHorizons(bars, 0, "SELL", [1], "M15", "plan");
  assert.equal(sell[0].hit, false);
  const none = computeDirectionHorizons(bars, 0, "NONE", [1], "H1", "lean");
  assert.equal(none[0].hit, null);
});

function makeTrend(overrides: Partial<TrendData> = {}): TrendData {
  return {
    direction: "BUY",
    lean: "BUY",
    directionValid: true,
    directionSource: "STRUCTURE_EMA_DMI_MOMENTUM",
    dataQuality: "OK",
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
    candleTime: ISO(0),
    hardConflict: false,
    supportingSignals: 4,
    evidence: {
      structureDirection: "BUY",
      emaDirection: "BUY",
      momentumDirection: "BUY",
      dmiDirection: "BUY",
      supportingSignals: 4,
      hardConflict: false,
      score: 6,
    },
    candleCount: 100,
    minimumRequiredCandles: 50,
    ...overrides,
  };
}

function makeConfidence(overrides: Partial<ConfidenceResult> = {}): ConfidenceResult {
  return {
    score: 70,
    confluenceScore: 70,
    level: "Medium",
    confluenceLevel: "Medium",
    scoreAvailable: true,
    scoreType: "confluence",
    probabilityCalibrated: false,
    dataQuality: "OK",
    trendScore: 80,
    trendLevel: "High",
    entryScore: 55,
    entryLevel: "Medium",
    checklist: [],
    scoreBreakdown: {
      checklistContributions: [],
      rawTotal: 70,
      roundedScore: 70,
      trendScore: 80,
      entryScore: 55,
      newsContribution: 8,
      scoreAvailable: true,
    },
    passedChecks: [],
    failedChecks: [],
    missingChecks: [],
    reasons: [],
    warnings: [],
    evidence: {},
    timeframeAligned: true,
    tradeAllowed: true,
    note: "test",
    ...overrides,
  };
}

const setup: TradeSetup = {
  direction: "BUY",
  status: "READY",
  statusReason: "",
  currentPrice: 1.1,
  entryZoneMin: 1.099,
  entryZoneMax: 1.101,
  entryPrice: 1.1,
  entryZoneLabel: "READY",
  stopLoss: 1.095,
  tp1: 1.105,
  tp2: 1.11,
  tp3: 1.115,
  riskRewardRatioTp1: 1,
  riskRewardRatioTp2: 2,
  riskRewardRatioTp3: 3,
  riskRewardRatio: 2,
  riskPoints: 0.005,
  pipSize: 0.0001,
};

const news: NewsRisk = {
  status: "CLEAR",
  riskScore: 0,
  headline: "",
  source: "test",
  fetchedAt: ISO(0),
  windowMinutes: 180,
  items: [],
  upcomingEvents: [],
};

function makeInput(): BuildLedgerInput {
  const candlesM15 = [
    bar(0, 1.1, 1.101, 1.099, 1.1),
    bar(15, 1.1, 1.102, 1.099, 1.101),
  ];
  const candlesH1 = [
    { ...bar(0, 1.1, 1.101, 1.099, 1.1), datetime: "2026-12-11T01:00:00.000Z" },
  ];
  return {
    pair: "EURUSD",
    source: "dashboard",
    closedM15: candlesM15,
    closedH1: candlesH1,
    trendM15: makeTrend({ candleTime: candlesM15[1].datetime }),
    trendH1: makeTrend({ candleTime: candlesH1[0].datetime }),
    confidence: makeConfidence(),
    setup,
    summary: null,
    newsRisk: news,
  };
}

test("buildLedgerRecord captures identity, plan, features, and candle windows", () => {
  const record = buildLedgerRecord(makeInput(), {
    engineVersion: "v-test",
    now: new Date(ISO(20)),
  });
  assert.equal(record.engineVersion, "v-test");
  assert.equal(record.pair, "EURUSD");
  assert.equal(record.candleTimeM15, ISO(15));
  assert.equal(record.direction, "BUY");
  assert.equal(record.leanH1, "BUY");
  assert.equal(record.score, 70);
  assert.equal(record.setupStatus, "READY");
  assert.equal(record.features.engine.version, "v-test");
  assert.equal(record.candlesM15?.length, 2);
  assert.equal(record.candlesH1?.length, 1);
  assert.equal(record.outcome, null);
});

test("recordAnalysisSnapshot appends to the JSONL fallback and dedupes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "analysis-ledger-"));
  const previous = process.env.ANALYSIS_LEDGER_FILE;
  process.env.ANALYSIS_LEDGER_FILE = path.join(dir, "ledger.jsonl");
  try {
    const input = makeInput();
    assert.equal(await recordAnalysisSnapshot(input, { engineVersion: "v-jsonl" }), true);
    assert.equal(await recordAnalysisSnapshot(input, { engineVersion: "v-jsonl" }), true);
    const records = await readLedgerRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].engineVersion, "v-jsonl");
    assert.equal(records[0].outcome, null);
  } finally {
    if (previous === undefined) delete process.env.ANALYSIS_LEDGER_FILE;
    else process.env.ANALYSIS_LEDGER_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeLedger groups by version, pair, and band with net expectancy", () => {
  const base = buildLedgerRecord(makeInput(), { engineVersion: "v-old" });
  const records: AnalysisLedgerRecord[] = [
    {
      ...base,
      id: "a",
      score: 45,
      outcome: {
        status: "labeled",
        labeledAt: ISO(60),
        signalCloseTime: ISO(15),
        filled: true,
        fillTime: ISO(30),
        fillBarsWaited: 1,
        exitTime: ISO(45),
        exitReason: "TP2",
        barsHeld: 2,
        grossR: 2,
        mfeR: 2,
        maeR: 0.2,
        tp1Hit: true,
        tp2Hit: true,
        tp3Hit: false,
        directionHorizons: [
          { timeframe: "M15", bars: 16, basis: "plan", from: ISO(15), to: ISO(60), returnPct: 0.2, returnAtr: 1.1, hit: true },
        ],
      },
    },
    {
      ...base,
      id: "b",
      score: 45,
      outcome: {
        status: "labeled",
        labeledAt: ISO(60),
        signalCloseTime: ISO(15),
        filled: true,
        fillTime: ISO(30),
        fillBarsWaited: 1,
        exitTime: ISO(60),
        exitReason: "SL",
        barsHeld: 3,
        grossR: -1,
        mfeR: 0.3,
        maeR: 1,
        tp1Hit: false,
        tp2Hit: false,
        tp3Hit: false,
        directionHorizons: [
          { timeframe: "M15", bars: 16, basis: "plan", from: ISO(15), to: ISO(60), returnPct: -0.1, returnAtr: -0.6, hit: false },
        ],
      },
    },
  ];
  const stats = summarizeLedger(records);
  assert.equal(stats.length, 1);
  assert.equal(stats[0].snapshots, 2);
  assert.equal(stats[0].labeled, 2);
  assert.equal(stats[0].filled, 2);
  assert.equal(stats[0].winRate, 50);
  assert.equal(stats[0].averageGrossR, 0.5);
  assert.equal(stats[0].expectancyNetR, 0.45);
  assert.equal(stats[0].direction["M15-16-plan"].rate, 50);
});

test("ledgerToCsv emits a header and one escaped row per snapshot", () => {
  const record = buildLedgerRecord(makeInput(), { engineVersion: "v-csv" });
  const csv = ledgerToCsv([record]);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^id,created_at,engine_version/);
  assert.match(lines[1], /v-csv/);
});
