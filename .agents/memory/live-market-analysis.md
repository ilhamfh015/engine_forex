---
name: Live market analysis safety
description: Durable rules for using live candle feeds in the forex analyzer
---

Live trend signals must be calculated from confirmed/closed candles, not the newest potentially-forming candle. Expose RANGING or TRANSITION explicitly. H1/M15 alignment, structure, confirmation, risk/reward, and news are advisory inputs: they may reduce the score, change the setup label, and add warnings, but must never suppress the directional plan or hard-block it.

**Why:** The user explicitly chose a non-blocking engine. Forming candles can repaint direction, so closed-candle validation remains necessary; however, market and news filters must stay advisory rather than acting as entry gates.

**How to apply:** When changing the Twelve Data feed or signal engine, use closed candles, keep explicit TRENDING/RANGING/TRANSITION states, and display READY/WAIT/CAUTION plus score explanations. Never convert these states or provider outages into NO_TRADE/false permission. Treat confidence as a heuristic score unless outcomes have been calibrated on historical trades.

## Direction and plan rules

- A plan direction follows the higher timeframe first: use H1's lean only when `directionValid` is true, otherwise use M15's valid lean, otherwise show a clearly labelled fallback. A fallback or H1/M15 conflict keeps the setup in WAIT, never READY.
- `directionValid` requires at least two independent factors, no structural conflict, and a non-RANGING state. EMA-only moves remain a legacy scan value, not an entry signal.
- Entry zone = EMA20 value area extended toward a nearby confirmed support/resistance, capped at 1.2 ATR from EMA20. It must never become an open-ended "enter anywhere" zone.
- Stop distance is clamped to 0.6–1.8 ATR. A structural stop wider than the cap is tightened and flagged; do not silently allow an oversized stop.
- TP1 is always the planned 1R. TP2/TP3 may be capped by confirmed major M15 or H1 structure, but only when the level is at least 0.35R beyond the previous target, so minor pivots cannot collapse the ladder.
- These rules are advisory like the rest of the engine: they change WAIT/CAUTION/READY labels and warnings, never block the plan or auto-trade.

