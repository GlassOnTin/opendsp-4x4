import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { frameWrap } from "../../web/src/protocol/frame.ts";
import { Command, PeqType, Slope } from "../../web/src/protocol/commands.ts";
import { createToolRunner, TOOL_DEFINITIONS, type TransportLike } from "../src/tools.ts";
import type { RequestOptions } from "../src/hidraw.ts";

function replyFrame(code: number, data: readonly number[] | Uint8Array = []): Uint8Array {
  return Uint8Array.from(frameWrap([0x01, 0x00, 1 + data.length, code, ...data]));
}

function makePresetImage(): Uint8Array {
  const img = new Uint8Array(450);
  const enc = new TextEncoder();
  const putStr = (off: number, s: string) => img.set(enc.encode(s), off);
  const put16 = (off: number, v: number) => {
    img[off] = v & 0xff;
    img[off + 1] = (v >> 8) & 0xff;
  };
  putStr(2, "Mock Preset");
  [16, 40, 64, 88].forEach((b, i) => {
    putStr(b, `In${"ABCD"[i]}`);
    put16(b + 10, 49);
    put16(b + 12, 499);
    put16(b + 14, 99);
    put16(b + 16, 20); // -80 dB
    put16(b + 18, 281); // 0 dB
    img[b + 20] = 0;
  });
  [112, 186, 260, 334].forEach((b, i) => {
    putStr(b, `Out${i + 1}`);
    img[b + 8] = 1 << i;
    put16(b + 10, 0);
    put16(b + 12, 300);
    img[b + 14] = Slope.BYPASS;
    img[b + 15] = Slope.BYPASS;
    for (let j = 0; j < 7; j++) {
      const o = b + 16 + j * 6;
      put16(o, 120);
      put16(o + 2, 31 + j * 40);
      img[o + 4] = 25;
      img[o + 5] = PeqType.PEAK;
    }
    img[b + 58] = 5; // 1:2.0
    img[b + 59] = 3; // knee 3 dB
    put16(b + 60, 10);
    put16(b + 62, 200);
    put16(b + 64, 160); // -10 dB
    put16(b + 66, 281); // 0 dB
    img[b + 68] = 0;
    put16(b + 70, 0);
  });
  return img;
}

class MockTransport implements TransportLike {
  isOpen = false;
  info = { path: "/dev/hidraw-mock", vendorId: 0x0168, productId: 0x0821, manufacturer: "Musicrown", product: "Dsp Process" };
  sent: Array<{ code: number; data: number[]; timeoutMs?: number; opts?: RequestOptions }> = [];
  image = makePresetImage();

  async open() { this.isOpen = true; }
  async close() { this.isOpen = false; }
  onReport() { return () => {}; }

