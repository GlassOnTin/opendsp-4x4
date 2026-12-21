// MCP tool definitions and handlers covering the full t.racks DSP 4x4 Mini Pro
// control protocol, REW filter import, and preset snapshot backup/restore.
import fs from "node:fs";
import type { DspTransport } from "../../web/src/transport/transport.ts";
import { Dsp } from "../../web/src/dsp.ts";
import { buildRequest, parseReply, type Reply } from "../../web/src/protocol/frame.ts";
import { Command, PeqType, Ratio, Slope, TONE_FREQS, ToneSource } from "../../web/src/protocol/commands.ts";
import {
  gainDbToRaw,
  gainRawToDb,
  getFlagsBlockFrame,
  getLevelsFrame,
  recallPresetFrame,
  storePresetFrame,
} from "../../web/src/protocol/control.ts";
import {
  hzToPeqIndex,
  msToSamples,
  peqIndexToHz,
  qToRaw,
  rawToQ,
  samplesToMs,
  thresholdDbToRaw,
  thresholdRawToDb,
} from "../../web/src/protocol/blocks.ts";
import {
  levelsFromReply,
  parsePresetImage,
  reconstructPresetImage,
  type PresetReadback,
} from "../../web/src/protocol/readback.ts";
import { defaultCalibration } from "../../web/src/eq/calibration.ts";
import { parseRewFilters } from "../../web/src/eq/rew.ts";
import type { HidrawDeviceInfo, RequestOptions } from "./hidraw.ts";

export interface TransportLike extends DspTransport {
  readonly info?: HidrawDeviceInfo | null;
  request(frame: Uint8Array, timeoutMs?: number, opts?: RequestOptions): Promise<Uint8Array>;
}

export interface ToolRunnerDeps {
  createTransport: () => TransportLike;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const CHANNEL_NAMES = ["In A", "In B", "In C", "In D", "Out 1", "Out 2", "Out 3", "Out 4"] as const;
const IN_NAMES = ["In A", "In B", "In C", "In D"] as const;

const PEQ_TYPE_MAP: Record<string, number> = {
  peak: PeqType.PEAK,
  pk: PeqType.PEAK,
  low_shelf: PeqType.LOW_SHELF,
  ls: PeqType.LOW_SHELF,
  high_shelf: PeqType.HIGH_SHELF,
  hs: PeqType.HIGH_SHELF,
  low_pass: PeqType.LOW_PASS,
  lp: PeqType.LOW_PASS,
  high_pass: PeqType.HIGH_PASS,
  hp: PeqType.HIGH_PASS,
  allpass1: PeqType.ALLPASS1,
  ap1: PeqType.ALLPASS1,
  allpass2: PeqType.ALLPASS2,
  ap2: PeqType.ALLPASS2,
};
const PEQ_TYPE_LABELS = ["peak", "low_shelf", "high_shelf", "low_pass", "high_pass", "allpass1", "allpass2"] as const;

const SLOPE_MAP: Record<string, number> = {
  bypass: Slope.BYPASS,
  off: Slope.BYPASS,
  bw6: Slope.BW6,
  bl6: Slope.BL6,
  bw12: Slope.BW12,
  bl12: Slope.BL12,
  lr12: Slope.LK12,
  lk12: Slope.LK12,
  bw18: Slope.BW18,
  bl18: Slope.BL18,
  bw24: Slope.BW24,
  bl24: Slope.BL24,
  lr24: Slope.LK24,
  lk24: Slope.LK24,
};
const SLOPE_LABELS = [
  "bypass",
  "bw6",
  "bl6",
  "bw12",
  "bl12",
  "lr12",
  "bw18",
  "bl18",
  "bw24",
  "bl24",
  "lr24",
] as const;

const TONE_SOURCE_MAP: Record<string, number> = {
  off: ToneSource.OFF,
  input: ToneSource.OFF,
  pink: ToneSource.PINK,
  white: ToneSource.WHITE,
  sine: ToneSource.SINE,
};

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ");

const toAscii = (bytes: Uint8Array) =>
  new TextDecoder().decode(bytes).replace(/\0[\s\S]*$/, "").trim();

const roundTo = (v: number, decimals: number) => {
  const m = Math.pow(10, decimals);
  return Math.round(v * m) / m;
};

const assertIntRange = (val: unknown, name: string, min: number, max: number): number => {
  if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
    throw new Error(`${name} must be an integer in ${min}..${max}`);
  }
  return val;
};

const assertFiniteRange = (val: unknown, name: string, min: number, max: number): number => {
  if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
    throw new Error(`${name} must be a number in ${min}..${max}`);
  }
  return val;
};

function parseChannel(v: unknown, filter?: "input" | "output"): number {
  let idx = -1;
  if (typeof v === "number" && Number.isInteger(v)) {
    idx = v;
  } else if (typeof v === "string") {
    const s = v.trim().toLowerCase().replace(/\s+/g, "");
    const aliases: Record<string, number> = {
      ina: 0, a: 0, in1: 0,
      inb: 1, b: 1, in2: 1,
      inc: 2, c: 2, in3: 2,
      ind: 3, d: 3, in4: 3,
      out1: 4, "1": 4, o1: 4,
      out2: 5, "2": 5, o2: 5,
      out3: 6, "3": 6, o3: 6,
      out4: 7, "4": 7, o4: 7,
    };
    idx = aliases[s] ?? -1;
  }
  if (idx < 0 || idx > 7) {
    throw new Error(`Invalid channel "${String(v)}". Use 0..7, "In A".."In D", or "Out 1".."Out 4".`);
  }
  if (filter === "input" && idx > 3) {
    throw new Error(`Channel ${CHANNEL_NAMES[idx]} is an output; expected an input (In A..In D or 0..3).`);
  }
  if (filter === "output" && idx < 4) {
    throw new Error(`Channel ${CHANNEL_NAMES[idx]} is an input; expected an output (Out 1..Out 4 or 4..7).`);
  }
  return idx;
}

