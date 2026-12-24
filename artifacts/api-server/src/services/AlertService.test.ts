import assert from "node:assert/strict";
import test from "node:test";

// The development ledger is observational; unit tests must not append to the
// local JSONL sink.
process.env.ANALYSIS_LEDGER_ENABLED = "false";

import {
  GREEN_SCORE_THRESHOLD,
  aggregateH1FromM15,
  buildNtfyRequest,
  buildReport,
  formatWibTime,
  isGreen,
  isValidAlertToken,
  isValidNtfyTopic,
  isWithinReportWindow,
  parseUtcCandleTime,
  reportSessionWindow,
  runAlertReport,
  withTimeout,
  type AlertPairResult,
} from "./AlertService.js";
import type { Candle } from "./TwelveDataService.js";
import type { EconomicEvent } from "./NewsService.js";

function m15(datetime: string, open: number, high: number, low: number, close: number): Candle {
  return { datetime, open, high, low, close, volume: 10 };
}

const bar = (hour: string, minute: string) =>
  m15(`2026-12-05T${hour}:${minute}:00.000Z`, 1, 1, 1, 1);

function pairRow(overrides: Partial<AlertPairResult> = {}): AlertPairResult {
  return {
    pair: "EURUSD",
    ok: true,
    direction: "BUY",
    score: 72,
    scoreAvailable: true,
    level: "High",
    trendScore: 80,
    trendLevel: "High",
    entryScore: 58,
    entryLevel: "Medium",
    aligned: true,
    green: true,
    entryReady: false,
    setupStatus: "WAIT",
    currentPrice: 1.091,
    entryZoneMin: 1.0845,
    entryZoneMax: 1.0855,
    inZone: false,
    entryPrice: 1.085,
    stopLoss: 1.082,
    tp1: 1.088,
    tp2: 1.091,
    riskRewardRatio: 2,
    riskPoints: 0.003,
    candleTime: "2026-12-05 10:00:00",
    ...overrides,
  };
}

test("aggregateH1FromM15 combines four consecutive bars into one H1 candle", () => {
  const bars = [
    m15("2026-12-05T10:00:00.000Z", 1.0, 1.2, 0.9, 1.1),
    m15("2026-12-05T10:15:00.000Z", 1.1, 1.3, 1.0, 1.2),
    m15("2026-12-05T10:30:00.000Z", 1.2, 1.15, 1.05, 1.1),
    m15("2026-12-05T10:45:00.000Z", 1.1, 1.4, 1.08, 1.35),
  ];

  const [hour] = aggregateH1FromM15(bars);
  assert.equal(hour.datetime, "2026-12-05T10:00:00.000Z");
  assert.equal(hour.open, 1.0);
  assert.equal(hour.high, 1.4);
  assert.equal(hour.low, 0.9);
  assert.equal(hour.close, 1.35);
  assert.equal(hour.volume, 40);
});

test("aggregateH1FromM15 drops hours with a missing or out-of-order bar", () => {
  const bars = [
    m15("2026-12-05T10:00:00.000Z", 1, 1, 1, 1),
    m15("2026-12-05T10:30:00.000Z", 1, 1, 1, 1), // 10:15 missing
    m15("2026-12-05T10:45:00.000Z", 1, 1, 1, 1),
    bar("11", "00"),
    bar("11", "15"),
    bar("11", "30"),
    bar("11", "45"),
  ];

  const hours = aggregateH1FromM15(bars);
  assert.deepEqual(hours.map((hour) => hour.datetime), ["2026-12-05T11:00:00.000Z"]);
});

test("aggregateH1FromM15 output is sorted ascending", () => {
  const bars = [
    ...["00", "15", "30", "45"].map((minute) => bar("12", minute)),
    ...["00", "15", "30", "45"].map((minute) => bar("11", minute)),
  ];

  assert.deepEqual(
    aggregateH1FromM15(bars).map((hour) => hour.datetime),
    ["2026-12-05T11:00:00.000Z", "2026-12-05T12:00:00.000Z"],
  );
});

test("aggregateH1FromM15 accepts unsorted input within an hour", () => {
  const bars = [
    bar("10", "45"),
    bar("10", "15"),
    bar("10", "00"),
    bar("10", "30"),
  ];

  const [hour] = aggregateH1FromM15(bars);
  assert.equal(hour.datetime, "2026-12-05T10:00:00.000Z");
});

