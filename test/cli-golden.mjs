#!/usr/bin/env node
// Golden answers from master's own build, compared with this build's on the same simulator: the
// forms other projects' scripts send (fold, unfold, hinge N, rotate O, state, screenshot -o FILE,
// each with -d UDID, plus usage errors and an unknown UDID), in the order a touch bridge sends them.
//
//   record   run master's CLI (a build of master, e.g. a detached worktree) and keep its answers,
//            volatile fields normalised (UDIDs, paths, timings), in test/fixtures/cli-golden/
//   compare  run this checkout's CLI the same way and check, step by step: the same exit code and
//            `ok`; every field master gave is there with the same type; and the fields that state
//            an outcome (angles at the end stops, posture, active display, orientation, layout,
//            the screenshot's panel and size, the error's presence) have the same value.
//
// Run both on the same Duo simulator of yours, on iOS 27.1 (master's runtime; on newer runtimes master's
// looser angle check can fail `hinge 100`, which this build fixes on purpose; docs/migrating-from-a-side-script.md).
//
// Usage: node test/cli-golden.mjs record --cli <master>/dist/cli.js --udid <udid> [--out FILE]
//        node test/cli-golden.mjs compare --udid <udid> [--golden FILE]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const mode = args[0];
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const udid = opt("--udid");
const file = opt(mode === "record" ? "--out" : "--golden", join(root, "test", "fixtures", "cli-golden", "ios-27.1.json"));
if (!["record", "compare"].includes(mode) || !udid) {
  console.error("usage: node test/cli-golden.mjs record --cli <master>/dist/cli.js --udid <udid> [--out FILE]\n       node test/cli-golden.mjs compare --udid <udid> [--golden FILE]");
  process.exit(2);
}
const cli = mode === "record" ? opt("--cli") : join(root, "dist", "cli.js");
const shots = mkdtempSync(join(tmpdir(), "duobridge-golden-"));
const GONE = "DEADBEEF-0000-4000-8000-000000000000";

// The steps, with the device last as the scripts put it; "@" stands for this simulator.
const STEPS = [
  ["fold", "-d", "@"],
  ["state", "-d", "@"],
  ["screenshot", "-o", "folded.png", "-d", "@"],
  ["unfold", "-d", "@"],
  ["hinge", "100", "-d", "@"],
  ["unfold", "-d", "@"],
  ["rotate", "landscape-left", "-d", "@"],
  ["screenshot", "-o", "upright.png", "-d", "@"],
  ["rotate", "portrait", "-d", "@"],
  ["fold", "-d", "@"],
  ["hinge", "-d", "@"],
  ["rotate", "portrait-upside-down", "-d", "@"],
  ["fold", "-d", GONE],
];

/** Volatile values replaced, so a golden can be committed and compared. */
function normalise(value) {
  if (typeof value === "string") {
    return value
      .split(udid).join("<udid>")
      .replace(/[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/gi, "<id>")
      .replace(/\/[^\s"]*\/([^/\s"]+\.png)/g, "$1")
      .replace(/\(\d+ bytes\)/g, "(<n> bytes)")
      .replace(/\d+ ms\b/g, "<n> ms");
  }
  if (Array.isArray(value)) return value.map(normalise);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalise(v)]));
  return value;
}

function runAll() {
  return STEPS.map((step) => {
    const argv = step.map((a) => (a === "@" ? udid : a.endsWith(".png") ? join(shots, a) : a));
    const r = spawnSync("node", [cli, ...argv], { encoding: "utf8", timeout: 600_000 });
    let json = null;
    try {
      json = JSON.parse(r.stdout);
    } catch {
      json = null;
    }
    return { step: step.join(" ").replace(udid, "@"), exit: r.status, json: normalise(json) };
  });
}

/** Every key path in `old` is in `now` with the same JSON type. */
function superset(old, now, path = "") {
  const type = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  if (type(old) !== type(now) && type(old) !== "null" && type(now) !== "null") assert.fail(`${path || "(root)"}: was ${type(old)}, now ${type(now)}`);
  if (type(old) === "object") for (const k of Object.keys(old)) {
    assert.ok(now && k in now, `${path}.${k} is missing`);
    superset(old[k], now[k], `${path}.${k}`);
  }
  if (type(old) === "array" && old.length && now?.length) superset(old[0], now[0], `${path}[0]`);
}

/** The fields that state an outcome; their values must match master's. */
const OUTCOME = ["targetAngle", "posture", "activeDisplay", "targetOrientation", "orientation", "interfaceOrientation", "layout", "uiFollowed", "lit", "width", "height", "foldable", "backend"];
function sameOutcome(old, now, path = "") {
  if (!old || typeof old !== "object") return;
  for (const [k, v] of Object.entries(old)) {
    if (OUTCOME.includes(k) && (typeof v !== "object" || v === null)) assert.deepEqual(now?.[k], v, `${path}.${k}`);
    if (k === "angle" && (v === 0 || v === 180)) assert.equal(now?.[k], v, `${path}.angle at an end stop`);
    if (k === "role") assert.equal(now?.[k], v, `${path}.role`);
    if (v && typeof v === "object" && !Array.isArray(v)) sameOutcome(v, now?.[k], `${path}.${k}`);
  }
}

if (mode === "record") {
  const answers = runAll();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ recordedWith: "master's build", runtime: "see the file name", answers }, null, 2) + "\n");
  for (const a of answers) console.log(`recorded ${a.step}: exit ${a.exit}`);
} else {
  const golden = JSON.parse(readFileSync(file, "utf8")).answers;
  const now = runAll();
  let failed = 0;
  now.forEach((a, i) => {
    const g = golden[i];
    try {
      assert.equal(a.step, g.step, "the steps differ");
      assert.equal(a.exit, g.exit, `exit ${a.exit}, master ${g.exit}`);
      if (g.json !== null) {
        assert.equal(a.json?.ok, g.json.ok, "ok differs");
        superset(g.json, a.json);
        sameOutcome(g.json, a.json);
        if (g.json.ok === false) assert.equal(typeof a.json.error, "string", "no error text");
      } else {
        assert.equal(a.json, null, "master printed no JSON here");
      }
      console.log(`ok   ${a.step}: exit ${a.exit}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${a.step}: ${err.message}`);
    }
  });
  console.log(failed ? `FAIL: ${failed} of ${now.length} steps differ from master` : `PASS: ${now.length} steps answer as master did`);
  process.exitCode = failed ? 1 : 0;
}
rmSync(shots, { recursive: true, force: true });
