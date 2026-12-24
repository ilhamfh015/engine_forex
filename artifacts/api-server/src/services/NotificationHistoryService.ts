/**
 * Notification history log.
 *
 * Append-only JSONL sink for future analysis. Logging is best-effort: a broken
 * or read-only log location must never prevent a notification from being sent.
 *
 * No tokens, ntfy topic names, or provider secrets belong in history records.
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "../lib/logger.js";

export type NotificationHistoryEvent = "sent" | "failed" | "dry_run";

export interface NotificationReportSnapshot {
  title: string;
  body: string;
  priority: "high" | "default";
  hasGreen: boolean;
}

export interface NotificationChecklistItem {
  label: string;
  passed: boolean;
  weight: number;
}

export interface NotificationPairSnapshot {
  pair: string;
  ok: boolean;
  direction: "BUY" | "SELL" | "NA";
  score: number;
  scoreAvailable: boolean;
  level: string;
  trendScore: number;
  trendLevel: string;
  entryScore: number;
  entryLevel: string;
  aligned: boolean;
  green: boolean;
  entryReady?: boolean;
  setupStatus?: string;
  currentPrice?: number;
  entryZoneMin?: number;
  entryZoneMax?: number;
  inZone?: boolean;
  checklist?: NotificationChecklistItem[];
  entryPrice?: number;
  stopLoss?: number;
  tp1?: number;
  tp2?: number;
  riskRewardRatio?: number;
  riskPoints?: number;
  candleTime?: string;
  newsStatus?: string;
  newsHeadline?: string;
  error?: string;
}

export interface NotificationHistoryInput {
  event: NotificationHistoryEvent;
  generatedAt: string;
  report: NotificationReportSnapshot;
  pairs: NotificationPairSnapshot[];
  error?: string;
}

export interface NotificationHistoryRecord extends NotificationHistoryInput {
  id: string;
  createdAt: string;
  channel: "ntfy";
}

export function notificationHistoryFile(): string {
  return process.env.NOTIFICATION_HISTORY_FILE
    || path.resolve(process.cwd(), ".local", "notification-history.jsonl");
}

function warnHistory(message: string, error: unknown): void {
  try {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      message,
    );
  } catch {
    // History logging must never escape into alert delivery.
  }
}

export async function appendNotificationHistory(input: NotificationHistoryInput): Promise<void> {
  try {
    const record: NotificationHistoryRecord = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      channel: "ntfy",
      ...input,
    };

    try {
      logger.info(record, "notification_history");
    } catch {
      // History must not interfere with notification delivery.
    }

    try {
      const file = notificationHistoryFile();
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
    } catch (error) {
      warnHistory("Failed to append notification history; notification was not blocked", error);
    }
  } catch (error) {
    // Backstop for malformed records or logger/file-path failures. History is
    // observational and can never change notification delivery.
    warnHistory("Failed to create notification history; notification was not blocked", error);
  }
}

export async function readNotificationHistory(limit = 50): Promise<NotificationHistoryRecord[]> {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 50;
  let raw: string;
  try {
    raw = await readFile(notificationHistoryFile(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    warnHistory("Failed to read notification history", error);
    return [];
  }

  const records: NotificationHistoryRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as NotificationHistoryRecord;
      if (
        typeof parsed.id === "string"
        && typeof parsed.createdAt === "string"
        && Number.isFinite(Date.parse(parsed.createdAt))
        && typeof parsed.generatedAt === "string"
        && Number.isFinite(Date.parse(parsed.generatedAt))
        && ["sent", "failed", "dry_run"].includes(parsed.event)
        && parsed.report
        && typeof parsed.report.title === "string"
        && typeof parsed.report.body === "string"
        && Array.isArray(parsed.pairs)
      ) {
        records.push(parsed);
      }
    } catch {
      // Keep reading later valid records after a partial/corrupt append.
    }
  }

  records.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return records.slice(0, safeLimit);
}