test("isGreen requires alignment and the score threshold", () => {
  assert.equal(isGreen(true, GREEN_SCORE_THRESHOLD + 1), true);
  assert.equal(isGreen(true, GREEN_SCORE_THRESHOLD), false);
  assert.equal(isGreen(true, GREEN_SCORE_THRESHOLD - 1), false);
  assert.equal(isGreen(false, 100), false);
});

test("buildReport marks green rows with levels and others with direction + score", () => {
  const closedAt = new Date("2026-12-04T12:00:00Z"); // Friday 19:00 WIB; market open
  const report = buildReport(
    [
      pairRow({ entryReady: true, entryScore: 68 }),
      pairRow({ pair: "GBPUSD", direction: "SELL", score: 55, level: "Medium", aligned: false, green: false }),
      pairRow({ pair: "USDJPY", ok: false, direction: "NA", score: 0, scoreAvailable: false, green: false, error: "timeout" }),
    ],
    closedAt,
  );

  assert.equal(report.title, "PAIR SIGNAL");
  assert.equal(report.priority, "high");
  assert.equal(report.hasGreen, true);
  assert.match(report.body, /^PAIR SIGNAL/);
  assert.match(report.body, /EURUSD · BUY · SIAP LIMIT\nTren: 80 \| Entry: 68 \| Gabungan: 72 \(High\)/);
  assert.match(report.body, /Status: WAIT — harga 1\.8R di atas zona entry\./);
  assert.match(report.body, /LIMIT BUY 1\.08500 · SL 1\.08200 · TP1 1\.08800 · TP2 1\.09100/);
  assert.match(report.body, /Berlaku 8 candle M15 · bukan market entry/);
  assert.match(report.body, /Candle M15: 17:00 WIB/);
  assert.match(report.body, /GBPUSD · SELL\nTren: 80 \| Entry: 58 \| Gabungan: 55 \(Medium\)/);
  assert.match(report.body, /USDJPY n\/a/);
});

test("buildReport marks a green bias as non-actionable until entry score clears 60", () => {
  const report = buildReport([pairRow()], new Date("2026-12-04T12:00:00Z"));

  assert.equal(report.priority, "default");
  assert.match(report.body, /EURUSD · BUY · HIJAU \(BIAS\)/);
  assert.match(report.body, /Status: WAIT — harga 1\.8R di atas zona entry\. Belum layak entry\./);
  assert.doesNotMatch(report.body, /LIMIT /);
  assert.doesNotMatch(report.body, /Entry 1\./);
});

test("buildReport shows LIMIT with validity window for entry-ready green rows", () => {
  const report = buildReport(
    [pairRow({ entryReady: true, entryScore: 68 })],
    new Date("2026-12-04T12:00:00Z"),
  );

  assert.equal(report.priority, "high");
  assert.match(report.body, /EURUSD · BUY · SIAP LIMIT/);
  assert.match(report.body, /LIMIT BUY 1\.08500 · SL 1\.08200 · TP1 1\.08800 · TP2 1\.09100/);
  assert.match(report.body, /Berlaku 8 candle M15 · bukan market entry/);
  assert.doesNotMatch(report.body, /Belum layak entry/);
});

test("buildReport marks a READY setup as ENTRY READY", () => {
  const report = buildReport(
    [pairRow({ setupStatus: "READY", inZone: true, currentPrice: 1.085 })],
    new Date("2026-12-04T12:00:00Z"),
  );

  assert.equal(report.priority, "high");
  assert.match(report.body, /EURUSD · BUY · ENTRY READY/);
  assert.match(report.body, /Status: READY — harga di dalam zona entry\./);
  assert.match(report.body, /Entry 1\.08500 · SL 1\.08200 · TP1 1\.08800 · TP2 1\.09100/);
});

test("market-closed marker applies to Forex pairs, not 24/7 BTCUSD", () => {
  const marketClosedAt = new Date("2026-12-05T12:00:00Z"); // Saturday
  const report = buildReport(
    [
      pairRow({ pair: "EURUSD" }),
      pairRow({ pair: "GBPUSD", ok: false, direction: "NA", scoreAvailable: false }),
      pairRow({ pair: "USDJPY", scoreAvailable: false, green: false }),
      pairRow({ pair: "BTCUSD" }),
    ],
    marketClosedAt,
    [],
    marketClosedAt,
  );

  assert.match(report.body, /EURUSD · BUY · HIJAU \(BIAS\) · TUTUP/);
  assert.match(report.body, /GBPUSD n\/a · TUTUP/);
  assert.match(report.body, /USDJPY · TUTUP\nData belum tersedia/);
  assert.match(report.body, /BTCUSD · BUY · HIJAU \(BIAS\)/);
  assert.doesNotMatch(report.body, /BTCUSD[^\n]*TUTUP/);
});

