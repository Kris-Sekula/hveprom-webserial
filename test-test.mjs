// test-test.mjs — protocol + UI tests for the shipped hveprom-test.html,
// extracted-script style like test-fake.mjs / test-ui.mjs.
// Run: node test-test.mjs
import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const html = readFileSync(new URL("./hveprom-test.html", import.meta.url), "utf8");
assert.ok(!/<script[^>]+src=/.test(html), "external script");
assert.ok(!/<link\b/.test(html), "external stylesheet/link");
assert.ok(!/\bfetch\s*\(/.test(html), "fetch()");
assert.ok(html.includes("GNU General Public"), "GPL notice present");
const script = html.match(/<script id="hv-test-app">([\s\S]*?)<\/script>/)[1];

/* ---- protocol level ---- */
{
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, TextDecoder, performance });
  vm.runInContext(script, ctx);
  const { CMD, STATUS, SHIELDS, HvTestSession, validateVoltage, DEV } = ctx.HVTEST;

  // Test lists exactly as test_descriptions.c (MCM index 4 skipped).
  assert.deepEqual(Array.from(SHIELDS["270Xv2"].tests, t => t.index), [1, 2, 3, 4, 5, 6, 8, 9, 7]);
  assert.deepEqual(Array.from(SHIELDS["270Xv2"].tests, t => t.dev),
    ["C2708", "C2708", "C2708", "C2708", "C2708", "C2708", "TMS2716", "TMS2716", "C2708"]);
  assert.deepEqual(Array.from(SHIELDS["MCM6876Xv2"].tests, t => t.index), [1, 2, 3, 5, 6, 7]);
  assert.ok(SHIELDS["270Xv2"].tests.at(-1).isRead && SHIELDS["MCM6876Xv2"].tests.at(-1).isRead);
  // Key pin/voltage facts from the descriptions.
  const all = Object.values(SHIELDS).flatMap(s => s.tests.map(t => t.desc)).join("\n");
  for (const needle of ["21: VEE = -5V", "19: VDD = +12V", "18: VPP = +25.6V",
                        "20: CS/PE = +12V", "20: A10 = 0V", "24: VCC = +12V",
                        "20: G/VPP = +4.2V (+5V for V2 shield)", "20: G/VPP = +25V",
                        "21: A12 = 0V", "18: A11 = +5V", "[ 9] [10] [11] [13] [14] [15] [16] [17]"])
    assert.ok(all.includes(needle), "description contains: " + needle);
  // AA/55 patterns are complements on DQ lines.
  const aa = SHIELDS["MCM6876Xv2"].tests[3].desc, ff = SHIELDS["MCM6876Xv2"].tests[4].desc;
  assert.ok(aa.includes("13: DQ3 = +5V") && ff.includes("13: DQ3 = 0V"));
  assert.ok(aa.includes(" 9: DQ0 = 0V") && ff.includes(" 9: DQ0 = +5V"));

  assert.equal(validateVoltage(DEV.C2708, 12.0), null);
  assert.ok(validateVoltage(DEV.C2708, 13.0));
  assert.equal(validateVoltage(DEV.MCM6876X, 13.5), null);

  // Fake firmware for TEST / TEST_READ / MEASURE / RESET.
  const sent = [];
  const fake = {
    onBytes: null, readValue: 0xa5, startStatus: STATUS.OK,
    async write(bytes) {
      sent.push([...bytes]);
      const cmd = bytes[0];
      assert.equal(bytes[1], ~cmd & 0xff, "complement byte");
      const reply = b => queueMicrotask(() => this.onBytes(Uint8Array.from(b)));
      if (cmd === CMD.MEASURE_12V) { reply([cmd, 0]); reply([0x04, 0xb5]); }
      else if (cmd === CMD.TEST) reply([cmd, this.startStatus]);
      else if (cmd === CMD.TEST_READ) { reply([cmd, 0]); reply([this.readValue]); }
      else if (cmd === CMD.DEV_RESET) reply([cmd, 0]);
      else reply([cmd, STATUS.INVALID_COMMAND]);
    },
  };
  const s = new HvTestSession(fake, { timeoutMs: 400 });
  assert.equal(await s.measure12V(), 12.05);
  await s.test("TMS2716", 9);
  assert.deepEqual(sent.at(-1), [0x18, ~0x18 & 0xff, 0x0e, 9]);
  assert.equal(await s.testRead("C2708"), 0xa5);
  assert.deepEqual(sent.at(-1), [0x19, ~0x19 & 0xff, 0x02]);
  fake.startStatus = STATUS.INCORRECT_SWITCH_POSITION;
  await assert.rejects(s.test("C2708", 1), /selection switch/);
  fake.startStatus = STATUS.NO_HARDWARE;
  await assert.rejects(s.test("MCM6876X", 1), /No shield is attached/);
  await s.reset();
  console.log("ok - test-app protocol: lists, descriptions, TEST/TEST_READ wire bytes, errors");
}

