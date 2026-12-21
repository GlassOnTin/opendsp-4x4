// Per-profile reset defaults. A profile can carry the unit's factory values in raw
// device units (as read back from its untouched factory preset); they're converted
// with the same calibration as any readback, so a reset writes back exactly those
// raw values. Fields a profile doesn't know fall back to the app's defaults.
import { APP_DEFAULTS, type ChannelDefaults } from "../state/model.ts";
import { peqIndexToHz, thresholdRawToDb } from "../protocol/blocks.ts";
import type { Calibration } from "../eq/calibration.ts";
import type { DeviceProfile } from "./profiles.ts";

/** Factory values in raw device units (field meanings as in readback.ts). */
export interface FactoryRaw {
  bands?: { freqIdx: readonly number[]; gainRaw: number; qRaw: number; type: number };
  lpf?: { raw: number; slope: number };
  hpf?: { raw: number; slope: number };
  gate?: { atkRaw: number; relRaw: number; holdRaw: number; thrRaw: number };
  comp?: { kneeRaw: number; atkRaw: number; relRaw: number; ratioIndex?: number; thrRaw?: number };
}

export function defaultsFor(profile: DeviceProfile, cal: Calibration): ChannelDefaults {
  const f = profile.factory;
  if (!f) return APP_DEFAULTS;
  const d = APP_DEFAULTS;
  return {
    gainDb: d.gainDb,
    delayMs: d.delayMs,
    bands: f.bands
      ? f.bands.freqIdx.map((idx) => {
          const freqHz = peqIndexToHz(idx);
          return {
            freqHz, type: f.bands!.type,
            gainDb: cal.peqGainRawToDb(f.bands!.gainRaw, f.bands!.type),
            bwOct: cal.qToBwOct(cal.rawToQ(f.bands!.qRaw), freqHz),
          };
        })
      : d.bands,
    hpf: f.hpf ? { freqHz: cal.xoverRawToHz(f.hpf.raw), slope: f.hpf.slope } : d.hpf,
    lpf: f.lpf ? { freqHz: cal.xoverRawToHz(f.lpf.raw), slope: f.lpf.slope } : d.lpf,
    comp: f.comp
      ? {
          kneeDb: f.comp.kneeRaw, attackMs: f.comp.atkRaw, releaseMs: f.comp.relRaw,
          ratioIndex: f.comp.ratioIndex ?? d.comp.ratioIndex,
          thresholdDb: f.comp.thrRaw !== undefined ? thresholdRawToDb(f.comp.thrRaw) : d.comp.thresholdDb,
        }
      : d.comp,
    gate: f.gate
      ? { attackMs: f.gate.atkRaw, releaseMs: f.gate.relRaw, holdMs: f.gate.holdRaw, thresholdDb: thresholdRawToDb(f.gate.thrRaw) }
      : d.gate,
  };
}
