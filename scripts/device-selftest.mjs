#!/usr/bin/env node
// Checks the device backend's pure parts without a device: devicectl JSON parsing (fixtures from a
// real iPhone Duo, identifiers replaced), posture rules, CLI target parsing, step results, the
// allowlist, what run files may keep, the lease, the hinge rule, crash matching, the words of a
// person request, and reading test results.
// Usage: npm run build && node scripts/device-selftest.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const require_fs = await import("node:fs");
const require_os = await import("node:os");
// Everything this test writes goes to a folder of its own (config, cache, runs); leases are machine-wide.
process.env.DUOBRIDGE_HOME = (await import("node:fs")).mkdtempSync(join((await import("node:os")).tmpdir(), "duobridge-selftest-"));
import { parseDevice, parseDisplays } from "../dist/device/devicectl.js";
import { postureOf } from "../dist/device/targets.js";
import { parseCondition, parseTarget } from "../dist/device/cli.js";
import { compareVersions } from "../dist/device/xcode.js";
import * as relay from "../dist/device/relay.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures");
const load = (name) => JSON.parse(readFileSync(join(fixtures, name), "utf8")).result;
let n = 0;
const test = (name, fn) => {
  fn();
  n++;
  console.log(`ok ${n} ${name}`);
};

test("details: tunnel address from the Xcode 27 key, OS, Developer Mode", () => {
  const d = parseDevice(load("duo-physical-details.json"));
  assert.equal(d.reality, "physical");
  assert.equal(d.productType, "iPhone19,4");
  assert.equal(d.osVersion, "27.2");
  assert.equal(d.tunnelState, "connected");
  assert.equal(d.tunnelAddress, "fd00:1:2::1");
  assert.equal(d.developerMode, "enabled");
  assert.equal(d.udid, "00000000-0000000000000000");
});

test("displays: two panels; the inner panel's nativeSize differs from its bounds", () => {
  const disp = parseDisplays(load("duo-physical-folded-displays.json"));
  assert.equal(disp.panels.length, 2);
  const [outer, inner] = disp.panels;
  assert.deepEqual([outer.name, outer.primary, outer.active], ["LCD", true, true]);
  assert.deepEqual([inner.name, inner.primary, inner.active], ["LCD-1", false, false]);
  assert.deepEqual(inner.bounds, [2007, 2853]);
  assert.deepEqual(inner.nativeSize, [1878, 2670]);
  assert.equal(disp.backlight, "off");
});

test("posture: folded with the screen off, held portrait", () => {
  const p = postureOf(parseDisplays(load("duo-physical-folded-displays.json")), true);
  assert.deepEqual(p, { posture: "folded", activePanel: "outer", deviceOrientation: "portrait", heldOrientation: "portrait", upright: false, screenOn: false });
});

test("posture: unfolded book vs upright; lying flat keeps the last held orientation", () => {
  const raw = structuredClone(load("duo-physical-folded-displays.json"));
  raw.displays[0].active = false;
  raw.displays[1].active = true;
  raw.backlightState = "activeOn";
  // Relative to the inner panel: the usual book position reads landscape, upright reads portrait.
  raw.orientation = { currentDeviceOrientation: "faceUp", currentDeviceNonFlatOrientation: "landscapeRight", currentDeviceOrientationLocked: false };
  let p = postureOf(parseDisplays(raw), true);
  assert.equal(p.posture, "unfolded");
  assert.equal(p.deviceOrientation, "face-up");
  assert.equal(p.heldOrientation, "landscape-right");
  assert.equal(p.upright, false);
  raw.orientation.currentDeviceNonFlatOrientation = "portrait";
  p = postureOf(parseDisplays(raw), true);
  assert.equal(p.upright, true);
});

test("posture: a one-panel iPhone has no posture", () => {
  const raw = structuredClone(load("duo-physical-folded-displays.json"));
  raw.displays = [raw.displays[0]];
  const p = postureOf(parseDisplays(raw), false);
  assert.equal(p.posture, null);
  assert.equal(p.activePanel, "main");
});

test("CLI targets: refs, ids, points, labels", () => {
  assert.deepEqual(parseTarget("@e5"), { ref: "@e5" });
  assert.deepEqual(parseTarget("e12~s3"), { ref: "@e12~s3" });
  assert.deepEqual(parseTarget("#saveButton"), { id: "saveButton" });
  assert.deepEqual(parseTarget("120,44.5"), { x: 120, y: 44.5 });
  assert.deepEqual(parseTarget("Save", { type: "button", index: "1" }), { label: "Save", type: "button", index: 1 });
});

test("CLI conditions", () => {
  assert.deepEqual(parseCondition("#countLabel label~Count: 1"), { id: "countLabel", state: "label", pattern: "Count: 1" });
  assert.deepEqual(parseCondition("@e4 gone"), { ref: "@e4", state: "gone" });
  assert.throws(() => parseCondition("#x label"));
});

test("Xcode version order", () => {
  assert.equal(compareVersions("27.2", "27.1"), 1);
  assert.equal(compareVersions("27.1", "27.1.0"), 0);
  assert.equal(compareVersions("26.5", "27"), -1);
});

test("relay: names, identifiers and tunnel addresses never reach a line", () => {
  relay.hideName("Someone’s iPhone", "the phone");
  const text = relay.scrub("Started the runner on Someone’s iPhone at http://[fd12:3456:789a::1]:62193; device 12345678-ABCD-4EF0-9876-0123456789AB, udid 00001234-000ABCDEF0123456, addr fdab:cdef:1234::1 | done\nnext");
  assert.equal(text, "Started the runner on the phone at the phone's tunnel; device a device, udid a device, addr an address / done next");
  assert.equal(relay.scrub("at 14:25:30, hinge 91.5°"), "at 14:25:30, hinge 91.5°");
});

test("relay: line format and numbering", () => {
  const dir = mkdtempSync(join(tmpdir(), "duobridge-relay-"));
  const file = join(dir, "relay.log");
  relay.setRelayFile(file);
  const a = relay.ask("Please unfold the Duo");
  relay.reask(a, "The Duo was closed instead");
  relay.done(a, "open flat at 180°, seen after 6 s");
  const b = relay.ask("Please lock the Duo");
  relay.blocked(b, "not seen within 180 s");
  relay.result("E4", "blocked", "nobody locked it");
  relay.fatal("the runner did not start");
  relay.setRelayFile(null);
  assert.deepEqual(readFileSync(file, "utf8").trim().split("\n"), [
    "ASK|1|Please unfold the Duo",
    "ASK|1|The Duo was closed instead",
    "DONE|1|open flat at 180°, seen after 6 s",
    "ASK|2|Please lock the Duo",
    "BLOCKED|2|not seen within 180 s",
    "RESULT|E4|blocked|nobody locked it",
    "FATAL|the runner did not start",
  ]);
  rmSync(dir, { recursive: true, force: true });
});

const { judge: judgeReply } = await import("../dist/device/ops.js");
const { sessionAllowlist, refusalWords, neverAutomated, NEVER_AUTOMATED } = await import("../dist/device/config.js");
const { Run } = await import("../dist/device/runs.js");
const { acquireLease, readLease, releaseLease, leaseFile, LeaseHeldError } = await import("../dist/device/lease.js");
const { hingeFromInfo, requestText, cannotBeDone, satisfied: satisfiedFor } = await import("../dist/device/human.js");
const { crashIsFor, typedTextForRecord, FORBIDDEN_ENV } = await import("../dist/device/ops.js");
const { helperRequestWords, helperDoneReading, PersonRequests, FOCUS_NOTE } = await import("../dist/device/testrun.js");
const { outcomeOf, testCases, testId, LiveLog, liveResult } = await import("../dist/device/xcresult.js");
const { personAction } = await import("../dist/device/posture.js");
const atest = async (name, fn) => {
  await fn();
  n++;
  console.log(`ok ${n} ${name}`);
};

test("allowlist: a session narrows the config's list, never widens it", () => {
  const config = { allow: ["com.example.app"] };
  assert.deepEqual(sessionAllowlist(undefined, config).allow, ["dev.duobridge.demo", "com.example.app"]);
  assert.deepEqual(sessionAllowlist(["com.example.app"], config), { allow: ["com.example.app"], refused: [], ignored: [] });
  assert.deepEqual(sessionAllowlist(["org.other.app"], config).refused, ["org.other.app"]);
  assert.deepEqual(sessionAllowlist(["Com.Example.App"], config).refused, ["Com.Example.App"], "exact ids: case counts outside the never-list");
});

test("allowlist: an Apple app the config lists by its exact id is allowed (owner, 2026-11-28)", () => {
  const config = { allow: ["com.example.app", "com.apple.mobilesafari"] };
  assert.deepEqual(sessionAllowlist(undefined, config).allow, ["dev.duobridge.demo", "com.example.app", "com.apple.mobilesafari"]);
  assert.deepEqual(sessionAllowlist(["com.apple.mobilesafari", "dev.duobridge.demo"], config), { allow: ["com.apple.mobilesafari", "dev.duobridge.demo"], refused: [], ignored: [] });
  assert.deepEqual(sessionAllowlist(["com.apple.MobileSafari"], config).refused, ["com.apple.MobileSafari"], "not the exact id");
});

test("allowlist: an Apple app the config doesn't list is refused, with the words that say how to allow it", () => {
  const config = { allow: ["com.example.app"] };
  const r = sessionAllowlist(["com.apple.mobilesafari", "com.example.app"], config);
  assert.deepEqual(r.refused, ["com.apple.mobilesafari"]);
  const words = refusalWords(r.refused);
  assert.match(words, /^Not in the config's allow list: com\.apple\.mobilesafari \(add "com\.apple\.mobilesafari" to "allow" in ~\/Library\/Application Support\/duobridge\/config\.json/);
  assert.ok(!/never/i.test(words), words);
  assert.ok(!words.includes(homedir()), "no home path in the words");
});

test("allowlist: no wildcard, nothing implied, and --allow can't widen", () => {
  const config = { allow: ["com.apple.*", "com.example.*", "com.example.app"] };
  const r = sessionAllowlist(undefined, config);
  assert.deepEqual(r.allow, ["dev.duobridge.demo", "com.example.app"]);
  assert.deepEqual(r.ignored, ["com.apple.*", "com.example.*"]);
  assert.deepEqual(sessionAllowlist(["com.apple.mobilesafari"], config).refused, ["com.apple.mobilesafari"], "a wildcard implies nothing");
  assert.deepEqual(sessionAllowlist(["com.apple.*"], config).refused, ["com.apple.*"], "a wildcard can't be asked for either");
  assert.match(refusalWords(["com.apple.*"]), /^Not a bundle id: com\.apple\.\*\. The allowlist takes exact bundle ids/);
  assert.deepEqual(sessionAllowlist(["com.example.app", "com.example.other"], { allow: ["com.example.app"] }).refused, ["com.example.other"]);
});

test("allowlist: the never-list is refused even when the config lists it", () => {
  const config = { allow: ["com.apple.Preferences", "com.apple.Passwords", "com.apple.Passbook", "com.apple.springboard", "COM.APPLE.PREFERENCES", "com.apple.mobilesafari"] };
  const r = sessionAllowlist(undefined, config);
  assert.deepEqual(r.allow, ["dev.duobridge.demo", "com.apple.mobilesafari"]);
  assert.equal(r.ignored.length, 5);
  for (const id of Object.keys(NEVER_AUTOMATED)) {
    assert.deepEqual(sessionAllowlist([id], config).refused, [id], id);
    assert.ok(neverAutomated(id.toUpperCase()), `${id} in any case`);
  }
  assert.deepEqual(Object.values(NEVER_AUTOMATED).sort(), ["Passwords", "Settings", "SpringBoard", "Wallet"]);
  const words = refusalWords(["com.apple.Preferences", "com.apple.mobilesafari"]);
  assert.match(words, /^Never automated: com\.apple\.Preferences \(Settings\)\..*the config can't allow it\.$/);
  assert.equal(neverAutomated("com.apple.mobilesafari"), null);
});

test("a touch the runner's check held back is blocked, in the runner's words; app open reads as opened", () => {
  const wrong = { ok: false, error: { code: "wrong-element", message: "Not touched: (59,166), the middle of @e137 [cell] \"Reminders\" …, is outside @e75 [other] #ShareSheet.RemoteContainerView (9,498 384×367), which holds it" } };
  const w = judgeReply("tap", wrong);
  assert.equal(w.result, "blocked");
  assert.match(w.summary, /^Not touched: \(59,166\)/);
  const m = judgeReply("tap", { ok: false, error: { code: "moving", message: "@e5 [cell] \"More\" is still moving 2 s later" } });
  assert.equal(m.result, "blocked");
  assert.match(m.summary, /^moving: /);
  const o = judgeReply("app", { ok: true, action: "open", bundleId: "com.apple.mobilesafari", state: "foreground" });
  assert.deepEqual(o, { result: "passed", summary: "com.apple.mobilesafari opened the link and is foreground (read back)" });
});

test("allowlist: the runner's never-list is the host's", () => {
  const swift = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "runner", "Runner", "Config.swift"), "utf8");
  const block = swift.match(/static let neverAutomated: \[String\] = \[([^\]]*)\]/);
  assert.ok(block, "RunnerConfig.neverAutomated in Config.swift");
  const ids = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids.sort(), Object.keys(NEVER_AUTOMATED).sort());
});

