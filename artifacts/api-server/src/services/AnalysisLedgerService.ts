/**
 * AnalysisLedgerService
 *
 * Development ledger for the analysis engine.
 *
 * Goals:
 *   1. Persist every analysis snapshot durably (DB in production, JSONL locally).
 *   2. Keep the full decision context so an older and a newer engine can be
 *      compared on the same pair/candle.
 *   3. Label forward outcomes later (fill, SL/TP, R multiple, MFE/MAE, and
 *      direction accuracy on M15/H1 horizons).
 *
 * The ledger is observational only. Every write/read is best-effort and must
 * never change an analysis result or block a response/notification.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { and, asc, desc, eq, gte, isNull, lt } from "drizzle-orm";
import { analysisLedgerTable, db } from "@workspace/db";
import { calcATR, getCandles, type Candle } from "./TwelveDataService.js";
import type { ConfidenceResult } from "./EntryConfidenceService.js";
import { selectPlanDirection } from "./MarketStructureService.js";
import type { MarketState, TrendData, TrendDirection, TrendLean } from "./MarketStructureService.js";
import type { MarketSummary } from "./SummaryService.js";
import type { NewsRisk } from "./NewsService.js";
import type { TradeSetup, TradeSetupStatus } from "./TradeSetupService.js";
import { ENGINE_VERSION, LEDGER_SCHEMA_VERSION } from "../lib/engine-version.js";
import { logger } from "../lib/logger.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type LedgerSource = "dashboard" | "alert" | "cli";

export interface LedgerFeatures {
  engine: {
    version: string;
    schemaVersion: number;
    generatedAt: string;
  };
  plan: {
    direction: TrendDirection;
    valid: boolean;
    source: string;
    conflict: boolean;
  };
  trendH1: TrendData;
  trendM15: TrendData;
  confidence: {
    checklist: ConfidenceResult["checklist"];
    evidence: ConfidenceResult["evidence"];
    warnings: string[];
    reasons: string[];
    scoreBreakdown: ConfidenceResult["scoreBreakdown"];
    note: string;
  };
  setup: TradeSetup;
  summary: MarketSummary | null;
  news: NewsRisk;
  atr: { m15: number; h1: number };
}

export interface LedgerDirectionHorizon {
  timeframe: "M15" | "H1";
  bars: number;
  basis: "plan" | "lean";
  from: string;
  to: string;
  /** Raw price return over the horizon, in percent. */
  returnPct: number;
  /** Price change divided by ATR at the signal bar. */
  returnAtr: number;
  /** null when there is no direction/lean to test. */
  hit: boolean | null;
}

export interface LedgerOutcome {
  status: "labeled" | "unavailable";
  labeledAt: string;
  signalCloseTime: string;
  filled: boolean;
  fillTime: string | null;
  /** Bars waited between the signal bar and the fill bar. */
  fillBarsWaited: number | null;
  exitTime: string | null;
  exitReason: "SL" | "TP2" | "TIMEOUT" | "UNFILLED";
  /** Bars held including the fill bar. */
  barsHeld: number | null;
  /** Realised R from the plan (TP2 target, stop-first on ambiguous bars). */
  grossR: number | null;
  /** Maximum favourable excursion from entry, in R. */
  mfeR: number | null;
  /** Maximum adverse excursion from entry, in R. */
  maeR: number | null;
  tp1Hit: boolean;
  tp2Hit: boolean;
  tp3Hit: boolean;
  directionHorizons: LedgerDirectionHorizon[];
  reason?: string;
}

export interface AnalysisLedgerRecord {
  id: string;
  createdAt: string;
  engineVersion: string;
  schemaVersion: number;
  source: LedgerSource;
  pair: string;
  candleTimeM15: string;
  candleTimeH1: string;
  direction: TrendDirection;
  directionValid: boolean;
  leanH1: TrendLean;
  leanM15: TrendLean;
  h1State: MarketState;
  m15State: MarketState;
  h1Structure: string;
  m15Structure: string;
  score: number;
  trendScore: number;
  entryScore: number;
  level: string;
  scoreAvailable: boolean;
  timeframeAligned: boolean;
  setupStatus: TradeSetupStatus;
  entryPrice: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number;
  riskPoints: number;
  riskRewardRatio: number;
  pipSize: number;
  newsStatus: string;
  newsRiskScore: number;
  features: LedgerFeatures;
  candlesM15: Candle[] | null;
  candlesH1: Candle[] | null;
  outcomeLabeledAt: string | null;
  outcomeAttempts: number;
  labelError: string | null;
  outcome: LedgerOutcome | null;
}

export interface BuildLedgerInput {
  pair: string;
  source: LedgerSource;
  closedH1: Candle[];
  closedM15: Candle[];
  trendH1: TrendData;
  trendM15: TrendData;
  confidence: ConfidenceResult;
  setup: TradeSetup;
  summary?: MarketSummary | null;
  newsRisk: NewsRisk;
}

export interface BuildLedgerOptions {
  engineVersion?: string;
  now?: Date;
  includeCandles?: boolean;
}

