/**
 * Analysis Ledger Schema
 *
 * Durable, versioned record of every analysis snapshot. Unlike
 * `market_analysis`, this table keeps the full decision context (features,
 * plan levels, raw candle window) so a future engine can be compared against
 * an older one on the same timestamps, and outcomes can be labelled later.
 *
 * Rows are written best-effort: a ledger failure must never block analysis or
 * notification delivery.
 */
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

export const analysisLedgerTable = pgTable("analysis_ledger", {
  id: serial("id").primaryKey(),

  /** Engine/deploy tag, e.g. "v3-lean-htf". Set via ENGINE_VERSION. */
  engineVersion: varchar("engine_version", { length: 64 }).notNull(),

  /** Payload shape version for forward-compatible consumers. */
  schemaVersion: integer("schema_version").notNull().default(1),

  /** Where the snapshot came from: dashboard, alert, or cli. */
  source: varchar("source", { length: 16 }).notNull(),

  pair: varchar("pair", { length: 10 }).notNull(),

  /** Open time (UTC) of the newest closed M15 candle used by the engine. */
  candleTimeM15: varchar("candle_time_m15", { length: 32 }).notNull(),

  /** Open time (UTC) of the newest closed H1 candle used by the engine. */
  candleTimeH1: varchar("candle_time_h1", { length: 32 }).notNull(),

  /** Legacy scan direction (BUY/SELL). Authoritative only when directionValid. */
  direction: varchar("direction", { length: 8 }).notNull(),
  directionValid: boolean("direction_valid").notNull(),

  /** Honest consensus values; NONE means no directional agreement. */
  leanH1: varchar("lean_h1", { length: 8 }).notNull(),
  leanM15: varchar("lean_m15", { length: 8 }).notNull(),

  h1State: varchar("h1_state", { length: 24 }).notNull(),
  m15State: varchar("m15_state", { length: 24 }).notNull(),
  h1Structure: varchar("h1_structure", { length: 16 }).notNull(),
  m15Structure: varchar("m15_structure", { length: 16 }).notNull(),

  score: real("score").notNull(),
  trendScore: real("trend_score").notNull(),
  entryScore: real("entry_score").notNull(),
  level: varchar("level", { length: 12 }).notNull(),
  scoreAvailable: boolean("score_available").notNull(),
  timeframeAligned: boolean("timeframe_aligned").notNull(),

  setupStatus: varchar("setup_status", { length: 12 }).notNull(),
  entryPrice: real("entry_price").notNull(),
  stopLoss: real("stop_loss").notNull(),
  tp1: real("tp1").notNull(),
  tp2: real("tp2").notNull(),
  tp3: real("tp3").notNull(),
  riskPoints: real("risk_points").notNull(),
  riskRewardRatio: real("risk_reward_ratio").notNull(),
  pipSize: real("pip_size").notNull(),

  newsStatus: varchar("news_status", { length: 20 }).notNull(),
  newsRiskScore: real("news_risk_score").notNull(),

  /** Full decision context: trends, evidence, checklist, setup, news, ATR. */
  features: jsonb("features").$type<Record<string, unknown>>().notNull(),

  /** Closed candle windows used at decision time. Nulled after labelling. */
  candlesM15: jsonb("candles_m15").$type<unknown[]>(),
  candlesH1: jsonb("candles_h1").$type<unknown[]>(),

  outcomeLabeledAt: timestamp("outcome_labeled_at"),
  outcomeAttempts: integer("outcome_attempts").notNull().default(0),
  labelError: text("label_error"),

  /** Forward outcome: fill, exit, R multiple, MFE/MAE, direction accuracy. */
  outcome: jsonb("outcome").$type<Record<string, unknown>>(),

  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  // One snapshot per engine version per pair per candle. Re-renders and
  // dashboard refreshes inside the same candle collapse into one row.
  uniqueIndex("analysis_ledger_version_pair_candle_idx").on(
    table.engineVersion,
    table.pair,
    table.candleTimeM15,
  ),
  index("analysis_ledger_pending_idx").on(table.outcomeLabeledAt, table.candleTimeM15),
  index("analysis_ledger_pair_created_idx").on(table.pair, table.createdAt),
]);

export type AnalysisLedgerRow = typeof analysisLedgerTable.$inferSelect;
export type InsertAnalysisLedgerRow = typeof analysisLedgerTable.$inferInsert;