test("market-closed marker is omitted while the market is open", () => {
  const marketOpenAt = new Date("2026-12-04T12:00:00Z"); // Friday 19:00 WIB; market open
  const report = buildReport([pairRow()], marketOpenAt, [], marketOpenAt);
  assert.doesNotMatch(report.body, /TUTUP/);
});

test("BTCUSD remains visible in every pair outcome", () => {
  const closedAt = new Date("2026-12-05T12:00:00Z");
  const scenarios: Array<Partial<AlertPairResult>> = [
    { ok: true, scoreAvailable: true, green: true, score: 63 },
    { ok: true, scoreAvailable: true, green: false, score: 45 },
    { ok: true, scoreAvailable: false, green: false, score: 0 },
    { ok: false, scoreAvailable: false, green: false, score: 0 },
  ];

test("unavailable scores are explicit rather than fake zero scores", () => {
  const closedAt = new Date("2026-12-05T12:00:00Z");
  const report = buildReport([
    pairRow({
      pair: "BTCUSD",
      ok: true,
      scoreAvailable: false,
      green: false,
      score: 0,
      trendScore: 0,
      entryScore: 0,
      level: "Low",
    }),
  ], closedAt);

  assert.match(report.body, /BTCUSD\nData belum tersedia/);
  assert.doesNotMatch(report.body, /Gabungan: 0/);
  assert.doesNotMatch(report.body, /Tren: 0 \| Entry: 0/);
});

function event(
  scheduledAt: string,
  country: string,
  title: string,
  impact: "HIGH" | "MEDIUM" | "LOW",
): EconomicEvent {
  return { scheduledAt, country, title, impact, forecast: "", previous: "" };
}

test("reportSessionWindow covers 17:00–24:00 WIB, including after midnight", () => {
  const evening = reportSessionWindow(new Date("2026-12-05T12:00:00Z")); // 19:00 WIB
  assert.equal(evening.start.toISOString(), "2026-12-05T10:00:00.000Z");
  assert.equal(evening.end.toISOString(), "2026-12-05T17:00:00.000Z");

  const afterMidnight = reportSessionWindow(new Date("2026-12-05T17:05:00Z")); // 00:05 WIB
  assert.equal(afterMidnight.start.toISOString(), "2026-12-05T10:00:00.000Z");
  assert.equal(afterMidnight.end.toISOString(), "2026-12-05T17:00:00.000Z");
});

test("buildReport lists session news once, with impact icons and passed markers", () => {
  const closedAt = new Date("2026-12-05T12:00:00Z"); // 19:00 WIB
  const report = buildReport([pairRow()], closedAt, [
    event("2026-12-05T10:30:00Z", "EUR", "ECB Lagarde Speaks", "MEDIUM"), // 17:30 WIB, passed
    event("2026-12-05T12:30:00Z", "USD", "CPI m/m", "HIGH"), // 19:30 WIB
    event("2026-12-05T12:30:00Z", "USD", "CPI m/m", "HIGH"), // duplicate
    event("2026-12-05T14:00:00Z", "USD", "ISM Services PMI", "MEDIUM"), // 21:00 WIB
    event("2026-12-05T15:00:00Z", "USD", "Minor data", "LOW"), // dropped
    event("2026-12-05T18:00:00Z", "USD", "Next day event", "HIGH"), // 01:00 WIB, outside
  ]);

  assert.match(report.body, /📰 Berita berdampak 17:00–24:00 WIB \(✓ = sudah lewat\)/);
  assert.match(report.body, /✓ 17:30 EUR ECB Lagarde Speaks/);
  assert.match(report.body, /⛔ 19:30 USD CPI m\/m/);
  assert.match(report.body, /⚠️ 21:00 USD ISM Services PMI/);
  assert.doesNotMatch(report.body, /Minor data/);
  assert.doesNotMatch(report.body, /Next day event/);
  // CPI m/m appears twice now:
  // 1) in the explicit upcoming-high summary line
  // 2) in the per-event icon list
  assert.equal((report.body.match(/CPI m\/m/g) ?? []).length, 2);
});

test("buildReport warns on a green pair when impactful news is still upcoming", () => {
  const closedAt = new Date("2026-12-04T12:00:00Z"); // Friday 19:00 WIB; market open
  const report = buildReport(
    [pairRow({ newsEvents: [event("2026-12-04T12:30:00Z", "USD", "CPI m/m", "HIGH")] })],
    closedAt,
    [event("2026-12-04T12:30:00Z", "USD", "CPI m/m", "HIGH")],
  );

  assert.match(report.body, /EURUSD · BUY · HIJAU \(BIAS\) · ⛔ 19:30 USD/);
});

test("buildReport prefers the next HIGH event over an earlier MEDIUM one", () => {
  const closedAt = new Date("2026-12-04T12:00:00Z"); // Friday 19:00 WIB; market open
  const report = buildReport(
    [
      pairRow({
        newsEvents: [
          event("2026-12-04T12:15:00Z", "USD", "Fed Speech", "MEDIUM"), // 19:15 WIB
          event("2026-12-04T13:00:00Z", "USD", "CPI m/m", "HIGH"), // 20:00 WIB
        ],
      }),
    ],
    closedAt,
  );

  assert.match(report.body, /EURUSD · BUY · HIJAU \(BIAS\) · ⛔ 20:00 USD/);
});

test("buildReport does not warn on a green pair when the news already passed", () => {
  const closedAt = new Date("2026-12-04T12:00:00Z"); // Friday 19:00 WIB; market open
  const report = buildReport(
    [pairRow({ newsEvents: [event("2026-12-04T10:30:00Z", "USD", "CPI m/m", "HIGH")] })],
    closedAt,
  );

  assert.match(report.body, /EURUSD · BUY · HIJAU \(BIAS\)\n/);
  assert.doesNotMatch(report.body, /EURUSD · BUY.*⛔/);
});

test("buildReport always shows the news block, even when no pair is green", () => {
  const report = buildReport(
    [pairRow({ green: false, aligned: false, score: 50 })],
    new Date("2026-12-05T12:00:00Z"),
    [event("2026-12-05T12:30:00Z", "USD", "CPI m/m", "HIGH")],
  );

  assert.match(report.body, /Ringkas: 0 hijau, 0 siap limit, 1 belum, 1 berita berdampak\./);
  assert.match(
    report.body,
    /📰 Berita berdampak 17:00–24:00 WIB[\s\S]*⛔ 19:30 USD CPI m\/m/,
  );
  assert.ok(
    report.body.indexOf("📰 Berita berdampak") < report.body.indexOf("EURUSD"),
    "news must appear before the pair list",
  );
});

test("buildReport summary reports green, other and news counts", () => {
  const report = buildReport(
    [pairRow(), pairRow({ pair: "GBPUSD", green: false, aligned: false, score: 50 })],
    new Date("2026-12-05T12:00:00Z"),
    [],
  );

  assert.match(report.body, /Ringkas: 1 hijau, 0 siap limit, 1 belum, tidak ada berita\./);
});

test("buildReport flags a strong trend with a weak entry", () => {
  const report = buildReport(
    [pairRow({ entryScore: 30, entryLevel: "Low" })],
    new Date("2026-12-04T12:00:00Z"),
    [],
  );

  assert.match(report.body, /EURUSD · BUY · HIJAU \(BIAS\)\nTren: 80 \| Entry: 30 \| Gabungan: 72 \(High\)/);
  assert.match(report.body, /Catatan: 1 tren kuat tapi entry belum pas\./);
});

test("buildReport states when there is no impactful news in the session", () => {
  const report = buildReport([pairRow()], new Date("2026-12-05T12:00:00Z"), []);
  assert.match(report.body, /📰 Berita berdampak 17:00–24:00 WIB: tidak ada\./);
});

test("buildReport reports unavailable calendar data instead of claiming no news", () => {
  const report = buildReport([pairRow()], new Date("2026-12-05T12:00:00Z"), null);
  assert.match(report.body, /📰 Berita berdampak 17:00–24:00 WIB: data kalender tidak tersedia\./);
  assert.doesNotMatch(report.body, /tidak ada\./);
});

test("buildReport uses default priority when no pair is green", () => {
  const report = buildReport(
    [pairRow({ green: false, aligned: false, score: 50 })],
    new Date("2026-12-05T12:00:00Z"),
  );

  assert.equal(report.priority, "default");
  assert.equal(report.hasGreen, false);
  assert.doesNotMatch(report.body, /Entry 1\./);
});
  assert.equal(formatWibTime(new Date("2026-12-05T12:00:00Z")), "19:00");
  assert.equal(formatWibTime(new Date("2026-12-05T17:00:00Z")), "00:00");
});