  async request(frame: Uint8Array, timeoutMs?: number, opts?: RequestOptions): Promise<Uint8Array> {
    const n = frame[4] ?? 0;
    const code = frame[5] ?? 0;
    const data = Array.from(frame.slice(6, 5 + n));
    this.sent.push({ code, data, timeoutMs, opts });

    switch (code) {
      case Command.GET_STATUS:
        return replyFrame(Command.GET_STATUS, [0x1f]);
      case Command.GET_VERSION:
        return replyFrame(Command.GET_VERSION, Array.from(new TextEncoder().encode("4x4MINIPRO V010")));
      case Command.GET_VERSION_FW:
        return replyFrame(Command.GET_VERSION_FW, Array.from(new TextEncoder().encode("4x4MINIPRO V010 20230106A")));
      case Command.GET_CONFIG:
        return replyFrame(Command.GET_CONFIG, [0x00, 0x27, 0x0f, 0, 0, 0, 0]);
      case Command.GET_FLAG:
        return replyFrame(Command.GET_FLAG, [0x02]);
      case Command.GET_FLAGS_BLOCK:
        return replyFrame(Command.GET_FLAGS_BLOCK, [0xff, 0xff, ...new Array(28).fill(0)]);
      case Command.READ_CHANNEL: {
        const idx = data[0] ?? 0;
        const page = this.image.slice(idx * 50, (idx + 1) * 50);
        return replyFrame(Command.REPLY_CHANNEL, [idx, ...page]);
      }
      case Command.READ_PRESET_NAME: {
        const slot = data[0] ?? 0;
        return replyFrame(Command.READ_PRESET_NAME, [slot, ...Array.from(new TextEncoder().encode(`Preset ${slot}`))]);
      }
      case Command.READBACK_LEVELS: {
        const lv = new Array(27).fill(0);
        for (let i = 0; i < 8; i++) lv[2 + 3 * i] = 30 + i * 6;
        return replyFrame(Command.READBACK_LEVELS, lv);
      }
      case Command.PEQ_BAND: {
        const ch = data[0] ?? 0;
        const band = data[1] ?? 0;
        if (ch >= 4 && ch <= 7 && band < 7) {
          const base = [112, 186, 260, 334][ch - 4]! + 16 + band * 6;
          this.image[base] = data[2] ?? 0;
          this.image[base + 1] = data[3] ?? 0;
          this.image[base + 2] = data[4] ?? 0;
          this.image[base + 3] = data[5] ?? 0;
          this.image[base + 4] = data[6] ?? 0;
          this.image[base + 5] = data[7] ?? 0;
        }
        return replyFrame(0x01);
      }
      case Command.LEVEL: {
        const ch = data[0] ?? 0;
        const base = ch < 4 ? [16, 40, 64, 88][ch]! + 18 : [112, 186, 260, 334][ch - 4]! + 66;
        this.image[base] = data[1] ?? 0;
        this.image[base + 1] = data[2] ?? 0;
        return replyFrame(0x01);
      }
      case Command.POLARITY: {
        const ch = data[0] ?? 0;
        const base = ch < 4 ? [16, 40, 64, 88][ch]! + 20 : [112, 186, 260, 334][ch - 4]! + 68;
        this.image[base] = data[1] ?? 0;
        return replyFrame(0x01);
      }
      case Command.ROUTING: {
        const ch = data[0] ?? 0;
        if (ch >= 4) this.image[[112, 186, 260, 334][ch - 4]! + 8] = data[1] ?? 0;
        return replyFrame(0x01);
      }
      case Command.DELAY: {
        const ch = data[0] ?? 0;
        if (ch >= 4) {
          const base = [112, 186, 260, 334][ch - 4]! + 70;
          this.image[base] = data[1] ?? 0;
          this.image[base + 1] = data[2] ?? 0;
        }
        return replyFrame(0x01);
      }
      case Command.CROSSOVER_HPF:
      case Command.CROSSOVER_LPF: {
        const ch = data[0] ?? 0;
        if (ch >= 4) {
          const base = [112, 186, 260, 334][ch - 4]!;
          const fOff = code === Command.CROSSOVER_HPF ? 10 : 12;
          const sOff = code === Command.CROSSOVER_HPF ? 14 : 15;
          this.image[base + fOff] = data[1] ?? 0;
          this.image[base + fOff + 1] = data[2] ?? 0;
          this.image[base + sOff] = data[3] ?? 0;
        }
        return replyFrame(0x01);
      }
      case Command.COMPRESSOR: {
        const ch = data[0] ?? 0;
        if (ch >= 4) {
          const base = [112, 186, 260, 334][ch - 4]! + 58;
          for (let i = 0; i < 8; i++) this.image[base + i] = data[1 + i] ?? 0;
        }
        return replyFrame(0x01);
      }
      case Command.GATE: {
        const ch = data[0] ?? 0;
        if (ch < 4) {
          const base = [16, 40, 64, 88][ch]! + 10;
          for (let i = 0; i < 8; i++) this.image[base + i] = data[1 + i] ?? 0;
        }
        return replyFrame(0x01);
      }
      default:
        return replyFrame(0x01);
    }
  }
}

test("get_device_info, get_state, get_levels, and list_presets", async () => {
  const mock = new MockTransport();
  const runner = createToolRunner({ createTransport: () => mock });

  const info = (await runner.runTool("get_device_info")) as Record<string, unknown>;
  assert.equal(info.version, "4x4MINIPRO V010");
  assert.equal(info.activePresetFlag, 2);

  const state = (await runner.runTool("get_state")) as { presetName: string; outputs: Array<{ routedInputs: string[] }> };
  assert.equal(state.presetName, "Mock Preset");
  assert.deepEqual(state.outputs[0]!.routedInputs, ["In A"]);

  const levels = (await runner.runTool("get_levels")) as { channels: Array<{ raw: number; normalized: number }> };
  assert.equal(levels.channels[0]!.raw, 30);
  assert.equal(levels.channels[0]!.normalized, 0);
  assert.equal(levels.channels[7]!.raw, 72);
  assert.equal(levels.channels[7]!.normalized, 1);

  const presets = (await runner.runTool("list_presets", { startSlot: 0, count: 3 })) as { presets: Array<{ slot: number; name: string }> };
  assert.deepEqual(presets.presets, [
    { slot: 0, name: "Preset 0" },
    { slot: 1, name: "Preset 1" },
    { slot: 2, name: "Preset 2" },
  ]);
});

