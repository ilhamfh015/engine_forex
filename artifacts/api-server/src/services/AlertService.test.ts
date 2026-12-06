import assert from "node:assert/strict";
import test from "node:test";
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
  runAlertReport,
  withTimeout,
  type AlertPairResult,
} from "./AlertService.js";
import type { Candle } from "./TwelveDataService.js";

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
    level: "High",
    aligned: true,
    green: true,
    entryPrice: 1.085,
    stopLoss: 1.082,
    tp2: 1.091,
    riskRewardRatio: 2,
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
  assert.equal(isGreen(true, GREEN_SCORE_THRESHOLD), true);
  assert.equal(isGreen(true, GREEN_SCORE_THRESHOLD - 1), false);
  assert.equal(isGreen(false, 100), false);
});

test("buildReport marks green rows with levels and others with direction + score", () => {
  const closedAt = new Date("2026-12-05T12:00:00Z"); // 19:00 WIB
  const report = buildReport(
    [
      pairRow(),
      pairRow({ pair: "GBPUSD", direction: "SELL", score: 55, aligned: false, green: false }),
      pairRow({ pair: "USDJPY", ok: false, direction: "NA", score: 0, green: false, error: "timeout" }),
    ],
    closedAt,
  );

  assert.equal(report.title, "FX Report 19:00 WIB");
  assert.equal(report.priority, "high");
  assert.equal(report.hasGreen, true);
  assert.match(report.body, /^FX Report — 19:00 WIB/);
  assert.match(report.body, /🟢 EURUSD BUY 72/);
  assert.match(report.body, /Entry 1\.08500 · SL 1\.08200 · TP2 1\.09100 · RR 1:2\.00/);
  assert.match(report.body, /⚪ GBPUSD SELL 55/);
  assert.match(report.body, /⚪ USDJPY n\/a/);
});

test("buildReport uses default priority when no pair is green", () => {
  const report = buildReport(
    [pairRow({ green: false, aligned: false, score: 50 })],
    new Date("2026-12-05T12:00:00Z"),
  );

  assert.equal(report.priority, "default");
  assert.equal(report.hasGreen, false);
  assert.doesNotMatch(report.body, /Entry /);
});

test("formatWibTime converts UTC to WIB", () => {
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
  const report = buildReport([pairRow()], new Date("2026-12-05T12:00:00Z"));
  const request = buildNtfyRequest("fx-alert-9f3k2m7q1x", report, "https://example.com");

  assert.equal(request.url, "https://ntfy.sh/fx-alert-9f3k2m7q1x");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.headers.Title, "FX Report 19:00 WIB");
  assert.equal(request.init.headers.Priority, "high");
  assert.equal(request.init.headers.Click, "https://example.com");
  assert.equal(request.init.body, report.body);
});

test("buildNtfyRequest omits Click when no dashboard URL is configured", () => {
  const report = buildReport([pairRow()], new Date("2026-12-05T12:00:00Z"));
  const request = buildNtfyRequest("fx-alert-9f3k2m7q1x", report);
  assert.equal(request.init.headers.Click, undefined);
});

test("buildNtfyRequest rejects an invalid topic before any network call", () => {
  const report = buildReport([pairRow()], new Date("2026-12-05T12:00:00Z"));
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