export const LEDGER_BANDS = [
  { key: "0-39", min: 0, max: 39 },
  { key: "40-59", min: 40, max: 59 },
  { key: "60-79", min: 60, max: 79 },
  { key: "80-100", min: 80, max: 100 },
] as const;

export const DEFAULT_PENDING_BARS = 8;
export const DEFAULT_HOLD_BARS = 32;
export const DEFAULT_FRICTION_R = 0.05;
const MAX_LABEL_ATTEMPTS = 5;
const SIGNAL_TIMEFRAME_MS = 15 * 60_000;
const JSONL_DEDUPE = new Set<string>();

// ─── Record construction ──────────────────────────────────────────────────────

export function analysisLedgerFile(): string {
  return process.env.ANALYSIS_LEDGER_FILE
    || path.resolve(process.cwd(), ".local", "analysis-ledger.jsonl");
}

export function ledgerEnabled(): boolean {
  return process.env.ANALYSIS_LEDGER_ENABLED !== "false";
}

function dedupeKey(record: Pick<AnalysisLedgerRecord, "engineVersion" | "pair" | "candleTimeM15">): string {
  return `${record.engineVersion}|${record.pair}|${record.candleTimeM15}`;
}

export function buildLedgerRecord(
  input: BuildLedgerInput,
  options: BuildLedgerOptions = {},
): AnalysisLedgerRecord {
  const lastM15 = input.closedM15.at(-1);
  const lastH1 = input.closedH1.at(-1);
  if (!lastM15 || !lastH1) {
    throw new Error("Analysis ledger requires at least one closed M15 and H1 candle");
  }

  const createdAt = (options.now ?? new Date()).toISOString();
  const engineVersion = options.engineVersion ?? ENGINE_VERSION;
  const plan = selectPlanDirection(input.trendH1, input.trendM15);
  const features: LedgerFeatures = {
    engine: { version: engineVersion, schemaVersion: LEDGER_SCHEMA_VERSION, generatedAt: createdAt },
    plan: {
      direction: plan.direction,
      valid: plan.valid,
      source: plan.source,
      conflict: plan.conflict,
    },
    trendH1: input.trendH1,
    trendM15: input.trendM15,
    confidence: {
      checklist: input.confidence.checklist,
      evidence: input.confidence.evidence,
      warnings: input.confidence.warnings,
      reasons: input.confidence.reasons,
      scoreBreakdown: input.confidence.scoreBreakdown,
      note: input.confidence.note,
    },
    setup: input.setup,
    summary: input.summary ?? null,
    news: input.newsRisk,
    atr: {
      m15: calcATR(input.closedM15, 14),
      h1: calcATR(input.closedH1, 14),
    },
  };

  return {
    id: randomUUID(),
    createdAt,
    engineVersion,
    schemaVersion: LEDGER_SCHEMA_VERSION,
    source: input.source,
    pair: input.pair,
    candleTimeM15: lastM15.datetime,
    candleTimeH1: lastH1.datetime,
    direction: input.setup.direction,
    directionValid: plan.valid,
    leanH1: input.trendH1.lean ?? input.trendH1.direction,
    leanM15: input.trendM15.lean ?? input.trendM15.direction,
    h1State: input.trendH1.marketState,
    m15State: input.trendM15.marketState,
    h1Structure: input.trendH1.structure,
    m15Structure: input.trendM15.structure,
    score: input.confidence.score,
    trendScore: input.confidence.trendScore,
    entryScore: input.confidence.entryScore,
    level: input.confidence.level,
    scoreAvailable: input.confidence.scoreAvailable,
    timeframeAligned: input.confidence.timeframeAligned,
    setupStatus: input.setup.status,
    entryPrice: input.setup.entryPrice,
    stopLoss: input.setup.stopLoss,
    tp1: input.setup.tp1,
    tp2: input.setup.tp2,
    tp3: input.setup.tp3,
    riskPoints: input.setup.riskPoints,
    riskRewardRatio: input.setup.riskRewardRatio,
    pipSize: input.setup.pipSize,
    newsStatus: input.newsRisk.status,
    newsRiskScore: input.newsRisk.riskScore,
    features,
    candlesM15: options.includeCandles === false ? null : input.closedM15,
    candlesH1: options.includeCandles === false ? null : input.closedH1,
    outcomeLabeledAt: null,
    outcomeAttempts: 0,
    labelError: null,
    outcome: null,
  };
}

// ─── Persistence: DB first, JSONL fallback ────────────────────────────────────

async function appendToJsonl(record: AnalysisLedgerRecord): Promise<void> {
  const key = dedupeKey(record);
  if (JSONL_DEDUPE.has(key)) return;
  const file = analysisLedgerFile();
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
  JSONL_DEDUPE.add(key);
}