test("parseUtcCandleTime accepts ISO and provider space formats", () => {
  const iso = parseUtcCandleTime("2026-12-05T12:00:00.000Z");
  const space = parseUtcCandleTime("2026-12-05 12:00:00");
  assert.equal(iso, Date.parse("2026-12-05T12:00:00.000Z"));
  assert.equal(space, Date.parse("2026-12-05T12:00:00.000Z"));
});

test("isWithinReportWindow covers 17:00–00:14 WIB and nothing else", () => {
  // 10:00 UTC = 17:00 WIB
  assert.equal(isWithinReportWindow(new Date("2026-12-05T10:00:00Z")), true);
  // 09:59 UTC = 16:59 WIB
  assert.equal(isWithinReportWindow(new Date("2026-12-05T09:59:00Z")), false);
  // 16:59 UTC = 23:59 WIB
  assert.equal(isWithinReportWindow(new Date("2026-12-05T16:59:00Z")), true);
  // 17:00 UTC = 00:00 WIB next day
  assert.equal(isWithinReportWindow(new Date("2026-12-05T17:00:00Z")), true);
  // 17:14 UTC = 00:14 WIB next day (delayed midnight report still allowed)
  assert.equal(isWithinReportWindow(new Date("2026-12-05T17:14:00Z")), true);
  // 17:15 UTC = 00:15 WIB next day
  assert.equal(isWithinReportWindow(new Date("2026-12-05T17:15:00Z")), false);
  // 18:00 UTC = 01:00 WIB next day
  assert.equal(isWithinReportWindow(new Date("2026-12-05T18:00:00Z")), false);
});

