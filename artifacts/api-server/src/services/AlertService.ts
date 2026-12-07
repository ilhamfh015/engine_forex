/**
 * AlertService — 15-minute ntfy report for the dashboard pairs.
 *
 * This service is notification-only. It reuses the exact dashboard pipeline
 * (MarketStructure → TradeSetup → EntryConfidence) and never changes scores,
 * thresholds or setup status. "Green" is a display filter, not a new signal.
 *
 * Request budget: one M15 request per pair (5 total) instead of two, by
 * aggregating M15 candles into H1 locally. Aggregation was verified against
 * provider H1 bars (difference was provider rounding only), so the whole
 * report finishes well inside the 30s cron-job.org timeout and stays far below
 * the Twelve Data free-plan quota.
 */

import { timingSafeEqual } from "node:crypto";
import {
  analyzeTrendFromCandles,
  SUPPORTED_PAIRS,
  type SupportedPair,
  type TrendDirection,
} from "./MarketStructureService.js";
import { calculateConfidence } from "./EntryConfidenceService.js";
import { buildTradeSetup } from "./TradeSetupService.js";
import {
  getCandles,
  getClosedCandles,
  PRICE_DECIMALS,
  TIMEFRAME_MS,
  type Candle,
} from "./TwelveDataService.js";
import {
  getNewsRisk,
  getSessionEvents,
  type EconomicEvent,
  type NewsImpact,
  type NewsRiskStatus,
} from "./NewsService.js";
import { logger } from "../lib/logger.js";

/** A pair is "green" when both timeframes are trending in the same direction and the score clears this bar. */
export const GREEN_SCORE_THRESHOLD = 60;

/** 480 M15 bars ≈ 120 hours, enough for ~118 H1 bars after aggregation. */
const M15_HISTORY = 480;

/** Minimum history needed before the trend detector can be trusted. */
const MIN_HISTORY = 60;

/**
 * Hard per-pair budget. The Twelve Data limiter can queue a request for up to
 * a minute when the dashboard and the report overlap; without this cap the
 * whole report could outlive cron-job.org's 30s request timeout.
 */
export const PAIR_TIMEOUT_MS = 20_000;

export const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

const NTFY_BASE_URL = "https://ntfy.sh";

// ─── Candle aggregation ───────────────────────────────────────────────────────

const pad2 = (value: number) => String(value).padStart(2, "0");

const HOUR_MS = 3_600_000;

/**
 * Build H1 candles from M15 candles.
 *
 * Only hours containing exactly the four expected M15 bars are emitted, so a
 * provider gap never produces a fake partial hourly candle. Candles arrive
 * normalized as ISO UTC instants (see TwelveDataService.toUtcIso), aligned to
 * :00/:15/:30/:45, which makes the result identical to a native H1 fetch.
 */
export function aggregateH1FromM15(m15: Candle[]): Candle[] {
  const buckets = new Map<number, Candle[]>();
  for (const candle of m15) {
    const ms = Date.parse(candle.datetime);
    if (!Number.isFinite(ms)) continue;
    const key = Math.floor(ms / HOUR_MS) * HOUR_MS;
    const bucket = buckets.get(key) ?? [];
    bucket.push(candle);
    buckets.set(key, bucket);
  }

  const result: Candle[] = [];
  for (const [keyMs, bars] of buckets) {
    if (bars.length !== 4) continue;
    const sorted = [...bars].sort(
      (a, b) => Date.parse(a.datetime) - Date.parse(b.datetime),
    );
    const expected = [0, 15, 30, 45]
      .map((minute) => new Date(keyMs + minute * 60_000).toISOString())
      .join("|");
    const actual = sorted
      .map((bar) => new Date(Date.parse(bar.datetime)).toISOString())
      .join("|");
    if (actual !== expected) continue;

    result.push({
      datetime: new Date(keyMs).toISOString(),
      open: sorted[0].open,
      high: Math.max(...sorted.map((bar) => bar.high)),
      low: Math.min(...sorted.map((bar) => bar.low)),
      close: sorted[3].close,
      volume: sorted.reduce((sum, bar) => sum + bar.volume, 0),
    });
  }

  return result.sort((a, b) => a.datetime.localeCompare(b.datetime));
}

// ─── Time helpers ─────────────────────────────────────────────────────────────

