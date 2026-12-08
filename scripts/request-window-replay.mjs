#!/usr/bin/env node
// Replays person requests through DuoBridge's own relay calls (dist/device/relay.js, as
// await-human, posture and test run make them) into a request window of its own, and saves a PNG
// of that window after each step: every kind of step, each state (asked, banner on the phone,
// done, partly, blocked, timed out, ended without an answer), a clarification, two devices at
// once, lines out of order and twice. No device, simulator or network: DUOBRIDGE_HOME is a folder
// of its own, so the owner's config, relay and window aren't touched.
//
// Usage: npm run build && npm run window:build &&
//   node scripts/request-window-replay.mjs --out DIR [--appearance light|dark] [--reduce-motion] [--only a,b]
//   node scripts/request-window-replay.mjs --launch-only   (DuoBridge opens the window itself; no PNGs)
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const out = resolve(value("--out") ?? join(root, "build", "request-window-replay"));
const only = value("--only")?.split(",") ?? null;

const home = mkdtempSync(join(tmpdir(), "duobridge-window-replay-"));
process.env.DUOBRIDGE_HOME = home;
process.env.DUOBRIDGE_REQUEST_WINDOW = "1";
process.env.DUOBRIDGE_RELAY = join(home, "relay.txt");
const relay = await import("../dist/device/relay.js");
const rw = await import("../dist/device/request-window.js");
const { requestText } = await import("../dist/device/human.js");
const { helperRequestWords, helperRequestKind } = await import("../dist/device/testrun.js");