const { sessionReadThrough, READ_THROUGH_PROCESSES, configuredPhones: phonesOf, runsDir: runsFolder } = await import("../dist/device/config.js");
const { forgetRun, sessionStop, sessionStatus, screenshotOutWarning, sessionStartSummary } = await import("../dist/device/ops.js");
const { cleanUp } = await import("../dist/device/session.js");
const SHARE = "com.apple.SharingUIService";
const sim = { kind: "simulator", id: "00000000-0000-0000-0000-000000000001" };
const duo = { kind: "physical", id: "00000000-0000-0000-0000-00000000000d", foldable: true };
const other = { kind: "physical", id: "00000000-0000-0000-0000-00000000000e", foldable: false };
const phones = [{ id: duo.id, label: "duo" }, { id: other.id, label: "pro" }];
/** A phone's readThrough as the owner's own config decides it: DUOBRIDGE_HOME (set for this whole test) switches phones off. */
const ownersConfig = (fn) => {
  const home = process.env.DUOBRIDGE_HOME;
  delete process.env.DUOBRIDGE_HOME;
  try {
    return fn();
  } finally {
    process.env.DUOBRIDGE_HOME = home;
  }
};

test("readThrough: off by default, everywhere", () => {
  ownersConfig(() => {
    for (const t of [sim, duo, other]) assert.deepEqual(sessionReadThrough(t, { physicalDevices: phones }).readThrough, [], t.kind);
    assert.deepEqual(sessionReadThrough(duo, { physicalDevices: phones, readThroughPhones: ["duo"] }).readThrough, [], "naming the phone alone switches nothing on");
  });
});

