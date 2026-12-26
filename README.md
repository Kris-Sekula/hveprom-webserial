# HV EPROM Programmer + Hardware Test — WebSerial (single files)

**▶ Use it in your browser (no install):**
[Programmer app](https://kris-sekula.github.io/hveprom-webserial/hveprom.html) ·
[Hardware test app](https://kris-sekula.github.io/hveprom-webserial/hveprom-test.html)
— Chrome/Edge desktop, click Connect, pick the Arduino's serial port.
Or download either HTML file and open it locally; each is self-contained.

`hveprom.html` is a browser replacement for
[inaxeon/hvepromcmd](https://github.com/inaxeon/hvepromcmd) (Matthew Millman),
scoped to the two V2 shields:

- **270x V2** — 2704 (512 B), 2708 (1 KB), TMS2716 (2 KB), 100 fixed passes
- **MCM6876x V2** — MCM6876X (8 KB), hit-till-set + 5 rewrites by default

Other hvepromcmd devices (1702A, MCS48 family, 8755) are out of scope for
now. Hardware test mode is the separate single-file `hveprom-test.html`.

Bench-confirmed by Kris 2026-12-26: connection/probe, reading a 2708, and
programming an MCM68764 all worked. Blank-check-before-write defaults ON
at his request.

## Use

Sections are collapsible (click a heading): Connection starts open and
minimises itself once the programmer answers, Buffer starts minimised and
opens when a file loads or a read lands in it, and Operations sits directly
under Device. Collapsed headings still show live state (connection, device,
buffer source/size).


1. Open `hveprom.html` in Chrome/Edge desktop (double-click is fine; it is
   one self-contained file, no server, no install, no network loads).
   From `file://`, Chrome asks you to pick the port on every visit.
2. Power the programmer from its 12 V supply, fit the shield, insert chip.
3. **Connect…** → pick the Arduino's serial port. The page waits out the
   Arduino auto-reset (settle delay, default 1500 ms, adjustable) and then
   probes with Measure 12V, so "connected" means the firmware answered.
4. Pick the device, load a file (`.bin`; Intel HEX / S-record also work) or
   Read the device into the buffer, inspect/edit in the hex editor, then
   Blank check / Verify / Write.

Every operation measures the 12 V rail first and refuses out-of-range
(2704/2708: 11.5–<13.0 V; TMS2716/MCM6876X: 10.0–<14.0 V), and resets the
device afterwards — same as the C tool. Write asks for confirmation showing
device, buffer source + CRC32, pass mode and supply voltage. Cancel aborts
between 8-byte chunks and resynchronises on the reset ack.

Equivalents of the CLI flags: `-b` blank-check before write (on by default), `-v` verify
after write, `-n` passes, `-m` fixed-passes (uncheck hit-till-set),
`-r` rewrites, `-u` baud (9600/38400/115200, default 38400).

## Deliberate deviations from hvepromcmd

- The 2704/2708 voltage error message shows the range actually coded
  (11.50–<13.00 V); the C message says "Min=12.00V" but checks 11.5.
- Passes/rewrites are range-validated (the C tool accepts e.g. `-n -5`,
  which silently writes nothing and reports success).
- Intel HEX / S-record file loading added (C tool is `.bin` only);
  saving is always `.bin`.
- Cancel button, write confirmation, hex buffer editor, full session log
  download — browser-appropriate safety/visibility additions.
- Dual-socket status (0x01) is logged and the operation continues, exactly
  as the CLI does (it passes a NULL callback).
- After an error/cancel the reset ack is resynchronised by scanning past
  stray bytes; the C tool exits instead, a browser session lives on.

## Tests

Both harnesses extract the script from the shipped `hveprom.html`, so what
is tested is literally what you open:

```
node test-fake.mjs   # programmer protocol vs fake firmware: 14 tests
node test-ui.mjs     # programmer UI smoke vs fake WebSerial port + DOM stub
node test-test.mjs   # test-app protocol + UI (lists, descriptions, bits)
```

Covered: device table/defaults, voltage windows incl. boundaries, file
loading (bin pad/reject, HEX, S-record, checksums), measure, blank
blank/not-blank, read byte-exact with 1-byte RX splits, verify match +
first-mismatch early return, fixed-pass and hit-till-set writes (wire
args, chunk counts, stats), dual-socket status, all error-status messages,
bad ack vs timeout, cancel mid-write + reset resync, stale-RX flush,
connect/probe, write confirmation, device-default switching, disconnect.

Not covered (needs hardware): Arduino auto-reset/settle timing on a real
Mega, real shield switch/shield-detection errors, actual programming.

## Bench status

Confirmed on real hardware 2026-12-26 (connection, 2708 read, MCM68764
program). Still worth a first-run check on any new unit/shield: blank
check a known-programmed chip, diff a read against an `hvepromcmd` dump,
and watch the MCM6876X max-retries/total-writes stats.

## Hardware test app (`hveprom-test.html`)

Separate single file, same connect/settle/probe flow. Shield selector
(270Xv2: 9 tests incl. the two TMS2716 A10 tests; MCM6876Xv2: 6 tests,
index 4 skipped as in the original source), prev/next + spacebar/arrow
keys, start/stop with device reset on stop/navigate/shield-switch, the
verbatim meter-probe instructions, and a live H/L display (pins
9/10/11/13/14/15/16/17 = DQ0–DQ7) polling TEST_READ twice a second on
the data-pin read test. Supply is measured and validated on connect and
on shield change, as `target_test()` does at entry; Start stays disabled
until it is in range. Tests drive socket pins directly including +25 V
VPP — run with the socket empty unless the shield docs say otherwise.
Not yet bench-tested on hardware.

## Licence

GPLv2 or later, same as hvepromcmd. Original C code © Matthew Millman
(inaxeon@hotmail.com). No warranty — high voltages and irreplaceable
EPROMs: double-check device selection and switch position before writing.