function parsePeqType(v: unknown): number {
  if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 6) return v;
  if (typeof v === "string") {
    const key = v.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const hit = PEQ_TYPE_MAP[key];
    if (hit !== undefined) return hit;
  }
  throw new Error(`Invalid PEQ type "${String(v)}". Use 0..6 or ${PEQ_TYPE_LABELS.join(", ")}.`);
}

function parseSlope(v: unknown): number {
  if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 10) return v;
  if (typeof v === "string") {
    const key = v.trim().toLowerCase().replace(/[\s_-]+/g, "");
    const hit = SLOPE_MAP[key];
    if (hit !== undefined) return hit;
  }
  throw new Error(`Invalid crossover slope "${String(v)}". Use 0..10 or ${SLOPE_LABELS.join(", ")}.`);
}

function parseRatioIndex(v: unknown): number {
  if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < Ratio.length) return v;
  if (typeof v === "string") {
    const norm = v.trim().toLowerCase();
    const idx = Ratio.findIndex((r) => r.toLowerCase() === norm || r.replace(/^1:/, "").toLowerCase() === norm);
    if (idx >= 0) return idx;
  }
  throw new Error(`Invalid ratio "${String(v)}". Use ratioIndex 0..15 or one of ${Ratio.join(", ")}.`);
}

function parseToneSource(v: unknown): number {
  if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 3) return v;
  if (typeof v === "string") {
    const hit = TONE_SOURCE_MAP[v.trim().toLowerCase()];
    if (hit !== undefined) return hit;
  }
  throw new Error(`Invalid tone source "${String(v)}". Use off, pink, white, sine (or 0..3).`);
}

function parseRoutingMask(args: Record<string, unknown>): number {
  if (args.mask !== undefined) {
    return assertIntRange(args.mask, "mask", 0, 15);
  }
  if (Array.isArray(args.inputs)) {
    let mask = 0;
    for (const item of args.inputs) {
      const idx = parseChannel(item, "input");
      mask |= 1 << idx;
    }
    return mask;
  }
  throw new Error("Provide either 'inputs' (array of input channels) or 'mask' (0..15).");
}

