#!/usr/bin/env node
// The simulator commands answer exactly as before the join: the same arguments, exit codes and
// JSON fields (new fields may be added, none removed or retyped). The cases are what other
// projects' scripts actually send and read today:
//
//   - a touch bridge beside a UI test run: `fold`, `unfold`, `hinge N`, `rotate portrait|
//     landscape-left|landscape-right` and `screenshot -o FILE`, each followed by `-d UDID`; it reads
//     only the exit code (0 = ok, anything else = failed) and shows the last lines of the output;
//   - a regression script: the same commands, `-d UDID` last, the JSON kept as evidence, and the
//     exit code deciding (exit 1 stops the run: "the Duo's state is unknown");
//   - scripts/answer-requests.mjs: `fold|unfold|hinge N|rotate O -d UDID`, reading `ok`,
//     `result.verified` and `error`.
//
// Fixture mode (default, no simulator): the CLI runs with its simulator operations replaced by
// master's recorded answers (test/fixtures/cli-compat/*.json, from master's docs/proof), so what is
// checked is the command line itself: parsing, -d placement, the envelope, exit codes and errors.
// Live mode (`--live UDID`, a Duo simulator of your own): the real CLI on that simulator, its JSON
// checked against the same recorded answers field by field.
//
// Usage: npm run test:compat [-- --live UDID]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = join(root, "test", "fixtures", "cli-compat");
const fixture = (name) => JSON.parse(readFileSync(join(fixtures, `${name}.json`), "utf8"));
const args = process.argv.slice(2);
const live = args.includes("--live") ? args[args.indexOf("--live") + 1] : null;

