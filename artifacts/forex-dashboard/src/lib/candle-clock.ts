/**
 * Auto-refresh schedule for the dashboard.
 *
 * The engine analyses closed M15 candles, so refreshes are pinned to candle
 * closes instead of a free-running interval. The automatic window is
 * 17:00:05 WIB through 00:00:05 WIB; outside it the dashboard stops scheduling
 * refreshes while manual refresh remains available.
 */

export const CANDLE_STEP_MS = 15 * 60 * 1000;

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const WINDOW_START_HOUR = 17;
const WINDOW_MS = 7 * 60 * 60 * 1000;

interface WibDate {
  year: number;
  month: number;
  day: number;
}

function wibDate(ms: number): WibDate {
  const date = new Date(ms + WIB_OFFSET_MS);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth(),
    day: date.getUTCDate(),
  };
}

function wibEpoch(year: number, month: number, day: number): number {
  return Date.UTC(year, month, day, WINDOW_START_HOUR, 0, 5) - WIB_OFFSET_MS;
}

/** Window start for a WIB calendar day, including the 5s publish buffer. */
function windowStartForWibDay(year: number, month: number, day: number): number {
  return wibEpoch(year, month, day);
}

/** True while the automatic 15-minute schedule should run. */
export function isAutoWindow(now = Date.now()): boolean {
  const { year, month, day } = wibDate(now);
  // A window starts on one WIB day and ends seven hours later on the next.
  for (const dayOffset of [-1, 0, 1]) {
    const start = windowStartForWibDay(year, month, day + dayOffset);
    if (now >= start && now <= start + WINDOW_MS) return true;
  }
  return false;
}

/**
 * Next scheduled automatic refresh. Inside the window this is the next M15
 * boundary; outside it is the next window start, so a page left open resumes
 * by itself at 17:00:05 WIB.
 */
export function nextAutoRefreshAt(now = Date.now()): number {
  const { year, month, day } = wibDate(now);

  for (const dayOffset of [-1, 0, 1]) {
    const start = windowStartForWibDay(year, month, day + dayOffset);
    const end = start + WINDOW_MS;
    if (now < start || now > end) continue;

    let next = start;
    while (next <= now) next += CANDLE_STEP_MS;
    // Never schedule past the final 00:00:05 refresh.
    if (next <= end) return next;
  }

  const todayStart = windowStartForWibDay(year, month, day);
  return now < todayStart
    ? todayStart
    : windowStartForWibDay(year, month, day + 1);
}

/** Progress (0..1) through the current 15-minute candle interval. */
export function candleProgress(now = Date.now()): number {
  if (!isAutoWindow(now)) return 0;
  const next = nextAutoRefreshAt(now);
  const elapsed = CANDLE_STEP_MS - (next - now);
  return Math.min(1, Math.max(0, elapsed / CANDLE_STEP_MS));
}

export function formatCountdown(seconds: number): string {
  if (seconds <= 0) return "0s";
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0 ? `${minutes}m ${rest.toString().padStart(2, "0")}s` : `${rest}s`;
}
