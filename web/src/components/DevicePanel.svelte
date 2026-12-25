<script lang="ts">
  // Device profile picker + diagnostics. Diagnostics exist so support for a new
  // unit can be worked out on any OS (no Windows editor/USB capture needed):
  // the report is read-only; the store test writes a marker and checks it stuck.
  import { device } from "../state/device.svelte.ts";
  import { PROFILES, STORE_VARIANTS, type StoreVariant } from "../device/profiles.ts";
  import { collectReport, storeRoundTrip, type RoundTripResult } from "../diag/probe.ts";

  let busy = $state(false);
  let output = $state("");
  let slot = $state(1);
  let variant = $state<StoreVariant | "all">("all");
  let copied = $state(false);

  const meta = () => ({
    app: "openDSP-4x4", profile: device.profile.id, detectedProfile: device.detectedProfile.id,
    version: device.version, productName: device.productName, userAgent: navigator.userAgent,
  });

  async function run(label: string, fn: () => Promise<unknown>): Promise<void> {
    busy = true; output = `${label}…`;
    try { output = JSON.stringify(await fn(), null, 2); }
    catch (e) { output = `${label} failed: ${(e as Error).message}`; }
    finally { busy = false; await device.refresh(); }
  }

  const report = () => run("Collecting report", () => device.exclusive((dsp) => collectReport(dsp, meta())));

  function storeTest(): void {
    const label = device.profile.presets.find((p) => p.slot === slot)?.label ?? slot;
    if (!confirm(`Store test on preset ${label}: this overwrites preset ${label} with the settings that are live now. Continue?`)) return;
    void runStoreTest();
  }
  const runStoreTest = () => run("Running store test (about 10 s per variant)", () => device.exclusive(async (dsp) => {
    const variants = variant === "all" ? STORE_VARIANTS : [variant];
    const results: RoundTripResult[] = [];
    for (const v of variants) {
      const r = await storeRoundTrip(dsp, slot, v, device.presetName || `Preset ${slot}`);
      results.push(r);
      if (r.verdict === "stored") break; // first working variant wins
    }
    const winner = results.find((r) => r.verdict === "stored")?.variant ?? null;
    return { ...meta(), slot, winner, results };
  }));

  async function copy(): Promise<void> {
    try { await navigator.clipboard.writeText(output); copied = true; setTimeout(() => (copied = false), 1500); } catch { /* ignore */ }
  }
  function download(): void {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([output], { type: "application/json" }));
    a.download = `opendsp-${device.profile.id}-${Date.now()}.json`;
    a.click(); URL.revokeObjectURL(a.href);
  }
</script>

<div class="dev">
  <strong class="hd">Device</strong>
  <label class="row">
    <select value={device.profileOverride ?? ""} onchange={(e) => device.setProfileOverride((e.currentTarget as HTMLSelectElement).value || null)}>
      <option value="">Auto-detect ({device.detectedProfile.name})</option>
      {#each PROFILES as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
    </select>
  </label>
  {#if !device.profileOverride}
    <span class="muted hint">Some units (e.g. the t.amp 4.250) identify exactly like the Mini Pro — pick yours here.</span>
  {/if}

  <strong class="hd">Diagnostics</strong>
  <div class="row">
    <button disabled={!device.connected || busy} onclick={report}>Collect report</button>
    <span class="muted">read-only</span>
  </div>
  <div class="row">
    <span class="muted">Store test, slot</span>
    <select bind:value={slot}>
      {#each device.profile.presets as p (p.slot)}<option value={p.slot}>{p.label} (slot {p.slot})</option>{/each}
    </select>
    <select bind:value={variant}>
      <option value="all">try each variant</option>
      {#each STORE_VARIANTS as v (v)}<option value={v}>{v}</option>{/each}
    </select>
  </div>
  <button disabled={!device.connected || busy} onclick={storeTest}>Run store test…</button>
  <span class="muted hint">Overwrites the chosen preset with the live settings — asks first.</span>

  {#if output}
    <textarea class="mono" readonly rows="8">{output}</textarea>
    <div class="row">
      <button onclick={copy} disabled={busy}>{copied ? "✓ copied" : "Copy"}</button>
      <button onclick={download} disabled={busy}>Download .json</button>
    </div>
  {/if}
</div>

<style>
  .dev { display: flex; flex-direction: column; gap: .4rem; font-size: .85rem; min-width: 18rem; }
  .hint { font-size: .75rem; max-width: 22rem; }
  .hd { font-size: .82rem; color: var(--text-dim); }
  .row { display: flex; align-items: center; gap: .4rem; flex-wrap: wrap; }
  select, textarea { background: var(--bg-elev); color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: .25rem; font: inherit; }
  textarea { width: 100%; font-size: .72rem; resize: vertical; }
</style>
