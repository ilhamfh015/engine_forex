/**
 * Development ledger CLI.
 *
 * Usage:
 *   tsx src/services/ledger-cli.ts label   [--pending-bars 8] [--hold-bars 32] [--limit 500]
 *   tsx src/services/ledger-cli.ts report  [--since ISO] [--pair EURUSD] [--band score]
 *   tsx src/services/ledger-cli.ts export  [--format csv|json] [--out file] [--since ISO]
 *   tsx src/services/ledger-cli.ts prune   [--days 180]
 *   tsx src/services/ledger-cli.ts path
 *
 * With DATABASE_URL set, the ledger reads/writes PostgreSQL. Without it, the
 * same commands operate on ANALYSIS_LEDGER_FILE (default .local/analysis-ledger.jsonl).
 */
import { writeFile } from "node:fs/promises";
import {
  analysisLedgerFile,
  labelLedgerOutcomes,
  ledgerToCsv,
  pruneLedger,
  readLedgerRecords,
  summarizeLedger,
  type AnalysisLedgerRecord,
  type LedgerBandMetric,
} from "./AnalysisLedgerService.js";

const argv = process.argv.slice(2);
const command = argv[0] ?? "help";

function flag(name: string, fallback?: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  return argv[index + 1] ?? fallback;
}

function numberFlag(name: string, fallback: number): number {
  const raw = flag(name);
  const value = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function pad(value: string | number | null | undefined, width: number): string {
  const text = value === null || value === undefined ? "-" : String(value);
  return text.length >= width ? text.slice(0, width) : text.padEnd(width);
}

function printReport(records: AnalysisLedgerRecord[], band: LedgerBandMetric): void {
  const stats = summarizeLedger(records, { bandBy: band });
  process.stdout.write(
    `\nLedger: ${records.length} snapshots | ${records.filter((record) => record.outcome?.status === "labeled").length} labelled | band=${band}\n\n`,
  );
  const header = [
    pad("version", 14),
    pad("pair", 8),
    pad("band", 8),
    pad("snap", 6),
    pad("label", 6),
    pad("fill%", 7),
    pad("win%", 7),
    pad("avgR", 8),
    pad("netR", 8),
    pad("maxDD", 8),
    pad("M15-16", 8),
    pad("H1-16", 8),
  ].join(" ");
  process.stdout.write(`${header}\n${"-".repeat(header.length)}\n`);
  for (const row of stats) {
    const m15 = row.direction["M15-16-plan"]?.rate;
    const h1 = row.direction["H1-16-lean"]?.rate;
    process.stdout.write([
      pad(row.engineVersion, 14),
      pad(row.pair, 8),
      pad(row.band, 8),
      pad(row.snapshots, 6),
      pad(row.labeled, 6),
      pad(row.fillRate, 7),
      pad(row.winRate, 7),
      pad(row.averageGrossR, 8),
      pad(row.expectancyNetR, 8),
      pad(row.maxDrawdownR, 8),
      pad(m15, 8),
      pad(h1, 8),
    ].join(" "));
    process.stdout.write("\n");
  }

  // Aggregate per engine version so an A/B run is easy to read.
  const totals = summarizeLedger(
    records.map((record) => ({ ...record, pair: "*" })),
    { bandBy: band },
  );
  process.stdout.write("\nPer engine version\n");
  for (const row of totals) {
    process.stdout.write(
      `${pad(row.engineVersion, 14)} snap=${pad(row.snapshots, 6)} label=${pad(row.labeled, 6)} ` +
      `fill%=${pad(row.fillRate, 6)} win%=${pad(row.winRate, 6)} avgR=${pad(row.averageGrossR, 7)} ` +
      `netR=${pad(row.expectancyNetR, 7)} maxDD=${pad(row.maxDrawdownR, 7)}\n`,
    );
  }
  process.stdout.write("\n");
}

async function main(): Promise<void> {
  if (command === "path") {
    process.stdout.write(`${dbMode() ? "postgres (DATABASE_URL)" : analysisLedgerFile()}\n`);
    return;
  }

  if (command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(
      [
        "Analysis ledger commands:",
        "  label    label pending snapshots with forward outcomes",
        "  report   print performance grouped by version/pair/score band",
        "  export   write CSV or JSON (--out file)",
        "  prune    delete snapshots older than --days (default 180)",
        "  path     show the active sink",
        "",
        "Common flags: --since ISO --pair EURUSD --limit N --band score|trendScore|entryScore",
        "",
      ].join("\n"),
    );
    return;
  }

  if (command === "label") {
    const result = await labelLedgerOutcomes({
      maxPendingBars: numberFlag("pending-bars", 8),
      maxHoldBars: numberFlag("hold-bars", 32),
      limit: numberFlag("limit", 500),
      pair: flag("pair"),
      keepCandles: argv.includes("--keep-candles"),
    });
    process.stdout.write(
      `labelled=${result.labeled} unavailable=${result.unavailable} retry=${result.retry} ` +
      `pairs=${result.fetchedPairs} errors=${result.errors.length}\n`,
    );
    for (const error of result.errors) process.stdout.write(`  ${error}\n`);
    return;
  }

  const since = flag("since");
  const pair = flag("pair");
  const records = await readLedgerRecords({ since, pair });

  if (command === "report") {
    const band = (flag("band", "score") ?? "score") as LedgerBandMetric;
    if (!["score", "trendScore", "entryScore"].includes(band)) {
      throw new Error("--band must be score, trendScore, or entryScore");
    }
    printReport(records, band);
    return;
  }

  if (command === "export") {
    const format = flag("format", "csv");
    const out = flag("out");
    const body = format === "json"
      ? `${JSON.stringify(records, null, 2)}\n`
      : ledgerToCsv(records);
    if (out) {
      await writeFile(out, body, "utf8");
      process.stdout.write(`wrote ${records.length} records to ${out}\n`);
    } else {
      process.stdout.write(body);
    }
    return;
  }

  if (command === "prune") {
    const removed = await pruneLedger(numberFlag("days", 180));
    process.stdout.write(`pruned ${removed} records\n`);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

function dbMode(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
