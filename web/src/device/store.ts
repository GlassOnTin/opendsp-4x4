// Store-preset frame sequences per StoreVariant (pure; see profiles.ts).
import { finalizeFrame, setNameFrame, storePresetFrame } from "../protocol/control.ts";
import type { StoreVariant } from "./profiles.ts";

export function storeSequence(variant: StoreVariant, slot: number, name: string): Uint8Array[] {
  const named = variant === "named" || variant === "named+finalized";
  const finalized = variant === "finalized" || variant === "named+finalized";
  return [
    ...(finalized ? [finalizeFrame()] : []),
    ...(named ? [setNameFrame(name)] : []),
    storePresetFrame(slot),
  ];
}