const app = rw.windowApp();
const exe = join(app, "Contents", "MacOS", "DuoBridgeRequests");
if (!existsSync(exe)) {
  console.error(`not built: ${app} (npm run window:build)`);
  process.exit(1);
}
const dir = rw.eventsDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const instances = () => spawnSync("pgrep", ["-f", `DuoBridgeRequests --dir ${dir}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
const stopAll = () => {
  for (const pid of instances()) spawnSync("kill", [pid]);
};

// The devices: the owner's Duo and another iPhone, by their config labels; a simulator, whose
// requests never reach the window.
const duo = { kind: "physical", foldable: true, label: "duo", name: "hidden" };
const phone = { kind: "physical", foldable: false, label: "phone-2", name: "hidden" };
const sim = { kind: "simulator", foldable: true, name: "duobridge-e2e iPhone Duo" };

if (flag("--launch-only")) {
  // DuoBridge opens the window with `open -g` on a request, if it isn't open.
  stopAll();
  const n = relay.ask(requestText("fold", duo).replace(/\.$/, ""), { kind: "fold", device: duo, timeoutS: 180 });
  let seen = [];
  for (let i = 0; i < 20 && !seen.length; i++) {
    await sleep(500);
    seen = instances();
  }
  relay.done(n, "folded at 0°, cover panel active, seen after 4 s", "done");
  console.log(seen.length ? `opened by DuoBridge's own request: ${seen.length} window process(es)` : "NOT opened");
  await sleep(1500);
  stopAll();
  await sleep(500);
  console.log(`feed after quit: ${existsSync(rw.eventsFile()) ? "kept (unexpected)" : "deleted"}`);
  rmSync(home, { recursive: true, force: true });
  process.exit(seen.length ? 0 : 1);
}

mkdirSync(out, { recursive: true });
mkdirSync(dir, { recursive: true });
stopAll();
const extra = [...(value("--appearance") ? ["--appearance", value("--appearance")] : []), ...(flag("--reduce-motion") ? ["--reduce-motion"] : [])];
const window = spawn(exe, ["--dir", dir, "--snapshots", out, "--stay", ...extra], { stdio: "ignore" });
await sleep(1500);

const raw = (o) => appendFileSync(rw.eventsFile(), `${JSON.stringify({ v: 1, at: Date.now(), pid: process.pid, ...o })}\n`);
const suffix = value("--appearance") === "dark" ? "-dark" : flag("--reduce-motion") ? "-still" : "";
const shots = [];
/** Asks the window for a PNG of itself and waits until it is written (at most 10 s). */
async function snap(name, progress = 0.55) {
  if (only && !only.includes(name)) return;
  const file = join(out, `${name}${suffix}.png`);
  rmSync(file, { force: true });
  raw({ t: "snapshot", name: `${name}${suffix}`, progress });
  for (let i = 0; i < 50 && !existsSync(file); i++) await sleep(200);
  shots.push(`${existsSync(file) ? "saved" : "MISSING"} ${file}`);
}
const ask = (action, device, extra = {}) => relay.ask(requestText(action, device, extra.message).replace(/\.$/, ""), { kind: action, device, timeoutS: 180, ...extra });

// 1. Fold: asked, the banner on the phone, done.
let n = ask("fold", duo);
await snap("01-fold-asked");
rw.banner(n, "posted");
await snap("02-fold-on-phone");
relay.done(n, "folded at 0°, cover panel active, seen after 6 s", "done");
await snap("03-fold-done");
// 2. Unfold, seen only as opened (no hinge reading): partly.
n = ask("unfold", duo);
rw.banner(n, "posted");
await snap("04-unfold", 0.5);
relay.done(n, "opened (inner screen active); whether it is flat can't be read on this OS, seen after 9 s", "opened-only");
// 3. Half-open, which times out.
n = ask("half-open", duo);
rw.banner(n, "unconfirmed");
await snap("05-half-open", 0.8);
relay.blocked(n, "not seen within 180 s; last reading: part open at 160°", true);
await snap("06-half-open-timed-out");
// 4. Turns of the open Duo, with a clarification.
n = ask("rotate-upright", duo);
rw.banner(n, "posted");
await snap("07-upright", 0.5);
relay.reask(n, "Turned, but the Duo is at 120°, not flat. Please open it fully again, flat like a tablet, and don't bend it");
await snap("08-upright-clarified", 0.5);
relay.done(n, "upright: inner panel active, held portrait, panel rot0, hinge 178°, seen after 21 s", "done");
n = ask("rotate-back", duo);
await snap("09-turn-back", 0.5);
relay.done(n, "turned back: unfolded, held landscape-right, panel rot90, seen after 8 s", "done");
// 5. A test run's turn of the closed Duo (the helper's words and kind).
const helper = { id: "t1", action: "rotate", orientation: "landscapeLeft", folded: true, timeoutSeconds: 90 };
n = relay.ask(helperRequestWords(helper, duo), { ...helperRequestKind(helper, duo), device: duo, timeoutS: 90 });
rw.banner(n, "seen");
await snap("10-closed-turn", 0.5);
relay.done(n, "turned wide (closed), seen after 7 s", "done");
// 6. Lock, unlock, a system prompt, the cable.
n = ask("lock", duo);
await snap("11-lock", 0.5);
relay.done(n, "locked, seen after 3 s", "done");
n = ask("unlock", duo);
await snap("12-unlock", 0.4);
relay.done(n, "unlocked, seen after 5 s", "done");
n = ask("allow-notifications", phone);
await snap("13-allow-prompt", 0.6);
relay.done(n, "notifications authorized, seen after 4 s", "done");
n = ask("plug-in", phone);
await snap("14-plug-in", 0.5);
relay.blocked(n, "the runner stopped answering and couldn't be restarted (no tunnel); nothing can confirm the step; last reading: connected over localNetwork", false);
await snap("15-plug-in-blocked");
n = ask("unplug", phone);
await snap("16-unplug", 0.5);
relay.done(n, "connected over localNetwork, seen after 6 s", "done");
// 7. Anything else: "do this on the phone"; only the person's word.
n = ask("other", duo, { message: "Press the volume up button twice" });
await snap("17-other", 0.5);
relay.done(n, "the person said it's done (not observed), seen after 12 s", "confirmed-by-person");
// 8. Two phones at once (the other's request from another process, numbered from 1 too), while
// an e2e run asks a simulator: that one never shows.
n = ask("fold", duo);
rw.banner(n, "posted");
const simN = ask("unfold", sim, { quiet: true });
raw({ t: "ask", id: "other-process-1", n: 1, text: requestText("rotate-upright", phone).replace(/\.$/, ""), kind: "rotate-upright",
  device: { label: phone.label, foldable: false, simulator: false }, timeoutS: 90, pid: process.pid });
await snap("18-two-phones", 0.5);
raw({ t: "done", id: "other-process-1", n: 1, text: "turned wide, seen after 4 s", state: "done" });
relay.done(simN, "open flat at 180°", "done");
relay.done(n, "folded at 0°, cover panel active, seen after 11 s", "done");
// 9. Out of order and twice: a result before its request, then both read again.
raw({ t: "done", id: "late-1", n: 7, text: "open flat at 180°, inner panel active, seen after 5 s", state: "done" });
raw({ t: "ask", id: "late-1", n: 7, text: requestText("unfold", duo).replace(/\.$/, ""), kind: "unfold", device: { label: "duo", foldable: true, simulator: false }, timeoutS: 180 });
raw({ t: "ask", id: "late-1", n: 7, text: requestText("unfold", duo).replace(/\.$/, ""), kind: "unfold", device: { label: "duo", foldable: true, simulator: false }, timeoutS: 180 });
raw({ t: "done", id: "late-1", n: 7, text: "open flat at 180°, inner panel active, seen after 5 s", state: "done" });
// 10. A request whose process ended without a word (Ctrl-C before the clear): ended by the window.
const dead = spawnSync("/usr/bin/true").pid;
raw({ t: "ask", id: "gone-1", n: 8, text: requestText("unfold", duo).replace(/\.$/, ""), kind: "unfold", device: { label: "duo", foldable: true, simulator: false }, timeoutS: 180, pid: dead });
await sleep(2600);
await snap("19-history");
// 11. A long free-text request beside another: the panel stops at the screen and scrolls.
n = ask("other", duo, { message: "Before the next step, " + "check that the phone's screen shows the recipe list, that no sheet or alert is over it, and that the battery is above 20 percent. ".repeat(5).trim() });
const m = ask("half-open", duo, { angle: 45, message: "Aim for about 45°" });
await snap("20-long-text-scrolls", 0.5);
relay.done(m, "part open at 47°, seen after 9 s", "done");
relay.blocked(n, "not seen within 180 s; last reading: no reading", true);

window.kill();
await sleep(500);
stopAll();
const relayLines = readFileSync(process.env.DUOBRIDGE_RELAY, "utf8").trim().split("\n");
const wellFormed = relayLines.every((l) => /^(ASK|DONE|BLOCKED)\|\d+\|[^|]+$|^INFO\|[^|]+$/.test(l));
console.log(shots.join("\n"));
console.log(`relay file: ${relayLines.length} lines, ${wellFormed ? "all in the relay's own format, nothing added" : "MALFORMED"}`);
console.log(`feed after quit: ${existsSync(rw.eventsFile()) ? "kept (unexpected)" : "deleted"}`);
rmSync(home, { recursive: true, force: true });
process.exit(shots.every((s) => s.startsWith("saved")) && wellFormed ? 0 : 1);
