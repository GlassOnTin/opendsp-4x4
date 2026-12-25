<script lang="ts">
  // Small ↺ "back to default" button. Keeps its space when hidden so layouts don't jump.
  let { show = true, onreset, title = "Reset to default" }: { show?: boolean; onreset: () => void; title?: string } = $props();
</script>

<button class="rst" class:hide={!show} {title} aria-label={title} tabindex={show ? 0 : -1}
        onclick={(e) => { e.stopPropagation(); onreset(); }}>↺</button>

<style>
  .rst { border: none; background: none; padding: 0 .15rem; margin: 0; font-size: .8rem; line-height: 1;
         color: var(--accent); cursor: pointer; border-radius: 4px; }
  .rst:hover { background: var(--bg-elev); }
  .rst.hide { visibility: hidden; }
</style>
