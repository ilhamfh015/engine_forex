/**
 * Analysis Routes — DashboardController
 *
 * Handles all /analysis/* endpoints.
 * All business logic is delegated to the respective services.
 * This controller is intentionally thin — only HTTP in/out.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import {
  GetAnalysisParams,
  GetAnalysisHistoryParams,
} from "@workspace/api-zod";
import { analyzeTrendFromCandles, selectPlanDirection, SUPPORTED_PAIRS } from "../services/MarketStructureService.js";
import { calculateConfidence, isEntryReady, isGreen } from "../services/EntryConfidenceService.js";
import { generateSummary } from "../services/SummaryService.js";
import { applySetupAdvisory, buildTradeSetup } from "../services/TradeSetupService.js";
import { getCandles, getClosedCandles } from "../services/TwelveDataService.js";
import { getNewsRisk } from "../services/NewsService.js";
import { assessVolatility } from "../services/VolatilityService.js";
import { recordAnalysisSnapshot } from "../services/AnalysisLedgerService.js";
import { appendSignalSnapshot, readSignalHistory } from "../services/SignalHistoryService.js";
import { db, marketAnalysisTable } from "@workspace/db";
import { desc, eq } from "drizzle-orm";

const router: IRouter = Router();

/**
 * GET /analysis/:pair
 *
 * Returns the full market analysis for a currency pair using live Twelve Data candles.
 * Fetches H1 and M15 candles in parallel (served from cache after first call).
 */
router.get("/analysis/:pair", async (req: Request, res: Response) => {
  const parsed = GetAnalysisParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid currency pair. Supported: EURUSD, GBPUSD, USDJPY, BTCUSD" });
    return;
  }

  const { pair } = parsed.data;
  // The manual "refresh" button asks for a live read; scheduled refreshes use
  // the candle-boundary cache. `refresh` is optional so the normal path and the
  // generated API client both stay compatible.
  const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";

  try {
    // 1. Fetch live candles for both timeframes in parallel (cached per TTL)
    //    100 candles gives enough warm-up for EMA50 and confirmed swing structure.
    const [candlesH1, candlesM15, newsRisk] = await Promise.all([
      getCandles(pair, "H1", 100, { bypassCache: forceRefresh }),
      getCandles(pair, "M15", 100, { bypassCache: forceRefresh }),
      getNewsRisk(pair, { bypassCache: forceRefresh }),
    ]);

    // 2. Analyze only closed candles. Twelve Data may include the currently
    //    forming candle, which must never create a confirmed trend signal.
    const closedH1 = getClosedCandles(candlesH1, "H1");
    const closedM15 = getClosedCandles(candlesM15, "M15");
    const trendH1 = analyzeTrendFromCandles(closedH1);
    const trendM15 = analyzeTrendFromCandles(closedM15);
    const plan = selectPlanDirection(trendH1, trendM15);

    // 3. Build trade setup before confidence so the score uses the actual
    // planned entry midpoint → TP2 RR rather than a separate approximation.
    const initialTradeSetup = buildTradeSetup(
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

    // 4. Calculate entry confidence using the actual setup, both trend objects,
    // and the current headline-risk state.
    const confidence = calculateConfidence(
      pair,
      trendH1,
      trendM15,
      closedM15,
      initialTradeSetup.riskRewardRatio,
      newsRisk,
    );
    const {
      score,
      level,
      trendScore,
      trendLevel,
      entryScore,
      entryLevel,
      checklist,
      timeframeAligned,
      tradeAllowed,
      note,
    } = confidence;
    const tradeSetup = applySetupAdvisory(initialTradeSetup, {
      score,
      timeframeAligned,
      checklist,
      newsStatus: newsRisk.status,
      directionValid: plan.valid,
    });
    const green = confidence.scoreAvailable && isGreen(timeframeAligned, score);
    const entryReady = confidence.scoreAvailable && isEntryReady(timeframeAligned, score, entryScore);

    // 4b. Best-effort compact signal log (no DATABASE dependency)
    // so history can be browsed even in local dev.
    await appendSignalSnapshot({
      source: "dashboard",
      pair,
      closedM15: closedM15,
      plan,
      trendH1,
      trendM15,
      confidence,
      setup: tradeSetup,
      newsRisk,
    });

    // 5. Generate market summary
    const summary = generateSummary(
      pair,
      trendH1.direction,
      trendM15.direction,
      score,
      level,
      checklist,
      trendH1.marketState,
      trendM15.marketState,
      newsRisk,
      trendH1.lean ?? trendH1.direction,
      trendM15.lean ?? trendM15.direction,
    );

    // 6. Persist the full decision context for future engine comparison.
    //    Best-effort: the ledger never throws and never changes the response.
    await recordAnalysisSnapshot({
      pair,
      source: "dashboard",
      closedH1,
      closedM15,
      trendH1,
      trendM15,
      confidence,
      setup: tradeSetup,
      summary,
      newsRisk,
    });

    // 7. Persist the compact legacy snapshot (best-effort).
    if (db) {
      db.insert(marketAnalysisTable)
        .values({
          pair,
          trendH1Direction: trendH1.direction,
          trendH1Structure: trendH1.structure,
          trendH1Explanation: trendH1.explanation,
          trendM15Direction: trendM15.direction,
          trendM15Structure: trendM15.structure,
          trendM15Explanation: trendM15.explanation,
          confidence: score,
          confidenceLevel: level,
          bias: summary.bias,
          reason: summary.reason,
        })
        .catch((err) => {
          req.log.warn({ err }, "Failed to persist analysis snapshot");
        });
    }

    // 8. Return full analysis
    res.json({
      pair,
      timestamp: new Date().toISOString(),
      trendH1,
      trendM15,
      confidence: score,
      confidenceLevel: level,
      trendScore,
      trendLevel,
      entryScore,
      entryLevel,
      checklist,
      scoreBreakdown: confidence.scoreBreakdown,
      passedChecks: confidence.passedChecks,
      failedChecks: confidence.failedChecks,
      missingChecks: confidence.missingChecks,
      reasons: confidence.reasons,
      warnings: confidence.warnings,
      evidence: confidence.evidence,
      scoreType: confidence.scoreType,
      probabilityCalibrated: confidence.probabilityCalibrated,
      scoreAvailable: confidence.scoreAvailable,
      confluenceScore: confidence.confluenceScore,
      confluenceLevel: confidence.confluenceLevel,
      dataQuality: confidence.dataQuality,
      summary,
      timeframeAligned,
      green,
      entryReady,
      tradeAllowed,
      note,
      tradeSetup,
      newsRisk,
      volatility: {
        h1: assessVolatility(closedH1),
        m15: assessVolatility(closedM15),
      },
    });
  } catch (err) {
    req.log.error({ err }, "Error generating analysis");
    const message = err instanceof Error ? err.message : "Internal server error";
    res.status(500).json({ error: message });
  }
});

