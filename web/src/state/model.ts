// High-level device model (engineering units). Mirrors the editor: 4 inputs
// (A–D) + 4 outputs (1–4); outputs have PEQ/crossover/delay/compressor, inputs
// have a noise gate. Channel index = device address (in 0x00–03, out 0x04–07).
import type { ChannelEq, PeqBand } from "../eq/types.ts";
import { PeqType, Slope } from "../protocol/commands.ts";

export interface Compressor { thresholdDb: number; ratioIndex: number; kneeDb: number; attackMs: number; releaseMs: number; }
export interface Gate { thresholdDb: number; attackMs: number; holdMs: number; releaseMs: number; }

export interface Channel {
  index: number;      // 0x00..0x07
  name: string;
  isOutput: boolean;
  gainDb: number;
  mute: boolean;
  polarity: boolean;  // invert
  meter: number;      // 0..1 (live level)
  eq?: ChannelEq;     // outputs
  delayMs?: number;   // outputs
  comp?: Compressor;  // outputs
  gate?: Gate;        // inputs
}

export interface PresetSlot { slot: number; name: string; }

export const OUT_BASE = 0x04;
const IN_NAMES = ["In A", "In B", "In C", "In D"];
const OUT_NAMES = ["Out 1", "Out 2", "Out 3", "Out 4"];

export function defaultBand(freqHz = 1000): PeqBand {
  return { freqHz, gainDb: 0, bwOct: 1, type: PeqType.PEAK, bypass: true }; // = DEFAULT_BAND, bypassed
}
// Sensible per-band default centre frequencies (used for new channels + dbl-click reset).
export const DEFAULT_BAND_FREQS = [60, 150, 400, 1000, 2500, 6000, 12000];

// Defaults for every setting — the one source for new channels and all ↺ resets.
export const DEFAULT_GAIN_DB = 0;
export const DEFAULT_DELAY_MS = 0;
export const DEFAULT_BAND = { gainDb: 0, bwOct: 1, type: PeqType.PEAK } as const;
export const DEFAULT_HPF = { freqHz: 20, slope: Slope.BYPASS } as const;
export const DEFAULT_LPF = { freqHz: 20000, slope: Slope.BYPASS } as const;
export const DEFAULT_COMP: Readonly<Compressor> = { thresholdDb: 20, ratioIndex: 0, kneeDb: 0, attackMs: 50, releaseMs: 500 };
export const DEFAULT_GATE: Readonly<Gate> = { thresholdDb: -90, attackMs: 50, holdMs: 100, releaseMs: 500 };

/** Every per-channel default in engineering units (what ↺ resets to). */
export interface ChannelDefaults {
  gainDb: number;
  delayMs: number;
  bands: readonly { freqHz: number; gainDb: number; bwOct: number; type: number }[];
  hpf: { freqHz: number; slope: number };
  lpf: { freqHz: number; slope: number };
  comp: Readonly<Compressor>;
  gate: Readonly<Gate>;
}

/** The app's own defaults (used for new channels, and for resets on units without factory values). */
export const APP_DEFAULTS: ChannelDefaults = {
  gainDb: DEFAULT_GAIN_DB,
  delayMs: DEFAULT_DELAY_MS,
  bands: DEFAULT_BAND_FREQS.map((freqHz) => ({ freqHz, ...DEFAULT_BAND })),
  hpf: DEFAULT_HPF, lpf: DEFAULT_LPF, comp: DEFAULT_COMP, gate: DEFAULT_GATE,
};

export function defaultEq(): ChannelEq {
  return {
    bands: DEFAULT_BAND_FREQS.map((f) => defaultBand(f)),
    hpf: { ...DEFAULT_HPF },
    lpf: { ...DEFAULT_LPF },
  };
}
export function defaultChannel(index: number): Channel {
  const isOutput = index >= OUT_BASE;
  return {
    index, isOutput,
    name: isOutput ? OUT_NAMES[index - OUT_BASE]! : IN_NAMES[index]!,
    gainDb: DEFAULT_GAIN_DB, mute: false, polarity: false, meter: 0,
    eq: isOutput ? defaultEq() : undefined,
    delayMs: isOutput ? DEFAULT_DELAY_MS : undefined,
    comp: isOutput ? { ...DEFAULT_COMP } : undefined,
    gate: isOutput ? undefined : { ...DEFAULT_GATE },
  };
}
export function makeChannels(): Channel[] {
  return Array.from({ length: 8 }, (_, i) => defaultChannel(i));
}
export const channelAccent = (index: number) => `var(--ch-${index})`;
