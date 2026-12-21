import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRewFilters, MAX_PEQ_BANDS } from "../src/eq/rew.ts";
import { PeqType } from "../src/protocol/commands.ts";
import { bwOctToQ } from "../src/eq/biquad.ts";

test("parses standard REW Generic export with header, Preamp, and OFF/None lines", () => {
  const txt = `Filter Settings file

Room EQ V5.31.3
Dated: 21-Dec-2026 21:00:00

Notes:Living room left

Equaliser: Generic
Preamp: -4.5 dB
Filter  1: ON  PK       Fc    63.4 Hz  Gain  -6.2 dB  Q  4.500
Filter  2: ON  LS       Fc   120.0 Hz  Gain   3.0 dB  Q  0.707
Filter  3: ON  HS       Fc  8000 Hz    Gain  -2.5 dB  Q  0.800
Filter  4: OFF PK       Fc   500.0 Hz  Gain  -3.0 dB  Q  2.000
Filter  5: ON  None
Filter  6: ON  LPQ      Fc  12.5 kHz   Q  0.707
Filter  7: ON  HPQ      Fc    32.0 Hz  Q  0.707
`;
  const res = parseRewFilters(txt);
  assert.equal(res.equaliser, "Generic");
  assert.equal(res.preampDb, -4.5);
  assert.equal(res.activeCount, 5);
  assert.equal(res.appliedCount, 5);
  assert.equal(res.droppedCount, 0);
  assert.equal(res.skippedOff, 2);
  assert.equal(res.bands.length, MAX_PEQ_BANDS);
  assert.equal(res.warnings.length, 0);

  // Band 1: PK 63.4 Hz -6.2 dB Q 4.5
  const b0 = res.bands[0]!;
  assert.equal(b0.type, PeqType.PEAK);
  assert.equal(b0.freqHz, 63.4);
  assert.equal(b0.gainDb, -6.2);
  assert.equal(b0.bypass, false);
  assert.ok(Math.abs(bwOctToQ(b0.bwOct, b0.freqHz) - 4.5) < 0.05);

  // Band 2: LS, Band 3: HS, Band 4: LPQ (12.5 kHz), Band 5: HPQ
  assert.equal(res.bands[1]!.type, PeqType.LOW_SHELF);
  assert.equal(res.bands[2]!.type, PeqType.HIGH_SHELF);
  assert.equal(res.bands[3]!.type, PeqType.LOW_PASS);
  assert.equal(res.bands[3]!.freqHz, 12500);
  assert.equal(res.bands[3]!.gainDb, 0);
  assert.equal(res.bands[4]!.type, PeqType.HIGH_PASS);

  // Remaining slots 6 and 7 are flat and bypassed
  assert.equal(res.bands[5]!.bypass, true);
  assert.equal(res.bands[5]!.gainDb, 0);
  assert.equal(res.bands[6]!.bypass, true);
});

test("supports European comma decimals and BW Oct notation", () => {
  const txt = `Equalizer: DCX2496
Filter 1: ON PK Fc 125,5 Hz Gain -3,2 dB Q 1,414
Filter 2: ON PK Fc 1000 Hz Gain 2,5 dB BW Oct 0,50
`;
  const res = parseRewFilters(txt);
  assert.equal(res.equaliser, "DCX2496");
  assert.equal(res.activeCount, 2);
  assert.equal(res.warnings.length, 0);
  assert.equal(res.bands[0]!.freqHz, 125.5);
  assert.equal(res.bands[0]!.gainDb, -3.2);
  assert.ok(Math.abs(bwOctToQ(res.bands[0]!.bwOct, 125.5) - 1.414) < 0.02);
  assert.equal(res.bands[1]!.bwOct, 0.5);
});

