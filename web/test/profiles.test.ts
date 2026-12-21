import { test } from "node:test";
import assert from "node:assert/strict";
import { detectProfile, profileById, MINI_PRO, TAMP_4250, PROFILES } from "../src/device/profiles.ts";
import { storeSequence } from "../src/device/store.ts";
import { setNameFrame, getCurrentPresetFrame } from "../src/protocol/control.ts";
import { defaultChannel, DEFAULT_COMP, DEFAULT_GATE } from "../src/state/model.ts";
import { frameWrap, parseReply } from "../src/protocol/frame.ts";
import { storeRoundTrip, type Sender } from "../src/diag/probe.ts";
import type { DspTransport } from "../src/transport/transport.ts";

const hex = (b: Uint8Array, n = b.length) => Array.from(b.slice(0, n), (x) => x.toString(16).padStart(2, "0")).join(" ");

test("Mini Pro profile keeps the original behaviour: 7 pads = slots 0–6, plain store", () => {
  assert.deepEqual(MINI_PRO.presets.map((p) => p.slot), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(MINI_PRO.presets.map((p) => p.label), ["1", "2", "3", "4", "5", "6", "7"]);
  assert.equal(MINI_PRO.storeVariant, "plain");
  assert.equal(MINI_PRO.panelLockedWhileConnected, false);
});

test("t.amp 4.250 profile: 3 pads labelled 1–3 on device slots 1–3 (issue #2)", () => {
  assert.deepEqual(TAMP_4250.presets.map((p) => [p.label, p.slot]), [["1", 1], ["2", 2], ["3", 3]]);
});

test("detectProfile: Mini Pro version string; unknown falls back to Mini Pro", () => {
  assert.equal(detectProfile("4x4MINIPRO V010"), MINI_PRO);
  assert.equal(detectProfile("SOMETHING ELSE"), MINI_PRO);
  // The 4.250 reports the Mini Pro's firmware id (recorded on hardware), so it can't auto-detect.
  assert.equal(detectProfile("4x4MINIPRO V010", "Dsp Process"), MINI_PRO);
  assert.equal(profileById(TAMP_4250.id), TAMP_4250);
  assert.equal(profileById("nope"), undefined);
  assert.equal(new Set(PROFILES.map((p) => p.id)).size, PROFILES.length);
});

test("GOLDEN store sequences per variant", () => {
  const seq = (v: Parameters<typeof storeSequence>[0]) => storeSequence(v, 2, "X").map((f) => hex(f, 6));
  assert.deepEqual(seq("plain"), ["10 02 00 01 02 21"]);
  assert.deepEqual(seq("named"), ["10 02 00 01 0f 26", "10 02 00 01 02 21"]);
  assert.deepEqual(seq("finalized"), ["10 02 00 01 01 12", "10 02 00 01 02 21"]);
  assert.deepEqual(seq("named+finalized"), ["10 02 00 01 01 12", "10 02 00 01 0f 26", "10 02 00 01 02 21"]);
  assert.equal(hex(storeSequence("plain", 2, "X")[0]!, 10), "10 02 00 01 02 21 02 10 03 21");
});

test("setNameFrame pads to 14 ASCII bytes", () => {
  const f = setNameFrame("Club");
  assert.equal(new TextDecoder().decode(f.slice(6, 20)), "Club          ");
});

// Minimal Dsp stand-in (dsp.ts uses TS parameter properties, which node's strip-only mode can't load).
class Dsp implements Sender {
  constructor(t: DspTransport) { this.t = t; }
  private t: DspTransport;
  async send(f: Uint8Array, ms?: number) { return parseReply(await this.t.request(f, ms)); }
}

// --- simulated unit for the store round-trip probe ---
// Holds a 450-byte live image + stored slots. `acceptStore(prevCodes)` decides
// whether a 0x21 sticks, given the opcodes sent just before it.
function fakeUnit(acceptStore: (prev: number[]) => boolean): DspTransport {
  let live = new Uint8Array(450);
  live[112 + 66] = 0x19; live[112 + 67] = 0x01; // Out1 gain raw 281 (0 dB)
  const slots = new Map<number, Uint8Array>();
  const recent: number[] = [];
  const reply = (code: number, data: number[]) => {
    const out = new Uint8Array(64);
    out.set(frameWrap([0x01, 0x00, data.length + 1, code, ...data]));
    return out;
  };
  return {
    isOpen: true, open: async () => {}, close: async () => {}, onReport: () => () => {},
    async request(f) {
      const code = f[5]!, d = f.slice(6, 6 + (f[4]! - 1));
      try {
        switch (code) {
          case 0x27: return reply(0x24, [d[0]!, ...live.slice(d[0]! * 50, d[0]! * 50 + 50)]);
          case 0x34: if (d[0] === 4) { live[112 + 66] = d[1]!; live[112 + 67] = d[2]!; } return reply(0x01, []);
          case 0x21: if (acceptStore(recent)) slots.set(d[0]!, live.slice()); return reply(0x01, []);
          case 0x20: { const s = slots.get(d[0]!); if (s) live = s.slice(); return reply(0x01, []); }
          default: return reply(0x01, []);
        }
      } finally { recent.push(code); }
    },
  };
}

test("store round-trip: detects a working plain store", async () => {
  const r = await storeRoundTrip(new Dsp(fakeUnit(() => true)), 1, "plain", "T");
  assert.equal(r.verdict, "stored");
  assert.equal(r.gains.afterRecall, r.gains.marker);
});

test("store round-trip: detects an ignored store", async () => {
  const r = await storeRoundTrip(new Dsp(fakeUnit(() => false)), 1, "plain", "T");
  assert.equal(r.verdict, "not-stored");
});

test("store round-trip: a unit that needs a name first passes only with 'named'", async () => {
  const unit = fakeUnit((prev) => prev.at(-1) === 0x26);
  assert.equal((await storeRoundTrip(new Dsp(unit), 2, "plain", "T")).verdict, "not-stored");
  assert.equal((await storeRoundTrip(new Dsp(unit), 2, "named", "T")).verdict, "stored");
});

test("current-preset tracking: 4.250 only; GOLDEN 0x14 query", () => {
  assert.equal(TAMP_4250.tracksCurrentPreset, true);
  assert.equal(MINI_PRO.tracksCurrentPreset, false);
  assert.equal(hex(getCurrentPresetFrame(), 9), "10 02 00 01 01 14 10 03 15"); // matches the hardware report
});

test("t.amp 4.250: plain store verified on hardware; panel locks while connected", () => {
  assert.equal(TAMP_4250.storeVariant, "plain");
  assert.equal(TAMP_4250.storeVerified, true);
  assert.equal(TAMP_4250.panelLockedWhileConnected, true);
});

test("reset defaults are the original channel defaults (refactor kept values)", () => {
  const out = defaultChannel(4), inp = defaultChannel(0);
  assert.deepEqual(out.comp, { thresholdDb: 20, ratioIndex: 0, kneeDb: 0, attackMs: 50, releaseMs: 500 });
  assert.deepEqual(inp.gate, { thresholdDb: -90, attackMs: 50, holdMs: 100, releaseMs: 500 });
  assert.deepEqual(out.eq!.hpf, { freqHz: 20, slope: 0 });
  assert.deepEqual(out.eq!.lpf, { freqHz: 20000, slope: 0 });
  assert.equal(out.gainDb, 0); assert.equal(out.delayMs, 0);
  out.comp!.attackMs = 1; inp.gate!.holdMs = 1; // channels get copies, not the shared constants
  assert.equal(DEFAULT_COMP.attackMs, 50); assert.equal(DEFAULT_GATE.holdMs, 100);
});

test("t.amp 4.250 factory defaults write back the exact raw values read from the unit", async () => {
  const { defaultsFor } = await import("../src/device/defaults.ts");
  const { defaultCalibration: cal } = await import("../src/eq/calibration.ts");
  const { hzToPeqIndex, thresholdDbToRaw } = await import("../src/protocol/blocks.ts");
  const { APP_DEFAULTS } = await import("../src/state/model.ts");
  const d = defaultsFor(TAMP_4250, cal);
  assert.deepEqual(d.bands.map((b) => hzToPeqIndex(b.freqHz)), [31, 71, 118, 161, 200, 240, 270]);
  for (const b of d.bands) {
    assert.equal(cal.qToRaw(cal.bwOctToQ(b.bwOct, b.freqHz)), 25);
    assert.equal(cal.peqGainDbToRaw(b.gainDb, b.type), 120);
    assert.equal(b.type, 0);
  }
  assert.equal(cal.xoverHzToRaw(d.lpf.freqHz), 300);
  assert.deepEqual([d.gate.attackMs, d.gate.releaseMs, d.gate.holdMs, thresholdDbToRaw(d.gate.thresholdDb)], [49, 499, 99, 0]);
  assert.deepEqual([d.comp.kneeDb, d.comp.attackMs, d.comp.releaseMs], [0, 49, 499]);
  // unknown on the factory preset → app defaults
  assert.deepEqual(d.hpf, APP_DEFAULTS.hpf);
  assert.equal(d.comp.ratioIndex, APP_DEFAULTS.comp.ratioIndex);
  assert.equal(d.comp.thresholdDb, APP_DEFAULTS.comp.thresholdDb);
  // Mini Pro keeps the app defaults
  assert.equal(defaultsFor(MINI_PRO, cal), APP_DEFAULTS);
});