async function persistToDatabase(record: AnalysisLedgerRecord): Promise<void> {
  if (!db) throw new Error("DATABASE_URL is not configured");
  await db
    .insert(analysisLedgerTable)
    .values({
      engineVersion: record.engineVersion,
      schemaVersion: record.schemaVersion,
      source: record.source,
      pair: record.pair,
      candleTimeM15: record.candleTimeM15,
      candleTimeH1: record.candleTimeH1,
      direction: record.direction,
      directionValid: record.directionValid,
      leanH1: record.leanH1,
      leanM15: record.leanM15,
      h1State: record.h1State,
      m15State: record.m15State,
      h1Structure: record.h1Structure,
      m15Structure: record.m15Structure,
      score: record.score,
      trendScore: record.trendScore,
      entryScore: record.entryScore,
      level: record.level,
      scoreAvailable: record.scoreAvailable,
      timeframeAligned: record.timeframeAligned,
      setupStatus: record.setupStatus,
      entryPrice: record.entryPrice,
      stopLoss: record.stopLoss,
      tp1: record.tp1,
      tp2: record.tp2,
      tp3: record.tp3,
      riskPoints: record.riskPoints,
      riskRewardRatio: record.riskRewardRatio,
      pipSize: record.pipSize,
      newsStatus: record.newsStatus,
      newsRiskScore: record.newsRiskScore,
      features: record.features as unknown as Record<string, unknown>,
      candlesM15: record.candlesM15 as unknown as unknown[] | null,
      candlesH1: record.candlesH1 as unknown as unknown[] | null,
    })
    .onConflictDoNothing();
}

/**
 * Build and persist one snapshot. Never throws: a failure is logged and the
 * caller continues. When the DB is unavailable or fails, a local JSONL sink is
 * used so development data is not lost.
 */
export async function recordAnalysisSnapshot(
  input: BuildLedgerInput,
  options: BuildLedgerOptions = {},
): Promise<boolean> {
  if (!ledgerEnabled()) return false;
  try {
    const record = buildLedgerRecord(input, options);
    let persisted = false;

    if (db) {
      try {
        await persistToDatabase(record);
        persisted = true;
      } catch (error) {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "Analysis ledger DB insert failed; falling back to JSONL",
        );
      }
    }

    if (!persisted || process.env.ANALYSIS_LEDGER_DUAL_WRITE === "1") {
      await appendToJsonl(record);
    }
    return true;
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "Analysis ledger record failed; analysis is unaffected",
    );
    return false;
  }
}

// ─── Reading ──────────────────────────────────────────────────────────────────

function mapRow(row: typeof analysisLedgerTable.$inferSelect): AnalysisLedgerRecord {
  return {
    id: String(row.id),
    createdAt: row.createdAt.toISOString(),
    engineVersion: row.engineVersion,
    schemaVersion: row.schemaVersion,
    source: row.source as LedgerSource,
    pair: row.pair,
    candleTimeM15: row.candleTimeM15,
    candleTimeH1: row.candleTimeH1,
    direction: row.direction as TrendDirection,
    directionValid: row.directionValid,
    leanH1: row.leanH1 as TrendLean,
    leanM15: row.leanM15 as TrendLean,
    h1State: row.h1State as MarketState,
    m15State: row.m15State as MarketState,
    h1Structure: row.h1Structure,
    m15Structure: row.m15Structure,
    score: row.score,
    trendScore: row.trendScore,
    entryScore: row.entryScore,
    level: row.level,
    scoreAvailable: row.scoreAvailable,
    timeframeAligned: row.timeframeAligned,
    setupStatus: row.setupStatus as TradeSetupStatus,
    entryPrice: row.entryPrice,
    stopLoss: row.stopLoss,
    tp1: row.tp1,
    tp2: row.tp2,
    tp3: row.tp3,
    riskPoints: row.riskPoints,
    riskRewardRatio: row.riskRewardRatio,
    pipSize: row.pipSize,
    newsStatus: row.newsStatus,
    newsRiskScore: row.newsRiskScore,
    features: row.features as unknown as LedgerFeatures,
    candlesM15: (row.candlesM15 as unknown as Candle[] | null) ?? null,
    candlesH1: (row.candlesH1 as unknown as Candle[] | null) ?? null,
    outcomeLabeledAt: row.outcomeLabeledAt?.toISOString() ?? null,
    outcomeAttempts: row.outcomeAttempts,
    labelError: row.labelError,
    outcome: (row.outcome as unknown as LedgerOutcome | null) ?? null,
  };
}

