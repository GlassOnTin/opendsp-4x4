// Device profiles: everything that differs between units speaking the same
// t.racks HID protocol (VID 0x0168 / PID 0x0821) lives here, so the codec and
// UI stay shared. Add a new unit by adding a profile — not by forking code paths.
//
// The Mini Pro profile reproduces the original app behaviour exactly.

/** How a "store preset" is sent. Only "plain" is confirmed (Mini Pro). The other
 *  variants are hypotheses for units where plain store doesn't stick; the
 *  diagnostics probe (src/diag/probe.ts) tests each one on real hardware. */
export type StoreVariant =
  | "plain"     // 0x21 [slot]
  | "named"     // 0x26 [14-char name], then 0x21 [slot]
  | "finalized" // 0x12 (handshake finalize), then 0x21 [slot]
  | "named+finalized"; // 0x12, 0x26 [name], 0x21 [slot]

export const STORE_VARIANTS: readonly StoreVariant[] = ["plain", "named", "finalized", "named+finalized"];

import type { FactoryRaw } from "./defaults.ts";

export interface PresetPad {
  /** Device preset slot index sent in 0x20/0x21. */
  slot: number;
  /** Label printed on the pad (matches the unit's own front-panel/editor numbering). */
  label: string;
}

export interface DeviceProfile {
  id: string;
  /** Human name shown in the header. */
  name: string;
  /** Preset pads the UI offers, in display order. */
  presets: readonly PresetPad[];
  /** How Store is sent to this unit. */
  storeVariant: StoreVariant;
  /** True once this profile's preset store has been verified on hardware. */
  storeVerified: boolean;
  /** 0x14 reports the currently loaded preset slot: read on connect and polled,
   *  so front-panel preset changes show up (and re-read the state) in the app. */
  tracksCurrentPreset: boolean;
  /** The unit locks its own front-panel controls while a USB host session is open
   *  (released by unplugging USB) — the UI says so. */
  panelLockedWhileConnected: boolean;
  /** Factory defaults in raw device units; ↺ resets use these when present. */
  factory?: FactoryRaw;
  /** Matches the 0x13 version string (and/or the HID product name). */
  matches(version: string, productName: string): boolean;
}

const pads = (slots: number[], label: (s: number, i: number) => string): PresetPad[] =>
  slots.map((slot, i) => ({ slot, label: label(slot, i) }));

/** t.racks DSP 4x4 Mini Pro — the original target. Version "4x4MINIPRO V010". */
export const MINI_PRO: DeviceProfile = {
  id: "dsp4x4-minipro",
  name: "t.racks DSP 4x4 Mini Pro",
  presets: pads([0, 1, 2, 3, 4, 5, 6], (s) => String(s + 1)),
  storeVariant: "plain",
  storeVerified: true,
  tracksCurrentPreset: false, // likely the same firmware behaviour; unverified on a Mini Pro
  panelLockedWhileConnected: false, // not reported for the Mini Pro
  matches: (v) => /MINIPRO/i.test(v),
};

/** the t.amp DSP 4x4 Amp 4.250 — 4-channel amp with the same DSP/HID protocol.
 *  Its front panel has 3 preset buttons; observed (issue #2) that device slots
 *  1/2/3 recall the unit's presets 1/2/3. Plain 0x21 store verified on hardware.
 *  Its firmware reports the SAME ids as the Mini Pro (0x13 "4x4MINIPRO V010",
 *  0x52 "… 20230106A", 0x10 status 0x1f), so it can't be auto-detected from
 *  them; HID product name "Dsp Process" (manufacturer "Musicrown") is identical too
 *  (Mini Pro checked by the upstream maintainer).
 *  Selected manually under System > Device. */
export const TAMP_4250: DeviceProfile = {
  id: "tamp-dsp4x4-4250",
  name: "the t.amp DSP 4x4 Amp 4.250",
  presets: pads([1, 2, 3], (s) => String(s)),
  storeVariant: "plain",
  storeVerified: true, // store round-trip on hardware: marker written to slot 1 came back on recall
  tracksCurrentPreset: true, // 0x14 = 02 with P2 selected on the front panel (2 reports)
  // Observed: preset buttons dead while connected, still dead after closing the HID
  // session (and with 0x12 sent); unplugging USB frees them, no power-cycle needed.
  panelLockedWhileConnected: true,
  // From the unit's factory "Default Preset" readback (identical on all 4 outputs/inputs).
  // Not knowable from it (owner had changed them): HPF freq/slope, compressor ratio and
  // threshold — those keep the app defaults. Input/output gain read 280 raw (0 dB within
  // the fader's 0.5 dB step), so gain stays 0 dB.
  factory: {
    bands: { freqIdx: [31, 71, 118, 161, 200, 240, 270], gainRaw: 120, qRaw: 25, type: 0 }, // 40 Hz … 10.1 kHz
    lpf: { raw: 300, slope: 0 },                       // 20.16 kHz, bypassed
    gate: { atkRaw: 49, relRaw: 499, holdRaw: 99, thrRaw: 0 }, // −90 dB
    comp: { kneeRaw: 0, atkRaw: 49, relRaw: 499 },
  },
  matches: () => false, // indistinguishable by version string — manual selection only
};

export const PROFILES: readonly DeviceProfile[] = [MINI_PRO, TAMP_4250];

/** Auto-detect a profile from the version string; falls back to the Mini Pro
 *  (the original behaviour) when nothing matches. */
export function detectProfile(version: string, productName = ""): DeviceProfile {
  // Mini Pro first: its version string is the only one confirmed on hardware.
  if (MINI_PRO.matches(version, productName)) return MINI_PRO;
  return PROFILES.find((p) => p !== MINI_PRO && p.matches(version, productName)) ?? MINI_PRO;
}

export function profileById(id: string | null | undefined): DeviceProfile | undefined {
  return PROFILES.find((p) => p.id === id);
}