/** Parse a normalized ISO candle timestamp, tolerating the provider's space form. */
export function parseUtcCandleTime(datetime: string): number {
  const trimmed = datetime.trim();
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const parsed = Date.parse(hasZone ? trimmed : `${trimmed.replace(" ", "T")}Z`);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function wibDate(value: Date): Date {
  return new Date(value.getTime() + WIB_OFFSET_MS);
}

export function formatWibTime(value: Date): string {
  const wib = wibDate(value);
  return `${pad2(wib.getUTCHours())}:${pad2(wib.getUTCMinutes())}`;
}

/**
 * The trading session covered by the report: 17:00–24:00 WIB. Used both to
 * filter the impactful news shown in the message and to label it. After
 * midnight (00:00–00:14) the same evening session is still returned.
 */
export function reportSessionWindow(reference: Date): { start: Date; end: Date } {
  const wib = wibDate(reference);
  let startMs = Date.UTC(
    wib.getUTCFullYear(),
    wib.getUTCMonth(),
    wib.getUTCDate(),
    17,
    0,
  ) - WIB_OFFSET_MS;
  if (reference.getTime() < startMs) startMs -= 24 * 60 * 60 * 1000;
  return { start: new Date(startMs), end: new Date(startMs + 7 * 60 * 60 * 1000) };
}

/**
 * The report window is 17:00–00:14 WIB. The 00:00 candle is the last one of the
 * session; the minutes after 00:14 belong to the next day and stay silent, so a
 * plain "every 15 minutes" scheduler produces exactly one report after midnight.
 * The 5-minute tail absorbs trigger delay: Google Apps Script can start a job a
 * few minutes late and the midnight report must still be sent.
 */
export function isWithinReportWindow(now = new Date()): boolean {
  const wib = wibDate(now);
  const hour = wib.getUTCHours();
  if (hour >= 17) return true;
  return hour === 0 && wib.getUTCMinutes() < 15;
}

// ─── Pair analysis ────────────────────────────────────────────────────────────

export interface AlertPairResult {
  pair: SupportedPair;
  ok: boolean;
  error?: string;
  direction: TrendDirection | "NA";
  score: number;
  level: string;
  trendScore: number;
  trendLevel: string;
  entryScore: number;
  entryLevel: string;
  aligned: boolean;
  green: boolean;
  entryPrice?: number;
  stopLoss?: number;
  tp2?: number;
  riskRewardRatio?: number;
  /** Open time (UTC) of the newest closed M15 candle used for this read. */
  candleTime?: string;
  newsStatus?: NewsRiskStatus;
  newsHeadline?: string;
  /** Impactful calendar events for this pair's currencies. */
  newsEvents?: EconomicEvent[];
}

export function isGreen(aligned: boolean, score: number): boolean {
  return aligned && score >= GREEN_SCORE_THRESHOLD;
}

/** Resolve with the promise, or reject once `ms` elapses. Keeps callers bounded. */
export function withTimeout<T>(promise: Promise<T>, ms: number, label = "operation"): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Run the dashboard pipeline for one pair, returning a report row instead of throwing. */
export async function analyzePairForAlert(pair: SupportedPair): Promise<AlertPairResult> {
  try {
    return await withTimeout(analyzePairNow(pair), PAIR_TIMEOUT_MS, pair);
  } catch (error) {
    logger.warn({ pair, error }, "Alert analysis failed for pair");
    return {
      pair,
      ok: false,
      error: error instanceof Error ? error.message : "Gagal mengambil data",
      direction: "NA",
      score: 0,
      level: "Low",
      trendScore: 0,
      trendLevel: "Low",
      entryScore: 0,
      entryLevel: "Low",
      aligned: false,
      green: false,
    };
  }
}

async function analyzePairNow(pair: SupportedPair): Promise<AlertPairResult> {
  const [candlesM15, newsRisk] = await Promise.all([
    getCandles(pair, "M15", M15_HISTORY),
    getNewsRisk(pair),
  ]);

  const closedM15 = getClosedCandles(candlesM15, "M15");
  const closedH1 = getClosedCandles(aggregateH1FromM15(closedM15), "H1");

  if (closedM15.length < MIN_HISTORY || closedH1.length < MIN_HISTORY) {
    throw new Error(`Riwayat candle belum cukup (M15 ${closedM15.length}, H1 ${closedH1.length})`);
  }

  const trendH1 = analyzeTrendFromCandles(closedH1);
  const trendM15 = analyzeTrendFromCandles(closedM15);
  const setup = buildTradeSetup(
    pair,
    trendH1.direction,
    closedM15,
    trendH1.marketState,
    trendM15.marketState,
    trendM15.direction,
  );
  const confidence = calculateConfidence(
    pair,
    trendH1,
    trendM15,
    closedM15,
    setup.riskRewardRatio,
    newsRisk,
  );

  return {
    pair,
    ok: true,
    direction: setup.direction,
    score: confidence.score,
    level: confidence.level,
    trendScore: confidence.trendScore,
    trendLevel: confidence.trendLevel,
    entryScore: confidence.entryScore,
    entryLevel: confidence.entryLevel,
    aligned: confidence.timeframeAligned,
    green: isGreen(confidence.timeframeAligned, confidence.score),
    entryPrice: setup.entryPrice,
    stopLoss: setup.stopLoss,
    tp2: setup.tp2,
    riskRewardRatio: setup.riskRewardRatio,
    candleTime: closedM15[closedM15.length - 1]?.datetime,
    newsStatus: newsRisk.status,
    newsHeadline: newsRisk.headline,
    newsEvents: newsRisk.upcomingEvents,
  };
}

// ─── Report formatting ────────────────────────────────────────────────────────

export interface AlertReport {
  title: string;
  body: string;
  priority: "high" | "default";
  hasGreen: boolean;
}

function formatLevel(pair: SupportedPair, value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "n/a";
  const decimals = PRICE_DECIMALS[pair] ?? 5;
  return value.toFixed(decimals);
}

const IMPACT_ICON: Record<NewsImpact, string> = {
  HIGH: "⛔",
  MEDIUM: "⚠️",
  LOW: "·",
};

function formatEventTime(scheduledAt: string): string {
  const ms = Date.parse(scheduledAt);
  return Number.isFinite(ms) ? formatWibTime(new Date(ms)) : "--:--";
}

/**
 * The event to warn about on a green row: the earliest HIGH-impact event left
 * in the session, otherwise the earliest MEDIUM one.
 */
function nextPairEvent(row: AlertPairResult, reference: Date): EconomicEvent | undefined {
  const { end } = reportSessionWindow(reference);
  const upcoming = (row.newsEvents ?? [])
    .filter((event) => event.impact !== "LOW")
    .filter((event) => {
      const ms = Date.parse(event.scheduledAt);
      return ms >= reference.getTime() && ms < end.getTime();
    })
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
  return upcoming.find((event) => event.impact === "HIGH") ?? upcoming[0];
}

interface SessionNews {
  rows: EconomicEvent[];
  unavailable: boolean;
}

/** Session events, deduplicated. `unavailable` means the calendar could not be read. */
function collectSessionNews(events: EconomicEvent[] | null, reference: Date): SessionNews {
  if (events === null) return { rows: [], unavailable: true };

  const { start, end } = reportSessionWindow(reference);
  const seen = new Set<string>();
  const rows = events
    .filter((event) => event.impact !== "LOW")
    .filter((event) => {
      const ms = Date.parse(event.scheduledAt);
      return Number.isFinite(ms) && ms >= start.getTime() && ms < end.getTime();
    })
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt))
    .filter((event) => {
      const key = `${event.scheduledAt}|${event.country}|${event.title}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  return { rows, unavailable: false };
}

function formatNewsBlock(news: SessionNews, reference: Date): string {
  const header = "📰 Berita berdampak 17:00–24:00 WIB";
  if (news.unavailable) return `${header}: data kalender tidak tersedia.`;
  if (news.rows.length === 0) return `${header}: tidak ada.`;

  const hasPassed = news.rows.some((event) => Date.parse(event.scheduledAt) < reference.getTime());
  const title = hasPassed ? `${header} (✓ = sudah lewat)` : header;
  const body = news.rows.map((event) => {
    const ms = Date.parse(event.scheduledAt);
    const icon = ms < reference.getTime() ? "✓" : IMPACT_ICON[event.impact];
    return `${icon} ${formatEventTime(event.scheduledAt)} ${event.country} ${event.title}`;
  });
  return [title, ...body].join("\n");
}

/** The 17:00–24:00 WIB news block. Always rendered, whether a pair is green or not. */
export function buildNewsSection(events: EconomicEvent[] | null, reference: Date): string {
  return formatNewsBlock(collectSessionNews(events, reference), reference);
}

function summaryLine(pairs: AlertPairResult[], news: SessionNews): string {
  const green = pairs.filter((row) => row.ok && row.green).length;
  const other = pairs.length - green;
  const newsLabel = news.unavailable
    ? "berita tidak tersedia"
    : news.rows.length === 0
      ? "tidak ada berita"
      : `${news.rows.length} berita berdampak`;
  const base = `Ringkas: ${green} hijau, ${other} belum, ${newsLabel}.`;
  const trendStrongEntryWeak = pairs.filter(
    (row) => row.ok && row.trendScore >= 60 && row.entryScore < 41,
  ).length;
  return trendStrongEntryWeak > 0
    ? `${base}\nCatatan: ${trendStrongEntryWeak} tren kuat tapi entry belum pas.`
    : base;
}

export function buildReport(
  pairs: AlertPairResult[],
  closedAt: Date,
  sessionEvents: EconomicEvent[] | null = [],
): AlertReport {
  const time = formatWibTime(closedAt);
  const news = collectSessionNews(sessionEvents, closedAt);
  const lines: string[] = [
    `FX Report — ${time} WIB`,
    summaryLine(pairs, news),
    "",
    formatNewsBlock(news, closedAt),
    "",
  ];

  for (const row of pairs) {
    if (!row.ok) {
      lines.push(`⚪ ${row.pair} n/a`);
      continue;
    }

    const split = `   Tren ${row.trendScore} · Kualitas entry ${row.entryScore}`;

    if (!row.green) {
      lines.push(`⚪ ${row.pair} · ${row.direction} · Total ${row.score}`);
      lines.push(split);
      continue;
    }

    const event = nextPairEvent(row, closedAt);
    const warning = event
      ? ` · ${IMPACT_ICON[event.impact]} ${formatEventTime(event.scheduledAt)} ${event.country}`
      : "";
    lines.push(`🟢 ${row.pair} · ${row.direction} · Total ${row.score}${warning}`);
    lines.push(split);
    lines.push(
      `   Entry ${formatLevel(row.pair, row.entryPrice)}` +
        ` · SL ${formatLevel(row.pair, row.stopLoss)}` +
        ` · TP2 ${formatLevel(row.pair, row.tp2)}` +
        ` · RR 1:${row.riskRewardRatio?.toFixed(2) ?? "n/a"}`,
    );
  }

  const hasGreen = pairs.some((row) => row.ok && row.green);
  return {
    title: `FX Report ${time} WIB`,
    body: lines.join("\n"),
    priority: hasGreen ? "high" : "default",
    hasGreen,
  };
}

// ─── ntfy delivery ────────────────────────────────────────────────────────────

export function isValidNtfyTopic(topic: string | undefined): topic is string {
  return typeof topic === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(topic);
}

export interface NtfyRequest {
  url: string;
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
  };
}

export function buildNtfyRequest(
  topic: string,
  report: AlertReport,
  dashboardUrl?: string,
): NtfyRequest {
  if (!isValidNtfyTopic(topic)) {
    throw new Error("NTFY_TOPIC tidak valid. Gunakan 8–64 karakter huruf, angka, - atau _.");
  }

  const headers: Record<string, string> = {
    Title: report.title,
    Priority: report.priority,
    Tags: report.hasGreen ? "green_circle,chart_with_upwards_trend" : "bar_chart",
  };
  if (dashboardUrl) headers.Click = dashboardUrl;

  return {
    url: `${NTFY_BASE_URL}/${topic}`,
    init: { method: "POST", headers, body: report.body },
  };
}

export async function publishNtfy(
  topic: string,
  report: AlertReport,
  dashboardUrl?: string,
): Promise<void> {
  const request = buildNtfyRequest(topic, report, dashboardUrl);
  const response = await fetch(request.url, {
    ...request.init,
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 200);
    throw new Error(`ntfy HTTP ${response.status}: ${detail}`);
  }
}

// ─── Orchestration ────────────────────────────────────────────────────────────

export interface AlertRunResult {
  generatedAt: string;
  skipped: boolean;
  skipReason?: string;
  dryRun: boolean;
  sent: boolean;
  report: AlertReport | null;
  pairs: AlertPairResult[];
}

export interface AlertRunOptions {
  dryRun?: boolean;
  force?: boolean;
  topic?: string;
  dashboardUrl?: string;
  now?: Date;
}

export async function runAlertReport(options: AlertRunOptions = {}): Promise<AlertRunResult> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;

  if (!options.force && !isWithinReportWindow(now)) {
    return {
      generatedAt: now.toISOString(),
      skipped: true,
      skipReason: "Di luar jendela 17:00–00:14 WIB. Gunakan ?force=1 untuk uji manual.",
      dryRun,
      sent: false,
      report: null,
      pairs: [],
    };
  }

  if (!dryRun && !isValidNtfyTopic(options.topic)) {
    throw new Error("NTFY_TOPIC belum diset atau tidak valid.");
  }

  const session = reportSessionWindow(now);
  const [pairs, sessionEvents] = await Promise.all([
    Promise.all(SUPPORTED_PAIRS.map((pair) => analyzePairForAlert(pair))),
    getSessionEvents(session.start, session.end).catch((error) => {
      logger.warn({ error }, "Session news unavailable");
      return null;
    }),
  ]);

  const newestCandle = pairs
    .filter((row) => row.ok && row.candleTime)
    .map((row) => row.candleTime as string)
    .sort()
    .at(-1);
  const closedAt = newestCandle
    ? new Date(parseUtcCandleTime(newestCandle) + TIMEFRAME_MS.M15)
    : now;

  const report = buildReport(pairs, closedAt, sessionEvents);

  if (!dryRun) {
    await publishNtfy(options.topic as string, report, options.dashboardUrl);
  }

  return {
    generatedAt: now.toISOString(),
    skipped: false,
    dryRun,
    sent: !dryRun,
    report,
    pairs,
  };
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

/** Constant-time token comparison; a missing or empty token never matches. */
export function isValidAlertToken(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
