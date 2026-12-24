# Paired engine A/B replay

- Generated: 2026-12-11T20:05:47.409Z
- Old engine: commit a162312 (legacy H1 direction, fixed entry zone, minor-pivot TP caps)
- New engine: working tree (multi-factor plan direction, EMA+structure entry zone, ATR-clamped stop, spaced TP ladder)
- Candles per pair: 5000; window 99; pending 8; hold 32; friction 0.05R
- Ungated models every signal independently, so old and new see the identical signal universe
- Gated models one order at a time per pair using each engine's own TP2
- Fixed 1R/2R exits are a neutral benchmark: identical target rule for both engines

## Dataset

| Pair | M15 | H1 | From | To | Split |
|---|---|---|---|---|---|
| EURUSD | 4999 | 4999 | 2026-10-20T18:15:00.000Z | 2026-12-11T19:45:00.000Z | 2026-11-26T05:00:00.000Z |
| GBPUSD | 4999 | 4999 | 2026-10-20T18:15:00.000Z | 2026-12-11T19:45:00.000Z | 2026-11-26T05:00:00.000Z |
| USDJPY | 4999 | 4999 | 2026-10-20T18:15:00.000Z | 2026-12-11T19:45:00.000Z | 2026-11-26T05:00:00.000Z |
| BTCUSD | 4999 | 4999 | 2026-10-20T18:15:00.000Z | 2026-12-11T19:45:00.000Z | 2026-11-26T05:00:00.000Z |

## news-neutral · calibration

| Engine / exit | Signals | Orders | Filled | Fill% | Win% | AvgGrossR | NetR@0.05 | TotalNetR | MaxDD | MFE_R | MAE_R | RiskATR | TargetR | EntryDistATR |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| old · TP2 | 13444 | 13444 | 8698 | 64.7 | 60.2 | 0.065 | 0.015 | 134.631 | 353.971 | 1 | 0.91 | 1.32 | 0.84 | 0.94 |
| new · TP2 | 13444 | 13444 | 8432 | 62.7 | 40.3 | 0.066 | 0.016 | 135.985 | 532.738 | 1.52 | 1.18 | 1.06 | 1.76 | 1 |
| old · 1R | 13444 | 13444 | 8698 | 64.7 | 50.2 | 0.009 | -0.041 | -354.281 | 692.193 | 1.13 | 0.99 | 1.32 | 1 | 0.94 |
| new · 1R | 13444 | 13444 | 8432 | 62.7 | 54.2 | 0.089 | 0.039 | 328.436 | 414.211 | 1.28 | 1 | 1.06 | 1 | 1 |
| old · 2R | 13444 | 13444 | 8698 | 64.7 | 35.7 | -0.029 | -0.079 | -687.177 | 945.979 | 1.41 | 1.17 | 1.32 | 2 | 0.94 |
| new · 2R | 13444 | 13444 | 8432 | 62.7 | 36.9 | 0.03 | -0.02 | -170.97 | 688.865 | 1.59 | 1.22 | 1.06 | 2 | 1 |
| old · gated TP2 | 0 | 1970 | 1366 | 69.3 | 58.4 | 0.03 | -0.02 | -27.015 | 75.504 | 1.05 | 0.92 | 1.28 | 0.8 | - |
| new · gated TP2 | 0 | 1453 | 898 | 61.8 | 39.2 | 0.052 | 0.002 | 1.513 | 71.282 | 1.61 | 1.25 | 1.03 | 1.77 | - |
| new · 1R valid-only | 7537 | 7537 | 4053 | 53.8 | 58.1 | 0.163 | 0.113 | 459.018 | 86.019 | 1.39 | 0.97 | 1 | 1 | 1.24 |

### Neutral 1R exit by score band (ungated)

| Band | Old trades | Old win% | Old NetR | New trades | New win% | New NetR | ΔNetR (new-old) |
|---|---|---|---|---|---|---|---|
| 0-39 | 4785 | 46.8 | -0.107 | 3211 | 49.8 | -0.047 | 0.06 |
| 40-59 | 2347 | 52.6 | 0.007 | 3349 | 56 | 0.074 | 0.067 |
| 60-79 | 1388 | 56.6 | 0.084 | 1684 | 58.3 | 0.12 | 0.036 |
| 80-100 | 178 | 59.6 | 0.136 | 188 | 60.1 | 0.152 | 0.016 |

Significance on neutral 1R (new vs old): mean net R Δ = 0.08, z=5.42, p=0; win-rate Δ = 4 pp, z=5.21, p=0

## news-neutral · out-of-sample

