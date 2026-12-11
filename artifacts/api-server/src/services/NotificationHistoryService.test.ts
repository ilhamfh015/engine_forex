import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendNotificationHistory,
  notificationHistoryFile,
  readNotificationHistory,
  type NotificationHistoryInput,
} from "./NotificationHistoryService.js";

function input(overrides: Partial<NotificationHistoryInput> = {}): NotificationHistoryInput {
  return {
    event: "sent",
    generatedAt: "2026-12-07T12:00:00.000Z",
    report: {
      title: "FX Report 19:00 WIB",
      body: "Ringkas: 1 hijau, 4 belum, tidak ada berita.",
      priority: "high",
      hasGreen: true,
    },
    pairs: [
      {
        pair: "EURUSD",
        ok: true,
        direction: "BUY",
        score: 72,
        scoreAvailable: true,
        level: "Medium",
        trendScore: 80,
        trendLevel: "High",
        entryScore: 58,
        entryLevel: "Medium",
        aligned: true,
        green: true,
      },
    ],
    ...overrides,
  };
}

async function withTempHistory(run: (file: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "notification-history-"));
  const originalFile = process.env.NOTIFICATION_HISTORY_FILE;
  const file = path.join(directory, "history.jsonl");
  process.env.NOTIFICATION_HISTORY_FILE = file;
  try {
    await run(file);
  } finally {
    if (originalFile === undefined) delete process.env.NOTIFICATION_HISTORY_FILE;
    else process.env.NOTIFICATION_HISTORY_FILE = originalFile;
    await rm(directory, { recursive: true, force: true });
  }
}

test("notification history uses an append-only JSONL file and can read newest entries first", async () => {
  await withTempHistory(async (file) => {
    assert.equal(notificationHistoryFile(), file);
    assert.deepEqual(await readNotificationHistory(), []);

    await appendNotificationHistory(input({ event: "dry_run", generatedAt: "2026-12-07T12:00:00.000Z" }));
    await appendNotificationHistory(input({ event: "sent", generatedAt: "2026-12-07T12:15:00.000Z" }));
    await appendNotificationHistory(input({ event: "failed", generatedAt: "2026-12-07T12:30:00.000Z", error: "ntfy timeout" }));

    const rawLines = (await readFile(file, "utf8")).trim().split("\n");
    assert.equal(rawLines.length, 3);
    const rawRecords = rawLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(rawRecords[0]?.event, "dry_run");
    assert.equal(rawRecords[1]?.event, "sent");
    assert.equal(rawRecords[2]?.event, "failed");
    assert.equal(rawRecords[2]?.error, "ntfy timeout");
    assert.equal(rawRecords[0]?.channel, "ntfy");
    assert.equal(typeof rawRecords[0]?.id, "string");
    assert.equal(typeof rawRecords[0]?.createdAt, "string");
    assert.equal("topic" in (rawRecords[0] ?? {}), false);
    assert.equal("token" in (rawRecords[0] ?? {}), false);

    const records = await readNotificationHistory(2);
    assert.equal(records.length, 2);
    assert.equal(records.every((record) => typeof record.id === "string"), true);
    const allRecords = await readNotificationHistory(50);
    assert.equal(allRecords.length, 3);
    assert.deepEqual(allRecords.map((record) => record.event).sort(), ["dry_run", "failed", "sent"]);
  });
});

test("notification history skips malformed lines without losing later records", async () => {
  await withTempHistory(async (file) => {
    await appendNotificationHistory(input());
    await writeFile(file, "{not json}\n{\"id\":\"partial\"}\n", { flag: "a", encoding: "utf8" });
    await appendNotificationHistory(input({ event: "dry_run" }));

    const records = await readNotificationHistory();
    assert.equal(records.length, 2);
    assert.equal(records.some((record) => record.event === "sent"), true);
    assert.equal(records.some((record) => record.event === "dry_run"), true);
  });
});

test("notification history append failures are swallowed and never block notification flow", async () => {
  await withTempHistory(async (file) => {
    // A directory cannot be opened for append as if it were a JSONL file.
    const directory = path.dirname(file);
    const directoryTarget = path.join(directory, "as-directory");
    await mkdir(directoryTarget);
    process.env.NOTIFICATION_HISTORY_FILE = directoryTarget;

    await appendNotificationHistory(input());
    assert.deepEqual(await readNotificationHistory(), []);
  });
});

test("notification history read limits are clamped and invalid values fall back safely", async () => {
  await withTempHistory(async () => {
    for (let index = 0; index < 3; index++) {
      await appendNotificationHistory(input({ generatedAt: `2026-12-07T12:0${index}:00.000Z` }));
    }

    assert.equal((await readNotificationHistory(1)).length, 1);
    assert.equal((await readNotificationHistory(0)).length, 1);
    assert.equal((await readNotificationHistory(Number.POSITIVE_INFINITY)).length, 3);
    assert.equal((await readNotificationHistory(1.9)).length, 1);
  });
});
