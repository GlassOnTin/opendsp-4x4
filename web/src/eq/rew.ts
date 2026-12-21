// Parser for REW "Export filter settings as text" files. Pure and DOM-free so
// it can be unit-tested under node --test and reused across desktop and Android.
import { PeqType } from "../protocol/commands.ts";
import { defaultCalibration, type Calibration } from "./calibration.ts";
import type { PeqBand } from "./types.ts";

export const MAX_PEQ_BANDS = 7;
export const PEQ_GAIN_MIN_DB = -12;
export const PEQ_GAIN_MAX_DB = 12;
export const PEQ_FREQ_MIN_HZ = 20;
export const PEQ_FREQ_MAX_HZ = 20000;
export const PEQ_BW_MIN_OCT = 0.05;
export const PEQ_BW_MAX_OCT = 4;
const Q_RAW_MAX = 25.5; // q8 single byte at 0.1/step (provisional scaling)
const DEFAULT_BAND_FREQS = [60, 150, 400, 1000, 2500, 6000, 12000];

export interface ParsedRewFilter {
  line: number;
  index: number | null;
  typeToken: string;
  band: PeqBand;
  q: number;
  rawFreqHz: number;
  snappedFreqHz: number;
  rawGainDb: number;
  gainClamped: boolean;
  freqClamped: boolean;
  qClamped: boolean;
  warnings: string[];
}

export interface RewImportResult {
  equaliser: string | null;
  preampDb: number | null;
  /** Length 7: first min(activeCount, 7) active filters, padded with flat bypassed bands. */
  bands: PeqBand[];
  activeCount: number;
  appliedCount: number;
  droppedCount: number;
  skippedOff: number;
  parsed: ParsedRewFilter[];
  warnings: string[];
}

