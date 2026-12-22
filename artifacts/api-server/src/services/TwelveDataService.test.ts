import assert from "node:assert/strict";
import test from "node:test";
import {
  getCandles,
  getClosedCandles,
  nextCandleBoundary,
  parseTwelveDataCandles,
  toUtcIso,
  type Candle,
} from "./TwelveDataService.js";

const validValues = [
  { datetime: "2026-11-09 10:15:00", open: "1.1010", high: "1.1020", low: "1.1000", close: "1.1015" },
  { datetime: "2026-11-09 10:00:00", open: "1.1000", high: "1.1010", low: "1.0990", close: "1.1005" },
];

test("normalizes provider candles into oldest-to-newest order", () => {
  const candles = parseTwelveDataCandles(validValues);

  assert.deepEqual(candles.map((candle) => candle.datetime), [
    "2026-11-09 10:00:00",
    "2026-11-09 10:15:00",
  ]);
  assert.equal(candles[0].volume, 0);
});

test("rejects non-finite prices and invalid OHLC relationships", () => {
  assert.throws(
    () => parseTwelveDataCandles([{ ...validValues[0], close: "not-a-price" }]),
    /invalid OHLCV values/i,
  );
  assert.throws(
    () => parseTwelveDataCandles([{ ...validValues[0], high: "1.1001" }]),
    /invalid OHLCV values/i,
  );
});

test("rejects invalid timestamps and duplicate or out-of-order candles", () => {
  assert.throws(
    () => parseTwelveDataCandles([{ ...validValues[0], datetime: "not-a-time" }]),
    /invalid candle timestamp/i,
  );
  assert.throws(
    () => parseTwelveDataCandles([validValues[0], validValues[0]]),
    /not in chronological order/i,
  );
});

test("pins provider candle timestamps to explicit UTC", () => {
  // Naive provider strings are interpreted as UTC, not server-local time.
  assert.equal(toUtcIso("2026-11-09 10:15:00"), "2026-11-09T10:15:00.000Z");
  // Values that already carry an offset keep their instant.
  assert.equal(toUtcIso("2026-11-09T13:15:00+11:00"), "2026-11-09T02:15:00.000Z");
  assert.equal(toUtcIso("2026-11-09T10:15:00Z"), "2026-11-09T10:15:00.000Z");
  assert.throws(() => toUtcIso("not-a-time"), /invalid candle timestamp/i);
});

const candleAt = (datetime: string): Candle => ({
  datetime,
  open: 1,
  high: 2,
  low: 0.5,
  close: 1.5,
  volume: 0,
});

test("keeps the newest candle once its close time has passed", () => {
  const candles = [
    candleAt("2026-11-09T10:00:00.000Z"),
    candleAt("2026-11-09T10:15:00.000Z"),
  ];

  // 10:15 bar closes at 10:30; before then it is still forming.
  assert.equal(
    getClosedCandles(candles, "M15", Date.parse("2026-11-09T10:29:59.000Z")).length,
    1,
  );
  assert.equal(
    getClosedCandles(candles, "M15", Date.parse("2026-11-09T10:30:00.000Z")).length,
    2,
  );
});

test("legacy getClosedCandles callers still drop the newest bar", () => {
  const candles = [
    candleAt("2026-11-09T10:00:00.000Z"),
    candleAt("2026-11-09T10:15:00.000Z"),
  ];

  assert.equal(getClosedCandles(candles).length, 1);
});

test("cache expiry lands on the next candle close plus publish buffer", () => {
  const at = (value: string) => Date.parse(value);

  assert.equal(
    nextCandleBoundary("M15", at("2026-11-09T10:07:00.000Z")),
    at("2026-11-09T10:15:05.000Z"),
  );
  // Exactly on a boundary still points at the following close.
  assert.equal(
    nextCandleBoundary("M15", at("2026-11-09T10:15:05.000Z")),
    at("2026-11-09T10:30:05.000Z"),
  );
  assert.equal(
    nextCandleBoundary("H1", at("2026-11-09T10:07:00.000Z")),
    at("2026-11-09T11:00:05.000Z"),
  );
});

test("serves the last cached candles when the provider fetch fails", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.TWELVE_DATA_API_KEY;
  process.env.TWELVE_DATA_API_KEY = "test-key";
  let calls = 0;
  globalThis.fetch = async (): Promise<Response> => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ status: "ok", values: validValues }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("provider down", { status: 500 });
  };

  try {
    const first = await getCandles("GBPUSD", "M15", 88);
    const fallback = await getCandles("GBPUSD", "M15", 88, { bypassCache: true });
    assert.equal(calls, 2);
    assert.deepEqual(fallback, first);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.TWELVE_DATA_API_KEY;
    else process.env.TWELVE_DATA_API_KEY = originalApiKey;
  }
});
