import assert from "node:assert/strict";
import test from "node:test";
import { generateSummary } from "./SummaryService.js";

test("structure confirmation alone does not claim price is in the value zone", () => {
  const summary = generateSummary(
    "EURUSD",
    "BUY",
    "BUY",
    70,
    "Medium",
    [{ label: "Struktur HH-HL/LH-LL", passed: true, weight: 0.15 }],
  );

  assert.match(summary.reason, /belum mencapai zona entry ideal/i);
  assert.doesNotMatch(summary.reason, /retracement mendekati area Higher Low/i);
});

test("RANGING direction is called a lean, not a confirmed trend", () => {
  const summary = generateSummary(
    "EURUSD",
    "BUY",
    "BUY",
    30,
    "Low",
    [],
    "RANGING",
    "RANGING",
    undefined,
    "BUY",
    "BUY",
  );

  assert.equal(summary.tradableDirection, "NONE");
  assert.match(summary.reason, /lean H1 dan M15 sama-sama BUY/i);
  assert.match(summary.reason, /bukan trend terkonfirmasi/i);
  assert.doesNotMatch(summary.reason, /Trend H1 dan M15 sama-sama BUY\. Konfluensi timeframe terkonfirmasi/i);
});

test("conflicting and insufficient direction are not presented as trending", () => {
  const conflict = generateSummary("EURUSD", "BUY", "SELL", 30, "Low", [], "TRANSITION", "TRANSITION", undefined, "BUY", "SELL");
  assert.match(conflict.reason, /tidak searah/i);
  assert.doesNotMatch(conflict.reason, /Trend H1 BUY namun M15 SELL/i);

  const insufficient = generateSummary("EURUSD", "BUY", "BUY", 0, "Low", [], "INSUFFICIENT_DATA", "TRENDING", undefined, "NONE", "BUY");
  assert.match(insufficient.reason, /DATA TIDAK CUKUP|Data tidak cukup/i);
  assert.match(insufficient.reason, /bukan tren terkonfirmasi/i);
});