/** Parse dot- or comma-decimal numbers (REW uses ',' under European locales). */
function parseLocaleNumber(raw: string): number {
  const s = raw.trim();
  const hasComma = s.includes(",");
  const hasDot = s.includes(".");
  if (hasComma && hasDot) {
    const decimalSep = s.lastIndexOf(",") > s.lastIndexOf(".") ? "," : ".";
    const thousandsSep = decimalSep === "," ? "." : ",";
    return Number(s.split(thousandsSep).join("").replace(decimalSep, "."));
  }
  return Number(hasComma ? s.replace(",", ".") : s);
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const roundTo = (v: number, decimals: number) => {
  const m = Math.pow(10, decimals);
  return Math.round(v * m) / m;
};

interface MappedType {
  type: number;
  needsGain: boolean;
  note?: string;
}

function mapFilterType(token: string): MappedType | null {
  const norm = token.toUpperCase().replace(/\s+/g, " ").trim();
  if (norm === "PK" || norm === "PEQ") {
    return { type: PeqType.PEAK, needsGain: true };
  }
  if (norm === "LS" || norm === "LSQ") {
    return { type: PeqType.LOW_SHELF, needsGain: true };
  }
  if (/^LS\s*\d+\s*DB$/.test(norm) || norm === "LSC" || norm === "LS6" || norm === "LS12") {
    return {
      type: PeqType.LOW_SHELF,
      needsGain: true,
      note: `${token} mapped to Low Shelf (slope shape uses 4x4 built-in shelf)`,
    };
  }
  if (norm === "HS" || norm === "HSQ") {
    return { type: PeqType.HIGH_SHELF, needsGain: true };
  }
  if (/^HS\s*\d+\s*DB$/.test(norm) || norm === "HSC" || norm === "HS6" || norm === "HS12") {
    return {
      type: PeqType.HIGH_SHELF,
      needsGain: true,
      note: `${token} mapped to High Shelf (slope shape uses 4x4 built-in shelf)`,
    };
  }
  if (norm === "LP" || norm === "LPQ") {
    return { type: PeqType.LOW_PASS, needsGain: false };
  }
  if (/^LP\s*\d+(\s*DB)?$/.test(norm)) {
    return {
      type: PeqType.LOW_PASS,
      needsGain: false,
      note: `${token} mapped to Low Pass (slope uses 4x4 PEQ Low Pass)`,
    };
  }
  if (norm === "HP" || norm === "HPQ") {
    return { type: PeqType.HIGH_PASS, needsGain: false };
  }
  if (/^HP\s*\d+(\s*DB)?$/.test(norm)) {
    return {
      type: PeqType.HIGH_PASS,
      needsGain: false,
      note: `${token} mapped to High Pass (slope uses 4x4 PEQ High Pass)`,
    };
  }
  if (norm === "AP" || norm === "AP1") {
    return { type: PeqType.ALLPASS1, needsGain: false };
  }
  if (norm === "AP2") {
    return { type: PeqType.ALLPASS2, needsGain: false };
  }
  return null;
}

const FILTER_LINE_RE = /^Filter(?:\s+(\d+))?\s*:\s*(ON|OFF)\s+(.*)$/i;
const FC_RE = /\bFc\s+([+-]?\d+(?:[.,]\d+)?)\s*(k?Hz)\b/i;
const GAIN_RE = /\bGain\s+([+-]?\d+(?:[.,]\d+)?)\s*dB\b/i;
const Q_RE = /\bQ\s+([+-]?\d+(?:[.,]\d+)?)\b/i;
const BW_RE = /\bBW(?:\s+Oct)?\s+([+-]?\d+(?:[.,]\d+)?)(?:\s*oct)?\b/i;
const PREAMP_RE = /^Preamp\s*:\s*([+-]?\d+(?:[.,]\d+)?)\s*dB\b/i;
const EQUALISER_RE = /^Equali[sz]er\s*:\s*(.+)$/i;

/**
 * Extract the filter type token at the start of the post-ON/OFF segment,
 * handling multi-word REW tokens like "LS 12dB", "HS 6 dB", "LP 12dB".
 */
function extractTypeToken(rest: string): string {
  const beforeParam = rest.split(/\b(?:Fc|Gain|Q|BW)\b/i)[0] ?? "";
  return beforeParam.trim();
}

export function parseRewFilters(text: string, cal: Calibration = defaultCalibration): RewImportResult {
  const lines = text.split(/\r?\n/);
  let equaliser: string | null = null;
  let preampDb: number | null = null;
  let skippedOff = 0;
  const parsed: ParsedRewFilter[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;

    const preampMatch = PREAMP_RE.exec(trimmed);
    if (preampMatch) {
      const val = parseLocaleNumber(preampMatch[1] ?? "");
      if (Number.isFinite(val)) preampDb = roundTo(val, 1);
      continue;
    }

    const eqMatch = EQUALISER_RE.exec(trimmed);
    if (eqMatch) {
      equaliser = (eqMatch[1] ?? "").trim() || null;
      continue;
    }

    const match = FILTER_LINE_RE.exec(trimmed);
    if (!match) {
      if (/^Filter\b/i.test(trimmed) && !/^Filter\s+Settings\b/i.test(trimmed)) {
        warnings.push(`Line ${lineNo}: could not parse "${trimmed}"`);
      }
      continue;
    }

    const index = match[1] ? Number(match[1]) : null;
    const state = (match[2] ?? "").toUpperCase();
    const rest = (match[3] ?? "").trim();
    const typeToken = extractTypeToken(rest);
    const label = index != null ? `Filter ${index}` : `Line ${lineNo}`;

    if (state === "OFF" || /^NONE$/i.test(typeToken)) {
      skippedOff++;
      continue;
    }

    if (/^NO$/i.test(typeToken) || /^NOTCH$/i.test(typeToken)) {
      warnings.push(`${label}: Notch (${typeToken}) is not supported by the 4x4 DSP and was skipped (use a narrow negative Peak instead)`);
      continue;
    }

    const mapped = mapFilterType(typeToken);
    if (!mapped) {
      warnings.push(`${label}: unsupported filter type "${typeToken || "(missing)"}" — skipped`);
      continue;
    }

    const fcMatch = FC_RE.exec(rest);
    if (!fcMatch) {
      warnings.push(`${label}: missing frequency (Fc) — skipped`);
      continue;
    }
    const rawFcVal = parseLocaleNumber(fcMatch[1] ?? "");
    const fcUnit = (fcMatch[2] ?? "Hz").toLowerCase();
    const rawFreqHz = fcUnit === "khz" ? rawFcVal * 1000 : rawFcVal;
    if (!Number.isFinite(rawFreqHz) || rawFreqHz <= 0) {
      warnings.push(`${label}: invalid frequency "${fcMatch[1]} ${fcMatch[2]}" — skipped`);
      continue;
    }

    const gainMatch = GAIN_RE.exec(rest);
    let rawGainDb = 0;
    if (gainMatch) {
      rawGainDb = parseLocaleNumber(gainMatch[1] ?? "");
      if (!Number.isFinite(rawGainDb)) {
        warnings.push(`${label}: invalid gain "${gainMatch[1]} dB" — skipped`);
        continue;
      }
    } else if (mapped.needsGain) {
      warnings.push(`${label}: missing Gain for ${typeToken} — skipped`);
      continue;
    }

    const lineWarnings: string[] = [];
    if (mapped.note) lineWarnings.push(`${label}: ${mapped.note}`);

    const freqHz = clamp(rawFreqHz, PEQ_FREQ_MIN_HZ, PEQ_FREQ_MAX_HZ);
    const freqClamped = freqHz !== rawFreqHz;
    if (freqClamped) {
      lineWarnings.push(`${label}: Fc ${rawFreqHz} Hz clamped to ${freqHz} Hz`);
    }

    const gainClamped = mapped.needsGain && (rawGainDb < PEQ_GAIN_MIN_DB || rawGainDb > PEQ_GAIN_MAX_DB);
    const gainDb = mapped.needsGain
      ? roundTo(clamp(rawGainDb, PEQ_GAIN_MIN_DB, PEQ_GAIN_MAX_DB), 1)
      : 0;
    if (gainClamped) {
      lineWarnings.push(`${label}: Gain ${rawGainDb} dB clamped to ${gainDb} dB (4x4 PEQ range is ±12 dB)`);
    }

    const qMatch = Q_RE.exec(rest);
    const bwMatch = BW_RE.exec(rest);
    let q: number;
    let rawBwOct: number;
    if (qMatch) {
      const qVal = parseLocaleNumber(qMatch[1] ?? "");
      if (!Number.isFinite(qVal) || qVal <= 0) {
        warnings.push(`${label}: invalid Q "${qMatch[1]}" — skipped`);
        continue;
      }
      q = qVal;
      rawBwOct = cal.qToBwOct(q, freqHz);
    } else if (bwMatch) {
      const bwVal = parseLocaleNumber(bwMatch[1] ?? "");
      if (!Number.isFinite(bwVal) || bwVal <= 0) {
        warnings.push(`${label}: invalid BW "${bwMatch[1]}" — skipped`);
        continue;
      }
      rawBwOct = bwVal;
      q = cal.bwOctToQ(bwVal, freqHz);
    } else if (mapped.type === PeqType.PEAK) {
      q = cal.bwOctToQ(1, freqHz);
      rawBwOct = 1;
      lineWarnings.push(`${label}: missing Q/BW — defaulted to 1.00 oct`);
    } else {
      q = Math.SQRT1_2; // 0.707 Butterworth default when REW omits Q on LP/HP/LS/HS
      rawBwOct = cal.qToBwOct(q, freqHz);
    }

    const bwOct = clamp(rawBwOct, PEQ_BW_MIN_OCT, PEQ_BW_MAX_OCT);
    const qClamped = q > Q_RAW_MAX || Math.abs(bwOct - rawBwOct) > 1e-6;
    if (q > Q_RAW_MAX) {
      lineWarnings.push(`${label}: Q ${roundTo(q, 2)} exceeds q8 max ${Q_RAW_MAX} (provisional wire encoding)`);
    } else if (Math.abs(bwOct - rawBwOct) > 1e-6) {
      lineWarnings.push(`${label}: BW ${roundTo(rawBwOct, 2)} oct clamped to ${roundTo(bwOct, 2)} oct`);
    }

    const snappedFreqHz = cal.peqIndexToHz(cal.peqHzToIndex(freqHz));
    const band: PeqBand = {
      freqHz,
      gainDb,
      bwOct,
      type: mapped.type,
      bypass: false,
    };

    parsed.push({
      line: lineNo,
      index,
      typeToken,
      band,
      q,
      rawFreqHz,
      snappedFreqHz,
      rawGainDb,
      gainClamped,
      freqClamped,
      qClamped,
      warnings: lineWarnings,
    });
    warnings.push(...lineWarnings);
  }

  const activeCount = parsed.length;
  const appliedCount = Math.min(activeCount, MAX_PEQ_BANDS);
  const droppedCount = Math.max(0, activeCount - MAX_PEQ_BANDS);

  if (droppedCount > 0) {
    warnings.push(
      `Only the first ${MAX_PEQ_BANDS} active filters fit on the 4x4 (${droppedCount} extra filter${droppedCount === 1 ? "" : "s"} skipped)`,
    );
  }

  const bands: PeqBand[] = Array.from({ length: MAX_PEQ_BANDS }, (_, idx) => {
    const item = parsed[idx];
    if (item) return { ...item.band };
    return {
      freqHz: DEFAULT_BAND_FREQS[idx] ?? 1000,
      gainDb: 0,
      bwOct: 1,
      type: PeqType.PEAK,
      bypass: true,
    };
  });

  return {
    equaliser,
    preampDb,
    bands,
    activeCount,
    appliedCount,
    droppedCount,
    skippedOff,
    parsed,
    warnings,
  };
}
