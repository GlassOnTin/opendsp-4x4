// Minimal zero-dependency MCP server over stdio (newline-delimited JSON-RPC 2.0).
// Diagnostics go strictly to stderr; stdout carries only protocol messages.
import readline from "node:readline";
import { HidrawTransport } from "./hidraw.ts";
import { TOOL_DEFINITIONS, createToolRunner } from "./tools.ts";

const SUPPORTED_PROTOCOLS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const runner = createToolRunner({ createTransport: () => new HidrawTransport() });

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendError(id: string | number | null, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMessage(msg: RpcRequest): Promise<void> {
  const hasId = msg.id !== undefined;
  const id = msg.id ?? null;

  if (msg.method === "notifications/initialized" || !hasId) {
    return;
  }

  switch (msg.method) {
    case "initialize": {
      const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : "2025-03-26";
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "opendsp-4x4", version: "0.3.0" },
        },
      });
      return;
    }

    case "ping": {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    case "tools/list": {
      send({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOL_DEFINITIONS },
      });
      return;
    }

    case "tools/call": {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof name !== "string") {
        sendError(id, -32602, "tools/call requires params.name string");
        return;
      }
      try {
        const result = await runner.runTool(name, args);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: message }],
          },
        });
      }
      return;
    }

    default:
      sendError(id, -32601, `Method not found: ${String(msg.method)}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain: Promise<void> = Promise.resolve();

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: RpcRequest;
  try {
    parsed = JSON.parse(trimmed) as RpcRequest;
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  chain = chain
    .then(() => handleMessage(parsed))
    .catch((e) => {
      process.stderr.write(`[opendsp-4x4-mcp] unhandled error: ${String(e)}\n`);
    });
});

async function shutdown(): Promise<void> {
  await runner.close();
  process.exit(0);
}

rl.on("close", () => {
  void chain.then(() => shutdown());
});
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