/**
 * GET /analysis/:pair/history
 *
 * Returns the last 20 stored analysis snapshots for a pair.
 * Ordered newest-first.
 */
router.get("/analysis/:pair/history", async (req: Request, res: Response) => {
  const parsed = GetAnalysisHistoryParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid currency pair." });
    return;
  }

  const { pair } = parsed.data;

  try {
    // Prefer DB when configured, otherwise fallback to JSONL signal history.
    if (!db) {
      const recs = await readSignalHistory({ pair, limit: 20 });
      res.json(
        recs.map((r, index) => ({
          id: index + 1,
          pair: r.pair,
          timestamp: new Date(r.createdAt),
          trendH1Direction: r.market.h1.direction,
          trendM15Direction: r.market.m15.direction,
          confidence: r.confidence.score,
          confidenceLevel: r.confidence.level,
          bias: r.plan.direction,
        })),
      );
      return;
    }

    const rows = await db
      .select({
        id: marketAnalysisTable.id,
        pair: marketAnalysisTable.pair,
        timestamp: marketAnalysisTable.createdAt,
        trendH1Direction: marketAnalysisTable.trendH1Direction,
        trendM15Direction: marketAnalysisTable.trendM15Direction,
        confidence: marketAnalysisTable.confidence,
        confidenceLevel: marketAnalysisTable.confidenceLevel,
        bias: marketAnalysisTable.bias,
      })
      .from(marketAnalysisTable)
      .where(eq(marketAnalysisTable.pair, pair))
      .orderBy(desc(marketAnalysisTable.createdAt))
      .limit(20);

    res.json(rows);
  } catch (err) {
    req.log.error({ err }, "Error fetching analysis history");
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /analysis/pairs/summary
 *
 * Returns a quick summary for all supported pairs using live Twelve Data candles.
 * Processes pairs sequentially to avoid burst API usage (cache handles repeat calls).
 */
router.get("/analysis/pairs/summary", async (req: Request, res: Response) => {
  try {
    // Manual "refresh" can bypass cached candles and headlines. Scheduled
    // callers keep the candle-boundary cache.
    const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";

    // Process pairs sequentially so we never burst more than 2 concurrent
    // Twelve Data requests at once (H1 + M15 for one pair in parallel).
    // In-flight deduplication in TwelveDataService means repeated callers
    // share a single fetch, so the cache fills quickly after the first load.
    const summaries: Array<{
      pair: string;
      bias: string;
      confidence: number;
      confidenceLevel: string;
      trendScore: number;
      trendLevel: string;
      entryScore: number;
      entryLevel: string;
      trendH1: string;
      trendM15: string;
      newsStatus: string;
      green: boolean;
      entryReady: boolean;
      timestamp: string;
    }> = [];

    for (const pair of SUPPORTED_PAIRS) {
      const [candlesH1, candlesM15, newsRisk] = await Promise.all([
        getCandles(pair, "H1", 100, { bypassCache: forceRefresh }),
        getCandles(pair, "M15", 100, { bypassCache: forceRefresh }),
        getNewsRisk(pair, { bypassCache: forceRefresh }),
      ]);
      const closedH1 = getClosedCandles(candlesH1, "H1");
      const closedM15 = getClosedCandles(candlesM15, "M15");
      const trendH1 = analyzeTrendFromCandles(closedH1);
      const trendM15 = analyzeTrendFromCandles(closedM15);
      const plan = selectPlanDirection(trendH1, trendM15);
      const tradeSetup = buildTradeSetup(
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
      const {
        score,
        level,
        trendScore,
        trendLevel,
        entryScore,
        entryLevel,
        scoreAvailable,
        timeframeAligned,
      } = calculateConfidence(
        pair,
        trendH1,
        trendM15,
        closedM15,
        tradeSetup.riskRewardRatio,
        newsRisk,
      );

      summaries.push({
        pair,
        bias: plan.direction,
        confidence: score,
        confidenceLevel: level,
        trendScore,
        trendLevel,
        entryScore,
        entryLevel,
        trendH1: trendH1.direction,
        trendM15: trendM15.direction,
        newsStatus: newsRisk.status,
        green: scoreAvailable && isGreen(timeframeAligned, score),
        entryReady: scoreAvailable && isEntryReady(timeframeAligned, score, entryScore),
        timestamp: new Date().toISOString(),
      });
    }

    res.json(summaries);
  } catch (err) {
    req.log.error({ err }, "Error generating pairs summary");
    const message = err instanceof Error ? err.message : "Internal server error";
    res.status(500).json({ error: message });
  }
});

export default router;
