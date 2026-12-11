import assert from "node:assert/strict";
import test from "node:test";

import {
  applySetupAdvisory,
  type TradeSetup,
} from "./TradeSetupService.js";

import type { ChecklistItem, SetupAdvisory } from "./TradeSetupService.js";

// NOTE: applySetupAdvisory is advisory/non-blocking.
// This test specifically locks the regression where newsStatus/score should
// not downgrade READY when core entry prerequisites pass.

function makeSetup(overrides: Partial<TradeSetup> = {}): TradeSetup {
  return {
    direction: "BUY",
    status: "READY",
    statusReason: "",
    currentPrice: 1.1000,
    entryZoneMin: 1.0900,
    entryZoneMax: 1.1100,
    entryPrice: 1.1000,
    entryZoneLabel: "",
    stopLoss: 1.0950,
    tp1: 1.1050,
    tp2: 1.1100,
    tp3: 1.1150,
    riskRewardRatioTp1: 1,
    riskRewardRatioTp2: 2,
    riskRewardRatioTp3: 3,
    riskRewardRatio: 2,
    riskPoints: 0.0050,
    pipSize: 0.0001,
    ...overrides,
  };
}

function c(label: string, passed: boolean, weight = 0.1): ChecklistItem {
  return { label, passed, weight };
}

function makeAdvisory(overrides: Partial<SetupAdvisory> = {}): SetupAdvisory {
  return {
    score: 80,
    timeframeAligned: true,
    newsStatus: "CLEAR",
    checklist: [
      c("Alignment H1/M15", true, 0.2),
      c("Struktur HH-HL/LH-LL", true, 0.15),
      c("DMI + ADX Mendukung", true, 0.15),
      c("Harga di Value Zone", true, 0.13),
      c("Confirmation Candle", true, 0.13),
      c("Momentum Sehat", true, 0.09),
      c("Risk Reward Bagus", true, 0.05),
      c("Risiko Berita Rendah", false, 0.10),
    ],
    ...overrides,
  };
}

test("applySetupAdvisory keeps READY even when newsStatus != CLEAR and score < 70", () => {
  const setup = makeSetup({ currentPrice: 1.1000 });
  const advisory = makeAdvisory({
    score: 40,
    newsStatus: "HIGH_RISK",
  });

  const result = applySetupAdvisory(setup, advisory);
  assert.equal(result.status, "READY");
  assert.match(result.statusReason, /tidak memblokir setup|Perlu diperhatikan|Konfluensi dan konfirmasi memadai/);
});

test("applySetupAdvisory still downgrades to CAUTION when core checklist fails", () => {
  const setup = makeSetup({ currentPrice: 1.1000 });
  const advisory = makeAdvisory({
    score: 90,
    newsStatus: "CLEAR",
    checklist: [
      c("Alignment H1/M15", true, 0.2),
      c("Struktur HH-HL/LH-LL", false, 0.15), // core check fails
      c("DMI + ADX Mendukung", true, 0.15),
      c("Harga di Value Zone", true, 0.13),
      c("Confirmation Candle", true, 0.13),
      c("Momentum Sehat", true, 0.09),
      c("Risk Reward Bagus", true, 0.05),
      c("Risiko Berita Rendah", true, 0.10),
    ],
  });

  const result = applySetupAdvisory(setup, advisory);
  assert.equal(result.status, "CAUTION");
});

test("applySetupAdvisory returns WAIT when the plan direction is not valid", () => {
  const setup = makeSetup({ currentPrice: 1.1000 });
  const result = applySetupAdvisory(setup, makeAdvisory({ directionValid: false }));

  assert.equal(result.status, "WAIT");
  assert.match(result.statusReason, /konsensus/i);
});