test("isValidAlertToken rejects empty and mismatched tokens", () => {
  assert.equal(isValidAlertToken("secret", "secret"), true);
  assert.equal(isValidAlertToken("secret", "secreT"), false);
  assert.equal(isValidAlertToken("short", "longer"), false);
  assert.equal(isValidAlertToken(undefined, "secret"), false);
  assert.equal(isValidAlertToken("secret", undefined), false);
});

test("isValidNtfyTopic only allows ntfy-safe topics", () => {
  assert.equal(isValidNtfyTopic("fx-alert-9f3k2m7q1x"), true);
  assert.equal(isValidNtfyTopic("short"), false);
  assert.equal(isValidNtfyTopic("fx alert 123"), false);
  assert.equal(isValidNtfyTopic("fx/alert/12345"), false);
  assert.equal(isValidNtfyTopic(undefined), false);
});

test("buildNtfyRequest sets headers and dashboard click target", () => {
  const report = buildReport(
    [pairRow({ entryReady: true, entryScore: 68 })],
    new Date("2026-12-05T12:00:00Z"),
  );
  const request = buildNtfyRequest("fx-alert-9f3k2m7q1x", report, "https://example.com");

  assert.equal(request.url, "https://ntfy.sh/fx-alert-9f3k2m7q1x");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.headers.Title, "PAIR SIGNAL");
  assert.equal(request.init.headers.Priority, "high");
  assert.equal(request.init.headers.Click, "https://example.com");
  assert.equal(request.init.body, report.body);
});

test("buildNtfyRequest omits Click when no dashboard URL is configured", () => {
  const report = buildReport(
    [pairRow({ entryReady: true, entryScore: 68 })],
    new Date("2026-12-05T12:00:00Z"),
  );
  const request = buildNtfyRequest("fx-alert-9f3k2m7q1x", report);
  assert.equal(request.init.headers.Click, undefined);
});

test("buildNtfyRequest rejects an invalid topic before any network call", () => {
  const report = buildReport(
    [pairRow({ entryReady: true, entryScore: 68 })],
    new Date("2026-12-05T12:00:00Z"),
  );
  assert.throws(() => buildNtfyRequest("bad topic", report), /NTFY_TOPIC/);
});

test("runAlertReport skips outside the window without touching the network", async () => {
  const result = await runAlertReport({ now: new Date("2026-12-05T09:00:00Z") }); // 16:00 WIB
  assert.equal(result.skipped, true);
  assert.equal(result.sent, false);
  assert.equal(result.report, null);
  assert.equal(result.pairs.length, 0);
});

test("withTimeout resolves work that finishes in time", async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 1_000), 7);
});

test("withTimeout rejects work that overruns the budget", async () => {
  await assert.rejects(
    withTimeout(new Promise<number>(() => {}), 10, "EURUSD"),
    /EURUSD timeout after 10ms/,
  );
});
