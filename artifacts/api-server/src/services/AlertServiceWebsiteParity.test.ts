import assert from "node:assert/strict";
import test from "node:test";

// The development ledger is observational; unit tests must not append to the
// local JSONL sink.
process.env.ANALYSIS_LEDGER_ENABLED = "false";

import { analyzePairForAlert, isEntryReady, isGreen } from "./AlertService.js";
import { calculateConfidence } from "./EntryConfidenceService.js";
import { analyzeTrendFromCandles, selectPlanDirection } from "./MarketStructureService.js";
import { getNewsRisk } from "./NewsService.js";
import { buildTradeSetup } from "./TradeSetupService.js";
import { applySetupAdvisory } from "./TradeSetupService.js";
import { getCandles, getClosedCandles, type Candle } from "./TwelveDataService.js";

const MINUTE_MS = 60_000;

function syntheticCandles(count: number, stepMs: number, startMs: number, phase: number): Candle[] {
  const candles: Candle[] = [];
  let open = 1.08;
  for (let index = 0; index < count; index++) {
    const close = 1.08 + 0.002 * Math.sin(index * 0.37 + phase) + 0.00001 * index * phase;
    const high = Math.max(open, close) * 1.001;
    const low = Math.min(open, close) * 0.999;
    candles.push({
      datetime: new Date(startMs + index * stepMs).toISOString(),
      open,
      high,
      low,
      close,
      volume: 100 + index,
    });
    open = close;
  }
  return candles;
}

function providerValues(candles: Candle[]): Array<Record<string, string>> {
  return [...candles].reverse().map((candle) => ({
    datetime: candle.datetime,
    open: String(candle.open),
    high: String(candle.high),
    low: String(candle.low),
    close: String(candle.close),
    volume: String(candle.volume),
  }));
}

test("notification scores match the website pipeline on identical closed H1 + M15 candles and news", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.TWELVE_DATA_API_KEY;
  const requestedUrls: string[] = [];

  const m15Step = 15 * MINUTE_MS;
  const m15LastOpen = Math.floor(Date.now() / m15Step) * m15Step - m15Step;
  const m15 = syntheticCandles(100, m15Step, m15LastOpen - 99 * m15Step, 1.3);

  const h1Step = 60 * MINUTE_MS;
  const h1LastOpen = Math.floor(Date.now() / h1Step) * h1Step - h1Step;
  const h1 = syntheticCandles(100, h1Step, h1LastOpen - 99 * h1Step, 2.7);
  const m15Values = providerValues(m15);
  const h1Values = providerValues(h1);

  process.env.TWELVE_DATA_API_KEY = "test-key";
  globalThis.fetch = async (input): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);

    if (url.startsWith("https://api.twelvedata.com/time_series")) {
      const interval = new URL(url).searchParams.get("interval");
      const values = interval === "1h" ? h1Values : m15Values;
      return new Response(JSON.stringify({ status: "ok", values }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://nfs.faireconomy.media/")) {
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 });
  };

  try {
    const actual = await analyzePairForAlert("EURUSD");
    assert.equal(actual.ok, true, actual.error);

    // GET /analysis/:pair uses this exact closed-candle + setup + confidence pipeline.
    const [websiteH1Raw, websiteM15Raw, newsRisk] = await Promise.all([
      getCandles("EURUSD", "H1", 100),
      getCandles("EURUSD", "M15", 100),
      getNewsRisk("EURUSD"),
    ]);
    const closedH1 = getClosedCandles(websiteH1Raw, "H1");
    const closedM15 = getClosedCandles(websiteM15Raw, "M15");
    const trendH1 = analyzeTrendFromCandles(closedH1);
    const trendM15 = analyzeTrendFromCandles(closedM15);
    const initialTradeSetup = buildTradeSetup(
      "EURUSD",
      trendH1.direction,
      closedM15,
      trendH1.marketState,
      trendM15.marketState,
      trendM15.direction,
    );
    const confidence = calculateConfidence(
      "EURUSD",
      trendH1,
      trendM15,
      closedM15,
      initialTradeSetup.riskRewardRatio,
      newsRisk,
    );

    assert.equal(actual.direction, initialTradeSetup.direction);
    assert.equal(actual.score, confidence.score);
    assert.equal(actual.level, confidence.level);
    assert.equal(actual.trendScore, confidence.trendScore);
    assert.equal(actual.trendLevel, confidence.trendLevel);
    assert.equal(actual.entryScore, confidence.entryScore);
    assert.equal(actual.entryLevel, confidence.entryLevel);
    assert.deepEqual(actual.checklist, confidence.checklist);
    assert.equal(actual.aligned, confidence.timeframeAligned);
    assert.equal(actual.green, isGreen(confidence.timeframeAligned, confidence.score));
    assert.equal(actual.entryPrice, initialTradeSetup.entryPrice);
    assert.equal(actual.stopLoss, initialTradeSetup.stopLoss);
    assert.equal(actual.tp2, initialTradeSetup.tp2);
    assert.equal(actual.riskRewardRatio, initialTradeSetup.riskRewardRatio);
    assert.equal(actual.candleTime, closedM15.at(-1)?.datetime);
    assert.equal(actual.newsStatus, newsRisk.status);
    assert.equal(actual.newsHeadline, newsRisk.headline);

    const plan = selectPlanDirection(trendH1, trendM15);
    const advisedSetup = applySetupAdvisory(initialTradeSetup, {
      score: confidence.score,
      timeframeAligned: confidence.timeframeAligned,
      checklist: confidence.checklist,
      newsStatus: newsRisk.status,
      directionValid: plan.valid,
    });
    const inZone = advisedSetup.currentPrice >= advisedSetup.entryZoneMin
      && advisedSetup.currentPrice <= advisedSetup.entryZoneMax;
    assert.equal(actual.entryReady, isEntryReady(confidence.timeframeAligned, confidence.score, confidence.entryScore));
    assert.equal(actual.setupStatus, advisedSetup.status);
    assert.equal(actual.currentPrice, advisedSetup.currentPrice);
    assert.equal(actual.entryZoneMin, advisedSetup.entryZoneMin);
    assert.equal(actual.entryZoneMax, advisedSetup.entryZoneMax);
    assert.equal(actual.inZone, inZone);

    const providerRequests = requestedUrls
      .filter((url) => url.startsWith("https://api.twelvedata.com/time_series"))
      .map((url) => new URL(url));
    const h1Request = providerRequests.find((url) => url.searchParams.get("interval") === "1h");
    const m15Request = providerRequests.find((url) => url.searchParams.get("interval") === "15min");
    assert.ok(h1Request, "notification must request provider H1 candles");
    assert.ok(m15Request, "notification must request provider M15 candles");
    assert.equal(h1Request.searchParams.get("outputsize"), "100");
    assert.equal(m15Request.searchParams.get("outputsize"), "100");
    assert.equal(
      providerRequests.some((url) => url.searchParams.get("outputsize") === "480"),
      false,
      "notification must not request or reconstruct scoring history from M15-480",
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.TWELVE_DATA_API_KEY;
    else process.env.TWELVE_DATA_API_KEY = originalApiKey;
  }
});
