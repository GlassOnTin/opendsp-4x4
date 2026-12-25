<script lang="ts">
  // Explicit per-band PEQ controls (freq / gain / Q-bandwidth / type / bypass) —
  // the discoverable counterpart to dragging handles on the graph. Same store
  // commit path, so the graph and these stay in sync.
  import { device } from "../state/device.svelte.ts";

  import Param from "./Param.svelte";
  import Reset from "./Reset.svelte";
  let { index }: { index: number } = $props();

  const eq = $derived(device.ch(index).eq!);
  const TYPES = [
    { v: 0, l: "Peak" }, { v: 1, l: "Lo Shelf" }, { v: 2, l: "Hi Shelf" },
    { v: 3, l: "Lo Pass" }, { v: 4, l: "Hi Pass" }, { v: 5, l: "AllP 1" }, { v: 6, l: "AllP 2" },
  ];
  const bandHue = (i: number) => `hsl(${(i * 51) % 360} 75% 62%)`;
  const fHz = (v: number) => (v < 1000 ? v.toFixed(0) : (v / 1000).toFixed(2));

  const commit = (i: number) => device.commitPeqBand(index, i);
  const D = $derived(device.defaults.bands);
  // Frequency/bandwidth are stored quantized by the unit: compare within half a step.
  const near = (a: number, b: number, rel: number) => Math.abs(Math.log2(a / b)) < rel;
  const isDefault = (b: { freqHz: number; gainDb: number; bwOct: number; type: number }, i: number) => {
    const d = D[i]; if (!d) return true;
    return b.type === d.type && Math.abs(b.gainDb - d.gainDb) < 0.05 && near(b.freqHz, d.freqHz, 1 / 60) && near(b.bwOct, d.bwOct, 0.03);
  };
  const toggleBypass = (i: number) => { eq.bands[i]!.bypass = !eq.bands[i]!.bypass; commit(i); };
</script>

<div class="bands">
  {#each eq.bands as b, i (i)}
    <div class="band" class:byp={b.bypass}>
      <button class="num" style="--c:{bandHue(i)}" onclick={() => toggleBypass(i)} title={b.bypass ? "Bypassed — click to enable" : "Click to bypass"}>{i + 1}</button>
      <span class="typ"><select class="sel" bind:value={b.type} onchange={() => commit(i)} aria-label="Band {i + 1} type">
        {#each TYPES as t (t.v)}<option value={t.v}>{t.l}</option>{/each}
      </select><Reset show={b.type !== (D[i]?.type ?? 0)} onreset={() => { b.type = D[i]?.type ?? 0; commit(i); }} title="Reset band {i + 1} type" /></span>
      <Param label="Freq" bind:value={b.freqHz} min={20} max={20000} log unit={b.freqHz < 1000 ? "Hz" : "kHz"} format={fHz} reset={D[i]?.freqHz} onchange={() => commit(i)} />
      <Param label="Gain" bind:value={b.gainDb} min={-18} max={18} step={0.5} unit="dB" reset={D[i]?.gainDb} onchange={() => commit(i)} />
      <Param label="BW" bind:value={b.bwOct} min={0.05} max={4} step={0.05} unit="oct" reset={D[i]?.bwOct} format={(v) => v.toFixed(2)} onchange={() => commit(i)} />
      <Reset show={!isDefault(b, i)}
             onreset={() => device.resetBand(index, i)} title="Reset band {i + 1} (freq, gain, BW, type)" />
    </div>
  {/each}
  <button class="rstall" onclick={() => device.resetBands(index)} title="Reset all 7 bands to default">↺ all bands</button>
</div>

<style>
  /* one vertical strip per band, spread across the graph width (graphic-EQ style) */
  .bands { display: flex; gap: .4rem; padding: .6rem 0; align-items: flex-start; }
  .band { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: .4rem;
          padding: .5rem .3rem; border: 1px solid var(--line); border-radius: 8px; background: var(--bg-panel); }
  .band.byp { opacity: .45; }
  .num { width: 30px; height: 30px; padding: 0; border-radius: 50%; border: 2px solid var(--c);
         background: color-mix(in oklab, var(--c) 22%, transparent); color: var(--text); font-weight: 700; font-size: .8rem; cursor: pointer; }
  .band.byp .num { background: transparent; }
  .sel { width: 100%; max-width: 88px; background: var(--bg-elev); color: var(--text); border: 1px solid var(--line);
         border-radius: 6px; font: inherit; font-size: .72rem; padding: .25rem; }
</style>