/** Every key path in `old` exists in `now` with the same JSON type (arrays: their first element's). */
function superset(old, now, path = "") {
  const type = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  if (type(old) !== type(now)) {
    // A field that may legitimately be null on one run and set on another.
    if (type(old) === "null" || type(now) === "null") return;
    assert.fail(`${path || "(root)"}: was ${type(old)}, now ${type(now)}`);
  }
  if (type(old) === "object") for (const k of Object.keys(old)) {
    assert.ok(k in now, `${path}.${k} is missing`);
    superset(old[k], now[k], `${path}.${k}`);
  }
  if (type(old) === "array" && old.length && now.length) superset(old[0], now[0], `${path}[0]`);
}

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok ${passed} ${name}`);
};

if (!live) {
  const { cliMain } = await import(join(root, "dist", "cli-main.js"));
  const { VerificationError } = await import(join(root, "dist", "backend.js"));
  const calls = [];
  const answer = (name) => fixture(name).result;
  const deps = {
    capabilities: async () => answer("doctor"),
    list: async () => answer("list"),
    state: async (d) => (calls.push(["state", d]), answer("state-folded")),
    fold: async (d, o) => {
      calls.push(["fold", d, o]);
      if (o.angle === 161) throw new VerificationError("Hinge angle drifted to 161° after setting 180°.", { check: { rule: "exact", toleranceDegrees: 0.01 } });
      return answer(o.angle === undefined ? (o.folded ? "fold" : "unfold") : "hinge-100");
    },
    rotate: async (d, o) => (calls.push(["rotate", d, o]), answer(o === "portrait" ? "rotate-portrait" : "rotate-upright")),
    screenshot: async (d, display, out) => (calls.push(["screenshot", d, display, out]), { ...answer("shot-outer"), path: out }),
    isSimulator: async () => true,
    isPhone: () => false,
    device: async () => assert.fail("a simulator command went to the phone path"),
  };
  const run = async (argv) => {
    const out = [];
    const err = [];
    const code = await cliMain(argv, deps, { out: (t) => out.push(t), err: (t) => err.push(t) });
    const text = out.join("\n");
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { code, json, text, err: err.join("\n") };
  };
  const U = "0C43BF9A-0000-4000-8000-000000000000";

  for (const [argv, name, call] of [
    [["fold", "-d", U], "fold", ["fold", U, { folded: true }]],
    [["unfold", "-d", U], "unfold", ["fold", U, { folded: false }]],
    [["hinge", "100", "-d", U], "hinge-100", ["fold", U, { angle: 100 }]],
    [["rotate", "landscape-left", "-d", U], "rotate-upright", ["rotate", U, "landscape-left"]],
    [["rotate", "portrait", "-d", U], "rotate-portrait", ["rotate", U, "portrait"]],
    [["rotate", "landscape-right", "-d", U], "rotate-upright", ["rotate", U, "landscape-right"]],
    [["state", "-d", U], "state-folded", ["state", U]],
    [["-d", U, "fold"], "fold", ["fold", U, { folded: true }]],
  ]) {
    await test(`${argv.join(" ")}: exit 0, master's fields, the device passed through`, async () => {
      calls.length = 0;
      const r = await run(argv);
      assert.equal(r.code, 0);
      assert.equal(r.json?.ok, true);
      superset(fixture(name), r.json);
      assert.deepEqual(calls[0], call);
      // answer-requests.mjs reads result.verified
      if (argv[0] !== "state") assert.ok(Array.isArray(r.json.result.verified));
    });
  }

  await test("screenshot -o FILE -d UDID: the file path and display reach the operation, master's fields", async () => {
    calls.length = 0;
    const r = await run(["screenshot", "-o", "/tmp/shots/back-folded-1.png", "-d", U]);
    assert.equal(r.code, 0);
    superset(fixture("shot-outer"), r.json);
    assert.deepEqual(calls[0], ["screenshot", U, "active", "/tmp/shots/back-folded-1.png"]);
  });

  await test("screenshot --display inner: still the simulator command", async () => {
    calls.length = 0;
    const r = await run(["screenshot", "--display", "inner", "-d", U, "-o", "x.png"]);
    assert.equal(r.code, 0);
    assert.equal(calls[0][2], "inner");
  });

  await test("doctor and list: master's fields", async () => {
    let r = await run(["doctor"]);
    assert.equal(r.code, 0);
    superset(fixture("doctor"), r.json);
    r = await run(["list"]);
    assert.equal(r.code, 0);
    superset(fixture("list"), r.json);
  });

  await test("a fold that isn't verified: exit 1, {ok: false, error, details}", async () => {
    const r = await run(["hinge", "161", "-d", U]);
    assert.equal(r.code, 1);
    assert.equal(r.json.ok, false);
    assert.equal(typeof r.json.error, "string");
    assert.equal(typeof r.json.details, "object");
  });

  await test("no -d: the operation gets no device (master picks the only booted simulator)", async () => {
    calls.length = 0;
    const r = await run(["fold"]);
    assert.equal(r.code, 0);
    assert.deepEqual(calls[0], ["fold", undefined, { folded: true }]);
  });

  for (const [argv, why] of [
    [["hinge", "-d", U], "hinge without an angle"],
    [["hinge", "abc", "-d", U], "hinge with a word"],
    [["rotate", "-d", U], "rotate without an orientation"],
    [["rotate", "portrait-upside-down", "-d", U], "the Duo has no upside-down portrait"],
    [["rotate", "sideways", "-d", U], "an unknown orientation"],
    [["screenshot", "--display", "sideways", "-d", U], "an unknown display"],
    [["frobnicate"], "an unknown command"],
  ]) {
    await test(`usage error, exit 2: ${why}`, async () => {
      calls.length = 0;
      const r = await run(argv);
      assert.equal(r.code, 2);
      assert.equal(calls.length, 0, "nothing ran");
    });
  }

  await test("an unknown option on a simulator command: exit 1 and a JSON error, as before", async () => {
    const r = await run(["fold", "--bogus", "-d", U]);
    assert.equal(r.code, 1);
    assert.equal(r.json.ok, false);
  });

  await test("an unknown or deleted UDID still answers as before: {ok: false, error}, exit 1", async () => {
    const goneDeps = {
      ...deps,
      isSimulator: async () => false,
      isPhone: () => false,
      fold: async () => {
        throw new Error('No simulator matches "DEADBEEF-0000-4000-8000-000000000000".');
      },
    };
    const out = [];
    const code = await cliMain(["fold", "-d", "DEADBEEF-0000-4000-8000-000000000000"], goneDeps, { out: (t) => out.push(t), err: () => {} });
    assert.equal(code, 1);
    const json = JSON.parse(out.join("\n"));
    assert.equal(json.ok, false);
    assert.equal(typeof json.error, "string");
  });

  await test("--help and no command", async () => {
    assert.equal((await run(["--help"])).code, 0);
    assert.equal((await run([])).code, 2);
  });

  await test("a phone with -d goes to the phone path, answering in steps", async () => {
    const seen = [];
    const phoneDeps = { ...deps, isSimulator: async () => false, isPhone: () => true, device: async (cmd, rest) => (seen.push([cmd, ...rest]), { result: "blocked", summary: "nobody did it", data: {} }) };
    const out = [];
    const code = await cliMain(["fold", "-d", "PHONE"], phoneDeps, { out: (t) => out.push(t), err: () => {} });
    assert.equal(code, 1);
    assert.deepEqual(seen[0], ["posture", "fold"]);
    assert.equal(JSON.parse(out.join("\n")).result, "blocked");
    seen.length = 0;
    await cliMain(["rotate", "landscape-left", "-d", "PHONE"], phoneDeps, { out: () => {}, err: () => {} });
    assert.deepEqual(seen[0], ["posture", "rotate", "landscape-left"]);
    await cliMain(["state", "-d", "PHONE"], phoneDeps, { out: () => {}, err: () => {} });
    assert.deepEqual(seen[1], ["status"]);
  });
} else {
  // Live: the real CLI on a simulator of your own, the commands in the order a bridge sends them.
  const cli = join(root, "dist", "cli.js");
  const dir = mkdtempSync(join(tmpdir(), "duobridge-compat-"));
  const run = (argv) => {
    const r = spawnSync("node", [cli, ...argv, "-d", live], { encoding: "utf8", timeout: 600_000 });
    let json = null;
    try {
      json = JSON.parse(r.stdout);
    } catch {
      json = null;
    }
    return { code: r.status, json, text: r.stdout + r.stderr };
  };
  for (const [argv, name] of [
    [["fold"], "fold"],
    [["state"], "state-folded"],
    [["screenshot", "-o", join(dir, "folded.png")], "shot-outer"],
    [["unfold"], "unfold"],
    [["hinge", "100"], "hinge-100"],
    [["unfold"], "unfold"],
    [["rotate", "landscape-left"], "rotate-upright"],
    [["rotate", "portrait"], "rotate-portrait"],
    [["fold"], "fold"],
  ]) {
    await test(`live ${argv.join(" ")} -d UDID: exit 0 and master's fields`, async () => {
      const r = run(argv);
      assert.equal(r.code, 0, r.text.slice(-600));
      superset(fixture(name), r.json);
    });
  }
  await test("live usage error: exit 2", async () => {
    assert.equal(run(["rotate", "portrait-upside-down"]).code, 2);
  });
  rmSync(dir, { recursive: true, force: true });
}
console.log(`${passed} passed${live ? " (live)" : ""}`);
