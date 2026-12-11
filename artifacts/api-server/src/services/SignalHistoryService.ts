/**
 * Lightweight development signal history.
 *
 * Goal: remove the need for DATABASE_URL by logging a compact snapshot of
 * the latest signal + market context to a local JSONL file.
 *
 * This log is observational only (no effect on analysis/advisories).
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Candle } from "./TwelveDataService.js";
import type { ConfidenceResult } from "./EntryConfidenceService.js";
import type {
  MarketState,
  TrendData,
  TrendDirection,
  TrendLean,
} from "./MarketStructureService.js";
import type { NewsRisk } from "./NewsService.js";
import type { TradeSetup } from "./TradeSetupService.js";
import type { PlanDirection } from "./MarketStructureService.js";

export type SignalSource = "dashboard" | "alert";

export interface SignalHistoryRecord {
  id: string;
  createdAt: string;
  source: SignalSource;

  pair: string;
  candleTimeM15: string;

  // Plan direction (authoritative for entry)
  plan: {
    direction: TrendDirection;
    valid: boolean;
    source: PlanDirection["source"];
    conflict: boolean;
    h1Lean: TrendLean;
    m15Lean: TrendLean;
  };

  // Market context
  market: {
    h1: {
      direction: TrendDirection;
      lean: TrendLean;
      marketState: MarketState;
      structure: string;
      rsi: number;
      adx: number;
    };
    m15: {
      direction: TrendDirection;
      lean: TrendLean;
      marketState: MarketState;
      structure: string;
      rsi: number;
      adx: number;
    };
  };

  // Confidence snapshot
  confidence: {
    score: number;
    level: ConfidenceResult["level"];
    trendScore: number;
    entryScore: number;
    timeframeAligned: boolean;
  };

  // Planned setup snapshot (entry/SL/TP levels)
  setup: {
    status: TradeSetup["status"];
    statusReason: string;
    direction: TradeSetup["direction"];
    currentPrice: number;
    entryZoneMin: number;
    entryZoneMax: number;
    entryPrice: number;
    stopLoss: number;
    tp1: number;
    tp2: number;
    tp3: number;
    riskPoints: number;
    riskRewardRatio: number;
    riskAtr?: number;
    riskCapped?: boolean;
  };

  // News context (risk context only)
  news: {
    status: NewsRisk["status"];
    riskScore: number;
    headline: string;
    windowMinutes: number;
  };
}

const DEFAULT_FILE = path.resolve(process.cwd(), ".local", "signal-history.jsonl");

export function signalHistoryFile(): string {
  return process.env.SIGNAL_HISTORY_FILE || DEFAULT_FILE;
}

export async function appendSignalSnapshot(input: {
  source: SignalSource;
  pair: string;
  closedM15: Candle[];
  plan: PlanDirection;
  trendH1: TrendData;
  trendM15: TrendData;
  confidence: ConfidenceResult;
  setup: TradeSetup;
  newsRisk: NewsRisk;
}): Promise<void> {
  const lastM15 = input.closedM15.at(-1);
  if (!lastM15) return;

  const rec: SignalHistoryRecord = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    createdAt: new Date().toISOString(),
    source: input.source,
    pair: input.pair,
    candleTimeM15: lastM15.datetime,
    plan: {
      direction: input.plan.direction,
      valid: input.plan.valid,
      source: input.plan.source,
      conflict: input.plan.conflict,
      h1Lean: input.plan.h1Lean,
      m15Lean: input.plan.m15Lean,
    },
    market: {
      h1: {
        direction: input.trendH1.direction,
        lean: input.trendH1.lean ?? input.trendH1.direction,
        marketState: input.trendH1.marketState,
        structure: input.trendH1.structure,
        rsi: input.trendH1.rsi,
        adx: input.trendH1.adx,
      },
      m15: {
        direction: input.trendM15.direction,
        lean: input.trendM15.lean ?? input.trendM15.direction,
        marketState: input.trendM15.marketState,
        structure: input.trendM15.structure,
        rsi: input.trendM15.rsi,
        adx: input.trendM15.adx,
      },
    },
    confidence: {
      score: input.confidence.score,
      level: input.confidence.level,
      trendScore: input.confidence.trendScore,
      entryScore: input.confidence.entryScore,
      timeframeAligned: input.confidence.timeframeAligned,
    },
    setup: {
      status: input.setup.status,
      statusReason: input.setup.statusReason,
      direction: input.setup.direction,
      currentPrice: input.setup.currentPrice,
      entryZoneMin: input.setup.entryZoneMin,
      entryZoneMax: input.setup.entryZoneMax,
      entryPrice: input.setup.entryPrice,
      stopLoss: input.setup.stopLoss,
      tp1: input.setup.tp1,
      tp2: input.setup.tp2,
      tp3: input.setup.tp3,
      riskPoints: input.setup.riskPoints,
      riskRewardRatio: input.setup.riskRewardRatio,
      riskAtr: input.setup.riskAtr,
      riskCapped: input.setup.riskCapped,
    },
    news: {
      status: input.newsRisk.status,
      riskScore: input.newsRisk.riskScore,
      headline: input.newsRisk.headline,
      windowMinutes: input.newsRisk.windowMinutes,
    },
  };

  try {
    await mkdir(path.dirname(signalHistoryFile()), { recursive: true });
    await appendFile(signalHistoryFile(), `${JSON.stringify(rec)}\n`, "utf8");
  } catch {
    // Best-effort only.
  }
}

export async function readSignalHistory(options: {
  pair?: string;
  limit?: number;
  since?: string;
} = {}): Promise<SignalHistoryRecord[]> {
  const limit = Math.max(1, Math.min(options.limit ?? 200, 10_000));
  let raw = "";
  try {
    raw = await readFile(signalHistoryFile(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const records: SignalHistoryRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as SignalHistoryRecord;
      if (!rec || typeof rec.pair !== "string") continue;
      if (options.pair && rec.pair !== options.pair) continue;
      if (options.since && Date.parse(rec.createdAt) < Date.parse(options.since)) continue;
      records.push(rec);
    } catch {
      // ignore corrupt line
    }
  }
  records.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return records.slice(0, limit);
}

