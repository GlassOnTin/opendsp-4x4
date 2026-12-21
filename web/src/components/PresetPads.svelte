<script lang="ts">
  // Gig-facing preset launcher: a collapsible row of coloured pads. Tap = recall
  // (the fast scene-change action). Store is a deliberate two-step (arm, then tap)
  // so a slot can't be overwritten by accident mid-show.
  import { device } from "../state/device.svelte.ts";
  // Pads come from the device profile (Mini Pro: 7 slots 0–6; t.amp 4.250: slots 1–3).
  const pads = $derived(device.profile.presets);
  let open = $state(true);
  let storeMode = $state(false);

  function fire(slot: number): void {
    if (storeMode) { void device.storePreset(slot); storeMode = false; }
    else void device.recallPreset(slot);
  }
</script>

<section class="presets">
  <button class="hdr" onclick={() => (open = !open)} aria-expanded={open}>
    <span>Presets</span>
    {#if device.presetName}<span class="cur">{device.presetName}</span>{/if}
    {#if device.connected && device.unsaved}<span class="unsaved" title="Changes are live on the unit but not stored to a preset">● unsaved changes</span>{/if}
    <span class="spacer"></span>
    <span class="chev">{open ? "▴" : "▾"}</span>
  </button>

  {#if open}
    <div class="body">
      <div class="pads">
        {#each pads as pad, i (pad.slot)}
          <button
            class="pad"
            class:active={device.activePreset === pad.slot}
            class:arm={storeMode}
            style="--h: {(i * 47) % 360}"
            disabled={!device.connected}
            onclick={() => fire(pad.slot)}
          >{pad.label}</button>
        {/each}
      </div>
      <button class="store" class:on={storeMode} disabled={!device.connected} onclick={() => (storeMode = !storeMode)}>
        {storeMode ? "Tap a pad to STORE… (tap here to cancel)" : "Store…"}
      </button>
      {#if device.presetStatus}
        <span class="status" class:bad={!device.presetStatusOk} role="status">{device.presetStatus}</span>
      {/if}
      {#if device.connected && device.profile.panelLockedWhileConnected}
        <span class="warn">The unit's own preset buttons are locked while USB is connected — Disconnect and unplug to use them.</span>
      {/if}
      {#if storeMode && !device.profile.storeVerified}
        <span class="warn">Store isn't verified on this unit yet — check with System ▸ Diagnostics.</span>
      {/if}
    </div>
  {/if}
</section>

<style>
  .presets { border-bottom: 1px solid var(--line); background: var(--bg-panel); }
  .hdr { display: flex; align-items: center; gap: .6rem; width: 100%; padding: .5rem 1rem; background: none; border: none; color: var(--text); font: inherit; }
  .cur { font-size: .8rem; color: var(--accent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 18ch; }
  .spacer { flex: 1; }
  .unsaved { font-size: .75rem; color: #f5b14c; }
  .chev { color: var(--text-dim); }
  .body { padding: 0 1rem .7rem; display: flex; flex-direction: column; gap: .6rem; }
  .pads { display: flex; flex-wrap: wrap; gap: .4rem; justify-content: center; }
  .pad { min-width: 46px; height: 46px; flex: 0 0 auto; border-radius: 8px; font-weight: 600; color: #fff;
    border: 1px solid hsl(var(--h) 50% 48%); background: hsl(var(--h) 45% 24%); }
  .pad.active { background: hsl(var(--h) 70% 46%); box-shadow: 0 0 0 2px hsl(var(--h) 85% 64%), 0 0 12px hsl(var(--h) 80% 50% / .55); }
  .pad.arm { border-color: var(--bad); }
  .pad:disabled { opacity: .4; }
  .store { align-self: center; font-size: .82rem; }
  .status { align-self: center; font-size: .8rem; color: var(--good); text-align: center; }
  .status.bad { color: var(--bad); }
  .warn { align-self: center; font-size: .75rem; color: var(--text-dim); }
  .store.on { background: var(--bad); color: #fff; border-color: var(--bad); }
</style>
