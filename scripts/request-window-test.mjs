#!/usr/bin/env node
// The request window's feed (src/device/request-window.ts), without the window: when it is written
// and when not, that a simulator's requests never reach it, that the angle asked is the one
// posture passes, that a request's lines share one id, and (in child processes, the window's
// opening stubbed) that what a run prints, relays and returns is the same byte for byte with the
// feed off, on, or unwritable. Part of npm test.
// Usage: npm run build && node scripts/request-window-test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = mkdtempSync(join(tmpdir(), "duobridge-window-feed-"));
process.env.DUOBRIDGE_HOME = home;
delete process.env.DUOBRIDGE_REQUEST_WINDOW;
process.env.DUOBRIDGE_RELAY = join(home, "relay.txt");
// A stand-in for the built app: only its presence is checked; the asks in this process are quiet, so nothing is opened.
const fakeApp = join(home, "DuoBridge Requests.app");
mkdirSync(fakeApp);
process.env.DUOBRIDGE_REQUEST_WINDOW_APP = fakeApp;

const relay = await import("../dist/device/relay.js");
const rw = await import("../dist/device/request-window.js");
const { windowMeta } = await import("../dist/device/human.js");
const { personAction, personAngle } = await import("../dist/device/posture.js");
const feed = () => (existsSync(rw.eventsFile()) ? readFileSync(rw.eventsFile(), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const relayText = () => readFileSync(process.env.DUOBRIDGE_RELAY, "utf8");
let count = 0;
const test = async (name, fn) => {
  await fn();
  count++;
  console.log(`ok - ${name}`);
};
const duo = { kind: "physical", foldable: true, label: "duo", name: "Someone’s iPhone" };
const sim = { kind: "simulator", foldable: true, name: "duobridge-e2e iPhone Duo" };

await test("off while DUOBRIDGE_HOME is set (tests), unless DUOBRIDGE_REQUEST_WINDOW=1", () => {
  assert.equal(rw.windowOn(), false);
  relay.ask("Please fold the Duo fully closed", { kind: "fold", device: duo, quiet: true });
  assert.equal(existsSync(rw.eventsFile()), false);
});

process.env.DUOBRIDGE_REQUEST_WINDOW = "1";

await test("the relay's lines are the same with or without the window's fields", () => {
  rmSync(process.env.DUOBRIDGE_RELAY, { force: true });
  const a = relay.ask("Please fold the Duo fully closed", { kind: "fold", device: duo, timeoutS: 180, quiet: true });
  relay.reask(a, "The Duo was closed instead");
  relay.info("Hold it still");
  relay.done(a, "folded at 0°, seen after 6 s", "done");
  const b = relay.ask("Please lock the Duo", { kind: "lock", quiet: true });
  relay.blocked(b, "not seen within 180 s", true);
  relay.info("ready");
  assert.equal(relayText(), [
    "ASK|1|Please fold the Duo fully closed",
    "ASK|1|The Duo was closed instead",
    "INFO|Hold it still",
    "DONE|1|folded at 0°, seen after 6 s",
    "ASK|2|Please lock the Duo",
    "BLOCKED|2|not seen within 180 s",
    "INFO|ready",
    "",
  ].join("\n"));
});

await test("the feed: one id per request, its kind, the device by label (never its own name), the outcome; INFO only while one is open", () => {
  const lines = feed();
  assert.deepEqual(lines.map((l) => l.t), ["ask", "reask", "info", "done", "ask", "blocked"]);
  assert.ok(lines.every((l) => l.v === 1 && typeof l.at === "number" && l.pid === process.pid));
  const [ask, reask, , done, ask2, blocked] = lines;
  assert.equal(ask.kind, "fold");
  assert.deepEqual(ask.device, { label: "duo", foldable: true, simulator: false });
  assert.equal(ask.timeoutS, 180);
  assert.equal(ask.quiet, true);
  assert.ok(!JSON.stringify(lines).includes("Someone"), "a phone's own name never goes in");
  assert.equal(reask.id, ask.id);
  assert.equal(done.id, ask.id);
  assert.equal(done.state, "done");
  assert.notEqual(ask2.id, ask.id);
  assert.equal(blocked.id, ask2.id);
  assert.equal(blocked.timedOut, true);
  assert.equal(ask2.device, undefined, "no device given, none written");
});

await test("a banner line carries its request's id", () => {
  const n = relay.ask("Please unfold the Duo", { kind: "unfold", quiet: true });
  rw.banner(n, "posted");
  const lines = feed();
  assert.equal(lines.at(-1).t, "banner");
  assert.equal(lines.at(-1).id, lines.at(-2).id);
  assert.equal(lines.at(-1).state, "posted");
  relay.done(n, "open flat", "done");
});

await test("a simulator's requests write nothing: not the ask, its clarification, banner, ending or INFO; a simulator's name never goes in", () => {
  const before = feed().length;
  const n = relay.ask("Please fold the Duo fully closed", { kind: "fold", device: sim, timeoutS: 20, quiet: true });
  relay.reask(n, "The Duo was closed instead");
  rw.banner(n, "posted");
  relay.info("If a Focus is on …");
  relay.done(n, "folded at 0°", "done");
  const m = relay.ask("Please open the Duo fully flat", { kind: "unfold", device: sim, quiet: true });
  relay.blocked(m, "not seen within 20 s", true);
  assert.equal(feed().length, before);
  assert.ok(!readFileSync(rw.eventsFile(), "utf8").includes("duobridge-e2e"));
  // A phone without a label: by its kind, never its name.
  relay.ask("y", { kind: "other", device: { kind: "physical", foldable: false, name: "Someone’s iPhone" }, quiet: true });
  assert.deepEqual(feed().at(-1).device, { label: "the phone", foldable: false, simulator: false });
});

await test("posture hinge 45 on the Duo: the window is told 45°, not the request's own 'about 90°'", () => {
  const ask = personAction("hinge", { angle: 45 });
  assert.deepEqual([ask.action, personAngle("hinge", { angle: 45 })], ["half-open", 45]);
  const meta = windowMeta(ask.action, duo, { angle: personAngle("hinge", { angle: 45 }), timeoutS: 180, quiet: true });
  relay.ask("Please open the Duo part way (about 90°) and hold it there. Aim for about 45°", meta);
  assert.equal(feed().at(-1).angle, 45);
  assert.equal(feed().at(-1).kind, "half-open");
  // A plain half-open asks about 90°; a fold or a turn carries no angle.
  assert.equal(personAngle("half-open", {}), 90);
  assert.equal(personAngle("hinge", { angle: 5 }), undefined, "within 10° of closed is a fold");
  assert.equal(personAngle("rotate", { orientation: "landscape-left" }), undefined);
  assert.equal(windowMeta("fold", duo, { angle: 45, timeoutS: 180 }).angle, undefined);
});

await test("off: DUOBRIDGE_REQUEST_WINDOW=0, the config's requestWindow false, or no built window", () => {
  const before = feed().length;
  process.env.DUOBRIDGE_REQUEST_WINDOW = "0";
  relay.ask("a", { quiet: true });
  process.env.DUOBRIDGE_REQUEST_WINDOW = "1";
  writeFileSync(join(home, "config.json"), JSON.stringify({ requestWindow: false }));
  assert.equal(rw.windowOn(), false);
  relay.ask("b", { quiet: true });
  rmSync(join(home, "config.json"));
  process.env.DUOBRIDGE_REQUEST_WINDOW_APP = join(home, "not-built.app");
  relay.ask("c", { quiet: true });
  process.env.DUOBRIDGE_REQUEST_WINDOW_APP = fakeApp;
  assert.equal(feed().length, before);
});

await test("a config that isn't valid JSON doesn't throw from the feed", () => {
  writeFileSync(join(home, "config.json"), "{not json");
  assert.equal(rw.windowOn(), false);
  rmSync(join(home, "config.json"));
});

await test("a feed past 1 MB starts again", () => {
  mkdirSync(rw.eventsDir(), { recursive: true });
  writeFileSync(rw.eventsFile(), "x".repeat(1_100_000));
  relay.ask("Please fold the Duo fully closed", { kind: "fold", quiet: true });
  assert.equal(feed().length, 1);
});

await test("the window is opened in the background, at this checkout's build", () => {
  assert.deepEqual(rw.launchArgs("/x/DuoBridge Requests.app", "/c/request-window"), ["-g", "-a", "/x/DuoBridge Requests.app", "--args", "--dir", "/c/request-window"]);
  const saved = process.env.DUOBRIDGE_REQUEST_WINDOW_APP;
  delete process.env.DUOBRIDGE_REQUEST_WINDOW_APP;
  assert.match(rw.windowApp(), /\/window\/build\/DuoBridge Requests\.app$/);
  process.env.DUOBRIDGE_REQUEST_WINDOW_APP = saved;
});

// What a run prints, relays and returns, byte for byte, with the feed off, on and unwritable: the
// requests of `test run --person` on a phone (PersonRequests, as test run and the MCP test_run tool
// use it; its `requests` are what their result carries), from the helper's recorded phone lines,
// not quiet, so the Mac is notified and the window opened. `open` and `osascript` are stubs on PATH
// that only log their arguments.
await test("a person run prints, relays and returns the same with the feed off, on, or unwritable; on opens the window", () => {
  const stubs = join(home, "stubs");
  mkdirSync(stubs);
  const calls = join(home, "calls.log");
  for (const name of ["open", "osascript"]) {
    writeFileSync(join(stubs, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n`);
    chmodSync(join(stubs, name), 0o755);
  }
  const child = `
    const { PersonRequests } = await import(${JSON.stringify(join(root, "dist/device/testrun.js"))});
    const { readFileSync } = await import("node:fs");
    let t = 0;
    const people = new PersonRequests({ target: { foldable: true, kind: "physical", label: "duo" }, quiet: false, now: () => (t += 1000), log: (l) => console.log(l) });
    let test = null;
    for (const line of readFileSync(${JSON.stringify(join(root, "test/fixtures/helper-person/phone-format.txt"))}, "utf8").split("\\n")) {
      test = /Test Case '-\\[(.+)\\]' started/.exec(line)?.[1] ?? test;
      people.line(line, test);
    }
    people.closeAll("the test run ended before it was done");
    await new Promise((r) => setTimeout(r, 300));
    console.log(JSON.stringify(people.requests));
  `;
  const run = (mode) => {
    const runHome = join(home, `run-${mode}`);
    mkdirSync(runHome);
    if (mode === "unwritable") {
      mkdirSync(join(runHome, "cache"), { recursive: true });
      writeFileSync(join(runHome, "cache", "request-window"), "");
    }
    rmSync(calls, { force: true });
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${stubs}:/usr/bin:/bin`, DUOBRIDGE_HOME: runHome, DUOBRIDGE_RELAY: join(runHome, "relay.txt"),
        DUOBRIDGE_REQUEST_WINDOW: mode === "off" ? "0" : "1", DUOBRIDGE_REQUEST_WINDOW_APP: fakeApp },
    });
    const events = join(runHome, "cache", "request-window", "events.jsonl");
    return { out: r.stdout, err: r.stderr, code: r.status, relay: readFileSync(join(runHome, "relay.txt"), "utf8"),
      feed: existsSync(events) ? readFileSync(events, "utf8").trim().split("\n").length : 0,
      calls: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
  };
  const off = run("off"), on = run("on"), unwritable = run("unwritable");
  for (const [name, r] of [["on", on], ["unwritable", unwritable]]) {
    assert.equal(r.code, off.code, `${name}: exit code`);
    assert.equal(r.out, off.out, `${name}: printed lines and the requests returned`);
    assert.equal(r.err, off.err, `${name}: stderr`);
    assert.equal(r.relay, off.relay, `${name}: the relay file`);
  }
  assert.equal(off.code, 0);
  assert.match(off.out, /waiting up to 240 s for a person: Please fold the Duo fully closed/);
  assert.equal(off.feed, 0);
  assert.ok(!/^open /m.test(off.calls), "off: the window isn't opened");
  assert.ok(on.feed >= 8, `on: the feed has the run's lines (${on.feed})`);
  const opens = on.calls.split("\n").filter((l) => l.startsWith("open "));
  assert.equal(opens.length, 4, "on: opened once per request");
  assert.ok(opens.every((l) => l === `open -g -a ${fakeApp} --args --dir ${join(home, "run-on", "cache", "request-window")}`), opens[0]);
  assert.equal(unwritable.feed, 0);
  assert.ok(!/^open /m.test(unwritable.calls), "unwritable: nothing written, so nothing opened");
  // The Mac was notified the same way in each.
  const notes = (c) => c.split("\n").filter((l) => l.startsWith("osascript ")).length;
  assert.ok(notes(off.calls) > 0 && notes(on.calls) === notes(off.calls) && notes(unwritable.calls) === notes(off.calls));
});

rmSync(home, { recursive: true, force: true });
console.log(`request window feed: ${count} passed`);
