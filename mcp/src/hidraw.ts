// Linux /dev/hidraw* transport for the t.racks DSP 4x4 Mini Pro (0168:0821).
// Implements the shared DspTransport contract with zero native dependencies.
import fs from "node:fs";
import path from "node:path";
import type { DspTransport } from "../../web/src/transport/transport.ts";
import { DLE, STX } from "../../web/src/protocol/frame.ts";

export const VENDOR_ID = 0x0168;
export const PRODUCT_ID = 0x0821;

export interface HidrawDeviceInfo {
  path: string;
  vendorId: number;
  productId: number;
  manufacturer: string;
  product: string;
}

function readTrimmed(file: string): string {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function findUsbStrings(hidrawDir: string): { manufacturer: string; product: string } {
  let cur = "";
  try {
    cur = fs.realpathSync(path.join(hidrawDir, "device"));
  } catch {
    return { manufacturer: "", product: "" };
  }
  for (let i = 0; i < 6; i++) {
    const vid = readTrimmed(path.join(cur, "idVendor"));
    if (vid) {
      return {
        manufacturer: readTrimmed(path.join(cur, "manufacturer")),
        product: readTrimmed(path.join(cur, "product")),
      };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { manufacturer: "", product: "" };
}

/** Discover the matching /dev/hidraw* node on Linux (or honor OPENDSP_HIDRAW). */
export function findHidrawDevice(vid = VENDOR_ID, pid = PRODUCT_ID): HidrawDeviceInfo | null {
  const override = process.env.OPENDSP_HIDRAW;
  if (override) {
    const base = path.basename(override);
    const sysDir = path.join("/sys/class/hidraw", base);
    const strings = findUsbStrings(sysDir);
    return { path: override, vendorId: vid, productId: pid, ...strings };
  }

  const sysRoot = "/sys/class/hidraw";
  let entries: string[];
  try {
    entries = fs.readdirSync(sysRoot).sort();
  } catch {
    return null;
  }

  const vidHex = vid.toString(16).toLowerCase().padStart(8, "0");
  const pidHex = pid.toString(16).toLowerCase().padStart(8, "0");
  const target = `:${vidHex}:${pidHex}`;

  for (const name of entries) {
    const dir = path.join(sysRoot, name);
    const uevent = readTrimmed(path.join(dir, "device", "uevent")).toLowerCase();
    const hidIdLine = uevent.split(/\r?\n/).find((l) => l.startsWith("hid_id="));
    if (!hidIdLine || !hidIdLine.endsWith(target)) continue;
    const strings = findUsbStrings(dir);
    return {
      path: `/dev/${name}`,
      vendorId: vid,
      productId: pid,
      ...strings,
    };
  }
  return null;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface RequestOptions {
  /** Send once and wait up to timeoutMs (used for slow preset recall/store). */
  singleSend?: boolean;
}

export class HidrawTransport implements DspTransport {
  private fd: number | null = null;
  private listeners = new Set<(r: Uint8Array) => void>();
  private chain: Promise<unknown> = Promise.resolve();
  private deviceInfo: HidrawDeviceInfo | null = null;

  private readonly explicitPath?: string;

  constructor(explicitPath?: string) {
    this.explicitPath = explicitPath;
  }

  get isOpen(): boolean {
    return this.fd !== null;
  }

  get info(): HidrawDeviceInfo | null {
    return this.deviceInfo;
  }

  async open(): Promise<void> {
    if (this.fd !== null) return;
    if (process.platform !== "linux") {
      throw new Error(`HidrawTransport requires Linux /dev/hidraw* (current platform: ${process.platform})`);
    }
    const found = this.explicitPath
      ? {
          path: this.explicitPath,
          vendorId: VENDOR_ID,
          productId: PRODUCT_ID,
          ...findUsbStrings(path.join("/sys/class/hidraw", path.basename(this.explicitPath))),
        }
      : findHidrawDevice();

    if (!found) {
      throw new Error("No t.racks DSP 4x4 (0168:0821) found under /sys/class/hidraw. Check USB connection or set OPENDSP_HIDRAW.");
    }
    const flags = fs.constants.O_RDWR | fs.constants.O_NONBLOCK;
    this.fd = fs.openSync(found.path, flags);
    this.deviceInfo = found;
    this.drain();
  }

  async close(): Promise<void> {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // Ignore close errors if the device was already unplugged.
      }
      this.fd = null;
    }
  }

  onReport(cb: (report: Uint8Array) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  request(frame: Uint8Array, timeoutMs = 1200, opts?: RequestOptions): Promise<Uint8Array> {
    const run = this.chain.then(() => this.sendOne(frame, timeoutMs, opts));
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private drain(): void {
    if (this.fd === null) return;
    const buf = Buffer.alloc(65);
    for (let i = 0; i < 32; i++) {
      try {
        const n = fs.readSync(this.fd, buf, 0, 65, null);
        if (n <= 0) break;
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        if (err.code === "EAGAIN" || err.code === "EWOULDBLOCK") break;
        break;
      }
    }
  }

  private static readonly QUERY_CODES = new Set([0x10, 0x13, 0x14, 0x22, 0x27, 0x29, 0x2c, 0x40, 0x52]);

  private matchesRequest(reqCode: number, replyCode: number): boolean {
    if (replyCode === reqCode) return true;
    if (reqCode === 0x27 && replyCode === 0x24) return true;
    if (replyCode === 0x01 && !HidrawTransport.QUERY_CODES.has(reqCode)) return true;
    return false;
  }

  private async sendOne(frame: Uint8Array, timeoutMs: number, opts?: RequestOptions): Promise<Uint8Array> {
    if (this.fd === null) throw new Error("device not open");
    const reqCode = frame[5] ?? 0;

    // Leading 0x00 selects report ID 0 on Linux hidraw interrupt OUT reports.
    const pkt = Buffer.alloc(65);
    pkt[0] = 0x00;
    pkt.set(frame.subarray(0, 64), 1);

    const perMs = opts?.singleSend ? timeoutMs : Math.min(400, timeoutMs);
    const maxAttempts = opts?.singleSend ? 1 : Math.max(1, Math.ceil(timeoutMs / perMs));
    const readBuf = Buffer.alloc(65);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.fd === null) throw new Error("device closed");
      try {
        fs.writeSync(this.fd, pkt);
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        if (err.code === "ENODEV" || err.code === "EIO") {
          await this.close();
          throw new Error(`DSP disconnected (${err.code})`);
        }
        throw err;
      }

      const deadline = Date.now() + perMs;
      while (Date.now() < deadline) {
        if (this.fd === null) throw new Error("device closed");
        let n = 0;
        try {
          n = fs.readSync(this.fd, readBuf, 0, 65, null);
        } catch (e) {
          const err = e as NodeJS.ErrnoException;
          if (err.code === "EAGAIN" || err.code === "EWOULDBLOCK") {
            await delay(5);
            continue;
          }
          if (err.code === "ENODEV" || err.code === "EIO") {
            await this.close();
            throw new Error(`DSP disconnected (${err.code})`);
          }
          throw err;
        }
        if (n >= 8 && readBuf[0] === DLE && readBuf[1] === STX) {
          const copy = new Uint8Array(readBuf.subarray(0, n));
          for (const cb of this.listeners) cb(copy);
          const replyCode = copy[5] ?? 0;
          if (this.matchesRequest(reqCode, replyCode)) return copy;
        }
      }
    }

    throw new Error(`reply timeout for command 0x${reqCode.toString(16).padStart(2, "0")}`);
  }
}
