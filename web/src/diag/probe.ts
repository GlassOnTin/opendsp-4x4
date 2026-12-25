// Hardware probes for adding/validating device profiles without the Windows
// editor: the same clean-room method as PROTOCOL.md (write a known value, read
// it back, match the bytes), packaged so a user can run it from the app and
// paste the JSON into a GitHub issue.
import { buildRequest, type Reply } from "../protocol/frame.ts";
import { Command, commandName } from "../protocol/commands.ts";
import { levelRawFrame, readChannelFrame, readPresetNameFrame, recallPresetFrame } from "../protocol/control.ts";
import { parsePresetImage, reconstructPresetImage, type PresetReadback } from "../protocol/readback.ts";
import { storeSequence } from "../device/store.ts";
import type { StoreVariant } from "../device/profiles.ts";

export interface ProbeStep {
  request: string;      // request frame hex (up to the checksum)
  command: string;
  ok: boolean;
  replyCode?: string;
  data?: string;        // reply data hex
  ascii?: string;       // printable view of the data
  checksumOk?: boolean;
  error?: string;
}

const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");
const printable = (b: Uint8Array) => Array.from(b, (x) => (x >= 0x20 && x < 0x7f ? String.fromCharCode(x) : ".")).join("");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const OUT1 = 0x04;

/** Anything that can send a request frame and return the parsed reply (Dsp satisfies this). */
export interface Sender { send(frame: Uint8Array, timeoutMs?: number, attemptMs?: number): Promise<Reply>; }

/** Trim a 64-byte request report to the meaningful frame (through the checksum). */
function frameHex(f: Uint8Array): string {
  const n = (f[4] ?? 0) + 3; // payload length = N + 3
  return hex(f.slice(0, 2 + n + 3));
}

/** Send one frame and record the reply. With `expect`, a reply carrying another
 *  code (a late reply to an earlier request) is discarded and the frame re-sent once. */
export async function probeStep(dsp: Sender, frame: Uint8Array, timeoutMs = 800, expect?: number, attemptMs?: number): Promise<ProbeStep> {
  const base = { request: frameHex(frame), command: commandName(frame[5] ?? 0) };
  try {
    let r = await dsp.send(frame, timeoutMs, attemptMs);
    if (expect !== undefined && r.code !== expect) r = await dsp.send(frame, timeoutMs, attemptMs);
    return { ...base, ok: true, replyCode: `0x${r.code.toString(16).padStart(2, "0")}`, data: hex(r.data), ascii: printable(r.data), checksumOk: r.checksumOk };
  } catch (e) {
    return { ...base, ok: false, error: (e as Error).message };
  }
}

export async function readImage(dsp: Sender): Promise<PresetReadback> {
  const pages: Uint8Array[] = [];
  for (let i = 0; i < 9; i++) {
    const d = (await dsp.send(readChannelFrame(i))).data;
    pages[d[0] ?? i] = d.slice(1, 51);
  }
  return parsePresetImage(reconstructPresetImage(pages));
}

/** Read-only report: startup queries in the editor's order, all preset names,
 *  the nine raw state pages and one meter reply. Changes nothing on the unit. */
export async function collectReport(dsp: Sender, meta: Record<string, unknown>): Promise<Record<string, unknown>> {
  const handshake: ProbeStep[] = [];
  for (const code of [Command.GET_STATUS, Command.GET_VERSION, Command.GET_VERSION_FW, Command.GET_CONFIG, Command.GET_FLAGS_BLOCK, Command.GET_FLAG])
    handshake.push(await probeStep(dsp, buildRequest(code)));

  const presetNames: Record<number, string | null> = {};
  for (let i = 0; i < 30; i++) {
    const s = await probeStep(dsp, readPresetNameFrame(i), 600, Command.READ_PRESET_NAME);
    presetNames[i] = s.ok ? (s.ascii ?? "").slice(1).trimEnd() : null; // data = [slot, name…]
  }

  const pages: ProbeStep[] = [];
  for (let i = 0; i < 9; i++) pages.push(await probeStep(dsp, readChannelFrame(i), 800, Command.REPLY_CHANNEL));
  const levels = await probeStep(dsp, buildRequest(Command.READBACK_LEVELS));

  let parsed: unknown = null;
  try { parsed = await readImage(dsp); } catch (e) { parsed = { error: (e as Error).message }; }

  return { kind: "opendsp-report", at: new Date().toISOString(), ...meta, handshake, presetNames, pages, levels, parsed };
}

export interface RoundTripResult {
  kind: "opendsp-store-roundtrip";
  slot: number;
  variant: StoreVariant;
  verdict: "stored" | "not-stored" | "inconclusive";
  notes: string[];
  gains: { original: number; marker: number; liveReadback: number; afterRecall: number };
  steps: ProbeStep[];
}

/**
 * Does a store stick? Set Out 1 gain to a marker, store (variant), put the gain
 * back, recall the slot, read back: marker present ⇒ the store worked.
 * Overwrites `slot` with the current live settings; when the store works it is
 * stored a second time without the marker so the slot ends up clean.
 */
export async function storeRoundTrip(dsp: Sender, slot: number, variant: StoreVariant, name: string): Promise<RoundTripResult> {
  const steps: ProbeStep[] = [];
  const notes: string[] = [];
  const out1 = async () => (await readImage(dsp)).outputs[0]!.gainRaw;

  const original = await out1();
  const marker = original >= 200 ? original - 37 : original + 37; // ≈3.7 dB away, distinctive
  steps.push(await probeStep(dsp, levelRawFrame(OUT1, marker)));
  await sleep(150);
  const liveReadback = await out1();
  if (liveReadback !== marker) notes.push(`live readback of Out 1 gain didn't follow the write (${liveReadback} ≠ ${marker}); result can't be trusted`);

  for (const f of storeSequence(variant, slot, name)) steps.push(await probeStep(dsp, f, 3000, undefined, 3000));
  await sleep(400);

  steps.push(await probeStep(dsp, levelRawFrame(OUT1, original)));
  await sleep(150);
  steps.push(await probeStep(dsp, recallPresetFrame(slot), 3000, undefined, 3000));
  await sleep(600);
  const afterRecall = await out1();

  let verdict: RoundTripResult["verdict"];
  if (liveReadback !== marker) verdict = "inconclusive";
  else if (afterRecall === marker) verdict = "stored";
  else if (afterRecall === original) { verdict = "not-stored"; notes.push("recall brought back the old value: the store didn't stick, or recall didn't load the slot"); }
  else { verdict = "not-stored"; notes.push(`recall loaded other settings (Out 1 gain ${afterRecall}): recall works, but the slot still holds its old contents`); }

  // Tidy up: original gain live; if storing works, re-store so the slot has no marker.
  steps.push(await probeStep(dsp, levelRawFrame(OUT1, original)));
  if (verdict === "stored") for (const f of storeSequence(variant, slot, name)) steps.push(await probeStep(dsp, f, 3000, undefined, 3000));

  return { kind: "opendsp-store-roundtrip", slot, variant, verdict, notes, gains: { original, marker, liveReadback, afterRecall }, steps };
}