test("readThrough: a simulator gets it; a Duo only when readThroughPhones names it, by its given label or id; never another phone", () => {
  ownersConfig(() => {
    const config = { physicalDevices: phones, readThrough: [SHARE], readThroughPhones: ["duo", "pro"] };
    assert.deepEqual(sessionReadThrough(sim, config), { readThrough: [SHARE], note: undefined });
    assert.deepEqual(sessionReadThrough(duo, config).readThrough, [SHARE]);
    assert.deepEqual(sessionReadThrough(duo, { readThrough: [SHARE], readThroughPhones: [duo.id] }).readThrough, [SHARE], "by its identifier");
    const off = sessionReadThrough(other, config);
    assert.deepEqual(off.readThrough, [], "a phone that isn't a Duo, even named (its share sheet would show its owner's contacts)");
    assert.match(off.note, /readThrough is off on this phone: it isn't an iPhone Duo/);
    assert.ok(!off.note.includes(other.id) && !off.note.includes("pro"), "the note names no phone");
    const unnamed = sessionReadThrough({ ...duo, id: "00000000-0000-0000-0000-00000000000f" }, config);
    assert.deepEqual(unnamed.readThrough, [], "a Duo that readThroughPhones doesn't name");
    assert.match(unnamed.note, /it isn't in readThroughPhones/);
    assert.deepEqual(sessionReadThrough(duo, { physicalDevices: phones, readThrough: [SHARE] }).readThrough, [], "no readThroughPhones: no phone");
  });
});

test("readThrough: a positional label (phone-2) names no phone, so reordering physicalDevices can't move it to another phone", () => {
  ownersConfig(() => {
    const twin = { ...duo, id: "00000000-0000-0000-0000-0000000000d2" };
    for (const order of [[duo.id, twin.id], [twin.id, duo.id]]) {
      const config = { physicalDevices: order, readThrough: [SHARE], readThroughPhones: ["phone-2"] };
      assert.deepEqual(phonesOf(config).map((p) => p.label), ["phone-1", "phone-2"], "positional labels, as before");
      for (const t of [duo, twin]) assert.deepEqual(sessionReadThrough(t, config).readThrough, [], `order ${order.indexOf(t.id) + 1}`);
    }
    const badLabel = { physicalDevices: [{ id: duo.id, label: "Someone's Duo" }, twin.id], readThrough: [SHARE], readThroughPhones: ["phone-1"] };
    assert.deepEqual(sessionReadThrough(duo, badLabel).readThrough, [], "an invalid given label falls back to a positional one, which names nothing");
  });
});

test("readThrough: no phone while DUOBRIDGE_HOME is set (a whole other config; tests use simulators)", () => {
  assert.ok(process.env.DUOBRIDGE_HOME, "this test runs under its own DUOBRIDGE_HOME");
  const config = { physicalDevices: phones, readThrough: [SHARE], readThroughPhones: ["duo", duo.id] };
  const off = sessionReadThrough(duo, config);
  assert.deepEqual(off.readThrough, []);
  assert.match(off.note, /DUOBRIDGE_HOME is set/);
  assert.deepEqual(sessionReadThrough(sim, config).readThrough, [SHARE], "simulators as before");
});

test("readThrough: only the share sheet's process counts; exact ids, no wildcard, nothing implied, nothing from Object's prototype", () => {
  assert.deepEqual(Object.keys(READ_THROUGH_PROCESSES), [SHARE], "one process, by the owner's yes of 2026-11-28");
  const r = sessionReadThrough(sim, { readThrough: ["com.apple.*", "com.apple.mobilesafari", "com.apple.sharinguiservice", "com.apple.springboard"] });
  assert.deepEqual(r.readThrough, []);
  assert.match(r.note, /^ignored in readThrough \(only com\.apple\.SharingUIService is read\): com\.apple\.\*, com\.apple\.mobilesafari, com\.apple\.sharinguiservice, com\.apple\.springboard$/);
  assert.deepEqual(sessionReadThrough(sim, { readThrough: [SHARE, SHARE, "com.apple.mobilesafari"] }).readThrough, [SHARE]);
  const proto = sessionReadThrough(sim, { readThrough: ["constructor", "toString", "__proto__", "hasOwnProperty"] });
  assert.deepEqual(proto.readThrough, [], "names on Object's prototype are no process");
  assert.match(proto.note, /^ignored in readThrough .*: constructor, toString, __proto__, hasOwnProperty$/);
});

test("readThrough: the runner reads the same process the host allows, behind the same switch", () => {
  const runner = join(dirname(fileURLToPath(import.meta.url)), "..", "runner", "Runner");
  const rules = readFileSync(join(runner, "ShareSheetRules.swift"), "utf8");
  assert.equal(rules.match(/static let processId = "([^"]+)"/)?.[1], SHARE);
  const config = readFileSync(join(runner, "Config.swift"), "utf8");
  assert.match(config, /env\["DUOBRIDGE_READ_THROUGH"\]/);
  const session = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "device", "session.ts"), "utf8");
  assert.match(session, /TEST_RUNNER_DUOBRIDGE_READ_THROUGH: \(s\.readThrough \?\? \[\]\)\.join\(","\)/, "set after the host's own environment, so a caller's can't widen it");
  const snapshot = readFileSync(join(runner, "Snapshot.swift"), "utf8");
  assert.match(snapshot, /guard ShareSheetRules\.readable\(bundleId, readThrough: readThrough\) else \{\s*return \(\[\], ShareSheetRules\.notAllowedNote\(bundleId\)\)/, "off: nothing of the process is asked");
});

/** A run folder in this test's runs folder, with a step in it. */
const makeRun = (name) => {
  const dir = join(runsFolder(), name);
  require_fs.mkdirSync(join(dir, "snapshots"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "run.json"), JSON.stringify({ label: name, startedAt: new Date().toISOString() }));
  writeFileSync(join(dir, "snapshots", "1-snapshot-s1.txt"), "s1");
  return dir;
};

test("readThrough: a run folder goes once its result is written; only a run folder directly in the runs folder, never a symlink", () => {
  const run = makeRun("20261128-000000-sim");
  assert.equal(forgetRun(run), true);
  assert.equal(existsSync(run), false);
  assert.equal(forgetRun(run), true, "already gone");
  const notARun = join(runsFolder(), "keep");
  require_fs.mkdirSync(notARun);
  writeFileSync(join(notARun, "file.txt"), "x");
  assert.equal(forgetRun(notARun), false, "a folder without run.json is left alone");
  assert.equal(existsSync(join(notARun, "file.txt")), true);
  const outside = mkdtempSync(join(tmpdir(), "duobridge-forget-"));
  try {
    writeFileSync(join(outside, "run.json"), "{}");
    assert.equal(forgetRun(outside), false, "a run folder outside the runs folder is left alone");
    assert.equal(existsSync(join(outside, "run.json")), true);
    const link = join(runsFolder(), "20261128-000001-link");
    require_fs.symlinkSync(outside, link);
    assert.equal(forgetRun(link), false, "a symlink in the runs folder is never followed or deleted through");
    assert.equal(existsSync(join(outside, "run.json")), true);
    rmSync(link, { force: true });
    const nested = join(makeRun("20261128-000002-sim"), "inner");
    require_fs.mkdirSync(nested);
    writeFileSync(join(nested, "run.json"), "{}");
    assert.equal(forgetRun(nested), false, "only a folder directly in the runs folder");
    assert.equal(forgetRun(""), false, "no folder named, nothing deleted");
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(notARun, { recursive: true, force: true });
    rmSync(join(runsFolder(), "20261128-000002-sim"), { recursive: true, force: true });
  }
});

// A session that could read the share sheet's process, on a simulator that isn't there: a dead
// pid, a closed port (1). Its stop finds nothing answering, so it stops at once (review M1).
const sessionsFolder = join(process.env.DUOBRIDGE_HOME, "cache", "sessions");
const fakeSession = (deviceId, runDir, readThrough = [SHARE]) => {
  require_fs.mkdirSync(sessionsFolder, { recursive: true, mode: 0o700 });
  const state = {
    version: 1, deviceId, deviceName: "duobridge-selftest", kind: "simulator", destinationId: deviceId, osVersion: "27.2", productType: "iPhone99,9",
    foldable: false, xcodeVersion: "27.2", developerDir: "/nonexistent", xctestrun: "/nonexistent", buildDir: "/nonexistent", allow: ["dev.duobridge.demo"],
    readThrough, idleSeconds: 60, runDir, owner: "selftest" + deviceId.slice(-4), host: "127.0.0.1", port: 1, token: "x".repeat(64),
    xcodebuildPid: 999999, xcodebuildStarted: null, runnerPid: null, logPath: "/nonexistent", startedAt: new Date().toISOString(), restarts: [],
  };
  writeFileSync(join(sessionsFolder, `${deviceId}.json`), JSON.stringify(state), { mode: 0o600 });
  return state;
};
const FAKE = "00000000-0000-4000-8000-0000000000a1";

await atest("M1 scenario A: with DUOBRIDGE_RUN_DIR set, a readThrough session's steps still go to its own run folder, and stop deletes that one only", async () => {
  const own = makeRun("20261129-000000-own");
  const callers = makeRun("20261129-000000-callers");
  fakeSession(FAKE, own);
  process.env.DUOBRIDGE_RUN_DIR = callers;
  try {
    const st = await sessionStatus(FAKE);
    assert.equal(st.run, own, "the step went to the session's own folder, not the caller's");
    const stop = await sessionStop(FAKE);
    assert.equal(stop.result, "passed", stop.summary);
    assert.equal(stop.data.runDeleted, true);
    assert.equal(existsSync(own), false, "the session's own folder, with its steps, is gone");
    assert.ok(existsSync(join(callers, "run.json")) && !existsSync(join(callers, "steps.jsonl")), "the caller's folder is kept and got none of the session's steps");
  } finally {
    delete process.env.DUOBRIDGE_RUN_DIR;
    rmSync(callers, { recursive: true, force: true });
  }
});

await atest("M1 scenario B: the session's own folder already gone, DUOBRIDGE_RUN_DIR set: stop makes it again, deletes it, and never the caller's", async () => {
  const gone = join(runsFolder(), "20261129-000001-gone");
  const callers = makeRun("20261129-000001-callers");
  fakeSession(FAKE, gone);
  process.env.DUOBRIDGE_RUN_DIR = callers;
  try {
    const stop = await sessionStop(FAKE);
    assert.equal(stop.result, "passed", stop.summary);
    assert.equal(stop.run, gone, "the stop was recorded in the session's own folder, made again");
    assert.equal(stop.data.runDeleted, true);
    assert.equal(existsSync(gone), false);
    assert.ok(existsSync(join(callers, "run.json")), "the caller's folder is kept");
  } finally {
    delete process.env.DUOBRIDGE_RUN_DIR;
    rmSync(callers, { recursive: true, force: true });
  }
});

await atest("M1: a session whose run folder points outside the runs folder: stop deletes nothing there and says so", async () => {
  const outside = mkdtempSync(join(tmpdir(), "duobridge-outside-"));
  try {
    writeFileSync(join(outside, "run.json"), JSON.stringify({ label: "outside", startedAt: new Date().toISOString() }));
    fakeSession(FAKE, outside);
    const stop = await sessionStop(FAKE);
    assert.equal(stop.data.runDeleted, false);
    assert.match(stop.summary, /the run folder couldn't be deleted: delete it by hand$/);
    assert.ok(existsSync(join(outside, "run.json")), "left alone");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

await atest("S1: an ended session that could read the share sheet's process loses its run folder at the next start's clean-up, and says so; one that couldn't keeps it", async () => {
  const run = makeRun("20261129-000002-ended");
  const lines = [];
  const said = await cleanUp(fakeSession(FAKE, run), (l) => lines.push(l));
  assert.equal(existsSync(run), false);
  assert.equal(said, "the ended session's run folder was deleted (it could read the share sheet's process)");
  assert.deepEqual(lines, [said], "logged");
  assert.equal(existsSync(join(sessionsFolder, `${FAKE}.json`)), false, "its session file went too");
  const kept = makeRun("20261129-000003-ended");
  assert.equal(await cleanUp(fakeSession(FAKE, kept, []), () => {}), undefined);
  assert.ok(existsSync(kept), "readThrough off: the folder stays, as before");
  rmSync(kept, { recursive: true, force: true });
});

test("the share sheet's route: named in a tap's summary; a tap through the sheet's own process passes only with expect", () => {
  const p = judgeReply("tap", { ok: true, bundleId: "x", changed: true, counts: { added: 3 }, action: { kind: "tap", ref: "@e90", route: "share-sheet-process" } });
  assert.equal(p.result, "inconclusive", "a tap on a person's cell changes the sheet too (review S4)");
  assert.equal(p.summary, "tap @e90 (the share sheet read through its own process) landed in the share sheet; the screen changed, but what opened wasn't identified; pass expect with an element of what should open");
  const met = judgeReply("tap", { ok: true, bundleId: "x", changed: true, counts: { added: 3 }, expect: { status: "met", condition: "#shareView exists" }, action: { kind: "tap", ref: "@e90", route: "share-sheet-process" } });
  assert.equal(met.result, "passed");
  assert.match(met.summary, /^tap @e90 \(the share sheet read through its own process\) then #shareView exists: met$/);
  const e = judgeReply("tap", { ok: true, bundleId: "x", changed: true, counts: { added: 1 }, action: { kind: "tap", ref: "@e9", route: "elements" } });
  assert.match(e.summary, /^tap @e9 read back/);
  const amb = judgeReply("tap", { ok: false, error: { code: "ambiguous", message: "2 elements match \"Notes\": @e4 @e9. Some are in the share sheet, read through its own process, so none is picked by what is visible or by an index. Pass a ref after reading the snapshot." } });
  assert.equal(amb.result, "failed");
  const off = judgeReply("tap", { ok: false, error: { code: "off-screen", message: "@e9 [cell] (in the share sheet) (300,400 70×80) is in the share sheet, read through its own process, and isn't on screen" } });
  assert.equal(off.result, "failed");
  const inside = judgeReply("tap", { ok: false, error: { code: "wrong-element", message: "Not touched: (200,600), the middle of @e3 [button] \"Share a link\", is inside the share sheet" } });
  assert.equal(inside.result, "blocked");
  const misplaced = judgeReply("tap", { ok: false, error: { code: "wrong-element", message: "Not touched: @e15 [cell] (in the share sheet) (300,300 70×80) is in the share sheet, read through its own process, but what that process shows lies outside the sheet's frame (288,277 375×362), so its frames can't be trusted; nothing read through it is touched." } });
  assert.equal(misplaced.result, "blocked");
});

test("a screenshot saved with -o in a readThrough session warns that it stays after stop and may show people (review S-a)", () => {
  const runDir = "/runs/2026-11-29-sim";
  const on = { readThrough: [SHARE], runDir };
  const w = screenshotOutWarning(on, "/elsewhere/shot.png");
  assert.equal(w, "this session reads the share sheet, so the picture may show the people it suggests; /elsewhere/shot.png is outside the run folder and isn't deleted at session stop: delete it yourself when done");
  assert.equal(screenshotOutWarning(on, undefined), undefined, "without -o it goes to the run folder, deleted at stop");
  assert.equal(screenshotOutWarning(on, `${runDir}/screenshots/1.png`), undefined, "inside the run folder: deleted at stop");
  assert.notEqual(screenshotOutWarning(on, `${runDir}-other/1.png`), undefined, "a sibling folder with the same prefix is outside");
  assert.equal(screenshotOutWarning({ readThrough: [], runDir }, "/elsewhere/shot.png"), undefined, "readThrough off: nothing to warn about");
  assert.equal(screenshotOutWarning(null, "/elsewhere/shot.png"), undefined, "no session");
});

test("session start's summary says why readThrough is off when the config lists it (review S-b)", () => {
  const note = "readThrough is off on this phone: it isn't in readThroughPhones by its identifier or a label its physicalDevices entry gives it";
  const s = { kind: "physical", foldable: true, allow: ["dev.duobridge.demo"], readThroughNote: note };
  assert.equal(sessionStartSummary(s, { reused: false, startMs: 12_400 }, true), `Started the runner on the Duo in 12 s; health read back; dev.duobridge.demo in front; ${note}`);
  assert.equal(sessionStartSummary({ ...s, readThroughNote: undefined }, { reused: true, startMs: 300 }, false), "Reused the runner on the Duo in 0 s; health read back");
  // The note comes from the same place the session's readThrough does, and is kept in its state.
  const off = sessionReadThrough(duo, { physicalDevices: phones, readThrough: [SHARE], readThroughPhones: ["duo"] });
  assert.deepEqual(off.readThrough, []);
  assert.match(off.note, /readThrough is off on this phone: DUOBRIDGE_HOME is set/);
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "device", "session.ts"), "utf8");
  assert.match(src, /readThroughNote: reads\.note,/, "the start's note is kept in the session's state");
  const ops = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "device", "ops.ts"), "utf8");
  assert.match(ops, /\.\.\.\(s\.readThroughNote \? \{ readThroughNote: s\.readThroughNote \} : \{\}\)/, "and in session start's data");
});

test("a summary never carries the diff's lines, only its counts (review M2)", () => {
  const d = judgeReply("tap", { ok: true, bundleId: "x", changed: true, counts: { added: 0, removed: 0, changed: 0, moved: 0 }, diff: "s1 → s2: …\n+ @e7 [cell] \"A name\"", action: { kind: "tap", ref: "@e3", route: "elements" } });
  assert.equal(d.result, "passed");
  assert.equal(d.summary, "tap @e3 read back: changed");
});

test("press return and type --submit send Return to the focused element, the app only when none has focus (the Duo 27.1 simulator's dead keyboard, 2026-11-29)", () => {
  const driver = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "runner", "Runner", "Driver.swift"), "utf8");
  const body = driver.match(/static func typeReturn\(_ app: XCUIApplication\) -> String \{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(body, /matching\(NSPredicate\(format: "hasKeyboardFocus == YES"\)\)\.firstMatch\n\s*if focused\.exists \{\n\s*focused\.typeText\("\\n"\)/, "the focused element first");
  assert.match(body, /\n\s*app\.typeText\("\\n"\)\n\s*return "app"/, "the app only without a focused element");
  // Every Return goes through it: no other "\n" typed into the app.
  const others = driver.split("\n").filter((l) => /typeText\("\\n"\)/.test(l) && !/^\s*\/\//.test(l)).length;
  assert.equal(others, 2, "typeText(\"\\n\") only inside typeReturn");
  assert.match(driver, /if a\.bool\("submit"\) == true \{ info\["returnInto"\] = Driver\.typeReturn\(app\) \}/, "type --submit");
  assert.match(driver, /if sequence == "\\n" \{ return \["key": key, "into": Driver\.typeReturn\(app\)\] \}/, "press return and enter");
});

test("the runner names an element read through the share sheet's process by ref and type only, outside the snapshot (review M2)", () => {
  const runner = join(dirname(fileURLToPath(import.meta.url)), "..", "runner", "Runner");
  const driver = readFileSync(join(runner, "Driver.swift"), "utf8");
  // Every element named in a message, a summary or a note goes through Render.named; Render.line is the snapshot's own.
  const lines = driver.split("\n").filter((l) => /Render\.line\(/.test(l) && !/^\s*\/\/\//.test(l));
  assert.deepEqual(lines, [], "Render.line in Driver.swift");
  const snapshot = readFileSync(join(runner, "Snapshot.swift"), "utf8");
  assert.match(snapshot, /Summary\(line: Render\.named\(element, frames: true\)/, "a stale ref's \"it was\" too");
  assert.match(snapshot, /guard e\.fromProcess else \{ return line\(e, frames: frames\) \}\n\s*return "@e\\\(e\.ref\) \[\\\(ElementTypes\.name\(e\.type\)\)\] \(in the share sheet\)"/);
  assert.match(driver, /!\$0\.fromProcess && Reader\.isAncestor\(cover\.index/, "the cover's words leave the process's labels out");
});

test("the runner's test hooks are compiled for simulators only (a caller's TEST_RUNNER_DUOBRIDGE_E2E can't reach a phone's)", () => {
  const config = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "runner", "Runner", "Config.swift"), "utf8");
  assert.match(config, /#if targetEnvironment\(simulator\)\n\s*if env\["DUOBRIDGE_E2E"\] == "1" \{\n\s*config\.testHooks = true/);
});

test("run files: no device name, identifier, tunnel address or home path; secure text never kept", () => {
  relay.hideName("Someone’s iPhone Duo", "the phone");
  const run = Run.create("selftest", { kind: "physical", os: "27.2" });
  run.record({
    command: "type",
    device: "the Duo (iPhone19,4)",
    args: { text: typedTextForRecord("hunter2", { secure: true, withhold: false }), note: `Someone’s iPhone Duo at http://[fd12:3456::1]:5000 in ${homedir()}/x` },
    result: "failed",
    summary: `xcodebuild: Someone’s iPhone Duo 00008150-001A2B3C4D5E6F78 12345678-ABCD-4EF0-9876-0123456789AB ${homedir()}/Library`,
    ms: 1,
  });
  run.writeMeta({ ...run.meta(), notes: ["udid 12345678-ABCD-4EF0-9876-0123456789AB"] });
  run.writeReport();
  for (const f of ["steps.jsonl", "report.md", "report.json", "run.json"]) {
    const text = readFileSync(join(run.dir, f), "utf8");
    for (const bad of ["Someone’s", "fd12:", "12345678-ABCD", "00008150-001A", homedir(), "hunter2"]) assert.ok(!text.includes(bad), `${f} has ${bad}`);
  }
  assert.equal(typedTextForRecord("Ana", { secure: false, withhold: false }), "Ana");
  assert.equal(typedTextForRecord("Ana", { secure: false, withhold: true }), "(3 characters, withheld)");
  assert.match(String(typedTextForRecord("pw", { secure: null, withhold: false })), /not kept/);
});

test("launch environment: loader and injection variables are refused", () => {
  for (const k of ["DYLD_INSERT_LIBRARIES", "dyld_library_path", "SIMCTL_CHILD_DYLD_X", "LD_PRELOAD", "__XPC_DYLD_INSERT_LIBRARIES"]) assert.ok(FORBIDDEN_ENV.test(k), k);
  for (const k of ["DEBUG", "MY_FLAG", "API_URL"]) assert.ok(!FORBIDDEN_ENV.test(k), k);
});

await atest("lease: two takers of a stale lease, exactly one wins", async () => {
  const id = `selftest-${process.pid}-${Date.now()}`;
  const dead = spawnSync("true").pid;
  writeFileSync(leaseFile(id), JSON.stringify({ deviceId: id, owner: "old", pid: dead, createdAt: "x", updatedAt: "x" }));
  const results = await Promise.allSettled([acquireLease(id, "a"), acquireLease(id, "b")]);
  const won = results.filter((r) => r.status === "fulfilled");
  assert.equal(won.length, 1, JSON.stringify(results.map((r) => r.status)));
  assert.ok(results.find((r) => r.status === "rejected").reason instanceof LeaseHeldError);
  const holder = readLease(id).owner;
  assert.ok(releaseLease(id, holder));
  assert.ok(!existsSync(leaseFile(id)));
});

test("hinge: unreadable is known up front; a missed reading never confirms", () => {
  assert.deepEqual(hingeFromInfo({ hinge: { available: true, degrees: 91.5 } }, true), { kind: "angle", degrees: 91.5 });
  assert.equal(hingeFromInfo(null, true).kind, "missed");
  assert.equal(hingeFromInfo({ hinge: null }, true).kind, "unreadable");
  assert.equal(hingeFromInfo({ hinge: { available: false, reason: "SDK has no XCUIDevice.hinge" } }, true).kind, "unreadable");
  assert.equal(hingeFromInfo(null, false).kind, "unreadable");
});

test("crash reports: matched by the bundle id inside, not by the file name alone", () => {
  const ips = (bundle) => `{"app_name":"Demo","bundleID":"${bundle}","name":"Demo"}\n{"crashed":true}`;
  assert.ok(crashIsFor(ips("dev.duobridge.demo"), "dev.duobridge.demo"));
  assert.ok(!crashIsFor(ips("com.example.other"), "dev.duobridge.demo"));
  assert.ok(crashIsFor("Identifier:          dev.duobridge.demo\nCrashed", "dev.duobridge.demo"));
});

test("a phone that doesn't fold: its own turn words (no open, flat or bend); a turn upright is answered at once", () => {
  const iphone = { foldable: false, kind: "physical" };
  assert.equal(requestText("rotate-back", iphone), "Please rotate the iPhone a quarter turn back, so it is tall (portrait).");
  assert.equal(requestText("rotate-upright", iphone), "Please rotate the iPhone a quarter turn, so it is wide (landscape).");
  for (const w of [requestText("rotate-back", iphone), requestText("rotate-upright", iphone)]) assert.doesNotMatch(w, /open|flat|bend|closed|upright/i);
  // In a test run too, whatever the helper guessed about "folded" (a plain phone has no cover).
  assert.equal(helperRequestWords({ action: "rotate", orientation: "portrait", folded: true }, iphone), "Please rotate the iPhone a quarter turn back, so it is tall (portrait)");
  assert.equal(helperRequestWords({ action: "rotate", orientation: "landscape-left", folded: false }, iphone), "Please rotate the iPhone a quarter turn, so it is wide (landscape)");
  // The wait for "back" is for held portrait (tall), as the words say.
  const tall = { posture: { posture: null, activePanel: null, deviceOrientation: "portrait", heldOrientation: "portrait", upright: null, screenOn: true }, panels: [], lock: null };
  assert.equal(satisfiedFor("rotate-back", tall, null, null).ok, true);
  // A turn upright needs the Duo unfolded: on a phone with no hinge it is answered at once, never a wait.
  assert.match(cannotBeDone("rotate-upright", iphone), /^the phone has no hinge; turning it upright needs the Duo unfolded, so nobody was asked\.$/);
  assert.equal(cannotBeDone("rotate-upright", { foldable: true, kind: "physical" }), null);
  assert.equal(cannotBeDone("rotate-back", iphone), null);
  assert.equal(cannotBeDone("fold", { foldable: true, kind: "physical" }), null);
});

test("person requests: the XCTest helper's, in await-human's words (and the helper says the same)", () => {
  const duo = { foldable: true, kind: "physical" };
  assert.equal(helperRequestWords({ action: "fold" }, duo), "Please fold the Duo fully closed");
  assert.equal(helperRequestWords({ action: "unfold" }, duo), "Please open the Duo fully flat, like a tablet, and leave it there");
  assert.equal(helperRequestWords({ action: "fold", firstWait: 30 }, duo),
    "Please fold the Duo fully closed, but first wait until this request shows a second time (about 30 s)");
  assert.equal(helperRequestWords({ action: "hinge", posture: "half-open", degrees: 100 }, duo), "Please open the Duo part way (about 90°) and hold it there. Aim for about 100°");
  assert.equal(helperRequestWords({ action: "hinge", posture: "folded", degrees: 5 }, duo), "Please fold the Duo fully closed");
  assert.equal(helperRequestWords({ action: "rotate", orientation: "landscape-left", folded: false }, duo), requestText("rotate-upright", duo).replace(/\.$/, ""));
  assert.equal(helperRequestWords({ action: "rotate", orientation: "portrait", folded: false }, duo), requestText("rotate-back", duo).replace(/\.$/, ""));
  assert.match(helperRequestWords({ action: "rotate", orientation: "landscape-left", folded: true }, duo), /keep the Duo closed/);
  // The turns as shipped, the same literals helper-decisions-test.mjs pins on the helper's side
  // (DuoDecisions.turnWords), so a one-sided edit fails.
  const turns = {
    upright: "Please keep the Duo fully open, flat like a tablet. Rotate the whole phone a quarter turn, from wide to tall. Don't bend it",
    back: "Please keep the Duo fully open, flat like a tablet. Rotate the whole phone a quarter turn back, from tall to wide. Don't bend it",
    sideways: "Please keep the Duo closed. Rotate the whole phone a quarter turn, from tall to wide",
    closedBack: "Please keep the Duo closed. Rotate the whole phone a quarter turn back, from wide to tall",
  };
  assert.equal(requestText("rotate-upright", duo), `${turns.upright}.`);
  assert.equal(requestText("rotate-back", duo), `${turns.back}.`);
  assert.equal(helperRequestWords({ action: "rotate", orientation: "landscape-left", folded: false }, duo), turns.upright);
  assert.equal(helperRequestWords({ action: "rotate", orientation: "landscape-right", folded: false }, duo), turns.upright);
  assert.equal(helperRequestWords({ action: "rotate", orientation: "portrait", folded: false }, duo), turns.back);
  assert.equal(helperRequestWords({ action: "rotate", orientation: "landscape-left", folded: true }, duo), turns.sideways);
  assert.equal(helperRequestWords({ action: "rotate", orientation: "portrait", folded: true }, duo), turns.closedBack);
  // The helper's own banner text (Swift) must say the same.
  const swift = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "xctest", "DuoBridgeXCTest.swift"), "utf8");
  for (const r of [{ action: "fold" }, { action: "unfold" }, { action: "rotate", orientation: "portrait" }, { action: "rotate", orientation: "landscape-left" },
    { action: "rotate", orientation: "portrait", folded: true }, { action: "rotate", orientation: "landscape-left", folded: true }]) {
    assert.ok(swift.includes(`"${helperRequestWords(r, duo)}"`), `the helper lacks: ${helperRequestWords(r, duo)}`);
  }
  assert.equal(helperDoneReading({ action: "fold" }, { action: "fold", angle: 0 }), "folded at 0°");
  assert.equal(helperDoneReading({ action: "unfold" }, { action: "unfold" }), "open flat (the app's window on that panel; hinge not readable)");
  assert.equal(helperDoneReading({ action: "rotate", orientation: "landscape-left", folded: false }, { action: "rotate", orientation: "landscape-left", angle: 162 }), "turned upright, hinge 162°");
  assert.equal(helperDoneReading({ action: "rotate", orientation: "portrait", folded: false }, { action: "rotate", angle: 180 }), "turned back, hinge 180°");
  assert.equal(helperDoneReading({ action: "rotate", orientation: "landscape-right", folded: true }, { action: "rotate" }), "turned with the cover sideways");
});

test("posture: a phone's request by angle and orientation", () => {
  assert.equal(personAction("hinge", { angle: 5 }).action, "fold");
  assert.equal(personAction("hinge", { angle: 175 }).action, "unfold");
  assert.deepEqual(personAction("hinge", { angle: 100 }), { action: "half-open", message: "Aim for about 100°" });
  assert.equal(personAction("upright", {}).action, "rotate-upright");
  assert.equal(personAction("rotate", { orientation: "landscape-right" }).action, "rotate-upright");
  assert.equal(personAction("turn-back", {}).action, "rotate-back");
});

test("test results: the five words from xcresult's tests", () => {
  const tc = (result, children = []) => ({ nodeType: "Test Case", name: "t()", result, children });
  assert.equal(outcomeOf(tc("Passed")).result, "passed");
  assert.deepEqual(outcomeOf(tc("Failed", [{ nodeType: "Failure Message", name: "File.swift:12: XCTAssertEqual failed" }])), { result: "failed", summary: "File.swift:12: XCTAssertEqual failed" });
  assert.deepEqual(outcomeOf(tc("Skipped", [{ nodeType: "Skip Message", name: "Test skipped - blocked: needs a person to fold the iPhone Duo closed" }])), { result: "blocked", summary: "blocked: needs a person to fold the iPhone Duo closed" });
  assert.equal(outcomeOf(tc("Skipped", [{ nodeType: "Skip Message", name: "Test skipped - not an iPhone Duo" }])).result, "not-run");
  assert.equal(outcomeOf(tc("Expected Failure")).result, "passed");
  assert.equal(outcomeOf(tc("Mixed")).result, "inconclusive");
  const tree = [{ nodeType: "Test Plan", name: "P", children: [{ nodeType: "UI test bundle", name: "DuoBridgeDemoUITests", children: [{ nodeType: "Test Suite", name: "DuoHelperUITests", children: [{ ...tc("Passed"), nodeIdentifier: "DuoHelperUITests/testFoldAndUnfold()" }] }] }] }];
  const [{ node, bundle }] = testCases(tree);
  assert.equal(testId(bundle, node.nodeIdentifier), "DuoBridgeDemoUITests/DuoHelperUITests/testFoldAndUnfold");
});

test("test runs: the live log's lines, for a run stopped before its result bundle", () => {
  const live = new LiveLog();
  live.line("Test Case '-[DuoBridgeDemoUITests.DuoHelperUITests testHalfOpen]' started.");
  live.line("/x/DuoHelperUITests.swift:184: -[DuoBridgeDemoUITests.DuoHelperUITests testHalfOpen] : Test skipped - blocked: needs a person");
  const done = live.line("Test Case '-[DuoBridgeDemoUITests.DuoHelperUITests testHalfOpen]' skipped (0.7 seconds).");
  assert.deepEqual(done, { id: "DuoHelperUITests/testHalfOpen", state: "skipped", message: "blocked: needs a person" });
  assert.equal(liveResult(done.state, done.message), "blocked");
  live.line("Test Case '-[DuoBridgeDemoUITests.DuoHelperUITests testFoldAndUnfold]' started.");
  assert.equal(live.unfinished, "DuoHelperUITests/testFoldAndUnfold");
});

const { configuredPhones } = await import("../dist/device/config.js");
const { listing } = await import("../dist/device/ops.js");
test("devices: configured phones by their label, other paired phones only as a count, no names or identifiers", () => {
  const config = { physicalDevices: [{ id: "AAAA1111-0000-4000-8000-000000000001", label: "duo" }, "BBBB2222-0000-4000-8000-000000000002"] };
  assert.deepEqual(configuredPhones(config).map((p) => p.label), ["duo", "phone-2"]);
  assert.deepEqual(configuredPhones({ physicalDevices: [{ id: "x", label: "Someone’s Duo" }] }).map((p) => p.label), ["phone"], "a label can't carry a name");
  const phone = (id, name, label) => ({ id, name, kind: "physical", destinationId: `${id}-udid`, osVersion: "27.2", productType: "iPhone19,4", state: "connected", foldable: true, allowed: Boolean(label), label });
  const sim = { id: "CCCC3333-0000-4000-8000-000000000003", name: "duobridge-next Duo 27.1", kind: "simulator", destinationId: "CCCC3333-0000-4000-8000-000000000003", osVersion: "27.1", productType: "iPhone-Duo", state: "Booted", foldable: true, allowed: true };
  const shown = listing([phone("AAAA1111-0000-4000-8000-000000000001", "Owner’s iPhone Duo", "duo"), phone("DDDD4444-0000-4000-8000-000000000004", "Someone Else’s iPhone", undefined), sim], () => false);
  const text = JSON.stringify(shown);
  for (const bad of ["Owner’s", "Someone Else", "AAAA1111", "DDDD4444"]) assert.ok(!text.includes(bad), `devices shows ${bad}`);
  assert.equal(shown.data.otherPhysicalDevices, 1);
  assert.match(shown.data.howToAddAPhone, /physicalDevices/);
  assert.equal(shown.data.devices[0].label, "duo");
  assert.equal(shown.data.devices[1].id, sim.id, "simulators keep their UDID");
});

const { judge } = await import("../dist/device/ops.js");
const { isOurRunner } = await import("../dist/device/session.js");
const { redact } = await import("../dist/device/relay.js");
const { cacheDir, runsDir } = await import("../dist/device/config.js");

test("state never goes into the working folder; folders 0700, run files 0600", () => {
  const { mkdtempSync, readdirSync, statSync } = require_fs;
  const work = mkdtempSync(join(require_os.tmpdir(), "duobridge-cwd-"));
  const back = process.cwd();
  process.chdir(work);
  try {
    const run = Run.create("cwd-check", { kind: "simulator", os: "27.1" });
    run.record({ command: "x", result: "passed", summary: "x", ms: 0 });
    assert.deepEqual(readdirSync(work), [], "something was written into the working folder");
    for (const dir of [cacheDir(), runsDir(), run.dir]) assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
    assert.equal(statSync(join(run.dir, "steps.jsonl")).mode & 0o777, 0o600);
  } finally {
    process.chdir(back);
  }
});

test("xcodebuild's destination lists lose every device name", () => {
  const line = "{ platform:iOS, arch:arm64, id:00008150-001A2B3C4D5E6F78, name:Someone’s iPhone }";
  const out = redact(line + "\n" + "Testing on Someone’s iPhone Duo now");
  assert.ok(!/Someone/.test(out), out);
  assert.ok(!/00008150-001A/.test(out), out);
});

test("a runner screenshot that matches no screen isn't passed", () => {
  assert.equal(judge("screenshot", { ok: true, bytes: 10, screens: 2, matchedWindow: false, screen: 0 }).result, "inconclusive");
  assert.equal(judge("screenshot", { ok: true, bytes: 10, screens: 2, matchedWindow: true, screen: 1, width: 1, height: 1 }).result, "passed");
  assert.equal(judge("screenshot", { ok: false, error: { code: "no-matching-screen", message: "No screen matches" } }).result, "failed");
});

test("an action after which the app isn't in front fails; home and back say what happened", () => {
  assert.equal(judge("tap", { ok: true, state: "notRunning", bundleId: "dev.duobridge.demo", action: {} }).result, "failed");
  assert.match(judge("tap", { ok: true, state: "notRunning", bundleId: "dev.duobridge.demo", action: {} }).summary, /no longer running/);
  assert.deepEqual(judge("press", { ok: false, error: { code: "no-effect", message: "home had no effect on this device (x)" } }), { result: "failed", summary: "home had no effect on this device (x)" });
  assert.match(judge("press", { ok: false, error: { code: "no-back-control", message: "no back control found (searched a; b)" } }).summary, /^no back control found/);
});

test("a sheet over the app: an action is blocked and names it; one that came up leads the summary", () => {
  const line = '"Save Password?" (buttons: Not Now, Save)';
  const refused = judge("tap", { ok: false, error: { code: "covered", message: `A sheet, ${line}, is in front of the app and takes every touch; nothing was done.` } });
  assert.equal(refused.result, "blocked");
  assert.ok(refused.summary.startsWith("A sheet, \"Save Password?\""), refused.summary);
  const after = judge("tap", { ok: true, action: { ref: "@e3" }, expect: { status: "timeout", condition: "#row-1 exists" }, cameUp: { kind: "sheet", line } });
  assert.equal(after.result, "failed");
  assert.ok(after.summary.startsWith(`a sheet came up over the app: ${line}; tap @e3 then`), after.summary);
  const changed = judge("tap", { ok: true, action: { ref: "@e3" }, changed: true, counts: { added: 7 }, cameUp: { kind: "sheet", line } });
  assert.equal(changed.result, "passed", "the touch landed before the sheet existed");
  assert.match(judge("alert", { ok: true, tapped: "Not Now", source: "app", alert: { kind: "sheet" }, alertGone: true }).summary, /in the sheet over the app; it closed/);
  const guarded = judge("alert", { ok: false, error: { code: "not-allowed", message: `${line} would change the person's passwords if anything but its dismissing button were tapped` } });
  assert.equal(guarded.result, "blocked");
});

test("a wait for gone says which rule decided", () => {
  assert.equal(judge("wait", { ok: true, status: "met", condition: '[button] "Remove" gone', waitedMs: 120, rule: "2 like it, was 3" }).summary,
    '[button] "Remove" gone: met after 120 ms (2 like it, was 3)');
});

test("a banner without permission: blocked when refused, inconclusive when the permission can't be read", () => {
  const refused = judge("notify", { ok: false, error: { code: "not-authorized", message: "No permission to post a banner: notifications for the runner are denied; authorize first." } });
  assert.deepEqual(refused, { result: "blocked", summary: "No permission to post a banner: notifications for the runner are denied; authorize first." });
  const unread = judge("notify", { ok: false, error: { code: "permission-unknown", message: "The runner's notification permission couldn't be read (the system didn't answer within 5 s), so no banner was posted." } });
  assert.equal(unread.result, "inconclusive");
});

test("an overlay in the way is blocked and says how it clears", () => {
  const r = judge("tap", { ok: false, error: { code: "system-overlay", message: "Notification Center was showing over the app; nothing was done or read. The app was brought back to the front, which closed it." } });
  assert.equal(r.result, "blocked");
  assert.match(r.summary, /^Notification Center was showing/);
});

test("a type step without expect: passed only when the field reads exactly what it should", () => {
  const type = (readBack, extra = {}) => judge("type", { ok: true, action: { ref: "@e5", readBack }, changed: true, ...extra });
  assert.equal(type({ status: "exact", wanted: 4, read: 4, secure: false }).result, "passed");
  const short = type({ status: "short", wanted: 4, read: 3, secure: false });
  assert.equal(short.result, "failed");
  assert.match(short.summary, /fewer characters than it should \(3 of 4 characters\): keys were lost/);
  // "teacup", then a replace with "mango" that lost one delete: "tmango".
  assert.equal(type({ status: "old-text", wanted: 3, read: 4, secure: false }).result, "failed");
  const different = type({ status: "different", wanted: 4, read: 4, secure: false });
  assert.equal(different.result, "inconclusive");
  assert.match(different.summary, /the keyboard or the app may have changed it/);
  assert.match(type({ status: "exact", wanted: 7, read: 7, secure: true }).summary, /secure field: length only/);
  assert.equal(type({ status: "unreadable", wanted: 4, secure: false }).result, "inconclusive");
  assert.equal(type({ status: "no-field" }).result, "inconclusive");
  // An expect always decides.
  assert.equal(type({ status: "different", wanted: 4, read: 4 }, { expect: { status: "met", condition: "#greeting label~x" } }).result, "passed");
  // The read-back carries lengths only.
  assert.ok(!/teacup/.test(JSON.stringify(type({ status: "short", wanted: 6, read: 5 }))));
});

test("an action that leaves a keyboard up with no focused field says so, and isn't passed without expect", () => {
  const kb = /^a keyboard is left on screen with no field focused \(its keys may do nothing; tap a field to give it one\); /;
  const press = judge("press", { ok: true, action: { kind: "press", key: "return", into: "app" }, changed: true, counts: { removed: 2 }, keyboardWithoutFocus: true });
  assert.equal(press.result, "inconclusive");
  assert.match(press.summary, kb);
  assert.match(press.summary, /press read back: 2 removed$/);
  const type = judge("type", { ok: true, action: { ref: "@e5", readBack: { status: "exact", wanted: 2, read: 2 } }, changed: true, keyboardWithoutFocus: true });
  assert.equal(type.result, "inconclusive");
  assert.match(type.summary, kb);
  // Worse verdicts stay; an expect still decides, the keyboard said first.
  assert.equal(judge("type", { ok: true, action: { ref: "@e5", readBack: { status: "short", wanted: 2, read: 1 } }, changed: true, keyboardWithoutFocus: true }).result, "failed");
  const met = judge("tap", { ok: true, action: { ref: "@e3" }, expect: { status: "met", condition: "#closed exists" }, keyboardWithoutFocus: true });
  assert.equal(met.result, "passed");
  assert.match(met.summary, kb);
  // Without the flag, as before.
  assert.deepEqual(judge("press", { ok: true, action: { kind: "press", key: "return" }, changed: true, counts: { removed: 2 } }), { result: "passed", summary: "press read back: 2 removed" });
  // The runner sets it after every action, from XCUITest's keyboard focus, asked twice.
  const driver = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "runner", "Runner", "Driver.swift"), "utf8");
  assert.match(driver, /if app\.state == \.runningForeground, keyboardWithoutFocus\(app, after\) \{ result\["keyboardWithoutFocus"\] = true \}/);
  assert.match(driver, /guard after\.elements\.contains\(where: \{ \$0\.type == \.keyboard && \$0\.visible \}\), noFocus\(\) else \{ return false \}/, "the first look: a visible keyboard in the read");
  // The second look: the keyboard still on screen (its frame meets the window), not only in the tree (review S3).
  assert.match(driver, /let keyboard = app\.keyboards\.firstMatch\n\s*guard keyboard\.exists else \{ return false \}\n\s*let frame = keyboard\.frame\n\s*return frame\.width >= 1 && frame\.height >= 1 && !frame\.intersection\(after\.window\)\.isEmpty && noFocus\(\)/, "the second look");
});

// The helper's person protocol through the same parser test run --person uses: a recorded
// simulator run (REQUEST, DONE, TIMEOUT), and the phone-only lines (the permission request,
// NOTICE) in the helper's own format, as its emit prints them.
const throughParser = (file) => {
  const dir = mkdtempSync(join(tmpdir(), "duobridge-person-"));
  relay.setRelayFile(join(dir, "relay.log"));
  let t = 0;
  const recorded = [];
  const people = new PersonRequests({ target: { foldable: true, kind: "physical" }, quiet: true, now: () => (t += 1000), record: (r) => recorded.push(r) });
  let test = null;
  for (const line of readFileSync(join(fixtures, "helper-person", file), "utf8").split("\n")) {
    test = /Test Case '-\[(.+)\]' started/.exec(line)?.[1] ?? test;
    people.line(line, test);
  }
  people.closeAll("the test run ended before it was done");
  const relayLines = readFileSync(join(dir, "relay.log"), "utf8").trim().split("\n");
  relay.setRelayFile(null);
  rmSync(dir, { recursive: true, force: true });
  return { requests: people.requests, recorded, relayLines, permission: people.permission };
};

test("the helper's lines from a recorded simulator run: relayed and closed as before", () => {
  const { requests, relayLines } = throughParser("simulator-27.1.txt");
  assert.deepEqual(requests.map((r) => [r.n, r.action, r.result]), [[1, "fold", "passed"], [2, "unfold", "blocked"]]);
  assert.equal(requests[0].reading, "folded at 0°");
  assert.equal(requests[0].test, "DuoBridgeDemoUITests.DuoHelperUITests testFoldAndUnfold");
  assert.deepEqual(requests.map((r) => [r.shown, r.seen]), [[0, 0], [0, 0]], "no banner lines on a simulator");
  assert.deepEqual(relayLines.map((l) => l.split("|").slice(0, 2).join("|")), ["ASK|1", "DONE|1", "ASK|2", "BLOCKED|2"]);
  assert.match(relayLines[3], /not seen within 20 s/);
});

test("the phone's lines: the permission as its own request, banners counted, opened-only, an open one closed", () => {
  const { requests, recorded, relayLines, permission } = throughParser("phone-format.txt");
  assert.equal(permission, "authorized");
  assert.deepEqual(requests.map((r) => [r.n, r.action, r.result]),
    [[1, "allow-notifications", "passed"], [2, "fold", "passed"], [3, "unfold", "inconclusive"], [4, "hinge", "blocked"]]);
  assert.equal(requests[0].words, "Please tap Allow when the phone asks whether DuoBridge may send notifications");
  assert.equal(requests[0].reading, "notifications authorized (the permission, read on the phone)");
  assert.deepEqual([requests[1].shown, requests[1].seen], [2, 2], "posted twice (the 30 s reminder), seen twice");
  assert.deepEqual([requests[2].shown, requests[2].seen], [1, 0]);
  assert.match(requests[2].reading, /opened .* whether it is flat can't be read/);
  assert.equal(requests[3].reading, "the test run ended before it was done");
  assert.equal(recorded.length, 4);
  assert.ok(relayLines.every((l) => /^(ASK|DONE|BLOCKED)\|[1-4]\|/.test(l)), relayLines.join("\n"));
  assert.ok(!relayLines.some((l) => /NOTICE/.test(l)), "notices aren't relayed to the person");
});

test("the phone's lines: a permission the helper couldn't read is kept as unknown, not asked", () => {
  const { requests, permission, relayLines } = throughParser("phone-unknown.txt");
  assert.equal(permission, "unknown");
  assert.deepEqual(requests.map((r) => [r.action, r.result, r.shown, r.seen]), [["fold", "passed", 1, 0]]);
  assert.match(requests[0].words, /but first wait until this request shows a second time \(about 30 s\)$/);
  assert.equal(relayLines.filter((l) => l.startsWith("ASK|")).length, 1, "no request to tap Allow when the permission can't be read");
});

test("the phone's lines: a declined permission is blocked and says so; the requests go on", () => {
  const { requests, permission } = throughParser("phone-declined.txt");
  assert.equal(permission, "denied");
  assert.deepEqual(requests.map((r) => [r.action, r.result]), [["allow-notifications", "blocked"], ["fold", "passed"]]);
  assert.equal(requests[0].reading, "notifications denied (the permission, read on the phone): not allowed");
});

test("the phone scripts' interruptions: a command stopped by a signal or exiting 130, a wait cut short", () => {
  const lib = join(dirname(fileURLToPath(import.meta.url)), "lib", "interruption.mjs");
  const script = `
    import { interruptions, Interrupted } from ${JSON.stringify(lib)};
    const stops = interruptions();
    const out = {};
    stops.runSync(process.execPath, ["-e", "process.exit(130)"]);
    try { stops.check(); out.sync = "no"; } catch (e) { out.sync = e instanceof Interrupted ? e.message : String(e); }
    const later = interruptions();
    const ran = await later.run(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]);
    out.async = ran.signal;
    try { later.check(); out.asyncThrew = false; } catch { out.asyncThrew = true; }
    const third = interruptions();
    const t0 = Date.now();
    setTimeout(() => process.kill(process.pid, "SIGINT"), 200);
    try { await third.sleep(20000); out.sleep = "no"; } catch (e) { out.sleep = e.message; }
    out.sleptMs = Date.now() - t0;
    third.cleanUp();
    try { third.check(); out.afterCleanUp = "quiet"; } catch { out.afterCleanUp = "threw"; }
    console.log(JSON.stringify(out));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 });
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(out.sync, "stopped by SIGINT", "exit 130 counts as Ctrl-C");
  assert.equal(out.async, "SIGTERM");
  assert.equal(out.asyncThrew, true);
  assert.match(out.sleep, /^stopped by SIGINT/);
  assert.ok(out.sleptMs < 5000, `the wait ended at the signal, not after 20 s (${out.sleptMs} ms)`);
  assert.equal(out.afterCleanUp, "quiet");
});

await atest("only our own runner's xcodebuild is ever killed", async () => {
  assert.equal(await isOurRunner(process.pid, null), false, "this node process isn't a runner");
  assert.equal(await isOurRunner(999999, null), false);
});

const { overallResult, appsOf } = await import("../dist/device/testrun.js");
const { maskText } = await import("../dist/device/ops.js");
const { stepTexts, stepJson } = await import("../dist/device/output.js");
const relayMod = await import("../dist/device/relay.js");

test("test run's result: failed, blocked, inconclusive, passed, in that order; skips don't count", () => {
  const t = (o) => ({ passed: 0, failed: 0, blocked: 0, "not-run": 0, inconclusive: 0, ...o });
  const ok = { exitCode: 0, cutShort: false };
  assert.equal(overallResult(t({ passed: 9, "not-run": 2 }), ok), "passed");
  assert.equal(overallResult(t({ passed: 9, failed: 1 }), ok), "failed");
  assert.equal(overallResult(t({ passed: 9, blocked: 1, inconclusive: 1 }), ok), "blocked");
  assert.equal(overallResult(t({ passed: 9 }), { exitCode: 65, cutShort: false }), "inconclusive", "a device dropping mid-run isn't passed");
  assert.equal(overallResult(t({ passed: 9 }), { exitCode: 0, cutShort: true }), "inconclusive");
  assert.equal(overallResult(t({ passed: 9, inconclusive: 1 }), ok), "inconclusive");
  assert.equal(overallResult(t({ "not-run": 3 }), ok), "not-run");
});

await atest("test run on a phone installs only allowed apps, read from the built products", async () => {
  const ids = { "/b/App.app": "com.example.app", "/b/AppUITests-Runner.app": "com.example.app.uitests.xctrunner", "/b/Other.app": "com.example.other", "/b/Messages.app": "com.apple.MobileSMS" };
  const read = async (p) => ids[p] ?? null;
  const target = (extra = []) => ({
    TestHostPath: "__TESTROOT__/AppUITests-Runner.app",
    UITargetAppPath: "__TESTROOT__/App.app",
    TestHostBundleIdentifier: "com.example.app.uitests.xctrunner",
    DependentProductPaths: ["__TESTROOT__/App.app", "__TESTROOT__/AppUITests-Runner.app", "__TESTROOT__/AppUITests-Runner.app/PlugIns/AppUITests.xctest", ...extra],
  });
  let r = await appsOf({ AppUITests: target(), __xctestrun_metadata__: { FormatVersion: 1 } }, "/b", ["com.example.app"], read);
  assert.deepEqual(r.refused, []);
  assert.deepEqual(r.apps.map((a) => a.role).sort(), ["app under test", "test runner"]);
  r = await appsOf({ TestConfigurations: [{ TestTargets: [target(["__TESTROOT__/Other.app", "__TESTROOT__/Messages.app"])] }] }, "/b", ["com.example.app"], read);
  assert.deepEqual(r.refused.sort(), ["com.apple.MobileSMS", "com.example.other"], "an extra app, and an Apple app not listed");
  r = await appsOf({ TestConfigurations: [{ TestTargets: [target(["__TESTROOT__/Messages.app"])] }] }, "/b", ["com.example.app", "com.apple.MobileSMS"], read);
  assert.deepEqual(r.refused, [], "an Apple app the config lists exactly");
  ids["/b/Settings.app"] = "com.apple.Preferences";
  r = await appsOf({ TestConfigurations: [{ TestTargets: [target(["__TESTROOT__/Settings.app"])] }] }, "/b", ["com.example.app", "com.apple.Preferences"], read);
  assert.deepEqual(r.refused, ["com.apple.Preferences"], "the never-list even if listed");
  r = await appsOf({ AppUITests: target() }, "/b", [], read);
  assert.deepEqual(r.refused.sort(), ["com.example.app", "com.example.app.uitests.xctrunner"], "a runner is allowed only with its app");
});

test("one scrubber for everything that leaves the process: a phone's name, ids and tunnel, in every field", () => {
  relayMod.hideName("Owner’s iPhone Duo", "the phone");
  relayMod.hidePhoneId("AAAA1111-2222-3333-4444-555566667777");
  relayMod.hidePhoneId("00008150-000A1B2C3D4E5F60");
  const leaky = {
    result: "blocked",
    summary: "The runner refused",
    data: {
      error: "xcodebuild: Unable to find Owner’s iPhone Duo (00008150-000A1B2C3D4E5F60)",
      details: { log: "Testing on Owner’s iPhone Duo at http://[fd12:3456::1]:5000" },
      logPath: "/x/sessions/AAAA1111-2222-3333-4444-555566667777-runner-1.log",
      restarts: ["2026-11-17T20:00:00Z snapshot: connect ECONNREFUSED fd12:3456:789a::1:5000"],
      lines: ["{ platform:iOS, id:x, name:Someone’s iPhone }"],
      snapshot: "s1 Owner’s iPhone Duo",
      path: "/Users/you/Library/Caches/duobridge/shot.png",
      simulator: "DEADBEEF-0000-4000-8000-00000000CAFE",
    },
  };
  const { json, extra } = stepTexts(leaky);
  const cli = stepJson(leaky);
  for (const text of [json, ...extra, cli]) {
    for (const bad of ["Owner’s", "Someone’s", "AAAA1111", "00008150-000A", "fd12:"]) assert.ok(!text.includes(bad), `${bad} left in ${text.slice(0, 80)}`);
  }
  assert.ok(json.includes("/Users/you/Library/Caches/duobridge/shot.png"), "paths callers need stay");
  assert.ok(json.includes("DEADBEEF-0000-4000-8000-00000000CAFE"), "simulator UDIDs stay");
});

test("withheld text is masked where the screen shows it too", () => {
  assert.equal(maskText('@e5 [text-field] #nameField ="Bea"', "Bea"), '@e5 [text-field] #nameField ="•••"');
});

test("the relay file is created 0600", () => {
  const dir = require_fs.mkdtempSync(join(require_os.tmpdir(), "duobridge-relay-mode-"));
  relayMod.setRelayFile(join(dir, "relay.log"));
  relayMod.ask("Please fold the Duo fully closed");
  relayMod.setRelayFile(null);
  assert.equal(require_fs.statSync(join(dir, "relay.log")).mode & 0o777, 0o600);
});

const { stuckOf, afterNoAnswer } = await import("../dist/device/session.js");
const { PERSON_GRACE_S } = await import("../dist/device/testrun.js");
const { checkPersonRun } = await import("./lib/person-run.mjs");

test("a runner stuck in a SpringBoard query: its answer read; a call without one judged by the runner's health", () => {
  const stuck = { ok: false, error: { code: "runner-stuck", message: "The system (SpringBoard) didn't answer the check for a notification banner within 15 s during screenshot, before anything was done; the runner is stopping so a new one can start." },
    stuck: { what: "the check for a notification banner", command: "screenshot", seconds: 15, acted: false } };
  assert.deepEqual(stuckOf(stuck), { what: "the check for a notification banner", command: "screenshot", seconds: 15, acted: false });
  // Without the details, it may have acted: never "nothing was done" unread.
  assert.equal(stuckOf({ ok: false, error: { code: "runner-stuck", message: "…" } }).acted, true);
  assert.equal(stuckOf({ ok: true }), null);
  assert.equal(stuckOf({ ok: false, error: { code: "covered", message: "…" } }), null);
  // Should one reach the judge without callRunner, it is inconclusive and says why in its own words.
  assert.deepEqual(judge("screenshot", stuck), { result: "inconclusive", summary: stuck.error.message });
  assert.equal(judge("notify", { ok: false, error: { code: "notify-no-answer", message: "The notification service didn't answer within 5 s, so whether the request shows on the phone can't be told." } }).result, "inconclusive");
  // A call without an answer in its time: the health decides at once, no 10-minute wait.
  assert.equal(afterNoAnswer(null, 120_000, "c1"), "gone");
  assert.equal(afterNoAnswer({ ok: true, busy: false }, 120_000, "c1"), "lost", "not busy: the reply went missing");
  assert.equal(afterNoAnswer({ ok: true, busy: true, command: "screenshot", busyMs: 119_000, call: "c1", limitMs: 120_000 }, 120_000, "c1"), "stuck", "its own command, still running");
  // The review's case: an agent's app launch (300 s limit) beside a person's 20 s calls is left alone.
  assert.equal(afterNoAnswer({ ok: true, busy: true, command: "app", busyMs: 40_000, call: "agent", limitMs: 300_000 }, 20_000, "person"), "queued");
  assert.equal(afterNoAnswer({ ok: true, busy: true, command: "app", busyMs: 301_000, call: "agent", limitMs: 300_000 }, 20_000, "person"), "stuck", "another caller's, past its own limit");
  // A command that came without a call id (a script's): judged by this call's time, as before.
  assert.equal(afterNoAnswer({ ok: true, busy: true, command: "e2e-hang", busyMs: 19_000 }, 15_000, "c1"), "stuck");
  assert.equal(afterNoAnswer({ ok: true, busy: true, command: "snapshot", busyMs: 2_000 }, 120_000, "c1"), "queued");
});

test("person requests in a test run: closed by the host when the test goes quiet or ends; the watchdog's reason; the relay lag", () => {
  const dir = mkdtempSync(join(tmpdir(), "duobridge-quiet-"));
  relay.setRelayFile(join(dir, "relay.log"));
  let now = 1_000_000;
  const people = new PersonRequests({ target: { foldable: true, kind: "simulator" }, quiet: true, now: () => now });
  const req = (id, extra = {}) => `DUOBRIDGE-HUMAN-REQUEST ${JSON.stringify({ id, action: "fold", message: "fold the iPhone Duo closed", timeoutSeconds: 20, at: now - 300, ...extra })}`;
  people.line(req("q1"), "DuoHelperUITests/testAPersonAnswers");
  now += (20 + PERSON_GRACE_S - 1) * 1000;
  people.tick();
  assert.equal(people.requests.length, 0, "still within its wait and the grace");
  now += 2_000;
  people.tick();
  assert.equal(people.requests[0].result, "blocked");
  assert.match(people.requests[0].reading, /^no word from the test 30 s after its own 20 s wait: it stopped answering/);
  assert.equal(people.requests[0].relayLagMs, 300, "from the helper's print to the ASK line");
  // A test that ended with its request open: closed at once.
  people.line(req("q2"), "DuoHelperUITests/testTurnsByAPerson");
  people.testEnded("DuoHelperUITests/testTurnsByAPerson", "failed");
  assert.equal(people.requests[1].reading, "the test ended (failed) before the request was done");
  // The helper's own watchdog: its reason is the reading.
  people.line(req("q3"), "DuoHelperUITests/testAPersonAnswers");
  people.line(`DUOBRIDGE-HUMAN-TIMEOUT ${JSON.stringify({ id: "q3", action: "fold", reason: "the test stopped answering while reading the hinge and the app's window (nothing for 20 s), so nothing can confirm the step" })}`, null);
  assert.match(people.requests[2].reading, /^the test stopped answering while reading the hinge/);
  // An older helper's line has no print time: the lag is unknown, not zero.
  people.line(req("q4", { at: undefined }), null);
  people.line(`DUOBRIDGE-HUMAN-DONE ${JSON.stringify({ id: "q4", action: "fold", angle: 0 })}`, null);
  assert.equal(people.requests[3].relayLagMs, null);
  const lines = readFileSync(join(dir, "relay.log"), "utf8").trim().split("\n");
  assert.deepEqual(lines.map((l) => l.split("|").slice(0, 2).join("|")), ["ASK|1", "BLOCKED|1", "ASK|2", "BLOCKED|2", "ASK|3", "BLOCKED|3", "ASK|4", "DONE|4"]);
  relay.setRelayFile(null);
  rmSync(dir, { recursive: true, force: true });
});

const { postOutcome, phoneBannerOf, phoneBannerLine, satisfied } = await import("../dist/device/human.js");

test("await-human's turn of the open Duo: done only while it stays flat where the hinge reads", () => {
  const open = (held, rotation) => ({ posture: { posture: "unfolded", activePanel: "inner", heldOrientation: held }, panels: [{ role: "inner", active: true, rotation }] });
  const upright = open("portrait", "rot0");
  assert.equal(satisfied("rotate-upright", upright, 180, null).ok, true);
  const sagging = satisfied("rotate-upright", upright, 120, null);
  assert.deepEqual([sagging.ok, sagging.turnedNotFlat], [false, true], "turned upright while it sagged to 120°: not done, said");
  assert.equal(satisfied("rotate-upright", upright, null, null).ok, true, "no hinge reading: the panel and the hold decide, as before");
  assert.match(satisfied("rotate-upright", upright, null, null).checks.join("; "), /flatness not checked/);
  assert.equal(satisfied("rotate-back", open("landscape-right", "rot90"), 150, null).ok, true, "150° is a hand's flat, as for an unfold");
  assert.equal(satisfied("rotate-back", open("landscape-right", "rot90"), 149, null).turnedNotFlat, true);
});

test("a banner post the system didn't answer is unconfirmed, never shown: the request's record says so", () => {
  assert.equal(postOutcome({ ok: true, posted: "duobridge-request" }), "posted");
  assert.equal(postOutcome({ ok: false, error: { code: "notify-no-answer", message: "…" } }), "unconfirmed");
  assert.equal(postOutcome({ ok: false, error: { code: "permission-unknown", message: "…" } }), "unconfirmed");
  assert.equal(postOutcome(null), "unconfirmed", "no answer at all (the runner restarted twice, a lost reply)");
  assert.equal(postOutcome({ ok: false, error: { code: "not-authorized", message: "…" } }), "refused");
  assert.equal(postOutcome({ ok: false, error: { code: "notify-failed", message: "…" } }), "failed");
  assert.equal(phoneBannerOf([]), "off");
  assert.equal(phoneBannerOf(["posted", "posted"]), "posted");
  assert.equal(phoneBannerOf(["posted", "unconfirmed", "posted"]), "unconfirmed", "one unanswered post makes it unconfirmed");
  assert.equal(phoneBannerOf(["refused"]), "not-allowed");
  assert.equal(phoneBannerOf(["failed", "refused"]), "failed");
  assert.equal(phoneBannerLine(["posted"]), null);
  assert.equal(phoneBannerLine(["unconfirmed", "posted", "unconfirmed"]),
    "the request's banner on the phone is unconfirmed: the system didn't answer 2 of 3 posts (the printed line, the relay and the Mac notification went out)");
  // In a test run the helper's posts get no answer: only a sighting confirms its banner.
  const dir = mkdtempSync(join(tmpdir(), "duobridge-banner-"));
  relay.setRelayFile(join(dir, "relay.log"));
  const people = new PersonRequests({ target: { foldable: true, kind: "physical" }, quiet: true });
  for (const [id, seen] of [["b1", false], ["b2", true]]) {
    people.line(`DUOBRIDGE-HUMAN-REQUEST ${JSON.stringify({ id, action: "fold", timeoutSeconds: 60 })}`, null);
    people.line(`DUOBRIDGE-HUMAN-NOTICE ${JSON.stringify({ id, shown: 1, seen })}`, null);
    people.line(`DUOBRIDGE-HUMAN-DONE ${JSON.stringify({ id, action: "fold", angle: 0 })}`, null);
  }
  people.line(`DUOBRIDGE-HUMAN-REQUEST ${JSON.stringify({ id: "b3", action: "fold", timeoutSeconds: 60 })}`, null);
  people.line(`DUOBRIDGE-HUMAN-DONE ${JSON.stringify({ id: "b3", action: "fold", angle: 0 })}`, null);
  assert.deepEqual(people.requests.map((r) => r.phoneBanner), ["unconfirmed", "seen", "off"]);
  relay.setRelayFile(null);
  rmSync(dir, { recursive: true, force: true });
});

test("a test run's request keeps every reading side by side and says a mismatch to the person; INFO lines aren't checks", () => {
  const dir = mkdtempSync(join(tmpdir(), "duobridge-readings-"));
  relay.setRelayFile(join(dir, "relay.log"));
  let now = 5_000_000;
  const people = new PersonRequests({ target: { foldable: true, kind: "physical" }, quiet: true, now: () => now });
  people.line(`DUOBRIDGE-HUMAN-REQUEST ${JSON.stringify({ id: "t1", action: "rotate", orientation: "landscape-left", folded: false, timeoutSeconds: 240 })}`, "DuoHelperUITests/testTurnsByAPerson");
  people.line(`DUOBRIDGE-HUMAN-READINGS ${JSON.stringify({ id: "t1", deviceOrientation: "landscape-right", window: "951x669", panel: "inner", angle: "180", appSize: "951x669", at: now })}`, null);
  people.hostReading({ activePanel: "inner", held: "landscape-right", innerRotation: "rot90" });
  now += 4_000;
  people.line(`DUOBRIDGE-HUMAN-READINGS ${JSON.stringify({ id: "t1", deviceOrientation: "portrait", window: "669x951", panel: "inner", angle: "120", appSize: "669x951", at: now })}`, null);
  people.line(`DUOBRIDGE-HUMAN-MISMATCH ${JSON.stringify({ id: "t1", action: "rotate", words: "Turned, but the Duo is at 120°, not flat. Please open it fully again, flat like a tablet, and don't bend it" })}`, null);
  people.line(`DUOBRIDGE-HUMAN-TIMEOUT ${JSON.stringify({ id: "t1", action: "rotate", reason: "The Duo was turned but the app didn't turn. Portrait Orientation Lock may be on, or the app doesn't support this orientation. Readings: the device's own orientation portrait (landscape-right at the start), the app's window 669×951 on the inner panel (reads turned), the app's own size 951x669, hinge 178°" })}`, null);
  const [r] = people.requests;
  assert.deepEqual(r.readings.map((x) => [x.source, x.deviceOrientation ?? x.activePanel, x.window ?? x.held]),
    [["helper", "landscape-right", "951x669"], ["devicectl", "inner", "landscape-right"], ["helper", "portrait", "669x951"]]);
  assert.deepEqual(r.mismatches, ["Turned, but the Duo is at 120°, not flat. Please open it fully again, flat like a tablet, and don't bend it"]);
  assert.equal(r.result, "blocked");
  assert.match(r.reading, /^The Duo was turned but the app didn't turn\. Portrait Orientation Lock may be on.*the app's own size 951x669/);
  relay.info("ready: up to 13 request(s)");
  const lines = readFileSync(join(dir, "relay.log"), "utf8").trim().split("\n");
  assert.deepEqual(lines.map((l) => l.split("|").slice(0, 2).join("|")), ["ASK|1", "ASK|1", "BLOCKED|1", "INFO|ready: up to 13 request(s)"]);
  assert.match(lines[1], /^ASK\|1\|Turned, but the Duo is at 120°, not flat/);
  assert.equal(checkPersonRun({ result: "passed", data: { requests: [{ n: 1, action: "fold", result: "passed", reading: "folded at 0°", relayLagMs: 10 }], tests: [] } }, `ASK|1|x\nDONE|1|y\n${lines[3]}`).ok, true, "an INFO line is no request and no result");
  relay.setRelayFile(null);
  rmSync(dir, { recursive: true, force: true });
});

test("a phone's test run: the Focus note once before the first request; the helper's INFO relayed, never a request", () => {
  const dir = mkdtempSync(join(tmpdir(), "duobridge-focus-"));
  relay.setRelayFile(join(dir, "relay.log"));
  const said = [];
  const people = new PersonRequests({ target: { foldable: true, kind: "physical" }, quiet: true, focusNote: true, log: (l) => said.push(l) });
  people.line(`DUOBRIDGE-HUMAN-REQUEST ${JSON.stringify({ id: "f1", action: "unfold", timeoutSeconds: 90 })}`, null);
  people.line(`DUOBRIDGE-HUMAN-INFO ${JSON.stringify({ id: "f1", words: "The request was posted on the phone but isn't showing on its screen. A Focus may be hiding it: allow DuoBridge's test apps in that Focus, or turn it off." })}`, null);
  people.line(`DUOBRIDGE-HUMAN-DONE ${JSON.stringify({ id: "f1", action: "unfold", angle: 180 })}`, null);
  people.line(`DUOBRIDGE-HUMAN-REQUEST ${JSON.stringify({ id: "f2", action: "fold", timeoutSeconds: 90 })}`, null);
  people.line(`DUOBRIDGE-HUMAN-DONE ${JSON.stringify({ id: "f2", action: "fold", angle: 0 })}`, null);
  const lines = readFileSync(join(dir, "relay.log"), "utf8").trim().split("\n");
  assert.deepEqual(lines.map((l) => l.split("|").slice(0, 2).join("|")),
    [`INFO|${FOCUS_NOTE}`, "ASK|1", "INFO|The request was posted on the phone but isn't showing on its screen. A Focus may be hiding it: allow DuoBridge's test apps in that Focus, or turn it off", "DONE|1", "ASK|2", "DONE|2"]);
  assert.equal(FOCUS_NOTE, "If a Focus is on (Sleep, Work or another), allow DuoBridge's test apps in it or turn it off now. It hides these requests on the phone");
  assert.deepEqual(people.infos.length, 2);
  assert.deepEqual(people.requests.map((r) => r.result), ["passed", "passed"], "an INFO line is no request and no result");
  assert.ok(said.includes(`${FOCUS_NOTE}.`), "printed too");
  // Off when the caller said it already (DUOBRIDGE_FOCUS_NOTE_SAID=1 sets focusNote false), and off on a simulator.
  const quietOne = new PersonRequests({ target: { foldable: true, kind: "simulator" }, quiet: true });
  quietOne.line(`DUOBRIDGE-HUMAN-REQUEST ${JSON.stringify({ id: "s1", action: "fold", timeoutSeconds: 90 })}`, null);
  assert.deepEqual(quietOne.infos, []);
  relay.setRelayFile(null);
  rmSync(dir, { recursive: true, force: true });
});

test("the simulator person run's check: each ASK within 2 s of the helper's line, each request confirmed by a reading", () => {
  const request = (n, extra = {}) => ({ n, action: "fold", result: "passed", reading: "folded at 0°", relayLagMs: 40, ...extra });
  const run = (requests, tests = [{ id: "A/B/t1", result: "passed" }, { id: "A/B/t2", result: "passed" }]) => ({ result: "passed", summary: "", data: { requests, tests } });
  const relayFor = (count) => Array.from({ length: count }, (_, i) => `ASK|${i + 1}|Please …\nDONE|${i + 1}|folded at 0°, seen after 3 s`).join("\n");
  assert.equal(checkPersonRun(run([request(1), request(2, { action: "rotate", reading: "turned upright, hinge 180°" })]), relayFor(2), { passed: 2 }).ok, true);
  assert.equal(checkPersonRun(run([request(1), request(2, { action: "rotate", reading: "turned back" })]), relayFor(2), { passed: 2 }).ok, true, "a turn back without a hinge reading still names what turned");
  const late = checkPersonRun(run([request(1, { relayLagMs: 2_500 })]), relayFor(1), { passed: 2 });
  assert.deepEqual(late.problems, ["request 1: its ASK line was written 2500 ms after the helper printed it (limit 2000 ms)"]);
  assert.match(checkPersonRun(run([request(1, { relayLagMs: null })]), relayFor(1)).problems[0], /print time is missing/);
  assert.match(checkPersonRun(run([request(1, { reading: "done" })]), relayFor(1)).problems[0], /without a reading that confirms it/);
  assert.match(checkPersonRun(run([request(1, { result: "blocked", reading: "not seen within 180 s" })]), relayFor(1)).problems[0], /is blocked/);
  assert.match(checkPersonRun(run([request(1)]), "ASK|1|Please …").problems.join(" "), /no DONE line for request 1/);
  assert.equal(checkPersonRun(run([request(1)]), "ASK|1|Please …\nASK|1|Turned, but …\nDONE|1|folded at 0°").ok, true, "a clarification keeps its number");
  assert.match(checkPersonRun(run([request(1)], [{ id: "A/B/t1", result: "failed", summary: "x" }]), relayFor(1)).problems.join(" "), /1 test\(s\) failed/);
});

const { attachmentFiles, saveAttachments, attachmentsOf, ownName, keptAttachment } = await import("../dist/device/xcresult.js");
const { notInFront, stepVerdict } = await import("../dist/device/ops.js");
const MADE_UP = ["6F1A2B3C-1111-4222-8333-0123456789AB", "7A2B3C4D-2222-4333-8444-123456789ABC", "8B3C4D5E-3333-4444-8555-23456789ABCD"];

test("a test run's attachments: named so redaction leaves them, saved 0600, text redacted, every report link opens", () => {
  const staging = mkdtempSync(join(tmpdir(), "duobridge-attach-"));
  const uuids = MADE_UP;
  writeFileSync(join(staging, `${uuids[0]}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  writeFileSync(join(staging, `${uuids[1]}.txt`), `log written in ${homedir()}/Projects/app on DEADBEEF-0000-4000-8000-00000000CAFE\n`);
  writeFileSync(join(staging, `${uuids[2]}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 3]));
  const entries = [
    { testIdentifier: "DuoHelperUITests/testScreenshot()", testIdentifierURL: "test://x/A/DuoHelperUITests/testScreenshot", attachments: [
      { exportedFileName: `${uuids[0]}.png`, suggestedHumanReadableName: `folded_0_${uuids[0]}.png` },
      { exportedFileName: `${uuids[1]}.txt` }] },
    // The same Class/test from a second bundle: its own name, not a collision.
    { testIdentifier: "DuoHelperUITests/testScreenshot()", testIdentifierURL: "test://x/B/DuoHelperUITests/testScreenshot", attachments: [{ exportedFileName: `${uuids[2]}.png` }] },
  ];
  assert.deepEqual(attachmentFiles(entries).map((f) => f.to), ["DuoHelperUITests-testScreenshot-1-folded.png", "DuoHelperUITests-testScreenshot-2.txt", "DuoHelperUITests-testScreenshot-3.png"]);
  for (const f of attachmentFiles(entries)) assert.equal(redact(f.to), f.to);
  assert.equal(attachmentFiles([{ testIdentifier: "A b/c(d)()", attachments: [{ exportedFileName: "x.PNG" }] }])[0].to, "A-b-c-d-1.png", "letters, digits and _.- only");

  const run = Run.create("attach-check", { kind: "simulator", os: "27.1" });
  const saved = saveAttachments(staging, entries, run);
  assert.equal(saved.byId.get("DuoHelperUITests/testScreenshot").length, 3, "a test listed twice keeps every file");
  assert.deepEqual(saved.byUrl.get("test://x/B/DuoHelperUITests/testScreenshot"), ["attachments/DuoHelperUITests-testScreenshot-3.png"]);
  run.record({ command: "test A/DuoHelperUITests/testScreenshot", result: "passed", summary: "passed", ms: 1, evidence: { files: saved.byUrl.get("test://x/A/DuoHelperUITests/testScreenshot") } });
  run.record({ command: "test x", result: "passed", summary: "passed", ms: 1, evidence: { files: ["odd name (1)|x#y?.txt"] } });
  const { markdown } = run.writeReport();
  const report = readFileSync(markdown, "utf8");
  for (const u of uuids) assert.ok(!report.includes(u), `${u} in the report`);
  assert.ok(!/a device/.test(report), report);
  assert.ok(report.includes("(odd%20name%20%281%29%7Cx%23y%3F.txt)"), "a target's spaces, parentheses, |, # and ? are encoded");
  const real = [...report.matchAll(/\]\(([^)]+)\)/g)].map((m) => decodeURIComponent(m[1])).filter((t) => !t.startsWith("odd"));
  assert.equal(real.length, 2);
  for (const t of real) {
    assert.ok(existsSync(join(run.dir, t)), `the link ${t} opens nothing`);
    assert.equal(require_fs.statSync(join(run.dir, t)).mode & 0o777, 0o600, t);
  }
  const text = readFileSync(join(run.dir, "attachments", "DuoHelperUITests-testScreenshot-2.txt"), "utf8");
  assert.ok(!text.includes(homedir()) && !text.includes("DEADBEEF"), text);
  assert.match(text, /^log written in ~\/Projects\/app on a device/);
  assert.deepEqual([...readFileSync(join(run.dir, "attachments", "DuoHelperUITests-testScreenshot-1-folded.png"))], [0x89, 0x50, 0x4e, 0x47, 0, 1, 2], "images are copied as they are");
  rmSync(staging, { recursive: true, force: true });
});

test("attachments by test URL: a test without its own never takes a same-named test's from another bundle", () => {
  const saved = { byId: new Map([["C/t", ["attachments/C-t-1.png"]]]), byUrl: new Map([["test://x/A/C/t", ["attachments/C-t-1.png"]]]) };
  assert.deepEqual(attachmentsOf({ name: "t()", nodeIdentifier: "C/t()", nodeIdentifierURL: "test://x/A/C/t" }, saved), ["attachments/C-t-1.png"]);
  assert.deepEqual(attachmentsOf({ name: "t()", nodeIdentifier: "C/t()", nodeIdentifierURL: "test://x/B/C/t" }, saved), [], "bundle B's C/t has none of its own");
  const noUrls = { byId: saved.byId, byUrl: new Map() };
  assert.deepEqual(attachmentsOf({ name: "t()", nodeIdentifier: "C/t()", nodeIdentifierURL: "test://x/B/C/t" }, noUrls), ["attachments/C-t-1.png"], "a manifest without URLs: by Class/test");
  assert.deepEqual(attachmentsOf({ name: "t()", nodeIdentifier: "C/t()" }, saved), ["attachments/C-t-1.png"], "a node without a URL: by Class/test");
});

test("attachment names: case, length, letters of any script, redacted test names, no collisions, one bad file", () => {
  const staging = mkdtempSync(join(tmpdir(), "duobridge-names-"));
  const file = (name, data) => (writeFileSync(join(staging, name), data), { exportedFileName: name });
  const long = `C/test${"x".repeat(300)}()`;
  const entries = [
    { testIdentifier: "C/testA()", attachments: [file("a.png", "A\0")] },
    { testIdentifier: "C/testa()", attachments: [file("b.png", "a\0")] },
    { testIdentifier: long, attachments: [file("c.txt", "long")] },
    { testIdentifier: "Testes/testDobrarÉcran()", attachments: [file("d.png", "d\0")] },
    // A test name redaction rewrites (a UUID in it) is named as redacted, and counted with the same name's other files.
    { testIdentifier: `C/${MADE_UP[0]}()`, attachments: [file("e.png", "e\0")] },
    { testIdentifier: "attachment", attachments: [file("f.png", "f\0")] },
    { testIdentifier: `C/${MADE_UP[1]}()`, attachments: [file("g.png", "g\0")] },
    // Any extension: valid UTF-8 without a NUL is redacted; a binary plist is copied as it is.
    { testIdentifier: "C/testData()", attachments: [file("h.dat", `at ${homedir()}/x`), file("i.plist", Buffer.from("bplist00\0\x01" + homedir()))] },
    { testIdentifier: "C/testBad()", attachments: [file("j.png", "j\0")] },
  ];
  const names = attachmentFiles(entries).map((f) => f.to);
  assert.equal(names[0], "C-testA-1.png");
  assert.equal(names[1], "C-testa-2.png", "C/testA and C/testa count together: the disk ignores case");
  assert.ok(Buffer.byteLength(names[2]) <= 110 && names[2].startsWith("C-testxxx"), names[2]);
  assert.equal(names[3], "Testes-testDobrarÉcran-1.png");
  assert.deepEqual(names.slice(4, 7), ["C-a-device-1.png", "attachment-1.png", "C-a-device-2.png"]);
  assert.equal(new Set(names.map((x) => x.toLowerCase())).size, names.length);
  for (const x of names) assert.equal(redact(x), x);
  const run = Run.create("names-check", { kind: "simulator", os: "27.1" });
  const failing = { save: (sub, name, data) => { if (name.startsWith("C-testBad")) throw new Error("ENAMETOOLONG"); return run.save(sub, name, data); } };
  const saved = saveAttachments(staging, entries, failing);
  assert.equal([...saved.byId.values()].flat().length, names.length - 1, "one file that can't be saved leaves the others");
  assert.equal(saved.byId.get("C/testBad"), undefined);
  assert.equal(readFileSync(join(run.dir, "attachments", "C-testA-1.png"), "utf8"), "A\0");
  assert.equal(readFileSync(join(run.dir, "attachments", "C-testa-2.png"), "utf8"), "a\0");
  assert.ok(existsSync(join(run.dir, saved.byId.get(long.replace(/\(\)$/, ""))[0])));
  assert.equal(readFileSync(join(run.dir, "attachments", "C-testData-1.dat"), "utf8"), "at ~/x");
  assert.ok(readFileSync(join(run.dir, "attachments", "C-testData-2.plist")).includes(Buffer.from(homedir())), "a binary plist is copied as it is");
  assert.equal(attachmentFiles([{ testIdentifier: "C/t()", attachments: [{ exportedFileName: "z.png", suggestedHumanReadableName: "Screen shot: inner/panel_3_" + MADE_UP[2] + ".png" }] }])[0].to, "C-t-1-Screen-shot-inner-panel.png");
  rmSync(staging, { recursive: true, force: true });
});

test("attachment names: a phone's name and a home path are redacted before the name is cleaned, never in a file name or the report", () => {
  relay.hideName("Pat’s Duo", "the phone");
  const staging = mkdtempSync(join(tmpdir(), "duobridge-hidden-"));
  writeFileSync(join(staging, "a.png"), "a\0");
  writeFileSync(join(staging, "b.png"), "b\0");
  const home = homedir();
  const user = home.split("/").pop();
  const entries = [
    { testIdentifier: "C/test on Pat’s Duo()", attachments: [{ exportedFileName: "a.png", suggestedHumanReadableName: `shot of Pat’s Duo in ${home}/Shots_0_${MADE_UP[0]}.png` }] },
    { testIdentifier: `C/test ${home}/x on Pat’s Duo()`, attachments: [{ exportedFileName: "b.png", suggestedHumanReadableName: "plain.png" }] },
  ];
  const names = attachmentFiles(entries).map((f) => f.to);
  for (const x of names) {
    for (const bad of ["Pat", user, "Users"]) assert.ok(!x.includes(bad), `${bad} in ${x}`);
    assert.equal(redact(x), x);
  }
  const run = Run.create("hidden-check", { kind: "simulator", os: "27.1" });
  const saved = saveAttachments(staging, entries, run);
  run.record({ command: "test C/x", result: "passed", summary: "passed", ms: 1, evidence: { files: [...saved.byId.values()].flat() } });
  const report = readFileSync(run.writeReport().markdown, "utf8");
  for (const bad of ["Pat", user, "/Users/"]) assert.ok(!report.includes(bad), `${bad} in the report`);
  for (const t of [...report.matchAll(/\]\(([^)]+)\)/g)].map((m) => decodeURIComponent(m[1]))) assert.ok(existsSync(join(run.dir, t)), t);
  rmSync(staging, { recursive: true, force: true });
});

test("attachment names: a hidden name with an accent, composed or decomposed, never reaches a file name or the report", () => {
  const composed = "José’s Duo";
  const decomposed = "José’s Duo";
  relay.hideName(composed, "the phone");
  const staging = mkdtempSync(join(tmpdir(), "duobridge-accent-"));
  const entries = ["a", "b", "c", "d"].map((x, i) => {
    writeFileSync(join(staging, `${x}.png`), `${x}\0`);
    const form = i % 2 ? decomposed : composed;
    return i < 2
      ? { testIdentifier: `C/test on ${form}()`, attachments: [{ exportedFileName: `${x}.png` }] }
      : { testIdentifier: "C/t()", attachments: [{ exportedFileName: `${x}.png`, suggestedHumanReadableName: `shot of ${form}.png` }] };
  });
  const names = attachmentFiles(entries).map((f) => f.to);
  const bad = (x) => /Jos/i.test(x.normalize("NFC"));
  for (const x of names) assert.ok(!bad(x), x);
  const run = Run.create("accent-check", { kind: "simulator", os: "27.1" });
  const saved = saveAttachments(staging, entries, run);
  run.record({ command: "test C/t", result: "passed", summary: "passed", ms: 1, evidence: { files: [...saved.byId.values()].flat() } });
  const report = readFileSync(run.writeReport().markdown, "utf8");
  assert.ok(!bad(report) && !report.includes(decomposed), report);
  assert.equal([...saved.byId.values()].flat().length, 4);
  rmSync(staging, { recursive: true, force: true });
});

test("a hidden name is found in both spellings of its accents, in a log line and an attachment name; other text keeps its bytes", () => {
  const storedDecomposed = "Zoë’s Duo";
  const storedComposed = "Maïa’s Duo";
  relay.hideName(storedDecomposed, "the phone");
  relay.hideName(storedComposed, "the phone");
  const arrivingComposed = storedDecomposed.normalize("NFC");
  const arrivingDecomposed = storedComposed.normalize("NFD");
  assert.notEqual(arrivingComposed, storedDecomposed);
  assert.notEqual(arrivingDecomposed, storedComposed);
  const line = relay.redact(`Testing on ${arrivingComposed}, then on ${arrivingDecomposed}`);
  assert.equal(line, "Testing on the phone, then on the phone");
  const names = attachmentFiles([
    { testIdentifier: `C/test on ${arrivingComposed}()`, attachments: [{ exportedFileName: "a.png", suggestedHumanReadableName: `shot of ${arrivingDecomposed}.png` }] },
  ]).map((f) => f.to);
  for (const x of names) assert.ok(!/Zo|Ma/i.test(x.normalize("NFC")), x);
  // Unrelated decomposed accents are left exactly as they came: the text is never normalised.
  const other = "Café with José, ready at 14:25";
  assert.ok(Buffer.from(relay.redact(other)).equals(Buffer.from(other)));
});

test("attachment names from real ones: an extension only when it's the file's, the UUID suffix wherever it sits", () => {
  assert.equal(ownName("UI Snapshot 2026-11-17 at 22.46.33", "x.plist"), "UI Snapshot 2026-11-17 at 22.46.33");
  assert.equal(ownName(`App UI hierarchy for dev.duobridge_0_${MADE_UP[0]}.demo`, "x.txt"), "App UI hierarchy for dev.duobridge.demo");
  assert.equal(ownName(`folded_0_${MADE_UP[0]}.png`, `${MADE_UP[0]}.png`), "folded");
  assert.equal(ownName("kept_0_not-a-uuid.png", "x.png"), "kept_0_not-a-uuid");
  const [f] = attachmentFiles([{ testIdentifier: "C/t()", attachments: [{ exportedFileName: "x.txt", suggestedHumanReadableName: `App UI hierarchy for dev.duobridge_0_${MADE_UP[0]}.demo` }] }]);
  assert.equal(f.to, "C-t-1-App-UI-hierarchy-for-dev.duobridge.demo.txt");
  // Decomposed accents (as macOS file names often are) keep their letter.
  const [g] = attachmentFiles([{ testIdentifier: "Testes/testDobrarécran()", attachments: [{ exportedFileName: "x.png" }] }]);
  assert.equal(g.to, "Testes-testDobrarécran-1.png");
});

test("attachment contents: UTF-16 redacted in its own encoding, a UTF-8 BOM kept, PDFs and binary files byte for byte", () => {
  const home = homedir();
  const strings = `"path" = "${home}/Library/x";\n`;
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(strings, "utf16le")]);
  const keptLe = keptAttachment(le);
  assert.deepEqual([...keptLe.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(keptLe.subarray(2).toString("utf16le"), `"path" = "~/Library/x";\n`);
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(strings, "utf16le").swap16()]);
  const keptBe = keptAttachment(be);
  assert.deepEqual([...keptBe.subarray(0, 2)], [0xfe, 0xff]);
  assert.equal(Buffer.from(keptBe.subarray(2)).swap16().toString("utf16le"), `"path" = "~/Library/x";\n`);
  const bom = keptAttachment(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`at ${home}/x`)]));
  assert.deepEqual([...bom.subarray(0, 3)], [0xef, 0xbb, 0xbf], "a UTF-8 BOM is kept");
  assert.equal(bom.subarray(3).toString("utf8"), "at ~/x");
  assert.equal(keptAttachment(Buffer.from("at " + home)).toString("utf8"), "at ~", "UTF-8 without a BOM: none added");
  const pdf = Buffer.from(`%PDF-1.7\n1 0 obj (${home}) endobj\n`);
  assert.ok(keptAttachment(pdf).equals(pdf), "a PDF is copied as it is");
  const plist = Buffer.from("bplist00\0\x01" + home);
  assert.ok(keptAttachment(plist).equals(plist));
  const odd = Buffer.from([0xff, 0xfe, 0x41]);
  assert.ok(keptAttachment(odd).equals(odd), "not valid UTF-16: copied as it is");
});

test("person requests without a relay file: numbered 1, 2 in one run, and said so", () => {
  const saved = [process.env.DUOBRIDGE_RELAY, process.env.DUOBRIDGE_HUMAN_LOG];
  delete process.env.DUOBRIDGE_RELAY;
  delete process.env.DUOBRIDGE_HUMAN_LOG;
  relay.setRelayFile(null);
  assert.equal(relay.relayFile(), null);
  const said = [];
  const people = new PersonRequests({ target: { foldable: true, kind: "simulator" }, quiet: true, log: (l) => said.push(l) });
  for (const id of ["n1", "n2"]) {
    people.line(`DUOBRIDGE-HUMAN-REQUEST ${JSON.stringify({ id, action: "fold", timeoutSeconds: 60 })}`, null);
    people.line(`DUOBRIDGE-HUMAN-DONE ${JSON.stringify({ id, action: "fold", angle: 0 })}`, null);
  }
  assert.deepEqual(people.requests.map((r) => r.n), [1, 2]);
  assert.deepEqual(said.filter((l) => /^request \d+ done/.test(l)).map((l) => l.split(":")[0]), ["request 1 done", "request 2 done"]);
  // With a relay file the file alone decides: a fresh one starts at 1, and so does one deleted and made again.
  const dir = mkdtempSync(join(tmpdir(), "duobridge-relay-fresh-"));
  const file = join(dir, "relay.log");
  relay.setRelayFile(file);
  assert.equal(relay.ask("Please fold the Duo fully closed"), 1);
  assert.equal(relay.ask("Please open the Duo fully flat"), 2);
  rmSync(file);
  assert.equal(relay.ask("Please fold the Duo fully closed"), 1, "the same path, made again");
  relay.setRelayFile(null);
  assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map((l) => l.split("|").slice(0, 2).join("|")), ["ASK|1"]);
  assert.equal(relay.ask("x"), 3, "without a file the count goes on in this process");
  rmSync(dir, { recursive: true, force: true });
  if (saved[0] !== undefined) process.env.DUOBRIDGE_RELAY = saved[0];
  if (saved[1] !== undefined) process.env.DUOBRIDGE_HUMAN_LOG = saved[1];
});

test("an action refused because the session's app isn't in front says which app and how it clears; a locked phone reads as locked", () => {
  const reply = { ok: false, error: { code: "not-frontmost", message: "dev.duobridge.demo is not in front (running in background). Activate it first." } };
  const verdict = stepVerdict("tap", reply, { locked: false, allow: ["dev.duobridge.demo", "com.example.app"] });
  assert.equal(verdict.result, "blocked");
  assert.match(verdict.summary, /This session acts on dev\.duobridge\.demo: bring it to the front with app activate dev\.duobridge\.demo\./);
  assert.match(verdict.summary, /app activate <bundle id> \(this session allows com\.example\.app\), or stop this session, then session start --allow <bundle id>\./);
  assert.match(verdict.summary, /If a system screen is in front instead \(a call, Siri, the App Switcher\), it is the person's to close\.$/);
  assert.match(notInFront(judge("tap", reply).summary, ["dev.duobridge.demo"]), /To act on another app, stop this session, then session start --allow <bundle id>\./);
  const locked = stepVerdict("tap", reply, { locked: true, allow: ["dev.duobridge.demo", "com.example.app"] });
  assert.equal(locked.result, "blocked");
  assert.match(locked.summary, /^The phone is locked \(not-frontmost: .*\)\. Unlock it: duobridge await-human unlock$/);
  assert.ok(!/app activate|session start/.test(locked.summary), locked.summary);
  assert.equal(stepVerdict("app", reply, { locked: false, allow: ["dev.duobridge.demo"] }).summary, judge("app", reply).summary, "the app command's own words stay");
});

console.log(`${n} passed`);