test("channel controls, partial compressor/gate merge, and confirm guards", async () => {
  const mock = new MockTransport();
  const runner = createToolRunner({ createTransport: () => mock });

  await runner.runTool("set_gain", { channel: "Out 1", db: 3 });
  assert.deepEqual(mock.sent.at(-1)?.data, [0x04, 311 & 0xff, (311 >> 8) & 0xff]);

  await runner.runTool("set_routing", { channel: "Out 2", inputs: ["In A", "In C"] });
  assert.deepEqual(mock.sent.at(-1)?.data, [0x05, 0x05]);

  await runner.runTool("set_delay", { channel: "Out 1", ms: 5 });
  assert.deepEqual(mock.sent.at(-1)?.data, [0x04, 0xf0, 0x00]);

  await runner.runTool("set_crossover", { channel: "Out 1", kind: "hpf", freqHz: 80, slope: "lr24" });
  const xoverSent = mock.sent.at(-1)!;
  assert.equal(xoverSent.code, Command.CROSSOVER_HPF);
  assert.equal(xoverSent.data[3], Slope.LK24);

  const comp = (await runner.runTool("set_compressor", { channel: "Out 1", thresholdDb: -6 })) as Record<string, unknown>;
  assert.equal(comp.ratioIndex, 5); // preserved from mock preset
  assert.equal(comp.kneeDb, 3);
  assert.equal(comp.thresholdDb, -6);

  const gate = (await runner.runTool("set_gate", { channel: "In A", thresholdDb: -50 })) as Record<string, unknown>;
  assert.equal(gate.attackMs, 49); // preserved
  assert.equal(gate.thresholdDb, -50);

  await assert.rejects(() => runner.runTool("store_preset", { slot: 1 }), /confirm: true/);
  await assert.rejects(() => runner.runTool("set_lock_password", { password: "9999" }), /confirm: true/);

  await runner.runTool("recall_preset", { slot: 2 });
  const recallSent = mock.sent.find((s) => s.code === Command.RECALL_PRESET)!;
  assert.equal(recallSent.opts?.singleSend, true);
  assert.equal(recallSent.timeoutMs, 3000);

  await runner.runTool("store_preset", { slot: 2, confirm: true });
  const storeSent = mock.sent.find((s) => s.code === Command.STORE_PRESET)!;
  assert.equal(storeSent.opts?.singleSend, true);
  assert.equal(storeSent.timeoutMs, 3000);
});

test("import_rew_filters dryRun works offline and live apply updates bands + preamp", async () => {
  let created = 0;
  const mock = new MockTransport();
  const runner = createToolRunner({
    createTransport: () => {
      created++;
      return mock;
    },
  });

  const rewText = "Preamp: -2.0 dB\nFilter 1: ON PK Fc 63.4 Hz Gain -6.2 dB Q 4.500\nFilter 2: ON LS Fc 120 Hz Gain 3.0 dB Q 0.707\n";
  const preview = (await runner.runTool("import_rew_filters", {
    channel: "Out 4",
    text: rewText,
    dryRun: true,
  })) as { appliedCount: number; dryRun: boolean };
  assert.equal(preview.dryRun, true);
  assert.equal(preview.appliedCount, 2);
  assert.equal(created, 0);

  const applied = (await runner.runTool("import_rew_filters", {
    channel: "Out 4",
    text: rewText,
    applyPreamp: true,
  })) as { preampApplied: { nextDb: number; gainRaw: number } };
  assert.equal(created, 1);
  assert.equal(applied.preampApplied.nextDb, -2);
  assert.equal(applied.preampApplied.gainRaw, 261);

  const peqCalls = mock.sent.filter((s) => s.code === Command.PEQ_BAND);
  assert.equal(peqCalls.length, 7);
  assert.deepEqual(peqCalls[0]!.data, [0x07, 0, 58, 0, 51, 0, 45, PeqType.PEAK, 0]);
  assert.equal(peqCalls[2]!.data[8], 1); // padded band 3 bypassed
});

test("save_snapshot and restore_snapshot round-trip exactly", async () => {
  const mock = new MockTransport();
  const runner = createToolRunner({ createTransport: () => mock });
  const tmpFile = path.join(os.tmpdir(), `opendsp-snap-${Date.now()}.json`);
  try {
    await runner.runTool("save_snapshot", { filePath: tmpFile });
    await runner.runTool("set_gain", { channel: "Out 1", db: 6 });
    const restored = (await runner.runTool("restore_snapshot", { filePath: tmpFile })) as { exactImageMatch: boolean };
    assert.equal(restored.exactImageMatch, true);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test("stdio JSON-RPC server handles initialize, tools/list, and dryRun tools/call", async () => {
  const serverPath = path.resolve(import.meta.dirname, "../src/server.ts");
  const child = spawn(process.execPath, ["--experimental-strip-types", serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const lines: string[] = [];
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    for (const p of parts) if (p.trim()) lines.push(p);
  });

  const send = (obj: Record<string, unknown>) => child.stdin.write(JSON.stringify(obj) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "import_rew_filters",
      arguments: { channel: "Out 1", text: "Filter 1: ON PK Fc 100 Hz Gain -3.0 dB Q 2.0", dryRun: true },
    },
  });
  child.stdin.end();

  await new Promise<void>((resolve, reject) => {
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
    child.on("error", reject);
  });

  assert.equal(lines.length, 3);
  const r1 = JSON.parse(lines[0]!) as { result: { serverInfo: { name: string } } };
  const r2 = JSON.parse(lines[1]!) as { result: { tools: Array<{ name: string }> } };
  const r3 = JSON.parse(lines[2]!) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  assert.equal(r1.result.serverInfo.name, "opendsp-4x4");
  assert.equal(r2.result.tools.length, TOOL_DEFINITIONS.length);
  assert.ok(!r3.result.isError);
  const payload = JSON.parse(r3.result.content[0]!.text) as { appliedCount: number; dryRun: boolean };
  assert.equal(payload.dryRun, true);
  assert.equal(payload.appliedCount, 1);
});
