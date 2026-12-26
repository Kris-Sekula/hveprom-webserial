// test-fake.mjs — runs the script extracted from the SHIPPED hveprom.html
// against a fake Arduino firmware implementing the pgm.c protocol.
// Run: node test-fake.mjs
import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const html = readFileSync(new URL("./hveprom.html", import.meta.url), "utf8");

// Single-file guarantees: no external loads of any kind.
assert.ok(!/<script[^>]+src=/.test(html), "external script");
assert.ok(!/<link\b/.test(html), "external stylesheet/link");
assert.ok(!/\bfetch\s*\(/.test(html), "fetch()");
assert.ok(!/^\s*import\s/m.test(html), "ES import");
assert.ok(html.includes("GNU General Public"), "GPL notice present");
assert.ok(/id="blankBefore" type="checkbox" checked/.test(html), "blank-check before write defaults ON (Kris, 2026-12-26)");

const m = html.match(/<script id="hv-app">([\s\S]*?)<\/script>/);
assert.ok(m, "app script found");
const ctx = vm.createContext({ console, setTimeout, clearTimeout, TextDecoder, performance });
vm.runInContext(m[1], ctx);
const { CMD, STATUS, DEVICES, HvSession, validateVoltage, loadFileBytes, crc32 } = ctx.HV;
assert.ok(HvSession && DEVICES, "HV exports present");

/* Fake firmware: speaks cmd/~cmd -> ack/status, 8-byte chunks, exactly as
   pgm.c expects. Options inject the interesting failure modes. */
class FakeFirmware {
  constructor(opts = {}) {
    this.opts = opts;
    this.volts = opts.volts ?? 12.05;
    this.data = new Uint8Array(0x2000).fill(0xff);   // device contents (max size)
    if (opts.data) this.data.set(opts.data);
    this.onBytes = null;
    this.mode = null;        // 'read' | 'write' | 'blank'
    this.devSize = 0; this.offset = 0;
    this.startWriteArgs = null;
    this.chunkWrites = 0; this.chunkReads = 0; this.resets = 0;
    this.silent = !!opts.silent;
  }
  _send(bytes, delayOverride) {
    if (this.silent) return;
    const b = Uint8Array.from(bytes);
    const deliver = () => {
      if (this.opts.splitRx) {           // 1-byte pieces, like a real USB-serial link
        for (const x of b) this.onBytes(Uint8Array.of(x));
      } else this.onBytes(b);
    };
    const d = delayOverride ?? this.opts.delayMs;
    if (d) setTimeout(deliver, d);
    else queueMicrotask(deliver);
  }
  _ack(cmd, status, delay) { this._send([cmd, status], delay); }
  async write(bytes) {
    const cmd = bytes[0];
    assert.equal(bytes[1], ~cmd & 0xff, "command complement byte");
    switch (cmd) {
      case CMD.MEASURE_12V: {
        this._ack(cmd, STATUS.OK);
        const cv = Math.round(this.volts * 100);
        this._send([(cv >> 8) & 0xff, cv & 0xff]);
        break;
      }
      case CMD.DEV_RESET:
        this.resets++; this.mode = null;
        // With strayOnCancel, hold the reset ack back so the stray chunk
        // ack lands first — the case reset({resync}) exists for.
        this._ack(cmd, STATUS.OK, this.opts.strayOnCancel ? 80 : undefined);
        break;
      case CMD.START_READ: case CMD.START_WRITE: case CMD.START_BLANK_CHECK: {
        const dev = Object.values(DEVICES).find(d => d.code === bytes[2]);
        assert.ok(dev, "known device code " + bytes[2]);
        this.devSize = dev.size; this.offset = 0;
        this.mode = cmd === CMD.START_READ ? "read" : cmd === CMD.START_WRITE ? "write" : "blank";
        if (cmd === CMD.START_WRITE) this.startWriteArgs = { hit: bytes[3], rewrites: bytes[4] };
        if (this.opts.startStatus !== undefined) this._ack(cmd, this.opts.startStatus);
        else this._ack(cmd, this.opts.dualSocket ? STATUS.PROCEED_DUAL_SOCKET : STATUS.OK);
        break;
      }
      case CMD.READ_CHUNK: {
        assert.equal(this.mode, "read");
        this.chunkReads++;
        const n = Math.min(8, this.devSize - this.offset);
        const last = this.offset + n >= this.devSize;
        this._ack(cmd, last ? STATUS.COMPLETE : STATUS.OK);
        this._send(this.data.subarray(this.offset, this.offset + n));
        this.offset += n;
        break;
      }
      case CMD.WRITE_CHUNK: {
        assert.equal(this.mode, "write");
        this.chunkWrites++;
        const payload = bytes.subarray(2);
        // EPROM semantics: bits only go 1 -> 0.
        for (let i = 0; i < payload.length; i++)
          this.data[this.offset + i] &= payload[i];
        this.offset += payload.length;
        const last = this.offset >= this.devSize;
        if (this.opts.strayOnCancel && this.chunkWrites === this.opts.strayOnCancel) {
          // Simulate: ack arrives late, after the host has given up and sent reset.
          setTimeout(() => this._ack(cmd, STATUS.OK), 30);
        } else this._ack(cmd, last ? STATUS.COMPLETE : STATUS.OK);
        if (last) this._send([this.opts.maxWrites ?? 3, 0, 0, 0x10, 0x00]); // stats: max=3 total=4096
        break;
      }
      case CMD.BLANK_CHECK: {
        assert.equal(this.mode, "blank");
        let bad = -1;
        for (let i = 0; i < this.devSize; i++) if (this.data[i] !== 0xff) { bad = i; break; }
        if (bad < 0) this._ack(cmd, STATUS.COMPLETE);
        else {
          this._ack(cmd, STATUS.NOT_BLANK);
          this._send([(bad >> 8) & 0xff, bad & 0xff, this.data[bad]]);
        }
        break;
      }
      default:
        this._ack(cmd, STATUS.INVALID_COMMAND);
    }
  }
}

function makeSession(fakeOpts = {}, sessOpts = {}) {
  const fake = new FakeFirmware(fakeOpts);
  const traces = [];
  const session = new HvSession(fake, { trace: s => traces.push(s), timeoutMs: 400, ...sessOpts });
  return { fake, session, traces };
}
let passed = 0;
async function test(name, fn) {
  await fn(); passed++; console.log("ok -", name);
}

/* ---- device table / defaults (main.c) ---- */
await test("device table: sizes, codes, defaults", () => {
  assert.equal(DEVICES["2704"].size, 0x200); assert.equal(DEVICES["2704"].code, 0x01);
  assert.equal(DEVICES["2708"].size, 0x400); assert.equal(DEVICES["2708"].code, 0x02);
  assert.equal(DEVICES["TMS2716"].size, 0x800); assert.equal(DEVICES["TMS2716"].code, 0x0e);
  assert.equal(DEVICES["MCM6876X"].size, 0x2000); assert.equal(DEVICES["MCM6876X"].code, 0x03);
  for (const k of ["2704", "2708", "TMS2716"]) {
    assert.equal(DEVICES[k].defaultPasses, 100, k + " passes");
    assert.equal(DEVICES[k].hitTillSet, false, k + " hit");
  }
  assert.equal(DEVICES["MCM6876X"].defaultPasses, 1);
  assert.equal(DEVICES["MCM6876X"].hitTillSet, true);
  assert.equal(DEVICES["MCM6876X"].defaultRewrites, 5);
  assert.equal(Object.keys(DEVICES).length, 4, "only the two V2 shields' devices");
});

await test("voltage windows incl. boundaries (target_measure_12v)", () => {
  const d2708 = DEVICES["2708"], dTms = DEVICES["TMS2716"], dMcm = DEVICES["MCM6876X"];
  assert.ok(validateVoltage(d2708, 11.49)); assert.equal(validateVoltage(d2708, 11.5), null);
  assert.equal(validateVoltage(d2708, 12.99), null); assert.ok(validateVoltage(d2708, 13.0));
  assert.ok(validateVoltage(dTms, 9.99)); assert.equal(validateVoltage(dTms, 10.0), null);
  assert.equal(validateVoltage(dMcm, 13.99), null); assert.ok(validateVoltage(dMcm, 14.0));
  assert.match(validateVoltage(d2708, 9.0), /11\.50V to <13\.00V/);
});

await test("file loading: bin pad/reject, Intel HEX, S-record", () => {
  const d = DEVICES["2708"];
  const r = loadFileBytes(Uint8Array.of(1, 2, 3), "x.bin", d);
  assert.equal(r.data.length, 0x400); assert.deepEqual([...r.data.slice(0, 4)], [1, 2, 3, 0xff]);
  assert.throws(() => loadFileBytes(new Uint8Array(0x401), "x.bin", d), /too large/);
  // :04000000DEADBEEFC4  (checksum: 04+DE+AD+BE+EF = 0x23C -> C4)
  const h = loadFileBytes(new TextEncoder().encode(":04000000DEADBEEFC4\n:00000001FF\n"), "x.hex", d);
  assert.deepEqual([...h.data.slice(0, 4)], [0xde, 0xad, 0xbe, 0xef]);
  assert.throws(() => loadFileBytes(new TextEncoder().encode(":04000000DEADBEEF00\n"), "x.hex", d), /checksum/);
  assert.throws(() => loadFileBytes(new TextEncoder().encode(":02040000AABB95\n"), "x.hex", d), /exceeds/);
  const s = loadFileBytes(new TextEncoder().encode("S1050000AABB95\nS9030000FC\n"), "x.s19", d);
  assert.deepEqual([...s.data.slice(0, 2)], [0xaa, 0xbb]);
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

/* ---- protocol against fake firmware ---- */
await test("measure 12V", async () => {
  const { session } = makeSession({ volts: 12.34 });
  assert.equal(await session.measure12V(), 12.34);
});

await test("blank check: blank and not-blank offset/data", async () => {
  const a = makeSession();
  assert.equal((await a.session.blankCheck(DEVICES["2708"])).blank, true);
  const data = new Uint8Array(0x400).fill(0xff); data[0x123] = 0x5a;
  const b = makeSession({ data });
  const nb = await b.session.blankCheck(DEVICES["2708"]);
  assert.equal(nb.blank, false); assert.equal(nb.offset, 0x123); assert.equal(nb.data, 0x5a);
});

await test("read 2708 with split RX + progress, byte-exact", async () => {
  const pattern = Uint8Array.from({ length: 0x400 }, (_, i) => (i * 37 + 11) & 0xff);
  const { fake, session } = makeSession({ data: pattern, splitRx: true });
  const seen = [];
  const { data } = await session.read(DEVICES["2708"], { progress: (d, t) => seen.push([d, t]) });
  assert.deepEqual(Array.from(data), Array.from(pattern));
  assert.equal(fake.chunkReads, 0x400 / 8);
  assert.deepEqual(seen[0], [0, 0x400]); assert.deepEqual(seen.at(-1), [0x400, 0x400]);
});

await test("verify: match, and first-mismatch early return + reset", async () => {
  const pattern = Uint8Array.from({ length: 0x800 }, (_, i) => i & 0xff);
  const a = makeSession({ data: pattern });
  assert.equal((await a.session.read(DEVICES["TMS2716"], { verifyBuffer: pattern })).matches, true);

  const wrong = Uint8Array.from(pattern); wrong[0x41] ^= 0xff;
  const b = makeSession({ data: pattern });
  const r = await b.session.read(DEVICES["TMS2716"], { verifyBuffer: wrong });
  assert.equal(r.matches, false); assert.equal(r.offset, 0x41);
  assert.equal(r.file, wrong[0x41]); assert.equal(r.device, pattern[0x41]);
  assert.ok(b.fake.chunkReads < 0x800 / 8, "stopped early like pgm_read");
  await b.session.reset();                    // UI wrapper always resets
  assert.equal(b.fake.resets, 1);
  // session still usable afterwards
  assert.equal(await b.session.measure12V(), 12.05);
});

await test("write 2704 fixed passes: chunk count, contents, stats", async () => {
  const { fake, session } = makeSession();
  const buf = Uint8Array.from({ length: 0x200 }, (_, i) => (i * 13) & 0xff);
  for (let pass = 0; pass < 3; pass++) {
    const stats = await session.writePass(DEVICES["2704"], buf,
      { pass, passes: 3, hitTillSet: false, rewrites: 0 });
    assert.equal(stats.maxWritesPerByte, 3);
    assert.equal(stats.totalWrites, 4096);
  }
  assert.equal(fake.chunkWrites, 3 * (0x200 / 8));
  assert.deepEqual(Array.from(fake.data.subarray(0, 0x200)), Array.from(buf));
  assert.equal(fake.startWriteArgs.hit, 0); assert.equal(fake.startWriteArgs.rewrites, 0);
});

await test("write MCM6876X hit-till-set args on the wire", async () => {
  const { fake, session } = makeSession();
  const buf = new Uint8Array(0x2000).fill(0xa5);
  const pcts = [];
  await session.writePass(DEVICES["MCM6876X"], buf,
    { pass: 0, passes: 1, hitTillSet: true, rewrites: 5,
      progress: (p, ps, done, total) => pcts.push(done / total) });
  assert.equal(fake.startWriteArgs.hit, 1); assert.equal(fake.startWriteArgs.rewrites, 5);
  assert.equal(fake.chunkWrites, 0x2000 / 8);
  assert.equal(pcts.at(-1), 1);
  assert.ok(pcts.every((v, i) => i === 0 || v >= pcts[i - 1]), "progress monotonic");
});

await test("dual-socket status: logged, operation continues", async () => {
  const { session, traces } = makeSession({ dualSocket: true });
  const { data } = await session.read(DEVICES["2704"]);
  assert.equal(data.length, 0x200);
  assert.ok(traces.some(t => t.includes("PROCEED_DUAL_SOCKET")));
});

await test("error statuses map to hvepromcmd messages", async () => {
  for (const [status, re] of [
    [STATUS.NO_HARDWARE, /No shield is attached/],
    [STATUS.INCORRECT_HARDWARE, /shield attached .* does not support this device/],
    [STATUS.INCORRECT_SWITCH_POSITION, /selection switch/],
    [STATUS.MAX_RETRIES_EXCEEDED, /maximum number of attempts/],
    [STATUS.NOT_SUPPORTED, /does not support this device/],
  ]) {
    const { session } = makeSession({ startStatus: status });
    await assert.rejects(session.blankCheck(DEVICES["2708"]), re);
  }
});

await test("bad ack and timeout are distinct errors", async () => {
  const badPort = { onBytes: null, async write() { queueMicrotask(() => this.onBytes(Uint8Array.of(0x99, 0x00))); } };
  const s1 = new HvSession(badPort, { timeoutMs: 400 });
  await assert.rejects(s1.measure12V(), /protocol error/);

  const { session } = makeSession({ silent: true }, { timeoutMs: 120 });
  await assert.rejects(session.measure12V(), /Timed out/);
});

await test("cancel mid-write, then reset resync discards stray ack", async () => {
  const { fake, session, traces } = makeSession({ strayOnCancel: 4, delayMs: 5 });
  const buf = new Uint8Array(0x800).fill(0x3c);
  const writing = session.writePass(DEVICES["TMS2716"], buf, {
    progress: (p, ps, done) => { if (done >= 24) setTimeout(() => session.requestCancel(), 12); },
  });
  await assert.rejects(writing, /Cancelled during write/);
  await session.reset({ resync: true });      // stray WRITE_CHUNK ack lands in here
  assert.ok(traces.some(t => t.includes("discarded")), "stray bytes discarded+logged: " + traces.join(" | "));
  assert.equal(await session.measure12V(), 12.05, "session recovered");
  assert.ok(fake.chunkWrites < 0x800 / 8, "write actually stopped");
});

await test("stale rx flushed by beginOp", async () => {
  const { session, traces } = makeSession();
  session.feed(Uint8Array.of(0xde, 0xad));
  session.beginOp();
  assert.ok(traces.some(t => t.includes("stale rx")));
  assert.equal(await session.measure12V(), 12.05);
});

console.log(`\n${passed} tests passed`);
