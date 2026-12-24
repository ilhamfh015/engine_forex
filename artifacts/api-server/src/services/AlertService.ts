/**
 * AlertService — 15-minute ntfy report for the dashboard pairs.
 *
 * This service is notification-only. It reuses the exact dashboard pipeline
 * (MarketStructure → TradeSetup → EntryConfidence) and never changes scores,
 * thresholds or setup status. "Green" is a display filter, not a new signal.
 *
 * Pair analysis uses the same provider H1 + M15 windows, closed-candle filtering,
 * setup and news risk as GET /analysis/:pair, keeping website and notification
 * scores aligned when they read the same cached candles and news.
 */

import { timingSafeEqual } from "node:crypto";
import {
  analyzeTrendFromCandles,
  MIN_REQUIRED_CANDLES,
  selectPlanDirection,
  SUPPORTED_PAIRS,
  type SupportedPair,
  type TrendDirection,
} from "./MarketStructureService.js";
import {
  calculateConfidence,
  isEntryReady,
  isGreen,
  type ChecklistItem,
} from "./EntryConfidenceService.js";
import {
  applySetupAdvisory,
  buildTradeSetup,
  type TradeSetupStatus,
} from "./TradeSetupService.js";
import { recordAnalysisSnapshot } from "./AnalysisLedgerService.js";
import { appendSignalSnapshot } from "./SignalHistoryService.js";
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
import {
  appendNotificationHistory,
  type NotificationHistoryEvent,
  type NotificationPairSnapshot,
} from "./NotificationHistoryService.js";

export { GREEN_SCORE_THRESHOLD, isEntryReady, isGreen } from "./EntryConfidenceService.js";