| Engine / exit | Signals | Orders | Filled | Fill% | Win% | AvgGrossR | NetR@0.05 | TotalNetR | MaxDD | MFE_R | MAE_R | RiskATR | TargetR | EntryDistATR |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| old · TP2 | 5840 | 5840 | 3935 | 67.4 | 56.5 | 0.006 | -0.044 | -173.664 | 271.624 | 1.03 | 1 | 1.32 | 0.88 | 0.93 |
| new · TP2 | 5840 | 5840 | 3782 | 64.8 | 39.1 | 0.039 | -0.011 | -42.076 | 239.97 | 1.53 | 1.25 | 1.08 | 1.78 | 0.99 |
| old · 1R | 5840 | 5840 | 3935 | 67.4 | 48.6 | -0.008 | -0.058 | -228.165 | 321.241 | 1.13 | 1.06 | 1.32 | 1 | 0.93 |
| new · 1R | 5840 | 5840 | 3782 | 64.8 | 54.8 | 0.106 | 0.056 | 212.257 | 132.84 | 1.22 | 1.04 | 1.08 | 1 | 0.99 |
| old · 2R | 5840 | 5840 | 3935 | 67.4 | 33.5 | -0.06 | -0.11 | -433.349 | 477.079 | 1.37 | 1.24 | 1.32 | 2 | 0.93 |
| new · 2R | 5840 | 5840 | 3782 | 64.8 | 35.2 | -0.003 | -0.053 | -202.256 | 317.45 | 1.58 | 1.29 | 1.08 | 2 | 0.99 |
| old · gated TP2 | 0 | 847 | 602 | 71.1 | 57.5 | -0.001 | -0.051 | -30.744 | 44.429 | 1.02 | 1.01 | 1.22 | 0.85 | - |
| new · gated TP2 | 0 | 645 | 408 | 63.3 | 38.7 | 0.034 | -0.016 | -6.406 | 37.099 | 1.53 | 1.34 | 0.98 | 1.81 | - |
| new · 1R valid-only | 3283 | 3283 | 1845 | 56.2 | 55.3 | 0.108 | 0.058 | 107.759 | 108.43 | 1.25 | 1.04 | 1.04 | 1 | 1.22 |

### Neutral 1R exit by score band (ungated)

| Band | Old trades | Old win% | Old NetR | New trades | New win% | New NetR | ΔNetR (new-old) |
|---|---|---|---|---|---|---|---|
| 0-39 | 2109 | 46.3 | -0.097 | 1306 | 53.4 | 0.04 | 0.137 |
| 40-59 | 1142 | 49.5 | -0.053 | 1620 | 54.6 | 0.046 | 0.099 |
| 60-79 | 585 | 53.2 | 0.031 | 755 | 56.3 | 0.079 | 0.048 |
| 80-100 | 99 | 62.6 | 0.194 | 101 | 65.3 | 0.257 | 0.063 |

Significance on neutral 1R (new vs old): mean net R Δ = 0.114, z=5.18, p=0; win-rate Δ = 6.2 pp, z=5.42, p=0

## Per-pair out-of-sample check (news-neutral)

| Pair | Old 1R trades | Old 1R win% | Old 1R NetR | New 1R trades | New 1R win% | New 1R NetR | Δ1R (new-old) | Old TP2 NetR | New TP2 NetR |
|---|---|---|---|---|---|---|---|---|---|
| EURUSD | 1001 | 49.7 | -0.021 | 953 | 54.5 | 0.065 | 0.086 | 0.079 | -0.032 |
| GBPUSD | 1071 | 51.8 | -0.004 | 1037 | 59.6 | 0.148 | 0.152 | -0.038 | 0.16 |
| USDJPY | 1024 | 47.8 | -0.081 | 968 | 55.4 | 0.055 | 0.136 | -0.044 | -0.041 |
| BTCUSD | 839 | 44.5 | -0.142 | 824 | 48.5 | -0.069 | 0.073 | -0.198 | -0.167 |

## Direction and status distribution (news-neutral)

| Key | Count |
|---|---|
| new|calibration|CAUTION | 4260 |
| new|calibration|READY | 306 |
| new|calibration|WAIT | 8878 |
| new|calibration|valid=false | 5907 |
| new|calibration|valid=true | 7537 |
| new|out-of-sample|CAUTION | 1863 |
| new|out-of-sample|READY | 135 |
| new|out-of-sample|WAIT | 3842 |
| new|out-of-sample|valid=false | 2557 |
| new|out-of-sample|valid=true | 3283 |
| old|calibration|CAUTION | 10167 |
| old|calibration|READY | 294 |
| old|calibration|WAIT | 2983 |
| old|out-of-sample|CAUTION | 4420 |
| old|out-of-sample|READY | 129 |
| old|out-of-sample|WAIT | 1291 |
| new|calibration|BUY | 4960 |
| new|calibration|SELL | 8484 |
| new|out-of-sample|BUY | 2869 |
| new|out-of-sample|SELL | 2971 |
| old|calibration|BUY | 4802 |
| old|calibration|SELL | 8642 |
| old|out-of-sample|BUY | 2886 |
| old|out-of-sample|SELL | 2954 |
| new|calibration|FALLBACK | 3800 |
| new|calibration|H1_LEAN | 7315 |
| new|calibration|M15_LEAN | 2329 |
| new|out-of-sample|FALLBACK | 1767 |
| new|out-of-sample|H1_LEAN | 3168 |
| new|out-of-sample|M15_LEAN | 905 |

## Signals where the new plan direction differs from the legacy H1 direction

- Decisions with a different direction: 1087 of 19284 evaluated (5.6%)
- Old: filled 613, win% 33.6, net R -0.357
- New: filled 540, win% 66.5, net R 0.283
- Direction flips (BUY↔SELL): 1087