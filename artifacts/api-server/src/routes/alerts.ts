/**
 * Alert Routes — 15-minute ntfy report.
 *
 * Ops endpoint, intentionally not part of the public OpenAPI client. Protected
 * by a shared token because it triggers outbound notifications.
 *
 *   GET /api/alerts/report?token=...            normal cron run
 *   GET /api/alerts/report?token=...&dryRun=1   preview without sending
 *   GET /api/alerts/report?token=...&force=1    run outside the WIB window
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { isValidAlertToken, isValidNtfyTopic, runAlertReport } from "../services/AlertService.js";
import { readNotificationHistory } from "../services/NotificationHistoryService.js";

const router: IRouter = Router();

function readToken(req: Request): string | undefined {
  const header = req.get("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) {
    return header.slice("bearer ".length).trim();
  }
  const queryToken = req.query.token;
  return typeof queryToken === "string" ? queryToken : undefined;
}

function isTruthyFlag(value: unknown): boolean {
  return value === "1" || value === "true";
}

async function handleAlertReport(req: Request, res: Response): Promise<void> {
  const expectedToken = process.env.ALERT_TOKEN;
  if (!expectedToken) {
    res.status(503).json({ error: "ALERT_TOKEN is not configured." });
    return;
  }

  if (!isValidAlertToken(readToken(req), expectedToken)) {
    res.status(401).json({ error: "Invalid alert token." });
    return;
  }

  const dryRun = isTruthyFlag(req.query.dryRun);
  const force = isTruthyFlag(req.query.force);
  const topic = process.env.NTFY_TOPIC;

  if (!dryRun && !isValidNtfyTopic(topic)) {
    res.status(503).json({ error: "NTFY_TOPIC is not configured (8–64 chars: letters, digits, - or _)." });
    return;
  }

  try {
    const result = await runAlertReport({
      dryRun,
      force,
      topic,
      dashboardUrl: process.env.DASHBOARD_URL,
    });

    res.status(200).json(result);
  } catch (error) {
    req.log.error({ err: error }, "Alert report failed");
    const message = error instanceof Error ? error.message : "Alert report failed";
    res.status(502).json({ error: message });
  }
}

router.get("/alerts/report", handleAlertReport);
router.post("/alerts/report", handleAlertReport);

function readLimit(value: unknown): number {
  const parsed = typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? Math.max(1, Math.min(500, Math.floor(parsed))) : 50;
}

async function handleNotificationHistory(req: Request, res: Response): Promise<void> {
  const expectedToken = process.env.ALERT_TOKEN;
  if (!expectedToken) {
    res.status(503).json({ error: "ALERT_TOKEN is not configured." });
    return;
  }

  if (!isValidAlertToken(readToken(req), expectedToken)) {
    res.status(401).json({ error: "Invalid alert token." });
    return;
  }

  const entries = await readNotificationHistory(readLimit(req.query.limit));
  res.status(200).json({ entries });
}

router.get("/alerts/history", handleNotificationHistory);

export default router;
