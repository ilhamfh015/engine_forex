import { useCallback, useEffect, useRef, useState } from "react";
import { isAutoWindow, nextAutoRefreshAt } from "@/lib/candle-clock";

export const MANUAL_REFRESH_COOLDOWN_MS = 30_000;
const MISSED_REFRESH_THRESHOLD_MS = 15 * 60 * 1000;

export interface SessionAutoRefresh {
  /** Epoch ms until which the manual refresh button stays disabled. */
  cooldownUntil: number;
  /** Starts the manual cooldown. Returns false while still cooling down. */
  beginManualRefresh: () => boolean;
  /** Restarts the 30-second cooldown after a refresh attempt finishes. */
  completeManualRefresh: () => void;
}

/**
 * Drives the dashboard's scheduled refresh cycle.
 *
 * The timer points at the next candle close inside the 17:00–00:00 WIB window
 * and at the next window start outside it. Returning to a hidden tab catches
 * up once if a boundary was missed, so a sleeping tab never stalls the view.
 */
export function useSessionAutoRefresh(onAutoRefresh: () => void): SessionAutoRefresh {
  const refreshRef = useRef(onAutoRefresh);
  refreshRef.current = onAutoRefresh;
  const cooldownRef = useRef(0);
  const lastAutoRefreshRef = useRef(Date.now());
  const [cooldownUntil, setCooldownUntil] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    const scheduleNext = () => {
      if (cancelled) return;
      const now = Date.now();
      const next = nextAutoRefreshAt(now);
      timer = window.setTimeout(() => {
        if (cancelled) return;
        lastAutoRefreshRef.current = Date.now();
        refreshRef.current();
        scheduleNext();
      }, Math.max(250, next - now));
    };

    scheduleNext();

    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (timer !== undefined) window.clearTimeout(timer);
      if (isAutoWindow(now) && now - lastAutoRefreshRef.current >= MISSED_REFRESH_THRESHOLD_MS) {
        lastAutoRefreshRef.current = now;
        refreshRef.current();
      }
      scheduleNext();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const beginManualRefresh = useCallback(() => {
    const now = Date.now();
    if (now < cooldownRef.current) return false;
    cooldownRef.current = now + MANUAL_REFRESH_COOLDOWN_MS;
    lastAutoRefreshRef.current = now;
    setCooldownUntil(cooldownRef.current);
    return true;
  }, []);

  const completeManualRefresh = useCallback(() => {
    const until = Date.now() + MANUAL_REFRESH_COOLDOWN_MS;
    cooldownRef.current = until;
    setCooldownUntil(until);
  }, []);

  return { cooldownUntil, beginManualRefresh, completeManualRefresh };
}