test("clamps gain to ±12 dB, freq to 20..20000 Hz, and drops beyond 7 active bands", () => {
  const txt = [
    "Filter 1: ON PK Fc 10 Hz Gain -18.5 dB Q 1.0",
    "Filter 2: ON PK Fc 100 Hz Gain 14.24 dB Q 1.0",
    "Filter 3: ON PK Fc 200 Hz Gain -2.0 dB Q 2.0",
    "Filter 4: ON PK Fc 400 Hz Gain 1.0 dB Q 2.0",
    "Filter 5: ON PK Fc 800 Hz Gain -1.0 dB Q 2.0",
    "Filter 6: ON PK Fc 1600 Hz Gain 2.0 dB Q 2.0",
    "Filter 7: ON PK Fc 3200 Hz Gain -3.0 dB Q 2.0",
    "Filter 8: ON PK Fc 6400 Hz Gain 1.5 dB Q 2.0",
    "Filter 9: ON PK Fc 12800 Hz Gain -1.5 dB Q 2.0",
  ].join("\n");
  const res = parseRewFilters(txt);
  assert.equal(res.activeCount, 9);
  assert.equal(res.appliedCount, 7);
  assert.equal(res.droppedCount, 2);
  assert.equal(res.bands[0]!.freqHz, 20);
  assert.equal(res.bands[0]!.gainDb, -12);
  assert.equal(res.bands[1]!.gainDb, 12);
  assert.equal(res.parsed[0]!.freqClamped, true);
  assert.equal(res.parsed[0]!.gainClamped, true);
  assert.equal(res.parsed[1]!.gainClamped, true);
  assert.ok(res.warnings.some((w) => w.includes("±12 dB")));
  assert.ok(res.warnings.some((w) => w.includes("2 extra filters skipped")));
});

test("skips Notch (NO) with warning, handles shelf slope notes, and reports malformed Filter lines", () => {
  const txt = `Filter 1: ON NO Fc 50.0 Hz Q 10.0
Filter 2: ON LS 12dB Fc 80 Hz Gain 4.0 dB
Filter 3: ON AP2 Fc 400 Hz Q 0.707
Filter 4: ON MODAL Fc 120 Hz Gain -5.0 dB Q 8.0
Filter 5: garbage line
Filter 6: ON PK Fc 1000 Hz Q 1.0
Filter 7: ON PK Fc 2000 Hz Gain -2.0 dB Q 30.0
`;
  const res = parseRewFilters(txt);
  assert.equal(res.activeCount, 3); // LS 12dB, AP2, PK 2000 Hz
  assert.equal(res.bands[0]!.type, PeqType.LOW_SHELF);
  assert.equal(res.bands[1]!.type, PeqType.ALLPASS2);
  assert.equal(res.bands[2]!.type, PeqType.PEAK);
  assert.equal(res.parsed[2]!.qClamped, true);
  assert.ok(res.warnings.some((w) => w.includes("Notch")));
  assert.ok(res.warnings.some((w) => w.includes("LS 12dB")));
  assert.ok(res.warnings.some((w) => w.includes("MODAL")));
  assert.ok(res.warnings.some((w) => w.includes("could not parse")));
  assert.ok(res.warnings.some((w) => w.includes("missing Gain")));
  assert.ok(res.warnings.some((w) => w.includes("q8 max")));
});

test("snaps frequency preview to 1/30-octave hardware grid", () => {
  const res = parseRewFilters("Filter 1: ON PK Fc 40.3 Hz Gain -1.0 dB Q 2.0");
  assert.equal(res.activeCount, 1);
  // 19.7 * 2^(31/30) ≈ 40.33 Hz (the calibration anchor in PROTOCOL.md)
  assert.ok(Math.abs(res.parsed[0]!.snappedFreqHz - 40.33) < 0.1);
});

test("returns appliedCount 0 for empty or unrelated text", () => {
  const res = parseRewFilters("hello world\n\n# comment\n");
  assert.equal(res.activeCount, 0);
  assert.equal(res.appliedCount, 0);
  assert.equal(res.warnings.length, 0);
});