/* ---- UI level ---- */
{
  class El {
    constructor(id) {
      this.id = id; this.value = ""; this.textContent = ""; this.innerHTML = "";
      this.disabled = false; this.checked = false; this.style = {}; this.scrollTop = 0;
      this.tagName = "DIV";
    }
    click() { return this.onclick && this.onclick(); }
  }
  const els = new Map();
  const documentStub = {
    getElementById(id) { if (!els.has(id)) els.set(id, new El(id)); return els.get(id); },
    addEventListener() {},
    createElement() { return new El("created"); },
  };
  const $ = id => documentStub.getElementById(id);
  $("shield").value = "270Xv2"; $("baud").value = "38400"; $("settle").value = "0";

  const fw = {
    enqueue: null, resets: 0, started: [], readValue: 0b10100101,
    send(b) { const x = Uint8Array.from(b); queueMicrotask(() => this.enqueue(x)); },
    write(bytes) {
      const cmd = bytes[0];
      if (cmd === 0x17) { this.send([cmd, 0]); this.send([0x04, 0xb5]); }
      else if (cmd === 0x18) { this.started.push([bytes[2], bytes[3]]); this.send([cmd, 0]); }
      else if (cmd === 0x19) { this.send([cmd, 0]); this.send([this.readValue]); }
      else if (cmd === 0x16) { this.resets++; this.send([cmd, 0]); }
      else this.send([cmd, 3]);
    },
  };
  const fakePort = {
    readable: new ReadableStream({ start(c) { fw.enqueue = b => c.enqueue(b); } }),
    writable: new WritableStream({ write(chunk) { fw.write(chunk); } }),
    async open() {}, async close() {},
    async setSignals() { throw new Error("setSignals must not be called"); },
  };
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    TextDecoder, performance, ReadableStream, WritableStream, Blob,
    URL: { createObjectURL: () => "blob:fake", revokeObjectURL() {} },
    document: documentStub,
    navigator: { serial: { requestPort: async () => fakePort } },
    window: { addEventListener() {} },
    location: { protocol: "file:" },
  });
  vm.runInContext(script, ctx);

  assert.match($("testTitle").textContent, /Test 1 of 9: Power-on rails/);
  assert.match($("desc").textContent, /21: VEE = -5V/);
  assert.equal($("startStop").disabled, true, "no start before connect");

  await $("connect").click();
  assert.match($("state").textContent, /connected at 38400 baud.*12\.05 V \(OK\)/);
  assert.equal($("secConnection").open, false, "Connection minimises once connected");
  assert.equal($("startStop").disabled, false);

  // Start test 1, then navigate (must stop+reset), walk to the read test.
  await $("startStop").click();
  assert.match($("status").textContent, /Test RUNNING/);
  assert.deepEqual(fw.started.at(-1), [0x02, 1]);
  const resetsBefore = fw.resets;
  await $("next").click();
  assert.ok(fw.resets > resetsBefore, "navigate stopped the test with a reset");
  assert.match($("testTitle").textContent, /Test 2 of 9/);
  assert.match($("status").textContent, /Test STOPPED/);
  for (let i = 0; i < 7; i++) await $("next").click();
  assert.match($("testTitle").textContent, /Test 9 of 9: Data pin read-back/);
  assert.equal($("next").disabled, true);

  // Read test: bits render from TEST_READ polls (0xa5 = DQ0,2,5,7 high).
  await $("startStop").click();
  await new Promise(r => setTimeout(r, 650));   // at least one 500 ms poll
  assert.match($("bits").innerHTML, /pin 9 · DQ0/);
  assert.equal(($("bits").innerHTML.match(/hl hi/g) || []).length, 4, "four H bits for 0xa5");
  await $("startStop").click();                  // stop
  assert.match($("status").textContent, /Test STOPPED/);

  // Shield switch: back to test 1 of 6, supply re-measured.
  $("shield").value = "MCM6876Xv2";
  await $("shield").onchange();
  assert.match($("testTitle").textContent, /Test 1 of 6: Power-on rails/);
  assert.match($("desc").textContent, /G\/VPP = \+4\.2V \(\+5V for V2 shield\)/);
  assert.equal($("startStop").disabled, false);

  await $("disconnect").click();
  assert.match($("state").textContent, /not connected/);
  assert.equal($("secConnection").open, true, "Connection reopens on disconnect");
  assert.equal($("startStop").disabled, true);
  console.log("ok - test-app UI: connect/probe, start, navigate-stops, read-back bits, shield switch, disconnect");
}
console.log("\nall hveprom-test tests passed");
