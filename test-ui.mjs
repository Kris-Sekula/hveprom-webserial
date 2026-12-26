// test-ui.mjs — drives the shipped hveprom.html UI code with a DOM stub and
// a fake WebSerial port + firmware. Run: node test-ui.mjs
import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const html = readFileSync(new URL("./hveprom.html", import.meta.url), "utf8");
const script = html.match(/<script id="hv-app">([\s\S]*?)<\/script>/)[1];

class El {
  constructor(id) {
    this.id = id; this.value = ""; this.textContent = ""; this.innerHTML = "";
    this.disabled = false; this.checked = false; this.style = {}; this.files = [];
    this.scrollTop = 0; this.tagName = "DIV"; this.classList = { contains: () => false };
  }
  querySelector() { return null; }
  closest() { return null; }
  focus() {}
  click() { return this.onclick && this.onclick(); }
}
const els = new Map();
const documentStub = {
  getElementById(id) { if (!els.has(id)) els.set(id, new El(id)); return els.get(id); },
  addEventListener() {},
  createElement() { return new El("created"); },
};
const $ = id => documentStub.getElementById(id);
// Pre-seed the values the real HTML markup would provide.
$("device").value = "2708"; $("baud").value = "38400"; $("settle").value = "0";
$("verifyAfter").checked = true;

/* Fake firmware behind a fake WebSerial port (streams, like Chrome). */
const fw = {
  data: new Uint8Array(0x2000).fill(0xff), mode: null, size: 0, offset: 0,
  chunkWrites: 0, resets: 0, enqueue: null,
  send(bytes) { const b = Uint8Array.from(bytes); queueMicrotask(() => this.enqueue(b)); },
  ack(cmd, status) { this.send([cmd, status]); },
  write(bytes) {
    const cmd = bytes[0];
    const sizes = { 0x01: 0x200, 0x02: 0x400, 0x0e: 0x800, 0x03: 0x2000 };
    if (cmd === 0x17) { this.ack(cmd, 0); this.send([0x04, 0xb5]); }        // 12.05 V
    else if (cmd === 0x16) { this.resets++; this.mode = null; this.ack(cmd, 0); }
    else if (cmd === 0x12 || cmd === 0x10 || cmd === 0x14) {
      this.size = sizes[bytes[2]]; this.offset = 0;
      this.mode = cmd === 0x12 ? "read" : cmd === 0x10 ? "write" : "blank";
      this.ack(cmd, 0);
    } else if (cmd === 0x13) {
      const n = Math.min(8, this.size - this.offset);
      this.ack(cmd, this.offset + n >= this.size ? 2 : 0);
      this.send(this.data.subarray(this.offset, this.offset + n));
      this.offset += n;
    } else if (cmd === 0x11) {
      this.chunkWrites++;
      const payload = bytes.subarray(2);
      for (let i = 0; i < payload.length; i++) this.data[this.offset + i] &= payload[i];
      this.offset += payload.length;
      const last = this.offset >= this.size;
      this.ack(cmd, last ? 2 : 0);
      if (last) this.send([1, 0, 0, 0x04, 0x00]);
    } else if (cmd === 0x15) {
      let bad = -1;
      for (let i = 0; i < this.size; i++) if (this.data[i] !== 0xff) { bad = i; break; }
      if (bad < 0) this.ack(cmd, 2);
      else { this.ack(cmd, 9); this.send([(bad >> 8) & 0xff, bad & 0xff, this.data[bad]]); }
    } else this.ack(cmd, 3);
  },
};
let openedWith = null;
const fakePort = {
  readable: new ReadableStream({ start(c) { fw.enqueue = b => c.enqueue(b); } }),
  writable: new WritableStream({ write(chunk) { fw.write(chunk); } }),
  async open(opts) { openedWith = opts; },
  async close() {},
  async setSignals() { throw new Error("setSignals must not be called"); },
};

let confirmText = null;
const ctx = vm.createContext({
  console, setTimeout, clearTimeout, TextDecoder, performance,
  ReadableStream, WritableStream, Blob,
  URL: { createObjectURL: () => "blob:fake", revokeObjectURL() {} },
  document: documentStub,
  navigator: { serial: { requestPort: async () => fakePort } },
  window: { addEventListener() {} },
  location: { protocol: "file:" },
  confirm: t => { confirmText = t; return true; },
  alert: t => { throw new Error("unexpected alert: " + t); },
});
vm.runInContext(script, ctx);

// Initial UI state: defaults applied, buffer sized to 2708, ops disabled.
assert.equal($("passes").value, 100);
assert.match($("bufInfo").textContent, /1024 bytes/);
assert.equal($("write").disabled, true);
// Section order + initial collapse state (2026-12-26 UX pass):
// Connection, Device, Operations, Buffer, Log; Buffer starts minimised.
const order = ["secConnection", "secDevice", "secOperations", "secBuffer", "secLog"]
  .map(id => html.indexOf(`id="${id}"`));
assert.ok(order.every((v, i) => i === 0 || v > order[i - 1]), "section order: " + order);
assert.match(html, /<details class="sec" id="secConnection" open>/);
assert.match(html, /<details class="sec" id="secBuffer">/, "Buffer starts minimised");

// Connect: opens 38400 8N1 no flow control, probes, reports supply.
await $("connect").click();
assert.equal(openedWith.baudRate, 38400);
assert.equal(openedWith.flowControl, "none");
assert.match($("state").textContent, /connected at 38400 baud.*12\.05 V \(OK for 2708\)/);
assert.equal($("write").disabled, false);
assert.equal($("secConnection").open, false, "Connection minimises once connected");

// Blank check on a blank device.
await $("blank").click();
assert.match($("result").textContent, /OK — Device is blank/);

// Read into buffer.
await $("read").click();
assert.match($("result").textContent, /OK — Read 1024 bytes/);
assert.match($("bufInfo").textContent, /read from 2708: 1024 bytes/);
assert.equal($("secBuffer").open, true, "Buffer opens when a read lands in it");
assert.match($("bufSummary").textContent, /read from 2708 · 1024 bytes/);

// Write (2 passes for speed) with verify-after; confirm dialog shows the plan.
$("passes").value = "2";
await $("write").click();
assert.match(confirmText, /Write 2708 \(1024 bytes, 270x V2 shield\)/);
assert.match(confirmText, /2 fixed pass\(es\)/);
assert.match(confirmText, /WARNING: the buffer is all 0xFF/);
assert.match($("result").textContent, /OK — Write successful.*Verify successful/);
assert.equal(fw.chunkWrites, 2 * (0x400 / 8));

// Measure standalone.
await $("measure").click();
assert.match($("result").textContent, /Target supply voltage: 12\.05 V/);

// Device switch to MCM6876X: defaults flip to hit-till-set + 5 rewrites,
// buffer resizes to 8 KB.
$("device").value = "MCM6876X";
$("device").onchange();
assert.equal($("hit").checked, true);
assert.equal($("rewrites").value, 5);
assert.equal($("passes").disabled, true, "hit-till-set forces one pass");
assert.match($("bufInfo").textContent, /8192 bytes/);

// Disconnect resets the device and disables ops.
await $("disconnect").click();
assert.match($("state").textContent, /not connected/);
assert.equal($("secConnection").open, true, "Connection reopens on disconnect");
assert.equal($("write").disabled, true);
assert.ok(fw.resets >= 5, "reset after every op + disconnect, got " + fw.resets);

console.log("ok - UI smoke: connect/probe, blank, read, write+verify, measure, device defaults, disconnect");