function parseByteArray(v: unknown): Uint8Array {
  if (v === undefined || v === null) return new Uint8Array(0);
  if (Array.isArray(v)) {
    return Uint8Array.from(v.map((b, i) => assertIntRange(b, `data[${i}]`, 0, 255)));
  }
  if (typeof v === "string") {
    const clean = v.replace(/0x/gi, "").replace(/[^0-9a-fA-F]/g, "");
    if (clean.length === 0) return new Uint8Array(0);
    if (clean.length % 2 !== 0) throw new Error("Hex data string must have an even number of hex digits.");
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  throw new Error("data must be a hex string or array of byte values (0..255).");
}

function parseOpcode(v: unknown): number {
  if (typeof v === "number") return assertIntRange(v, "code", 0, 255);
  if (typeof v === "string") {
    const n = Number(v.trim());
    if (Number.isInteger(n) && n >= 0 && n <= 255) return n;
  }
  throw new Error(`Invalid command code "${String(v)}". Use 0..255 or hex string like "0x14".`);
}

function maskToInputs(mask: number): string[] {
  return IN_NAMES.filter((_, i) => (mask & (1 << i)) !== 0);
}

function formatDecodedState(pr: PresetReadback) {
  return {
    presetName: pr.presetName,
    inputs: pr.inputs.map((c, i) => ({
      index: i,
      channel: IN_NAMES[i],
      name: c.name,
      gainDb: roundTo(gainRawToDb(c.gainRaw), 1),
      gainRaw: c.gainRaw,
      polarityInverted: c.polarity,
      gate: {
        thresholdDb: roundTo(thresholdRawToDb(c.gate.thrRaw), 1),
        attackMs: c.gate.atkRaw,
        holdMs: c.gate.holdRaw,
        releaseMs: c.gate.relRaw,
      },
    })),
    outputs: pr.outputs.map((c, i) => ({
      index: i + 4,
      channel: CHANNEL_NAMES[i + 4],
      name: c.name,
      gainDb: roundTo(gainRawToDb(c.gainRaw), 1),
      gainRaw: c.gainRaw,
      polarityInverted: c.polarity,
      routingMask: c.routingMask,
      routedInputs: maskToInputs(c.routingMask),
      delayMs: roundTo(samplesToMs(c.delaySamples), 3),
      delaySamples: c.delaySamples,
      hpf: {
        freqHz: roundTo(defaultCalibration.xoverRawToHz(c.hpfRaw), 1),
        freqRaw: c.hpfRaw,
        slope: SLOPE_LABELS[c.hpfSlope] ?? `unknown_${c.hpfSlope}`,
        slopeCode: c.hpfSlope,
      },
      lpf: {
        freqHz: roundTo(defaultCalibration.xoverRawToHz(c.lpfRaw), 1),
        freqRaw: c.lpfRaw,
        slope: SLOPE_LABELS[c.lpfSlope] ?? `unknown_${c.lpfSlope}`,
        slopeCode: c.lpfSlope,
      },
      peqBands: c.bands.map((bd, j) => {
        const freqHz = peqIndexToHz(bd.freqIdx);
        const q = rawToQ(bd.qRaw);
        return {
          band: j + 1,
          type: PEQ_TYPE_LABELS[bd.type] ?? `unknown_${bd.type}`,
          typeCode: bd.type,
          freqHz: roundTo(freqHz, 1),
          freqIdx: bd.freqIdx,
          gainDb: roundTo(defaultCalibration.peqGainRawToDb(bd.gainRaw, bd.type), 1),
          gainRaw: bd.gainRaw,
          q: roundTo(q, 2),
          qRaw: bd.qRaw,
          bwOct: roundTo(defaultCalibration.qToBwOct(q, freqHz), 3),
        };
      }),
      compressor: {
        thresholdDb: roundTo(thresholdRawToDb(c.comp.thrRaw), 1),
        ratio: Ratio[c.comp.ratioIndex] ?? `idx_${c.comp.ratioIndex}`,
        ratioIndex: c.comp.ratioIndex,
        kneeDb: c.comp.kneeRaw,
        attackMs: c.comp.atkRaw,
        releaseMs: c.comp.relRaw,
      },
    })),
    notes: "Mute state and per-band PEQ bypass are command-only and have no readback in the 450-byte preset image.",
  };
}

interface SnapshotFile {
  format: "opendsp-4x4-snapshot-v1";
  capturedAt: string;
  presetImageHex?: string;
  state: ReturnType<typeof formatDecodedState>;
}

const CHANNEL_SCHEMA = {
  oneOf: [
    { type: "integer", minimum: 0, maximum: 7 },
    { type: "string", description: 'e.g. "In A".."In D" or "Out 1".."Out 4"' },
  ],
};
const INPUT_CHANNEL_SCHEMA = {
  oneOf: [
    { type: "integer", minimum: 0, maximum: 3 },
    { type: "string", description: '"In A".."In D"' },
  ],
};
const OUTPUT_CHANNEL_SCHEMA = {
  oneOf: [
    { type: "integer", minimum: 4, maximum: 7 },
    { type: "string", description: '"Out 1".."Out 4"' },
  ],
};

export const TOOL_DEFINITIONS: ToolDef[] = [
  {
    name: "get_device_info",
    description: "Connect to the t.racks DSP 4x4 (0168:0821), wake it, and read identity/status/config/flags (0x10, 0x13, 0x52, 0x2c, 0x14, 0x22).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "disconnect",
    description: "Close the open /dev/hidraw* handle to the DSP.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_state",
    description: "Read the 9 channel-state pages (0x27/0x24) and return the decoded 450-byte preset image in engineering units and raw values.",
    inputSchema: {
      type: "object",
      properties: {
        includeRawHex: { type: "boolean", description: "Include the full 450-byte preset image hex string." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_levels",
    description: "Poll live audio levels (0x40) for In A-D and Out 1-4 (raw counts plus normalized 0..1 meter values).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_presets",
    description: "Read preset names via 0x29 for slots in 0..29.",
    inputSchema: {
      type: "object",
      properties: {
        startSlot: { type: "integer", minimum: 0, maximum: 29, default: 0 },
        count: { type: "integer", minimum: 1, maximum: 30, default: 7 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_gain",
    description: "Set channel gain/level (0x34) in dB (-60..+12) or raw (0..400; 0 dB = 281, +12 dB = 400).",
    inputSchema: {
      type: "object",
      properties: {
        channel: CHANNEL_SCHEMA,
        db: { type: "number", minimum: -60, maximum: 12 },
        raw: { type: "integer", minimum: 0, maximum: 400 },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "set_mute",
    description: "Mute or unmute a channel (0x35). Note: mute has no device readback.",
    inputSchema: {
      type: "object",
      properties: {
        channel: CHANNEL_SCHEMA,
        muted: { type: "boolean" },
      },
      required: ["channel", "muted"],
      additionalProperties: false,
    },
  },
  {
    name: "set_polarity",
    description: "Set channel polarity normal or inverted (0x36).",
    inputSchema: {
      type: "object",
      properties: {
        channel: CHANNEL_SCHEMA,
        inverted: { type: "boolean" },
      },
      required: ["channel", "inverted"],
      additionalProperties: false,
    },
  },
  {
    name: "set_delay",
    description: "Set output delay (0x38) in ms (0..680) or 48 kHz samples (0..32640).",
    inputSchema: {
      type: "object",
      properties: {
        channel: OUTPUT_CHANNEL_SCHEMA,
        ms: { type: "number", minimum: 0, maximum: 680 },
        samples: { type: "integer", minimum: 0, maximum: 32640 },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "set_routing",
    description: "Set which inputs feed an output channel (0x3a) via input array or bitmask (InA=1, InB=2, InC=4, InD=8).",
    inputSchema: {
      type: "object",
      properties: {
        channel: OUTPUT_CHANNEL_SCHEMA,
        inputs: { type: "array", items: INPUT_CHANNEL_SCHEMA },
        mask: { type: "integer", minimum: 0, maximum: 15 },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "set_peq_band",
    description: "Set one output PEQ band (0x33, bands 1..7). Frequency snaps to 1/30-octave steps (19.7 * 2^(idx/30)); gain is ±12 dB (0.1 dB/step); q8 scaling is provisional (round(q * 10)).",
    inputSchema: {
      type: "object",
      properties: {
        channel: OUTPUT_CHANNEL_SCHEMA,
        band: { type: "integer", minimum: 1, maximum: 7 },
        type: {
          oneOf: [
            { type: "integer", minimum: 0, maximum: 6 },
            { type: "string", enum: [...PEQ_TYPE_LABELS, "pk", "ls", "hs", "lp", "hp", "ap1", "ap2"] },
          ],
        },
        freqHz: { type: "number", minimum: 20, maximum: 20000 },
        gainDb: { type: "number", minimum: -12, maximum: 12 },
        q: { type: "number", exclusiveMinimum: 0, maximum: 25.5 },
        bwOct: { type: "number", minimum: 0.05, maximum: 4 },
        bypass: { type: "boolean", default: false },
      },
      required: ["channel", "band", "type", "freqHz", "gainDb"],
      additionalProperties: false,
    },
  },
  {
    name: "set_crossover",
    description: "Set output HPF (0x32) or LPF (0x31) frequency (20..20000 Hz, snapped to 1/30-oct) and slope.",
    inputSchema: {
      type: "object",
      properties: {
        channel: OUTPUT_CHANNEL_SCHEMA,
        kind: { type: "string", enum: ["hpf", "lpf"] },
        freqHz: { type: "number", minimum: 20, maximum: 20000 },
        slope: {
          oneOf: [
            { type: "integer", minimum: 0, maximum: 10 },
            { type: "string", enum: [...SLOPE_LABELS, "off", "lk12", "lk24"] },
          ],
        },
      },
      required: ["channel", "kind", "freqHz", "slope"],
      additionalProperties: false,
    },
  },
  {
    name: "copy_eq",
    description: "Copy all 7 PEQ bands and HPF/LPF crossover from one output channel to another.",
    inputSchema: {
      type: "object",
      properties: {
        from: OUTPUT_CHANNEL_SCHEMA,
        to: OUTPUT_CHANNEL_SCHEMA,
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "import_rew_filters",
    description: "Parse REW 'Export filter settings as text' (inline text or filePath) and apply up to 7 active filters to an output channel (remaining slots reset flat/bypassed). Set dryRun=true to preview offline without hardware.",
    inputSchema: {
      type: "object",
      properties: {
        channel: OUTPUT_CHANNEL_SCHEMA,
        text: { type: "string" },
        filePath: { type: "string" },
        applyPreamp: { type: "boolean", default: false },
        dryRun: { type: "boolean", default: false },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "set_compressor",
    description: "Set output compressor parameters (0x30). Omitted fields are preserved from live device readback.",
    inputSchema: {
      type: "object",
      properties: {
        channel: OUTPUT_CHANNEL_SCHEMA,
        thresholdDb: { type: "number", minimum: -90, maximum: 30 },
        ratio: { type: "string", enum: [...Ratio] },
        ratioIndex: { type: "integer", minimum: 0, maximum: 15 },
        kneeDb: { type: "integer", minimum: 0, maximum: 12 },
        attackMs: { type: "integer", minimum: 0, maximum: 5000 },
        releaseMs: { type: "integer", minimum: 0, maximum: 5000 },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "set_gate",
    description: "Set input noise gate parameters (0x3e). Omitted fields are preserved from live device readback.",
    inputSchema: {
      type: "object",
      properties: {
        channel: INPUT_CHANNEL_SCHEMA,
        thresholdDb: { type: "number", minimum: -90, maximum: 0 },
        attackMs: { type: "integer", minimum: 0, maximum: 5000 },
        holdMs: { type: "integer", minimum: 0, maximum: 5000 },
        releaseMs: { type: "integer", minimum: 0, maximum: 5000 },
      },
      required: ["channel"],
      additionalProperties: false,
    },
  },
  {
    name: "recall_preset",
    description: "Recall a preset slot (0x20, single-send 3 s timeout) and re-read the loaded preset state.",
    inputSchema: {
      type: "object",
      properties: {
        slot: { type: "integer", minimum: 0, maximum: 29 },
      },
      required: ["slot"],
      additionalProperties: false,
    },
  },
  {
    name: "store_preset",
    description: "Overwrite a preset slot on the device (0x21, single-send 3 s timeout). Requires confirm=true.",
    inputSchema: {
      type: "object",
      properties: {
        slot: { type: "integer", minimum: 0, maximum: 29 },
        confirm: { type: "boolean", description: "Must be true to overwrite the device preset slot." },
      },
      required: ["slot", "confirm"],
      additionalProperties: false,
    },
  },
  {
    name: "set_test_tone",
    description: "Control the built-in test tone generator (0x39): off, pink, white, or 1/3-octave sine.",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          oneOf: [
            { type: "integer", minimum: 0, maximum: 3 },
            { type: "string", enum: ["off", "input", "pink", "white", "sine"] },
          ],
        },
        freqHz: { type: "number", minimum: 20, maximum: 20000 },
        freqIndex: { type: "integer", minimum: 0, maximum: 30 },
      },
      required: ["source"],
      additionalProperties: false,
    },
  },
  {
    name: "set_lock_password",
    description: "Set the 4-character ASCII front-panel lock password (0x2f). Requires confirm=true.",
    inputSchema: {
      type: "object",
      properties: {
        password: { type: "string", minLength: 4, maxLength: 4 },
        confirm: { type: "boolean", description: "Must be true to change the lock password." },
      },
      required: ["password", "confirm"],
      additionalProperties: false,
    },
  },
  {
    name: "save_snapshot",
    description: "Read the current live 450-byte DSP state and return a JSON snapshot (optionally saved to filePath).",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Optional file path to write the JSON snapshot." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "restore_snapshot",
    description: "Push a snapshot (from save_snapshot JSON object or filePath) back to the DSP and verify readback matches.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string" },
        snapshot: { type: "object" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "raw_command",
    description: "Send a raw USB-HID protocol command for diagnostics/probing and return the decoded reply frame.",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          oneOf: [
            { type: "integer", minimum: 0, maximum: 255 },
            { type: "string", description: 'Hex or decimal opcode, e.g. "0x14"' },
          ],
        },
        data: {
          oneOf: [
            { type: "string", description: 'Hex bytes, e.g. "04 01"' },
            { type: "array", items: { type: "integer", minimum: 0, maximum: 255 } },
          ],
        },
        timeoutMs: { type: "integer", minimum: 100, maximum: 10000, default: 1200 },
        singleSend: { type: "boolean", default: false },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
];

export function createToolRunner(deps: ToolRunnerDeps) {
  let transport: TransportLike | null = null;
  let dsp: Dsp | null = null;

  async function ensureConnected(): Promise<{ dsp: Dsp; transport: TransportLike }> {
    if (!transport || !transport.isOpen || !dsp) {
      transport = deps.createTransport();
      await transport.open();
      dsp = new Dsp(transport);
      await dsp.wake();
    }
    return { dsp, transport };
  }

  async function readPresetImage(client: Dsp): Promise<{ image: Uint8Array; decoded: PresetReadback }> {
    const pages: Uint8Array[] = [];
    for (let i = 0; i < 9; i++) {
      const data = await client.channelState(i);
      const idx = data[0] ?? i;
      pages[idx] = data.slice(1, 51);
    }
    const image = reconstructPresetImage(pages);
    return { image, decoded: parsePresetImage(image) };
  }

  async function sendOnce(t: TransportLike, frame: Uint8Array, timeoutMs = 3000): Promise<Reply> {
    return parseReply(await t.request(frame, timeoutMs, { singleSend: true }));
  }

  async function close(): Promise<void> {
    if (transport) {
      await transport.close();
      transport = null;
      dsp = null;
    }
  }

  async function runTool(name: string, rawArgs: Record<string, unknown> = {}): Promise<unknown> {
    switch (name) {
      case "get_device_info": {
        const { dsp: client, transport: t } = await ensureConnected();
        const status = await client.wake();
        const version = await client.send(buildRequest(Command.GET_VERSION));
        const fwVersion = await client.send(buildRequest(Command.GET_VERSION_FW));
        const config = await client.send(buildRequest(Command.GET_CONFIG));
        const flag14 = await client.send(buildRequest(Command.GET_FLAG));
        const flagsBlock = await client.send(getFlagsBlockFrame());
        return {
          usb: t.info ?? null,
          statusHex: toHex(status.data),
          version: toAscii(version.data),
          fwVersion: toAscii(fwVersion.data),
          configHex: toHex(config.data),
          activePresetFlag: flag14.data[0] ?? null,
          activePresetFlagHex: toHex(flag14.data),
          flagsBlockHex: toHex(flagsBlock.data),
        };
      }

      case "disconnect": {
        const wasOpen = Boolean(transport?.isOpen);
        await close();
        return { disconnected: true, wasOpen };
      }

      case "get_state": {
        const { dsp: client } = await ensureConnected();
        const { image, decoded } = await readPresetImage(client);
        const result = formatDecodedState(decoded);
        return rawArgs.includeRawHex ? { ...result, presetImageHex: toHex(image) } : result;
      }

      case "get_levels": {
        const { dsp: client } = await ensureConnected();
        const reply = await client.send(getLevelsFrame());
        const normalized = levelsFromReply(reply);
        const raw = Array.from({ length: 8 }, (_, i) => reply.data[2 + 3 * i] ?? 0);
        return {
          channels: CHANNEL_NAMES.map((channel, i) => ({
            index: i,
            channel,
            raw: raw[i] ?? 0,
            normalized: normalized ? roundTo(normalized[i] ?? 0, 3) : null,
          })),
          replyCodeHex: `0x${reply.code.toString(16).padStart(2, "0")}`,
          checksumOk: reply.checksumOk,
        };
      }

      case "list_presets": {
        const startSlot = rawArgs.startSlot === undefined ? 0 : assertIntRange(rawArgs.startSlot, "startSlot", 0, 29);
        const maxCount = 30 - startSlot;
        const count = rawArgs.count === undefined ? Math.min(7, maxCount) : assertIntRange(rawArgs.count, "count", 1, maxCount);
        const { dsp: client } = await ensureConnected();
        const presets: Array<{ slot: number; name: string }> = [];
        for (let slot = startSlot; slot < startSlot + count; slot++) {
          presets.push({ slot, name: await client.presetName(slot) });
        }
        return { presets };
      }

      case "set_gain": {
        const ch = parseChannel(rawArgs.channel);
        let rawVal: number;
        if (rawArgs.raw !== undefined) {
          rawVal = assertIntRange(rawArgs.raw, "raw", 0, 400);
        } else if (rawArgs.db !== undefined) {
          const db = assertFiniteRange(rawArgs.db, "db", -60, 12);
          rawVal = gainDbToRaw(db);
        } else {
          throw new Error("Provide either 'db' (-60..+12) or 'raw' (0..400).");
        }
        const { dsp: client } = await ensureConnected();
        const ack = await client.setLevelRaw(ch, rawVal);
        return {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          gainRaw: rawVal,
          gainDb: roundTo(gainRawToDb(rawVal), 1),
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
        };
      }

      case "set_mute": {
        const ch = parseChannel(rawArgs.channel);
        if (typeof rawArgs.muted !== "boolean") throw new Error("muted must be a boolean");
        const { dsp: client } = await ensureConnected();
        const ack = await client.mute(ch, rawArgs.muted);
        return {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          muted: rawArgs.muted,
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
          note: "Mute has no device readback.",
        };
      }

      case "set_polarity": {
        const ch = parseChannel(rawArgs.channel);
        if (typeof rawArgs.inverted !== "boolean") throw new Error("inverted must be a boolean");
        const { dsp: client } = await ensureConnected();
        const ack = await client.setPolarity(ch, rawArgs.inverted);
        return {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          inverted: rawArgs.inverted,
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
        };
      }

      case "set_delay": {
        const ch = parseChannel(rawArgs.channel, "output");
        let ms: number;
        let samples: number;
        if (rawArgs.samples !== undefined) {
          samples = assertIntRange(rawArgs.samples, "samples", 0, 32640);
          ms = samplesToMs(samples);
        } else if (rawArgs.ms !== undefined) {
          ms = assertFiniteRange(rawArgs.ms, "ms", 0, 680);
          samples = msToSamples(ms);
        } else {
          throw new Error("Provide either 'ms' (0..680) or 'samples' (0..32640).");
        }
        const { dsp: client } = await ensureConnected();
        const ack = await client.delayMs(ch, samplesToMs(samples));
        return {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          delaySamples: samples,
          delayMs: roundTo(samplesToMs(samples), 3),
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
        };
      }

      case "set_routing": {
        const ch = parseChannel(rawArgs.channel, "output");
        const mask = parseRoutingMask(rawArgs);
        const { dsp: client } = await ensureConnected();
        const ack = await client.routing(ch, mask);
        return {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          routingMask: mask,
          routedInputs: maskToInputs(mask),
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
        };
      }

      case "set_peq_band": {
        const ch = parseChannel(rawArgs.channel, "output");
        const band = assertIntRange(rawArgs.band, "band", 1, 7);
        const type = parsePeqType(rawArgs.type);
        const freqHz = assertFiniteRange(rawArgs.freqHz, "freqHz", 20, 20000);
        const gainDb = assertFiniteRange(rawArgs.gainDb, "gainDb", -12, 12);
        const bypass = rawArgs.bypass === true;

        let q: number;
        let bwOct: number;
        if (rawArgs.q !== undefined) {
          q = assertFiniteRange(rawArgs.q, "q", 0.01, 25.5);
          bwOct = defaultCalibration.qToBwOct(q, freqHz);
        } else if (rawArgs.bwOct !== undefined) {
          bwOct = assertFiniteRange(rawArgs.bwOct, "bwOct", 0.05, 4);
          q = defaultCalibration.bwOctToQ(bwOct, freqHz);
        } else {
          bwOct = 1;
          q = defaultCalibration.bwOctToQ(bwOct, freqHz);
        }

        const gainRaw = defaultCalibration.peqGainDbToRaw(gainDb, type);
        const freqIdx = hzToPeqIndex(freqHz);
        const snappedFreqHz = peqIndexToHz(freqIdx);
        const qRaw = qToRaw(q);

        const { dsp: client } = await ensureConnected();
        const ack = await client.peqBand(ch, band - 1, {
          freqHz,
          q,
          gainRaw,
          type,
          bypass,
        });
        return {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          band,
          type: PEQ_TYPE_LABELS[type],
          typeCode: type,
          requestedFreqHz: freqHz,
          snappedFreqHz: roundTo(snappedFreqHz, 1),
          freqIdx,
          gainDb: roundTo(defaultCalibration.peqGainRawToDb(gainRaw, type), 1),
          gainRaw,
          q: roundTo(rawToQ(qRaw), 2),
          qRaw,
          bwOct: roundTo(bwOct, 3),
          bypass,
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
          note: "q8 scaling (round(q * 10)) is provisional and not swept against the Windows editor.",
        };
      }

      case "set_crossover": {
        const ch = parseChannel(rawArgs.channel, "output");
        const kind = String(rawArgs.kind ?? "").toLowerCase();
        if (kind !== "hpf" && kind !== "lpf") throw new Error('kind must be "hpf" or "lpf"');
        const freqHz = assertFiniteRange(rawArgs.freqHz, "freqHz", 20, 20000);
        const slope = parseSlope(rawArgs.slope);
        const freqRaw = defaultCalibration.xoverHzToRaw(freqHz);
        const snappedFreqHz = defaultCalibration.xoverRawToHz(freqRaw);

        const { dsp: client } = await ensureConnected();
        const ack = kind === "hpf"
          ? await client.crossoverHpf(ch, freqRaw, slope)
          : await client.crossoverLpf(ch, freqRaw, slope);
        return {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          kind,
          requestedFreqHz: freqHz,
          snappedFreqHz: roundTo(snappedFreqHz, 1),
          freqRaw,
          slope: SLOPE_LABELS[slope],
          slopeCode: slope,
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
        };
      }

      case "copy_eq": {
        const from = parseChannel(rawArgs.from, "output");
        const to = parseChannel(rawArgs.to, "output");
        const { dsp: client } = await ensureConnected();
        const { decoded } = await readPresetImage(client);
        const src = decoded.outputs[from - 4]!;
        await client.crossoverHpf(to, src.hpfRaw, src.hpfSlope);
        await client.crossoverLpf(to, src.lpfRaw, src.lpfSlope);
        for (let b = 0; b < 7; b++) {
          const bd = src.bands[b]!;
          await client.peqBand(to, b, {
            freqHz: peqIndexToHz(bd.freqIdx),
            q: rawToQ(bd.qRaw),
            gainRaw: bd.gainRaw,
            type: bd.type,
            bypass: false,
          });
        }
        return { from: CHANNEL_NAMES[from], to: CHANNEL_NAMES[to], copiedBands: 7, copiedCrossover: true };
      }

      case "import_rew_filters": {
        const ch = parseChannel(rawArgs.channel, "output");
        let text: string;
        if (typeof rawArgs.text === "string") {
          text = rawArgs.text;
        } else if (typeof rawArgs.filePath === "string") {
          text = fs.readFileSync(rawArgs.filePath, "utf8");
        } else {
          throw new Error("Provide either 'text' or 'filePath'.");
        }
        const applyPreamp = rawArgs.applyPreamp === true;
        const dryRun = rawArgs.dryRun === true;
        const parsed = parseRewFilters(text);

        const summary = {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          dryRun,
          equaliser: parsed.equaliser,
          preampDb: parsed.preampDb,
          activeCount: parsed.activeCount,
          appliedCount: parsed.appliedCount,
          droppedCount: parsed.droppedCount,
          skippedOff: parsed.skippedOff,
          warnings: parsed.warnings,
          bands: parsed.bands.map((b, i) => {
            const p = parsed.parsed[i];
            return {
              band: i + 1,
              type: PEQ_TYPE_LABELS[b.type] ?? `unknown_${b.type}`,
              freqHz: roundTo(b.freqHz, 1),
              snappedFreqHz: roundTo(peqIndexToHz(hzToPeqIndex(b.freqHz)), 1),
              gainDb: b.gainDb,
              bwOct: roundTo(b.bwOct, 3),
              q: roundTo(p ? p.q : defaultCalibration.bwOctToQ(b.bwOct, b.freqHz), 2),
              bypass: b.bypass,
            };
          }),
        };

        if (dryRun) return summary;
        if (parsed.appliedCount === 0) {
          throw new Error("No supported active REW filters found to apply.");
        }

        const { dsp: client } = await ensureConnected();
        for (let b = 0; b < parsed.bands.length; b++) {
          const band = parsed.bands[b]!;
          await client.peqBand(ch, b, {
            freqHz: band.freqHz,
            q: defaultCalibration.bwOctToQ(band.bwOct, band.freqHz),
            gainRaw: defaultCalibration.peqGainDbToRaw(band.gainDb, band.type),
            type: band.type,
            bypass: band.bypass,
          });
        }

        let preampApplied: { previousDb: number; nextDb: number; gainRaw: number } | null = null;
        if (applyPreamp && parsed.preampDb !== null && parsed.preampDb !== 0) {
          const { decoded } = await readPresetImage(client);
          const curRaw = decoded.outputs[ch - 4]!.gainRaw;
          const prevDb = roundTo(gainRawToDb(curRaw), 1);
          const nextDb = Math.max(-60, Math.min(12, roundTo(prevDb + parsed.preampDb, 1)));
          const nextRaw = gainDbToRaw(nextDb);
          await client.setLevelRaw(ch, nextRaw);
          preampApplied = { previousDb: prevDb, nextDb, gainRaw: nextRaw };
        }

        return { ...summary, preampApplied };
      }

      case "set_compressor": {
        const ch = parseChannel(rawArgs.channel, "output");
        const { dsp: client } = await ensureConnected();
        const needsRead =
          rawArgs.thresholdDb === undefined ||
          (rawArgs.ratio === undefined && rawArgs.ratioIndex === undefined) ||
          rawArgs.kneeDb === undefined ||
          rawArgs.attackMs === undefined ||
          rawArgs.releaseMs === undefined;
        const existing = needsRead ? (await readPresetImage(client)).decoded.outputs[ch - 4]!.comp : null;

        const ratioIndex = rawArgs.ratioIndex !== undefined
          ? assertIntRange(rawArgs.ratioIndex, "ratioIndex", 0, 15)
          : rawArgs.ratio !== undefined
            ? parseRatioIndex(rawArgs.ratio)
            : existing!.ratioIndex;
        const kneeDb = rawArgs.kneeDb !== undefined ? assertIntRange(rawArgs.kneeDb, "kneeDb", 0, 12) : existing!.kneeRaw;
        const attackMs = rawArgs.attackMs !== undefined ? assertIntRange(rawArgs.attackMs, "attackMs", 0, 5000) : existing!.atkRaw;
        const releaseMs = rawArgs.releaseMs !== undefined ? assertIntRange(rawArgs.releaseMs, "releaseMs", 0, 5000) : existing!.relRaw;
        const thresholdDb = rawArgs.thresholdDb !== undefined
          ? assertFiniteRange(rawArgs.thresholdDb, "thresholdDb", -90, 30)
          : thresholdRawToDb(existing!.thrRaw);

        const ack = await client.compressor(ch, { ratioIndex, kneeDb, attackMs, releaseMs, thresholdDb });
        return {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          ratioIndex,
          ratio: Ratio[ratioIndex],
          kneeDb,
          attackMs,
          releaseMs,
          thresholdDb: roundTo(thresholdDb, 1),
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
        };
      }

      case "set_gate": {
        const ch = parseChannel(rawArgs.channel, "input");
        const { dsp: client } = await ensureConnected();
        const needsRead =
          rawArgs.thresholdDb === undefined ||
          rawArgs.attackMs === undefined ||
          rawArgs.holdMs === undefined ||
          rawArgs.releaseMs === undefined;
        const existing = needsRead ? (await readPresetImage(client)).decoded.inputs[ch]!.gate : null;

        const attackMs = rawArgs.attackMs !== undefined ? assertIntRange(rawArgs.attackMs, "attackMs", 0, 5000) : existing!.atkRaw;
        const holdMs = rawArgs.holdMs !== undefined ? assertIntRange(rawArgs.holdMs, "holdMs", 0, 5000) : existing!.holdRaw;
        const releaseMs = rawArgs.releaseMs !== undefined ? assertIntRange(rawArgs.releaseMs, "releaseMs", 0, 5000) : existing!.relRaw;
        const thresholdDb = rawArgs.thresholdDb !== undefined
          ? assertFiniteRange(rawArgs.thresholdDb, "thresholdDb", -90, 0)
          : thresholdRawToDb(existing!.thrRaw);

        const ack = await client.gate(ch, { attackMs, releaseMs, holdMs, thresholdDb });
        return {
          channel: CHANNEL_NAMES[ch],
          channelIndex: ch,
          thresholdDb: roundTo(thresholdDb, 1),
          attackMs,
          holdMs,
          releaseMs,
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
        };
      }

      case "recall_preset": {
        const slot = assertIntRange(rawArgs.slot, "slot", 0, 29);
        const { dsp: client, transport: t } = await ensureConnected();
        const ack = await sendOnce(t, recallPresetFrame(slot), 3000);
        const { decoded } = await readPresetImage(client);
        return {
          slot,
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
          state: formatDecodedState(decoded),
        };
      }

      case "store_preset": {
        const slot = assertIntRange(rawArgs.slot, "slot", 0, 29);
        if (rawArgs.confirm !== true) {
          throw new Error("Refusing to overwrite preset slot without confirm: true.");
        }
        const { transport: t } = await ensureConnected();
        const ack = await sendOnce(t, storePresetFrame(slot), 3000);
        return { stored: true, slot, ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}` };
      }

      case "set_test_tone": {
        const source = parseToneSource(rawArgs.source);
        let freqIndex = 0;
        if (rawArgs.freqIndex !== undefined) {
          freqIndex = assertIntRange(rawArgs.freqIndex, "freqIndex", 0, TONE_FREQS.length - 1);
        } else if (rawArgs.freqHz !== undefined) {
          const target = assertFiniteRange(rawArgs.freqHz, "freqHz", 20, 20000);
          let best = 0;
          let bestErr = Infinity;
          for (let i = 0; i < TONE_FREQS.length; i++) {
            const err = Math.abs(Math.log2(TONE_FREQS[i]! / target));
            if (err < bestErr) {
              bestErr = err;
              best = i;
            }
          }
          freqIndex = best;
        }
        const { dsp: client } = await ensureConnected();
        const ack = await client.testTone(source, freqIndex);
        return {
          source: (["off", "pink", "white", "sine"] as const)[source],
          sourceCode: source,
          freqIndex,
          freqHz: TONE_FREQS[freqIndex],
          ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}`,
        };
      }

      case "set_lock_password": {
        if (rawArgs.confirm !== true) {
          throw new Error("Refusing to change lock password without confirm: true.");
        }
        if (typeof rawArgs.password !== "string" || !/^[\x20-\x7e]{4}$/.test(rawArgs.password)) {
          throw new Error("password must be exactly 4 printable ASCII characters.");
        }
        const { dsp: client } = await ensureConnected();
        const ack = await client.setPassword(rawArgs.password);
        return { updated: true, ackCodeHex: `0x${ack.code.toString(16).padStart(2, "0")}` };
      }

      case "save_snapshot": {
        const { dsp: client } = await ensureConnected();
        const { image, decoded } = await readPresetImage(client);
        const snap: SnapshotFile = {
          format: "opendsp-4x4-snapshot-v1",
          capturedAt: new Date().toISOString(),
          presetImageHex: toHex(image),
          state: formatDecodedState(decoded),
        };
        if (typeof rawArgs.filePath === "string") {
          fs.writeFileSync(rawArgs.filePath, JSON.stringify(snap, null, 2) + "\n", "utf8");
          return { savedTo: rawArgs.filePath, presetName: snap.state.presetName, bytes: image.length };
        }
        return snap;
      }

      case "restore_snapshot": {
        let snap: SnapshotFile;
        if (typeof rawArgs.filePath === "string") {
          snap = JSON.parse(fs.readFileSync(rawArgs.filePath, "utf8")) as SnapshotFile;
        } else if (rawArgs.snapshot && typeof rawArgs.snapshot === "object") {
          snap = rawArgs.snapshot as SnapshotFile;
        } else {
          throw new Error("Provide either 'filePath' or 'snapshot'.");
        }
        if (!snap?.state?.inputs || !snap?.state?.outputs || snap.state.inputs.length !== 4 || snap.state.outputs.length !== 4) {
          throw new Error("Invalid snapshot: expected state.inputs[4] and state.outputs[4].");
        }

        const { dsp: client } = await ensureConnected();
        for (const inp of snap.state.inputs) {
          await client.setLevelRaw(inp.index, inp.gainRaw);
          await client.setPolarity(inp.index, inp.polarityInverted);
          await client.gate(inp.index, inp.gate);
        }
        for (const out of snap.state.outputs) {
          await client.setLevelRaw(out.index, out.gainRaw);
          await client.setPolarity(out.index, out.polarityInverted);
          await client.routing(out.index, out.routingMask);
          await client.delayMs(out.index, samplesToMs(out.delaySamples));
          await client.crossoverHpf(out.index, out.hpf.freqRaw, out.hpf.slopeCode);
          await client.crossoverLpf(out.index, out.lpf.freqRaw, out.lpf.slopeCode);
          for (const bd of out.peqBands) {
            await client.peqBand(out.index, bd.band - 1, {
              freqHz: peqIndexToHz(bd.freqIdx),
              q: rawToQ(bd.qRaw),
              gainRaw: bd.gainRaw,
              type: bd.typeCode,
              bypass: false,
            });
          }
          await client.compressor(out.index, {
            ratioIndex: out.compressor.ratioIndex,
            kneeDb: out.compressor.kneeDb,
            attackMs: out.compressor.attackMs,
            releaseMs: out.compressor.releaseMs,
            thresholdDb: out.compressor.thresholdDb,
          });
        }

        const { image: afterImg } = await readPresetImage(client);
        const exactMatch = snap.presetImageHex ? toHex(afterImg) === snap.presetImageHex : null;
        return {
          restored: true,
          presetName: snap.state.presetName,
          exactImageMatch: exactMatch,
          note: "Mute and per-band bypass are not part of preset image readback.",
        };
      }

      case "raw_command": {
        const code = parseOpcode(rawArgs.code);
        const data = parseByteArray(rawArgs.data);
        const timeoutMs = rawArgs.timeoutMs === undefined ? 1200 : assertIntRange(rawArgs.timeoutMs, "timeoutMs", 100, 10000);
        const singleSend = rawArgs.singleSend === true;
        const { transport: t } = await ensureConnected();
        const frame = buildRequest(code, data);
        const reply = parseReply(await t.request(frame, timeoutMs, { singleSend }));
        return {
          sentCodeHex: `0x${code.toString(16).padStart(2, "0")}`,
          sentDataHex: toHex(data),
          replyCode: reply.code,
          replyCodeHex: `0x${reply.code.toString(16).padStart(2, "0")}`,
          checksumOk: reply.checksumOk,
          dataHex: toHex(reply.data),
          dataAscii: toAscii(reply.data),
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  return { runTool, close };
}
