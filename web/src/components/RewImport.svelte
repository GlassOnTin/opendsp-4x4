<script lang="ts">
  // Import REW "Export filter settings as text" into this output's 7 PEQ bands.
  // Supports both file selection (desktop) and pasting text (works on Android WebView too).
  import { device } from "../state/device.svelte.ts";
  import { MAX_PEQ_BANDS, parseRewFilters } from "../eq/rew.ts";

  let { index }: { index: number } = $props();
  const ch = $derived(device.ch(index));
  const linkedTo = $derived(device.eqLink[index]);

  const TYPE_LABEL = ["Peak", "Lo Shelf", "Hi Shelf", "Lo Pass", "Hi Pass", "AllP 1", "AllP 2"];
  const fmtHz = (hz: number) => (hz < 1000 ? `${hz.toFixed(hz < 100 ? 1 : 0)} Hz` : `${(hz / 1000).toFixed(2)} kHz`);
  const fmtDb = (db: number) => `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;

  let rawText = $state("");
  let fileInput: HTMLInputElement;
  let applyPreamp = $state(false);
  let status = $state("");

  const result = $derived(rawText.trim() ? parseRewFilters(rawText) : null);
  const resetCount = $derived(result ? Math.max(0, MAX_PEQ_BANDS - result.appliedCount) : 0);
  const nextGainDb = $derived(
    result?.preampDb != null
      ? Math.max(-60, Math.min(12, Math.round((ch.gainDb + result.preampDb) * 10) / 10))
      : ch.gainDb,
  );

  $effect(() => {
    if (!result || result.preampDb == null || result.preampDb === 0) applyPreamp = false;
  });

  async function onFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    rawText = await file.text();
    status = `Loaded ${file.name}`;
    input.value = "";
  }

  function apply() {
    if (!result || result.appliedCount === 0) return;
    device.applyEqBands(index, result.bands);
    if (applyPreamp && result.preampDb != null && result.preampDb !== 0) {
      device.setGainDb(index, nextGainDb);
      applyPreamp = false;
    }
    const target = linkedTo !== undefined ? `${ch.name} + ${device.ch(linkedTo).name}` : ch.name;
    status = device.connected
      ? `Applied ${result.appliedCount} filter(s) to ${target}`
      : `Previewed ${result.appliedCount} filter(s) on ${ch.name} (not connected)`;
  }

  function clear() {
    rawText = "";
    applyPreamp = false;
    status = "";
  }
</script>

<div class="rew">
  <div class="bar">
    <input bind:this={fileInput} type="file" accept=".txt,text/plain" class="hidden" onchange={onFile} />
    <button onclick={() => fileInput.click()}>Load .txt…</button>
    <span class="hint muted">REW → EQ → Export filter settings as text (paste below on Android)</span>
  </div>

  <textarea
    class="mono"
    rows="5"
    bind:value={rawText}
    oninput={() => (status = "")}
    placeholder={"Filter 1: ON PK Fc 125 Hz Gain -3.5 dB Q 4.500\nFilter 2: ON LS Fc 80 Hz Gain 2.0 dB Q 0.707"}
    aria-label="REW filter settings text"
  ></textarea>

  {#if result}
    <div class="summary">
      <span>
        {result.activeCount} active filter{result.activeCount === 1 ? "" : "s"}
        {#if result.equaliser} · {result.equaliser}{/if}
        {#if result.skippedOff > 0} · {result.skippedOff} OFF/None skipped{/if}
        {#if resetCount > 0 && result.appliedCount > 0} · {resetCount} band{resetCount === 1 ? "" : "s"} reset flat{/if}
        {#if result.droppedCount > 0} · {result.droppedCount} dropped (7 max){/if}
      </span>
    </div>

    {#if result.parsed.length > 0}
      <div class="table-wrap">
        <table class="mono">
          <thead>
            <tr><th>#</th><th>Type</th><th>Freq → device</th><th>Gain</th><th>Q / BW</th></tr>
          </thead>
          <tbody>
            {#each result.parsed as p, i (p.line + "-" + i)}
              <tr class:dropped={i >= MAX_PEQ_BANDS}>
                <td>{i >= MAX_PEQ_BANDS ? "—" : i + 1}</td>
                <td>{TYPE_LABEL[p.band.type] ?? p.typeToken}</td>
                <td class:warn={p.freqClamped}>
                  {fmtHz(p.band.freqHz)}
                  {#if Math.abs(p.snappedFreqHz - p.band.freqHz) >= 0.5}
                    <span class="muted">→ {fmtHz(p.snappedFreqHz)}</span>
                  {/if}
                </td>
                <td class:warn={p.gainClamped}>
                  {fmtDb(p.band.gainDb)}
                  {#if p.gainClamped}<span class="muted"> (was {fmtDb(p.rawGainDb)})</span>{/if}
                </td>
                <td class:warn={p.qClamped}>{p.q.toFixed(2)} / {p.band.bwOct.toFixed(2)} oct</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}

    {#if result.preampDb != null && result.preampDb !== 0}
      <label class="preamp">
        <input type="checkbox" bind:checked={applyPreamp} />
        Apply Preamp ({fmtDb(result.preampDb)}) to {ch.name} gain ({fmtDb(ch.gainDb)} → {fmtDb(nextGainDb)})
      </label>
    {/if}

    {#if result.warnings.length > 0}
      <ul class="warnings">
        {#each result.warnings as w, i (i)}<li>{w}</li>{/each}
      </ul>
    {/if}
  {/if}

  <div class="actions">
    <button class="primary" onclick={apply} disabled={!result || result.appliedCount === 0}>
      Apply to {ch.name}{linkedTo !== undefined ? ` + ${device.ch(linkedTo).name}` : ""}
    </button>
    <button onclick={clear} disabled={!rawText && !status}>Clear</button>
    {#if status}<span class="status muted">{status}</span>{/if}
    {#if !device.connected && result && result.appliedCount > 0 && !status}
      <span class="status muted">Offline — updates graph preview only</span>
    {/if}
  </div>
</div>

<style>
  .rew { display: flex; flex-direction: column; gap: .5rem; padding: .5rem 0; }
  .bar { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
  .hidden { display: none; }
  .hint { font-size: .78rem; }
  textarea {
    width: 100%; background: var(--bg-elev); color: var(--text);
    border: 1px solid var(--line); border-radius: 6px; padding: .5rem;
    font-size: .78rem; resize: vertical;
  }
  .summary { font-size: .8rem; color: var(--text); }
  .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 6px; background: var(--bg-elev); }
  table { width: 100%; border-collapse: collapse; font-size: .74rem; }
  th, td { padding: .28rem .45rem; text-align: left; border-bottom: 1px solid var(--line); white-space: nowrap; }
  tr:last-child td { border-bottom: none; }
  th { color: var(--text-dim); font-weight: 600; }
  tr.dropped { opacity: .45; }
  td.warn { color: var(--warn); }
  .preamp { display: flex; align-items: center; gap: .45rem; font-size: .8rem; color: var(--text); cursor: pointer; }
  .warnings { margin: 0; padding: .45rem .65rem .45rem 1.4rem; border: 1px solid color-mix(in oklab, var(--warn) 45%, transparent); border-radius: 6px; background: color-mix(in oklab, var(--warn) 10%, transparent); color: var(--warn); font-size: .76rem; }
  .actions { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
  .status { font-size: .78rem; }
</style>
