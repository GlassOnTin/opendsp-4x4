<script lang="ts">
  // One-click copy/download helpers for configuring the repo's local stdio MCP
  // server (mcp/src/server.ts — Linux /dev/hidraw* + Node 22+).
  const DEFAULT_REPO = "/path/to/opendsp-4x4";
  const REPO_URL = "https://github.com/GlassOnTin/opendsp-4x4.git";
  const UDEV_RULE = 'SUBSYSTEM=="hidraw", ATTRS{idVendor}=="0168", ATTRS{idProduct}=="0821", TAG+="uaccess"';

  let repoDir = $state(DEFAULT_REPO);
  let feedback = $state("");
  let fbTimer: ReturnType<typeof setTimeout> | undefined;

  const cleanDir = $derived((repoDir.trim() || DEFAULT_REPO).replace(/\/+$/, ""));
  const serverPath = $derived(`${cleanDir}/mcp/src/server.ts`);
  const mcpConfigJson = $derived(
    JSON.stringify(
      {
        mcpServers: {
          "opendsp-4x4": {
            command: "node",
            args: ["--experimental-strip-types", serverPath],
          },
        },
      },
      null,
      2,
    ),
  );
  const claudeCmd = $derived(
    `claude mcp add opendsp-4x4 -- node --experimental-strip-types "${serverPath}"`,
  );
  const cloneAndAddCmd = $derived(
    `git clone ${REPO_URL} && claude mcp add opendsp-4x4 -- node --experimental-strip-types "$PWD/opendsp-4x4/mcp/src/server.ts"`,
  );

  function flash(msg: string) {
    feedback = msg;
    if (fbTimer) clearTimeout(fbTimer);
    fbTimer = setTimeout(() => (feedback = ""), 2200);
  }

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      flash(`Copied ${label}`);
    } catch {
      flash("Clipboard blocked — copy manually from preview");
    }
  }

  function downloadJson() {
    const blob = new Blob([mcpConfigJson + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "mcp.json";
    a.click();
    URL.revokeObjectURL(url);
    flash("Downloaded mcp.json");
  }
</script>

<div class="mcp">
  <strong class="hd">MCP server <span class="muted">(Linux /dev/hidraw* · Node 22+)</span></strong>
  <label class="pathrow">
    <span class="muted">Repo path</span>
    <input class="mono" type="text" bind:value={repoDir} placeholder={DEFAULT_REPO} spellcheck="false" />
  </label>
  <div class="btns">
    <button onclick={() => copy(mcpConfigJson, "mcpServers JSON")}>Copy JSON</button>
    <button onclick={downloadJson}>Download mcp.json</button>
    <button onclick={() => copy(claudeCmd, "claude mcp add")}>Copy Claude cmd</button>
    <button onclick={() => copy(cloneAndAddCmd, "clone + add")}>Copy clone + add</button>
    <button onclick={() => copy(UDEV_RULE, "udev rule")} title="Save to /etc/udev/rules.d/99-opendsp.rules and reload udev">Copy udev rule</button>
  </div>
  {#if feedback}<span class="fb">{feedback}</span>{:else}<span class="muted hint">Save udev rule to /etc/udev/rules.d/99-opendsp.rules and run sudo udevadm control --reload-rules &amp;&amp; sudo udevadm trigger</span>{/if}
  <details class="prev"><summary>Preview config JSON</summary><pre class="mono">{mcpConfigJson}</pre></details>
</div>

<style>
  .mcp { display: flex; flex-direction: column; gap: .4rem; width: 100%; padding-top: .65rem; border-top: 1px solid var(--line); }
  .hd { font-size: .82rem; color: var(--text-dim); }
  .pathrow { display: flex; align-items: center; gap: .45rem; font-size: .78rem; }
  .pathrow input {
    flex: 1; min-width: 14rem; max-width: 24rem;
    background: var(--bg-elev); color: var(--text);
    border: 1px solid var(--line); border-radius: 6px; padding: .28rem .45rem; font-size: .76rem;
  }
  .btns { display: flex; gap: .35rem; flex-wrap: wrap; }
  .btns button { padding: .35rem .6rem; font-size: .76rem; }
  .fb { font-size: .75rem; color: var(--good); }
  .hint { font-size: .72rem; }
  .prev summary { cursor: pointer; font-size: .74rem; color: var(--text-dim); }
  .prev pre { margin: .3rem 0 0; padding: .45rem; background: var(--bg-elev); border: 1px solid var(--line); border-radius: 6px; font-size: .72rem; overflow-x: auto; }
</style>