async function readJsonl(): Promise<AnalysisLedgerRecord[]> {
  let raw: string;
  try {
    raw = await readFile(analysisLedgerFile(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records: AnalysisLedgerRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as AnalysisLedgerRecord;
      if (parsed && typeof parsed.id === "string" && typeof parsed.pair === "string") {
        records.push(parsed);
      }
    } catch {
      // Keep reading after a partial/corrupt line.
    }
  }
  return records;
}

function dedupeRecords(records: AnalysisLedgerRecord[]): AnalysisLedgerRecord[] {
  const byKey = new Map<string, AnalysisLedgerRecord>();
  for (const record of records) {
    const key = dedupeKey(record);
    const existing = byKey.get(key);
    if (!existing || Date.parse(record.createdAt) >= Date.parse(existing.createdAt)) {
      byKey.set(key, record);
    }
  }
  return [...byKey.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export async function readLedgerRecords(options: {
  since?: string;
  limit?: number;
  pair?: string;
} = {}): Promise<AnalysisLedgerRecord[]> {
  const limit = Math.max(1, Math.min(options.limit ?? 20_000, 100_000));
  if (db) {
    const filters = [];
    if (options.since) filters.push(gte(analysisLedgerTable.createdAt, new Date(options.since)));
    if (options.pair) filters.push(eq(analysisLedgerTable.pair, options.pair));
    const query = db
      .select()
      .from(analysisLedgerTable)
      .where(filters.length === 0 ? undefined : filters.length === 1 ? filters[0] : and(...filters))
      .orderBy(desc(analysisLedgerTable.createdAt))
      .limit(limit);
    const rows = await query;
    return rows.map(mapRow);
  }
  const records = await readJsonl();
  return dedupeRecords(
    records.filter((record) => {
      if (options.since && Date.parse(record.createdAt) < Date.parse(options.since)) return false;
      if (options.pair && record.pair !== options.pair) return false;
      return true;
    }),
  ).slice(0, limit);
}

// ─── Outcome simulation ───────────────────────────────────────────────────────

export interface PlanLevels {
  direction: TrendDirection;
  entryPrice: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Simulate the planned limit order on closed M15 bars.
 *
 * Semantics intentionally match ConfidenceBacktestService.simulateLimitOrder:
 *   - limit fills when a bar's range contains the entry price,
 *   - the pending window starts on the bar after the signal,
 *   - same-bar stop/target ambiguity resolves as a stop,
 *   - the primary target is TP2,
 *   - a timeout exits at the last close, clamped to [-1R, TP2R].
 */
export function simulatePlanOutcome(
  bars: Candle[],
  signalIndex: number,
  plan: PlanLevels,
  maxPendingBars = DEFAULT_PENDING_BARS,
  maxHoldBars = DEFAULT_HOLD_BARS,
): Omit<LedgerOutcome, "labeledAt" | "signalCloseTime" | "directionHorizons"> {
  const base = {
    status: "labeled" as const,
    filled: false,
    fillTime: null,
    fillBarsWaited: null,
    exitTime: null,
    exitReason: "UNFILLED" as const,
    barsHeld: null,
    grossR: null,
    mfeR: null,
    maeR: null,
    tp1Hit: false,
    tp2Hit: false,
    tp3Hit: false,
  };

  if (signalIndex < 0 || signalIndex >= bars.length - 1) {
    return { ...base, status: "unavailable", reason: "signal_index_out_of_range" };
  }

  const risk = Math.abs(plan.entryPrice - plan.stopLoss);
  if (!Number.isFinite(risk) || risk <= 0) {
    return { ...base, status: "unavailable", reason: "invalid_risk" };
  }

  const pendingEnd = Math.min(signalIndex + maxPendingBars, bars.length - 1);
  let fillIndex = -1;
  for (let index = signalIndex + 1; index <= pendingEnd; index += 1) {
    const candle = bars[index];
    if (candle.low <= plan.entryPrice && candle.high >= plan.entryPrice) {
      fillIndex = index;
      break;
    }
  }
  if (fillIndex < 0) return base;

  const sign = plan.direction === "BUY" ? 1 : -1;
  const target = plan.tp2;
  const targetR = (sign * (target - plan.entryPrice)) / risk;
  const exitEnd = Math.min(fillIndex + maxHoldBars, bars.length - 1);
  let mfeR = 0;
  let maeR = 0;
  let tp1Hit = false;
  let tp2Hit = false;
  let tp3Hit = false;

  for (let index = fillIndex; index <= exitEnd; index += 1) {
    const candle = bars[index];
    const favourable = plan.direction === "BUY"
      ? (candle.high - plan.entryPrice) / risk
      : (plan.entryPrice - candle.low) / risk;
    const adverse = plan.direction === "BUY"
      ? (plan.entryPrice - candle.low) / risk
      : (candle.high - plan.entryPrice) / risk;
    mfeR = Math.max(mfeR, favourable);
    maeR = Math.max(maeR, adverse);

    if (plan.direction === "BUY") {
      tp1Hit = tp1Hit || candle.high >= plan.tp1;
      tp2Hit = tp2Hit || candle.high >= plan.tp2;
      tp3Hit = tp3Hit || candle.high >= plan.tp3;
    } else {
      tp1Hit = tp1Hit || candle.low <= plan.tp1;
      tp2Hit = tp2Hit || candle.low <= plan.tp2;
      tp3Hit = tp3Hit || candle.low <= plan.tp3;
    }

    const stopHit = plan.direction === "BUY"
      ? candle.low <= plan.stopLoss
      : candle.high >= plan.stopLoss;
    const targetHit = plan.direction === "BUY"
      ? candle.high >= target
      : candle.low <= target;

    if (stopHit) {
      return {
        ...base,
        filled: true,
        fillTime: bars[fillIndex].datetime,
        fillBarsWaited: fillIndex - signalIndex,
        exitTime: candle.datetime,
        exitReason: "SL",
        barsHeld: index - fillIndex + 1,
        grossR: -1,
        mfeR: Number(mfeR.toFixed(3)),
        maeR: Number(maeR.toFixed(3)),
        tp1Hit,
        tp2Hit,
        tp3Hit,
      };
    }
    if (targetHit) {
      return {
        ...base,
        filled: true,
        fillTime: bars[fillIndex].datetime,
        fillBarsWaited: fillIndex - signalIndex,
        exitTime: candle.datetime,
        exitReason: "TP2",
        barsHeld: index - fillIndex + 1,
        grossR: Number(targetR.toFixed(3)),
        mfeR: Number(mfeR.toFixed(3)),
        maeR: Number(maeR.toFixed(3)),
        tp1Hit,
        tp2Hit,
        tp3Hit,
      };
    }
  }

  const close = bars[exitEnd].close;
  const grossR = clamp((sign * (close - plan.entryPrice)) / risk, -1, Math.max(targetR, 0));
  return {
    ...base,
    filled: true,
    fillTime: bars[fillIndex].datetime,
    fillBarsWaited: fillIndex - signalIndex,
    exitTime: bars[exitEnd].datetime,
    exitReason: "TIMEOUT",
    barsHeld: exitEnd - fillIndex + 1,
    grossR: Number(grossR.toFixed(3)),
    mfeR: Number(mfeR.toFixed(3)),
    maeR: Number(maeR.toFixed(3)),
    tp1Hit,
    tp2Hit,
    tp3Hit,
  };
}

function atrAt(bars: Candle[], index: number, period = 14): number {
  const start = Math.max(0, index + 1 - period * 3);
  return calcATR(bars.slice(start, index + 1), period);
}

export function computeDirectionHorizons(
  bars: Candle[],
  signalIndex: number,
  direction: TrendDirection | "NONE",
  horizons: number[],
  timeframe: "M15" | "H1",
  basis: "plan" | "lean",
): LedgerDirectionHorizon[] {
  const result: LedgerDirectionHorizon[] = [];
  if (signalIndex < 0 || signalIndex >= bars.length) return result;
  const from = bars[signalIndex].close;
  const atr = atrAt(bars, signalIndex);
  for (const horizon of horizons) {
    const targetIndex = signalIndex + horizon;
    if (targetIndex >= bars.length) continue;
    const to = bars[targetIndex].close;
    const delta = to - from;
    const directional = direction === "BUY" ? delta : direction === "SELL" ? -delta : null;
    result.push({
      timeframe,
      bars: horizon,
      basis,
      from: bars[signalIndex].datetime,
      to: bars[targetIndex].datetime,
      returnPct: Number(((100 * delta) / from).toFixed(4)),
      returnAtr: atr > 0 ? Number((delta / atr).toFixed(4)) : 0,
      hit: directional === null ? null : directional > 0,
    });
  }
  return result;
}

// ─── Labelling ────────────────────────────────────────────────────────────────

function findSignalIndex(bars: Candle[], candleTime: string): number {
  return bars.findIndex((candle) => candle.datetime === candleTime);
}

function buildOutcome(
  m15: Candle[],
  h1: Candle[],
  record: AnalysisLedgerRecord,
  options: { maxPendingBars: number; maxHoldBars: number; now: string },
): LedgerOutcome {
  const signalIndex = findSignalIndex(m15, record.candleTimeM15);
  const h1SignalIndex = findSignalIndex(h1, record.candleTimeH1);
  const simulated = simulatePlanOutcome(
    m15,
    signalIndex,
    record,
    options.maxPendingBars,
    options.maxHoldBars,
  );
  const directionHorizons = [
    ...computeDirectionHorizons(m15, signalIndex, record.direction, [4, 8, 16, 32], "M15", "plan"),
    ...computeDirectionHorizons(h1, h1SignalIndex, record.leanH1, [4, 8, 16, 24], "H1", "lean"),
  ];
  return {
    ...simulated,
    labeledAt: options.now,
    signalCloseTime: new Date(Date.parse(record.candleTimeM15) + SIGNAL_TIMEFRAME_MS).toISOString(),
    directionHorizons,
  };
}

function requiredFutureMs(maxPendingBars: number, maxHoldBars: number): number {
  return (maxPendingBars + maxHoldBars + 1) * SIGNAL_TIMEFRAME_MS + 60_000;
}

export interface LabelLedgerOptions {
  maxPendingBars?: number;
  maxHoldBars?: number;
  limit?: number;
  pair?: string;
  now?: Date;
  keepCandles?: boolean;
}

export interface LabelLedgerResult {
  labeled: number;
  unavailable: number;
  retry: number;
  fetchedPairs: number;
  errors: string[];
}

async function fetchPairHistory(pair: string): Promise<{ m15: Candle[]; h1: Candle[] }> {
  const [m15, h1] = await Promise.all([
    getCandles(pair, "M15", 5000, { bypassCache: true }),
    getCandles(pair, "H1", 5000, { bypassCache: true }),
  ]);
  return { m15, h1 };
}

function isPending(record: AnalysisLedgerRecord, cutoffMs: number): boolean {
  if (record.outcomeLabeledAt) return false;
  const signalMs = Date.parse(record.candleTimeM15);
  return Number.isFinite(signalMs) && signalMs < cutoffMs;
}

/**
 * Label snapshots that have enough forward history. Uses one M15 + one H1
 * history fetch per pair, so a full run costs two provider requests per pair.
 */
export async function labelLedgerOutcomes(options: LabelLedgerOptions = {}): Promise<LabelLedgerResult> {
  const maxPendingBars = options.maxPendingBars ?? DEFAULT_PENDING_BARS;
  const maxHoldBars = options.maxHoldBars ?? DEFAULT_HOLD_BARS;
  const now = options.now ?? new Date();
  const cutoffMs = now.getTime() - requiredFutureMs(maxPendingBars, maxHoldBars);
  const limit = Math.max(1, Math.min(options.limit ?? 500, 5000));
  const result: LabelLedgerResult = { labeled: 0, unavailable: 0, retry: 0, fetchedPairs: 0, errors: [] };

  if (db) {
    const filters = [
      isNull(analysisLedgerTable.outcomeLabeledAt),
      lt(analysisLedgerTable.candleTimeM15, new Date(cutoffMs).toISOString()),
    ];
    if (options.pair) filters.push(eq(analysisLedgerTable.pair, options.pair));
    const rows = await db
      .select()
      .from(analysisLedgerTable)
      .where(and(...filters))
      .orderBy(asc(analysisLedgerTable.candleTimeM15))
      .limit(limit);

    const byPair = new Map<string, typeof rows>();
    for (const row of rows) {
      const list = byPair.get(row.pair) ?? [];
      list.push(row);
      byPair.set(row.pair, list);
    }

    for (const [pair, pairRows] of byPair) {
      let history: { m15: Candle[]; h1: Candle[] };
      try {
        history = await fetchPairHistory(pair);
        result.fetchedPairs += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(`${pair}: ${message}`);
        continue;
      }

      for (const row of pairRows) {
        const record = mapRow(row);
        const signalIndex = findSignalIndex(history.m15, record.candleTimeM15);
        const canLabel = signalIndex >= 0 && signalIndex + maxPendingBars + maxHoldBars < history.m15.length;
        if (!canLabel) {
          const attempts = row.outcomeAttempts + 1;
          const unavailable = attempts >= MAX_LABEL_ATTEMPTS;
          const message = signalIndex < 0
            ? "signal candle is outside provider history"
            : "not enough forward candles yet";
          await db
            .update(analysisLedgerTable)
            .set({
              outcomeAttempts: attempts,
              labelError: message,
              ...(unavailable
                ? {
                    outcomeLabeledAt: now,
                    outcome: {
                      status: "unavailable",
                      labeledAt: now.toISOString(),
                      signalCloseTime: record.candleTimeM15,
                      filled: false,
                      exitReason: "UNFILLED",
                      tp1Hit: false,
                      tp2Hit: false,
                      tp3Hit: false,
                      directionHorizons: [],
                      reason: message,
                    },
                    candlesM15: null,
                    candlesH1: null,
                  }
                : {}),
            })
            .where(eq(analysisLedgerTable.id, row.id));
          if (unavailable) result.unavailable += 1;
          else result.retry += 1;
          continue;
        }

        const outcome = buildOutcome(history.m15, history.h1, record, {
          maxPendingBars,
          maxHoldBars,
          now: now.toISOString(),
        });
        await db
          .update(analysisLedgerTable)
          .set({
            outcome: outcome as unknown as Record<string, unknown>,
            outcomeLabeledAt: now,
            outcomeAttempts: row.outcomeAttempts + 1,
            labelError: null,
            ...(options.keepCandles ? {} : { candlesM15: null, candlesH1: null }),
          })
          .where(eq(analysisLedgerTable.id, row.id));
        result.labeled += 1;
      }
    }
    return result;
  }

  // JSONL fallback: rewrite the file atomically after labelling.
  const file = analysisLedgerFile();
  const records = await readJsonl();
  const pending = records.filter((record) => isPending(record, cutoffMs));
  if (pending.length === 0) return result;
  const byPair = new Map<string, AnalysisLedgerRecord[]>();
  for (const record of pending.slice(0, limit)) {
    const list = byPair.get(record.pair) ?? [];
    list.push(record);
    byPair.set(record.pair, list);
  }

  const updated = new Map<string, AnalysisLedgerRecord>();
  for (const [pair, pairRecords] of byPair) {
    let history: { m15: Candle[]; h1: Candle[] };
    try {
      history = await fetchPairHistory(pair);
      result.fetchedPairs += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(`${pair}: ${message}`);
      continue;
    }

    for (const record of pairRecords) {
      const signalIndex = findSignalIndex(history.m15, record.candleTimeM15);
      const canLabel = signalIndex >= 0 && signalIndex + maxPendingBars + maxHoldBars < history.m15.length;
      if (!canLabel) {
        const attempts = record.outcomeAttempts + 1;
        const unavailable = attempts >= MAX_LABEL_ATTEMPTS;
        updated.set(record.id, {
          ...record,
          outcomeAttempts: attempts,
          labelError: signalIndex < 0
            ? "signal candle is outside provider history"
            : "not enough forward candles yet",
          ...(unavailable
            ? {
                outcomeLabeledAt: now.toISOString(),
                outcome: {
                  status: "unavailable",
                  labeledAt: now.toISOString(),
                  signalCloseTime: record.candleTimeM15,
                  filled: false,
                  fillTime: null,
                  fillBarsWaited: null,
                  exitTime: null,
                  exitReason: "UNFILLED",
                  barsHeld: null,
                  grossR: null,
                  mfeR: null,
                  maeR: null,
                  tp1Hit: false,
                  tp2Hit: false,
                  tp3Hit: false,
                  directionHorizons: [],
                  reason: signalIndex < 0 ? "outside_history" : "insufficient_forward_bars",
                } satisfies LedgerOutcome,
                candlesM15: null,
                candlesH1: null,
              }
            : {}),
        });
        if (unavailable) result.unavailable += 1;
        else result.retry += 1;
        continue;
      }

      const outcome = buildOutcome(history.m15, history.h1, record, {
        maxPendingBars,
        maxHoldBars,
        now: now.toISOString(),
      });
      updated.set(record.id, {
        ...record,
        outcome,
        outcomeLabeledAt: now.toISOString(),
        outcomeAttempts: record.outcomeAttempts + 1,
        labelError: null,
        ...(options.keepCandles ? {} : { candlesM15: null, candlesH1: null }),
      });
      result.labeled += 1;
    }
  }

  if (updated.size > 0) {
    const merged = records.map((record) => updated.get(record.id) ?? record);
    const temp = `${file}.tmp`;
    await writeFile(temp, `${merged.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
    await rename(temp, file);
  }
  return result;
}

// ─── Aggregation & export ─────────────────────────────────────────────────────

export type LedgerBandMetric = "score" | "trendScore" | "entryScore";

export interface LedgerDirectionStat {
  hits: number;
  samples: number;
  rate: number | null;
}

export interface LedgerGroupStats {
  engineVersion: string;
  pair: string;
  band: string;
  snapshots: number;
  labeled: number;
  filled: number;
  unfilled: number;
  fillRate: number | null;
  green: number;
  wins: number;
  winRate: number | null;
  averageGrossR: number | null;
  expectancyNetR: number | null;
  maxDrawdownR: number | null;
  averageMfeR: number | null;
  averageMaeR: number | null;
  direction: Record<string, LedgerDirectionStat>;
}

function bandFor(value: number): string {
  return LEDGER_BANDS.find((band) => value >= band.min && value <= band.max)?.key ?? "80-100";
}

function average(values: number[]): number | null {
  return values.length > 0
    ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(3))
    : null;
}

export function summarizeLedger(
  records: AnalysisLedgerRecord[],
  options: { bandBy?: LedgerBandMetric; frictionR?: number } = {},
): LedgerGroupStats[] {
  const bandBy = options.bandBy ?? "score";
  const friction = options.frictionR ?? DEFAULT_FRICTION_R;
  const groups = new Map<string, { records: AnalysisLedgerRecord[] }>();

  for (const record of records) {
    const band = bandFor(record[bandBy]);
    const key = `${record.engineVersion}\u0000${record.pair}\u0000${band}`;
    const group = groups.get(key) ?? { records: [] };
    group.records.push(record);
    groups.set(key, group);
  }

  const stats: LedgerGroupStats[] = [];
  for (const { records: groupRecords } of groups.values()) {
    const first = groupRecords[0];
    const band = bandFor(first[bandBy]);
    const labeled = groupRecords.filter((record) => record.outcome?.status === "labeled");
    const trades = labeled
      .filter((record) => record.outcome?.filled && typeof record.outcome.grossR === "number")
      .sort((a, b) => Date.parse(a.outcome?.exitTime ?? "") - Date.parse(b.outcome?.exitTime ?? ""));
    const gross = trades.map((record) => record.outcome!.grossR as number);
    const net = gross.map((value) => value - friction);
    const wins = net.filter((value) => value > 0).length;

    let equity = 0;
    let peak = 0;
    let maxDrawdown = 0;
    for (const value of net) {
      equity += value;
      peak = Math.max(peak, equity);
      maxDrawdown = Math.max(maxDrawdown, peak - equity);
    }

    const direction: Record<string, LedgerDirectionStat> = {};
    for (const record of labeled) {
      for (const horizon of record.outcome?.directionHorizons ?? []) {
        if (horizon.hit === null) continue;
        const key = `${horizon.timeframe}-${horizon.bars}-${horizon.basis}`;
        const stat = direction[key] ?? { hits: 0, samples: 0, rate: null };
        stat.samples += 1;
        if (horizon.hit) stat.hits += 1;
        stat.rate = Number(((100 * stat.hits) / stat.samples).toFixed(1));
        direction[key] = stat;
      }
    }

    stats.push({
      engineVersion: first.engineVersion,
      pair: first.pair,
      band,
      snapshots: groupRecords.length,
      labeled: labeled.length,
      filled: trades.length,
      unfilled: labeled.length - trades.length,
      fillRate: labeled.length > 0 ? Number(((100 * trades.length) / labeled.length).toFixed(1)) : null,
      green: groupRecords.filter(
        (record) => record.scoreAvailable && record.timeframeAligned && record.score > 60,
      ).length,
      wins,
      winRate: trades.length > 0 ? Number(((100 * wins) / trades.length).toFixed(1)) : null,
      averageGrossR: average(gross),
      expectancyNetR: average(net),
      maxDrawdownR: trades.length > 0 ? Number(maxDrawdown.toFixed(3)) : null,
      averageMfeR: average(trades.map((record) => record.outcome?.mfeR ?? 0)),
      averageMaeR: average(trades.map((record) => record.outcome?.maeR ?? 0)),
      direction,
    });
  }

  return stats.sort((a, b) =>
    `${a.engineVersion}|${a.pair}|${a.band}`.localeCompare(`${b.engineVersion}|${b.pair}|${b.band}`),
  );
}

function csvEscape(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function ledgerToCsv(records: AnalysisLedgerRecord[]): string {
  const header = [
    "id", "created_at", "engine_version", "source", "pair", "candle_time_m15",
    "direction", "direction_valid", "plan_source", "plan_conflict", "lean_h1", "lean_m15",
    "h1_state", "m15_state",
    "h1_structure", "m15_structure", "score", "trend_score", "entry_score", "level",
    "score_available", "timeframe_aligned", "setup_status", "entry_price", "stop_loss",
    "tp1", "tp2", "tp3", "risk_reward_ratio", "news_status", "news_risk_score",
    "h1_adx", "h1_rsi", "h1_di_plus", "h1_di_minus", "m15_adx", "m15_rsi",
    "m15_di_plus", "m15_di_minus", "outcome_status", "filled", "exit_reason",
    "gross_r", "mfe_r", "mae_r", "tp1_hit", "tp2_hit", "tp3_hit",
    "dir_hit_m15_4", "dir_hit_m15_16", "dir_hit_h1_4", "dir_hit_h1_16",
  ];
  const rows = records.map((record) => {
    const features = record.features as Partial<LedgerFeatures> | undefined;
    const outcome = record.outcome;
    const hit = (timeframe: "M15" | "H1", bars: number): string => {
      const horizon = outcome?.directionHorizons.find(
        (item) => item.timeframe === timeframe && item.bars === bars,
      );
      return horizon?.hit === null || horizon?.hit === undefined ? "" : String(horizon.hit);
    };
    return [
      record.id, record.createdAt, record.engineVersion, record.source, record.pair,
      record.candleTimeM15, record.direction, record.directionValid,
      features?.plan?.source, features?.plan?.conflict, record.leanH1,
      record.leanM15, record.h1State, record.m15State, record.h1Structure,
      record.m15Structure, record.score, record.trendScore, record.entryScore,
      record.level, record.scoreAvailable, record.timeframeAligned, record.setupStatus,
      record.entryPrice, record.stopLoss, record.tp1, record.tp2, record.tp3,
      record.riskRewardRatio, record.newsStatus, record.newsRiskScore,
      features?.trendH1?.adx, features?.trendH1?.rsi, features?.trendH1?.diPlus,
      features?.trendH1?.diMinus, features?.trendM15?.adx, features?.trendM15?.rsi,
      features?.trendM15?.diPlus, features?.trendM15?.diMinus,
      outcome?.status, outcome?.filled, outcome?.exitReason, outcome?.grossR,
      outcome?.mfeR, outcome?.maeR, outcome?.tp1Hit, outcome?.tp2Hit, outcome?.tp3Hit,
      hit("M15", 4), hit("M15", 16), hit("H1", 4), hit("H1", 16),
    ].map(csvEscape).join(",");
  });
  return `${[header.join(","), ...rows].join("\n")}\n`;
}

// ─── Retention ────────────────────────────────────────────────────────────────

export async function pruneLedger(days = 180): Promise<number> {
  const safeDays = Math.max(1, Math.floor(days));
  const cutoff = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);
  if (db) {
    const deleted = await db
      .delete(analysisLedgerTable)
      .where(lt(analysisLedgerTable.createdAt, cutoff))
      .returning({ id: analysisLedgerTable.id });
    return deleted.length;
  }

  const file = analysisLedgerFile();
  const records = await readJsonl();
  const kept = records.filter((record) => Date.parse(record.createdAt) >= cutoff.getTime());
  if (kept.length === records.length) return 0;
  const temp = `${file}.tmp`;
  await writeFile(temp, `${kept.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  await rename(temp, file);
  return records.length - kept.length;
}