/** Same closed-candle window used by GET /analysis/:pair. */
const CANDLE_HISTORY = 100;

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
  scoreAvailable: boolean;
  level: string;
  trendScore: number;
  trendLevel: string;
  entryScore: number;
  entryLevel: string;
  aligned: boolean;
  green: boolean;
  /** Green bias whose entry score clears ENTRY_READY_SCORE_THRESHOLD. */
  entryReady?: boolean;
  setupStatus?: TradeSetupStatus;
  currentPrice?: number;
  entryZoneMin?: number;
  entryZoneMax?: number;
  inZone?: boolean;
  entryPrice?: number;
  stopLoss?: number;
  tp1?: number;
  tp2?: number;
  riskRewardRatio?: number;
  riskPoints?: number;
  /** Confidence checklist details retained for later review/analysis. */
  checklist?: ChecklistItem[];
  /** Open time (UTC) of the newest closed M15 candle used for this read. */
  candleTime?: string;
  newsStatus?: NewsRiskStatus;
  newsHeadline?: string;
  /** Impactful calendar events for this pair's currencies. */
  newsEvents?: EconomicEvent[];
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
      scoreAvailable: false,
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
  const [candlesH1, candlesM15, newsRisk] = await Promise.all([
    getCandles(pair, "H1", CANDLE_HISTORY),
    getCandles(pair, "M15", CANDLE_HISTORY),
    getNewsRisk(pair),
  ]);

  const closedH1 = getClosedCandles(candlesH1, "H1");
  const closedM15 = getClosedCandles(candlesM15, "M15");

  if (closedM15.length < MIN_REQUIRED_CANDLES || closedH1.length < MIN_REQUIRED_CANDLES) {
    throw new Error(`Riwayat candle belum cukup (M15 ${closedM15.length}, H1 ${closedH1.length})`);
  }

  const trendH1 = analyzeTrendFromCandles(closedH1);
  const trendM15 = analyzeTrendFromCandles(closedM15);
  const plan = selectPlanDirection(trendH1, trendM15);
  const setup = buildTradeSetup(
    pair,
    plan.direction,
    closedM15,
    trendH1.marketState,
    trendM15.marketState,
    trendM15.lean ?? trendM15.direction,
    {
      h1Candles: closedH1,
      directionValid: plan.valid,
      h1Lean: trendH1.lean ?? trendH1.direction,
      m15Lean: trendM15.lean ?? trendM15.direction,
      h1Structure: trendH1.structure,
    },
  );
  const confidence = calculateConfidence(
    pair,
    trendH1,
    trendM15,
    closedM15,
    setup.riskRewardRatio,
    newsRisk,
  );
  const tradeSetup = applySetupAdvisory(setup, {
    score: confidence.score,
    timeframeAligned: confidence.timeframeAligned,
    checklist: confidence.checklist,
    newsStatus: newsRisk.status,
    directionValid: plan.valid,
  });
  const green = confidence.scoreAvailable && isGreen(confidence.timeframeAligned, confidence.score);
  const entryReady = confidence.scoreAvailable
    && isEntryReady(confidence.timeframeAligned, confidence.score, confidence.entryScore);
  const inZone = tradeSetup.currentPrice >= tradeSetup.entryZoneMin
    && tradeSetup.currentPrice <= tradeSetup.entryZoneMax;

  // Record the same decision context the dashboard logs so the development
  // ledger covers cron runs as well as manual analysis. Best-effort only.
  await recordAnalysisSnapshot({
    pair,
    source: "alert",
    closedH1,
    closedM15,
    trendH1,
    trendM15,
    confidence,
    setup: tradeSetup,
    summary: null,
    newsRisk,
  });

  // Compact signal log so /analysis/:pair/history works without DATABASE_URL.
  await appendSignalSnapshot({
    source: "alert",
    pair,
    closedM15,
    plan,
    trendH1,
    trendM15,
    confidence,
    setup: tradeSetup,
    newsRisk,
  });

  return {
    pair,
    ok: true,
    direction: tradeSetup.direction,
    score: confidence.score,
    scoreAvailable: confidence.scoreAvailable,
    level: confidence.level,
    trendScore: confidence.trendScore,
    trendLevel: confidence.trendLevel,
    entryScore: confidence.entryScore,
    entryLevel: confidence.entryLevel,
    aligned: confidence.timeframeAligned,
    green,
    entryReady,
    setupStatus: tradeSetup.status,
    currentPrice: tradeSetup.currentPrice,
    entryZoneMin: tradeSetup.entryZoneMin,
    entryZoneMax: tradeSetup.entryZoneMax,
    inZone,
    checklist: confidence.checklist,
    entryPrice: tradeSetup.entryPrice,
    stopLoss: tradeSetup.stopLoss,
    tp1: tradeSetup.tp1,
    tp2: tradeSetup.tp2,
    riskRewardRatio: tradeSetup.riskRewardRatio,
    riskPoints: tradeSetup.riskPoints,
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

/** Green rows worth surfacing as a limit plan: entry score clears the bar or setup is already READY. */
function isActionableGreen(row: AlertPairResult): boolean {
  return row.green && (row.entryReady === true || row.setupStatus === "READY");
}

function formatZoneLocation(row: AlertPairResult): string {
  const { currentPrice, entryZoneMin, entryZoneMax } = row;
  if (
    currentPrice === undefined
    || entryZoneMin === undefined
    || entryZoneMax === undefined
  ) {
    return "";
  }
  if (currentPrice >= entryZoneMin && currentPrice <= entryZoneMax) {
    return "harga di dalam zona entry";
  }
  const distance = currentPrice > entryZoneMax
    ? currentPrice - entryZoneMax
    : entryZoneMin - currentPrice;
  const side = currentPrice > entryZoneMax ? "di atas" : "di bawah";
  const risk = row.riskPoints ?? (
    row.entryPrice !== undefined && row.stopLoss !== undefined
      ? Math.abs(row.entryPrice - row.stopLoss)
      : 0
  );
  const amount = risk > 0
    ? `${(distance / risk).toFixed(1)}R`
    : `${formatLevel(row.pair, distance)} pts`;
  return `harga ${amount} ${side} zona entry`;
}

function formatStatusLine(row: AlertPairResult): string {
  const status = row.setupStatus ?? "WAIT";
  const location = formatZoneLocation(row);
  const head = location ? `Status: ${status} — ${location}.` : `Status: ${status}.`;
  return isActionableGreen(row) ? head : `${head} Belum layak entry.`;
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

function formatCandleM15(value: string | undefined): string {
  if (!value) return "Candle M15: —";
  const trimmed = value.trim();
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const ms = Date.parse(hasZone ? trimmed : `${trimmed.replace(" ", "T")}Z`);
  return Number.isFinite(ms) ? `Candle M15: ${formatWibTime(new Date(ms))} WIB` : "Candle M15: —";
}

const CRYPTO_BASES = ["BTC", "ETH", "SOL", "XRP", "DOGE", "ADA", "BNB", "LTC"];

function isCryptoPair(pair: string): boolean {
  const symbol = pair.toUpperCase();
  return CRYPTO_BASES.some((base) => symbol.startsWith(base));
}

/** Forex closes Friday 22:00 UTC and reopens Sunday 22:00 UTC. */
function isForexMarketClosed(referenceMs: number): boolean {
  const at = new Date(referenceMs);
  const day = at.getUTCDay(); // 0 = Sunday, 6 = Saturday
  const hour = at.getUTCHours();
  if (day === 6) return true;
  if (day === 5 && hour >= 22) return true;
  if (day === 0 && hour < 22) return true;
  return false;
}

/** Whether this pair's market is closed at `referenceMs`; crypto pairs trade 24/7. */
export function isMarketClosed(pair: string, referenceMs: number): boolean {
  if (isCryptoPair(pair)) return false;
  return isForexMarketClosed(referenceMs);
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

  // Tambahan: tampilkan ringkasan eksplisit untuk event HIGH yang akan datang,
  // supaya pengguna tidak hanya melihat daftar yang sudah lewat.
  const upcomingHigh = news.rows
    .filter((event) => event.impact === "HIGH")
    .filter((event) => Date.parse(event.scheduledAt) >= reference.getTime())
    .slice(0, 3);

  const upcomingHighLine = upcomingHigh.length
    ? `HIGH mendatang: ${upcomingHigh.map((e) => `${formatEventTime(e.scheduledAt)} ${e.country} ${e.title}`).join(" · ")}`
    : "HIGH mendatang: tidak ada.";

  const body = news.rows.map((event) => {
    const ms = Date.parse(event.scheduledAt);
    const icon = ms < reference.getTime() ? "✓" : IMPACT_ICON[event.impact];
    return `${icon} ${formatEventTime(event.scheduledAt)} ${event.country} ${event.title}`;
  });
  return [title, upcomingHighLine, ...body].join("\n");
}

/** The 17:00–24:00 WIB news block. Always rendered, whether a pair is green or not. */
export function buildNewsSection(events: EconomicEvent[] | null, reference: Date): string {
  return formatNewsBlock(collectSessionNews(events, reference), reference);
}

function summaryLine(pairs: AlertPairResult[], news: SessionNews): string {
  const greenRows = pairs.filter((row) => row.ok && row.scoreAvailable && row.green);
  const readyCount = greenRows.filter(isActionableGreen).length;
  const other = pairs.length - greenRows.length;
  const newsLabel = news.unavailable
    ? "berita tidak tersedia"
    : news.rows.length === 0
      ? "tidak ada berita"
      : `${news.rows.length} berita berdampak`;
  const base = `Ringkas: ${greenRows.length} hijau, ${readyCount} siap limit, ${other} belum, ${newsLabel}.`;
  const trendStrongEntryWeak = pairs.filter(
    (row) => row.ok && row.scoreAvailable && row.trendScore >= 60 && row.entryScore < 41,
  ).length;
  return trendStrongEntryWeak > 0
    ? `${base}\nCatatan: ${trendStrongEntryWeak} tren kuat tapi entry belum pas.`
    : base;
}

export function buildReport(
  pairs: AlertPairResult[],
  closedAt: Date,
  sessionEvents: EconomicEvent[] | null = [],
  marketClosedAt: Date = closedAt,
): AlertReport {
  const news = collectSessionNews(sessionEvents, closedAt);
  const lines: string[] = [
    "PAIR SIGNAL",
    summaryLine(pairs, news),
    "",
    formatNewsBlock(news, closedAt),
    "",
  ];

  const pairBlocks: string[] = [];
  for (const row of pairs) {
    const marketTag = isMarketClosed(row.pair, marketClosedAt.getTime()) ? " · TUTUP" : "";

    if (!row.ok) {
      pairBlocks.push(`${row.pair} n/a${marketTag}`);
      continue;
    }
    if (!row.scoreAvailable) {
      pairBlocks.push([`${row.pair}${marketTag}`, "Data belum tersedia", formatCandleM15(row.candleTime)].join("\n"));
      continue;
    }

    const headline = `${row.pair} · ${row.direction}`;
    const split =
      `Tren: ${row.trendScore} | Entry: ${row.entryScore}` +
      ` | Gabungan: ${row.score} (${row.level})`;
    const candleLine = formatCandleM15(row.candleTime);

    if (!row.green) {
      pairBlocks.push([`${headline}${marketTag}`, split, candleLine].join("\n"));
      continue;
    }

    const actionable = isActionableGreen(row);
    const label = row.setupStatus === "READY"
      ? "ENTRY READY"
      : actionable
        ? "SIAP LIMIT"
        : "HIJAU (BIAS)";
    const event = nextPairEvent(row, closedAt);
    const warning = event
      ? ` · ${IMPACT_ICON[event.impact]} ${formatEventTime(event.scheduledAt)} ${event.country}`
      : "";
    const levels =
      `SL ${formatLevel(row.pair, row.stopLoss)}` +
      ` · TP1 ${formatLevel(row.pair, row.tp1)}` +
      ` · TP2 ${formatLevel(row.pair, row.tp2)}`;
    const planLines = row.setupStatus === "READY"
      ? [`Entry ${formatLevel(row.pair, row.entryPrice)} · ${levels}`]
      : actionable
        ? [
            `LIMIT ${row.direction} ${formatLevel(row.pair, row.entryPrice)} · ${levels}`,
            "Berlaku 8 candle M15 · bukan market entry",
          ]
        : [];
    pairBlocks.push([
      `${headline} · ${label}${marketTag}${warning}`,
      split,
      candleLine,
      formatStatusLine(row),
      ...planLines,
    ].join("\n"));
  }
  lines.push(pairBlocks.join("\n\n"));

  const hasGreen = pairs.some((row) => row.ok && row.scoreAvailable && row.green);
  const hasActionable = pairs.some((row) => row.ok && row.scoreAvailable && isActionableGreen(row));
  return {
    title: "PAIR SIGNAL",
    body: lines.join("\n"),
    priority: hasActionable ? "high" : "default",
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

function notificationPairs(pairs: AlertPairResult[]): NotificationPairSnapshot[] {
  return pairs.map((row) => ({
    pair: row.pair,
    ok: row.ok,
    direction: row.direction,
    score: row.score,
    scoreAvailable: row.scoreAvailable,
    level: row.level,
    trendScore: row.trendScore,
    trendLevel: row.trendLevel,
    entryScore: row.entryScore,
    entryLevel: row.entryLevel,
    aligned: row.aligned,
    green: row.green,
    ...(row.entryReady !== undefined ? { entryReady: row.entryReady } : {}),
    ...(row.setupStatus ? { setupStatus: row.setupStatus } : {}),
    ...(row.currentPrice !== undefined ? { currentPrice: row.currentPrice } : {}),
    ...(row.entryZoneMin !== undefined ? { entryZoneMin: row.entryZoneMin } : {}),
    ...(row.entryZoneMax !== undefined ? { entryZoneMax: row.entryZoneMax } : {}),
    ...(row.inZone !== undefined ? { inZone: row.inZone } : {}),
    ...(row.checklist ? { checklist: row.checklist.map((item) => ({ ...item })) } : {}),
    ...(row.entryPrice !== undefined ? { entryPrice: row.entryPrice } : {}),
    ...(row.stopLoss !== undefined ? { stopLoss: row.stopLoss } : {}),
    ...(row.tp1 !== undefined ? { tp1: row.tp1 } : {}),
    ...(row.tp2 !== undefined ? { tp2: row.tp2 } : {}),
    ...(row.riskRewardRatio !== undefined ? { riskRewardRatio: row.riskRewardRatio } : {}),
    ...(row.riskPoints !== undefined ? { riskPoints: row.riskPoints } : {}),
    ...(row.candleTime ? { candleTime: row.candleTime } : {}),
    ...(row.newsStatus ? { newsStatus: row.newsStatus } : {}),
    ...(row.newsHeadline ? { newsHeadline: row.newsHeadline } : {}),
    ...(row.error ? { error: historyError(row.error) } : {}),
  }));
}

function historyError(error: unknown, secrets: Array<string | undefined> = []): string {
  let message: string;
  try {
    message = error instanceof Error ? error.message : String(error);
  } catch {
    message = "Unknown error";
  }

  const knownSecrets = [
    ...secrets,
    process.env.ALERT_TOKEN,
    process.env.NTFY_TOPIC,
    process.env.TWELVE_DATA_API_KEY,
    process.env.DATABASE_URL,
  ];
  for (const secret of knownSecrets) {
    if (secret) message = message.split(secret).join("[redacted]");
  }
  return message.slice(0, 2_000);
}

async function recordNotification(
  event: NotificationHistoryEvent,
  generatedAt: string,
  report: AlertReport,
  pairs: AlertPairResult[],
  error?: string,
): Promise<void> {
  try {
    await appendNotificationHistory({
      event,
      generatedAt,
      report: { ...report },
      pairs: notificationPairs(pairs),
      ...(error ? { error } : {}),
    });
  } catch (historyFailure) {
    // History is observational only; neither construction nor append failures may
    // affect notification delivery (or replace an original delivery error).
    try {
      logger.warn(
        { error: historyError(historyFailure) },
        "Failed to record notification history; notification was not blocked",
      );
    } catch {
      // Logging must never escape into alert delivery.
    }
  }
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

  const report = buildReport(pairs, closedAt, sessionEvents, now);
  const generatedAt = now.toISOString();

  if (dryRun) {
    await recordNotification("dry_run", generatedAt, report, pairs);
  } else {
    try {
      await publishNtfy(options.topic as string, report, options.dashboardUrl);
      await recordNotification("sent", generatedAt, report, pairs);
    } catch (error) {
      await recordNotification(
        "failed",
        generatedAt,
        report,
        pairs,
        historyError(error, [options.topic]),
      );
      throw error;
    }
  }

  return {
    generatedAt,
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
