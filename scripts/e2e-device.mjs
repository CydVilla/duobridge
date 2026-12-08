#!/usr/bin/env node
// End-to-end check of a runner session against one simulator of yours (a physical phone needs a
// person for some steps; see docs/devices.md). Each run: start a session, snapshot, tap by ref and
// by identifier, type, wait, an app alert, a system alert, navigation and back, scrolling,
// screenshots, refusals (no token, wrong token, an app outside the allowlist, a stale ref, a second
// session), killing the runner mid-session and recovering, back with nothing to go back to, home,
// background, a swipe from the top edge refused, Notification Center and Control Center noticed
// (opened by the runner's test-only, simulator-only command), an app that crashes and its crash
// report, and a clean stop. On an iPhone Duo simulator it also folds, unfolds and turns the device
// during the session while await-human watches, and checks the request banner and the relay.
//
// Usage: npm run e2e:device -- <simulator-udid> [--runs N] [--out DIR]
// Set DUOBRIDGE_HOME to a folder of your own so the run doesn't touch the owner's config or runs.
// DUOBRIDGE_SKIP_BANNERS_ON: comma-separated simulator runtime versions (e.g. 27.2) whose banner checks are skipped; default none.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir, loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { permissionAfterWaiting, simulatorRuntime } from "./lib/notices-wait.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const args = process.argv.slice(2);
const udid = args.find((a) => !a.startsWith("--"));
if (!udid) {
  console.error("usage: npm run e2e:device -- <simulator-udid> [--runs N] [--out DIR]");
  process.exit(2);
}
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const runs = Number(opt("--runs", "1"));
const out = resolve(opt("--out", join(root, ".duobridge", "e2e-device")));
mkdirSync(out, { recursive: true });
// Where sessions live: DUOBRIDGE_HOME/cache when set (tests), else the per-user cache.
const home = process.env.DUOBRIDGE_HOME ? join(resolve(process.env.DUOBRIDGE_HOME), "cache") : join(homedir(), "Library", "Caches", "duobridge");
// Every request and result goes to a relay file, checked at the end of each run.
const relayFile = join(out, "relay.log");
process.env.DUOBRIDGE_RELAY = relayFile;
// Sessions started here get the runner's simulator-only overlay command (e2e-overlay).
process.env.DUOBRIDGE_E2E = "1";

/** Runs the CLI and returns its parsed JSON plus exit code and time. */
function duo(cmd, extraEnv = {}) {
  const started = Date.now();
  const r = spawnSync("node", [cli, ...cmd], { encoding: "utf8", timeout: 20 * 60_000, env: { ...process.env, ...extraEnv }, maxBuffer: 256 * 1024 * 1024 });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    json = null;
  }
  return { code: r.status, json, ms: Date.now() - started, stderr: r.stderr };
}
const dev = (...cmd) => duo([...cmd, "-d", udid]);

/**
 * The system's share sheet, from the demo's details screen (simulators only). Its elements come in
 * the sheet's own coordinates; snapshots move them to the screen's, so a tap by label lands on the
 * app-row cell asked for. With the frames as XCUITest gives them (a test-only switch), the check
 * before every touch refuses and nothing is touched. On a phone a tap by ref in that row once
 * landed on the people row above it (2026-11-28).
 */
async function shareSheet(check, expect) {
  let r = dev("tap", "#shareLink", "--expect", "#ShareSheet.RemoteContainerView exists");
  if (!expect("the share sheet opens over the details screen", r)) return;
  const snap = dev("snapshot").json?.data?.snapshot ?? "";
  const rect = (m) => (m ? { x: +m[1], y: +m[2], w: +m[3], h: +m[4] } : null);
  const holder = rect(snap.match(/#ShareSheet\.RemoteContainerView \((-?\d+),(-?\d+) (\d+)×(\d+)\)/));
  const more = rect(snap.match(/\[cell\] "More" #shareCell \((-?\d+),(-?\d+) (\d+)×(\d+)\)/));
  const inside = holder && more && more.x >= holder.x && more.y >= holder.y && more.x + more.w <= holder.x + holder.w + 1 && more.y + more.h <= holder.y + holder.h + 1;
  check("the share sheet's More cell lies inside the sheet (screen coordinates)", inside, `sheet ${JSON.stringify(holder)}, More ${JSON.stringify(more)}`);
  const c = JSON.parse(readFileSync(sessionFile(udid), "utf8"));
  if (holder && (holder.x !== 0 || holder.y !== 0)) {
    const h = await http(c.host, c.port, "/v1/tap", "POST", c.token, { label: "More", type: "cell", rawFrames: true });
    check("with XCUITest's own frames, the tap on More is refused and nothing is touched (wrong-element)",
      h.body?.error?.code === "wrong-element" && /is outside .*RemoteContainerView/.test(h.body?.error?.message ?? ""), JSON.stringify(h.body?.error));
  } else {
    check("with XCUITest's own frames: not tried, the sheet starts at the screen's corner (nothing to move)", true, "");
  }
  r = dev("tap", "More", "--type", "cell", "--expect", "#Apps exists");
  expect("a tap by label on the More cell lands on it (the sheet's Apps list opens)", r);
  r = dev("tap", "Done", "--expect", "#ShareSheet.RemoteContainerView exists");
  expect("Done goes back to the share sheet", r);
  // Close the sheet: its own Close button where it has one, else a tap above the popover (the
  // dismiss region's middle is under the popover itself).
  const now = dev("snapshot").json?.data?.snapshot ?? "";
  const pop = rect(now.match(/\[popover\] \((-?\d+),(-?\d+) (\d+)×(\d+)\)/));
  const close = now.match(/(@e\d+) \[button\] "Close"/)?.[1] ?? (pop && pop.y > 120 ? `${pop.x + Math.round(pop.w / 2)},${Math.round(pop.y / 2) + 40}` : null);
  r = close ? dev("tap", close, "--expect", "#ShareSheet.RemoteContainerView gone") : { json: { result: "not-run", summary: "no Close button, and no room above the popover" } };
  expect("the share sheet closes", r);
}

function http(host, port, path, method, token, body) {
  return new Promise((resolveP) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const headers = { Connection: "close" };
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    if (payload) Object.assign(headers, { "Content-Type": "application/json", "Content-Length": payload.length });
    const req = request({ host, port, path, method, headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolveP({ status: res.statusCode, body: (() => { try { return JSON.parse(text); } catch { return text; } })() }));
    });
    req.on("error", (e) => resolveP({ status: 0, body: e.message }));
    req.setTimeout(60_000, () => req.destroy(new Error("timeout")));
    if (payload) req.write(payload);
    req.end();
  });
}

const sessionFile = (deviceId) => join(home, "sessions", `${deviceId}.json`);
const leaseFile = join(homedir(), "Library", "Caches", "duobridge", "leases", `${udid}.json`);

async function oneRun(n) {
  const checks = [];
  const notes = {};
  const check = (name, ok, detail, ms = 0) => {
    checks.push({ name, ok: Boolean(ok), detail: String(detail ?? "").slice(0, 300), ms });
    console.log(`${ok ? "  ok  " : "  FAIL"} ${name} (${ms} ms)${ok ? "" : `: ${detail}`}`);
    return Boolean(ok);
  };
  const expect = (name, r, want = "passed", also = () => true) => {
    const got = r.json?.result;
    const ok = got === want && also(r.json);
    return check(name, ok, `${got}: ${r.json?.summary ?? r.stderr?.slice(-300)}`, r.ms);
  };
  const text = (r) => `${r.json?.data?.diff ?? ""}\n${r.json?.data?.snapshot ?? ""}`;

  console.log(`\n== run ${n} on ${udid} (load ${loadavg().map((l) => l.toFixed(0)).join(" ")})`);
  const status = dev("status", "--no-runner");
  expect("status reads the device", status);
  const foldable = /Duo/.test(status.json?.data?.productType ?? "");
  notes.device = { name: status.json?.data?.name, os: status.json?.data?.os, productType: status.json?.data?.productType, foldable };

  // A fresh demo app each run (session start reinstalls it), so the location prompt shows again.
  spawnSync("xcrun", ["simctl", "uninstall", udid, "dev.duobridge.demo"]);

  let r = dev("session", "start", "--no-activate", "--allow", "com.apple.Preferences");
  expect("a session never gets Settings, whatever the config says", r, "blocked", (j) => /^Never automated: com\.apple\.Preferences \(Settings\)/.test(j.summary));
  r = dev("session", "start", "--no-activate", "--allow", "org.example.not-in-config");
  expect("a session can't be widened to an app outside the config, and says how to allow it", r, "blocked",
    (j) => /Not in the config's allow list: org\.example\.not-in-config \(add "org\.example\.not-in-config" to "allow"/.test(j.summary));
  r = dev("session", "start", "--no-activate");
  expect("session start (build, install, runner up, health read back)", r);
  notes.startMs = r.json?.data?.startMs;
  notes.built = r.json?.data?.built;
  if (r.json?.result !== "passed") return { checks, notes };
  const session = JSON.parse(readFileSync(sessionFile(udid), "utf8"));

  r = dev("app", "launch", "dev.duobridge.demo");
  expect("app launch through the runner (in front, read back)", r, "passed", (j) => /#countLabel/.test(j.data.snapshot));

  r = dev("snapshot");
  expect("snapshot", r, "passed", (j) => /"Count: 0" #countLabel/.test(j.data.snapshot));
  notes.snapshot = { readMs: r.json?.data?.readMs, bytes: r.json?.data?.bytes, shown: r.json?.data?.shown, elements: r.json?.data?.elements, cliMs: r.ms };
  const addRef = r.json?.data?.snapshot?.match(/(@e\d+) \[button\] "Add one" #addButton/)?.[1];

  r = dev("tap", addRef ?? "@e0");
  expect(`tap by ref ${addRef}`, r, "passed", (j) => /Count: 1/.test(j.data.diff ?? j.data.snapshot));
  notes.tapMs = { cli: r.ms, runner: r.json?.data?.ms, timing: r.json?.data?.timing };

  r = dev("tap", "#addButton", "--expect", "#countLabel label~Count: 2");
  expect("tap by identifier, expect read back", r);

  r = dev("type", "teacup", "--into", "#nameField");
  check("type into a field", r.json?.result === "passed" && /Hello, teacup/.test(r.json.data.diff ?? r.json.data.snapshot), `${r.json?.result}: ${r.json?.summary}; ${String(r.json?.data?.diff ?? "").slice(0, 200)}`, r.ms);
  r = dev("type", "mango", "--into", "#nameField", "--replace", "--submit");
  check("type replacing the text, submit", r.json?.result === "passed" && /Hello, mango/.test(text(r)), `${r.json?.result}: ${r.json?.summary}; ${String(r.json?.data?.diff ?? "").slice(0, 200)}`, r.ms);
  r = dev("type", "hunter2", "--into", "#passwordField", "--expect", "#passwordLength label~7 characters");
  expect("type into a secure field", r, "passed", (j) => j.data.action?.secure === true);
  const steps = readFileSync(join(session.runDir, "steps.jsonl"), "utf8");
  check("the run keeps a secure field's length, never its text", !steps.includes("hunter2") && steps.includes("(7 characters, secure field)") && steps.includes("teacup"), "steps.jsonl");
  // Empty it again: a filled password field can make iOS offer to save it on the next screen.
  dev("type", "", "--into", "#passwordField", "--replace");
  r = dev("type", "kiwi", "--into", "#nameField", "--replace", "--submit", "--withhold");
  check("--withhold keeps only the length", r.json?.result === "passed" && !readFileSync(join(session.runDir, "steps.jsonl"), "utf8").includes("\"kiwi\""), r.json?.summary);
  // Does XCUITest typing get smart punctuation? Recorded, not judged: passed (it reads as typed)
  // and inconclusive (the keyboard changed it) are both right answers.
  r = dev("type", "it's", "--into", "#nameField", "--replace", "--submit");
  notes.apostrophe = { result: r.json?.result, readBack: r.json?.data?.action?.readBack, greeting: /Hello, ([^"\n]*)/.exec(text(r))?.[1] };
  check("type it's: passed or inconclusive, never failed", ["passed", "inconclusive"].includes(r.json?.result), `${r.json?.result}: ${r.json?.summary}`, r.ms);
  console.log(`    it's read back as: ${notes.apostrophe.greeting ?? "?"} (${r.json?.summary})`);
  // An empty replace clears the field; its placeholder then counts as empty. Each ends with
  // --submit, which closes the keyboard, so it covers nothing in the checks after these.
  r = dev("type", "", "--into", "#nameField", "--replace", "--submit");
  check("type an empty replace: the field reads empty", r.json?.result === "passed" && r.json?.data?.action?.readBack?.status === "exact", `${r.json?.result}: ${r.json?.summary}`, r.ms);
  r = dev("launch", "dev.duobridge.demo", "--env", "DYLD_INSERT_LIBRARIES=/tmp/x.dylib");
  expect("a launch with a loader variable is refused", r, "blocked", (j) => /DYLD_INSERT_LIBRARIES/.test(j.summary));

  r = dev("tap", "#delayedButton", "--expect", "#delayedLabel exists");
  expect("tap then wait for a label that appears 2 s later", r, "passed", (j) => /delayedLabel/.test(text({ json: j })));

  r = dev("tap", "#alertButton");
  expect("tap shows an app alert", r, "passed", (j) => /\[alert\] "Delete everything\?"/.test(text({ json: j })));
  r = dev("alert", "list");
  expect("alert list reads it", r, "passed", (j) => j.data.alerts?.[0]?.buttons?.includes("Cancel"));
  r = dev("alert", "tap", "Cancel");
  expect("alert tap Cancel (alert gone)", r);
  r = dev("wait", "#alertResult", "--state", "label", "--pattern", "cancelled");
  expect("wait for the result label", r);

  r = dev("tap", "#locationButton");
  check("tap asks for location (alert may appear later)", ["passed", "inconclusive"].includes(r.json?.result), r.json?.summary, r.ms);
  let shown = false;
  for (let i = 0; i < 15 && !shown; i++) {
    const l = dev("alert", "list", "--system");
    shown = (l.json?.data?.alerts ?? []).some((a) => a.source === "system");
  }
  check("system alert appears (read through SpringBoard)", shown, "no system alert");
  r = dev("tap", "#addButton");
  expect("actions refused while a system alert covers the app", r, "blocked", (j) => /system-alert/.test(j.summary));
  r = dev("alert", "tap", "Don’t Allow", "--system");
  expect("system alert tap Don’t Allow", r);
  r = dev("wait", "#locationResult", "--state", "label", "--pattern", "denied");
  expect("app saw the answer", r);

  r = dev("tap", "#listLink", "--expect", "#row-1 exists");
  expect("navigate to the list", r);
  r = dev("scroll", "down", "--until", "#row-45");
  expect("scroll until row 45 is on screen", r, "passed", (j) => /row-45/.test(text({ json: j })));
  notes.scroll = { drags: r.json?.data?.action?.drags, ms: r.ms };
  r = dev("tap", "#row-45", "--expect", "#selectedRow label~Row 45");
  expect("tap a scrolled-to row", r);
  const posture = () => dev("status", "--no-runner").json?.data?.posture?.posture ?? "?";
  r = dev("press", "back", "--expect", "#countLabel exists");
  check("navigate back (a Back identified BackButton, found as an element)", r.json?.result === "passed" && /back/i.test(r.json?.data?.action?.via ?? ""),
    `${r.json?.result}: ${posture()}, via ${r.json?.data?.action?.via}: ${r.json?.data?.action?.target}; ${r.json?.summary}`, r.ms);
  r = dev("tap", "#detailsLink", "--expect", "#detailText exists");
  expect("push the details screen", r);
  // Look-alike buttons: removing one must not hand its ref to a neighbour.
  const snap = dev("snapshot").json?.data?.snapshot ?? "";
  const removes = [...snap.matchAll(/(@e\d+) \[button\] "Remove"/g)].map((m) => m[1]);
  r = removes.length === 3 ? dev("tap", removes[1]) : null;
  check("three look-alike Remove buttons, the middle one tapped", removes.length === 3 && r?.json?.result === "passed", `${removes.join(" ")} ${r?.json?.summary ?? ""}`);
  // Look-alikes: gone when a fresh read has fewer of them than the read that gave the ref.
  r = dev("wait", removes[1] ?? "@e0", "--state", "gone", "--timeout", "5");
  expect("wait gone on the removed one's ref: met, fewer look-alikes than before", r, "passed", (j) => /2 like it, was 3/.test(j.summary));
  r = dev("tap", removes[1] ?? "@e0");
  expect("its ref is refused, not moved to a neighbour", r, "failed", (j) => /stale-ref/.test(j.summary));
  await shareSheet(check, expect);
  r = dev("press", "back", "--expect", "#detailsLink exists");
  check("and back again", r.json?.result === "passed", `${r.json?.result}: via ${r.json?.data?.action?.via}: ${r.json?.data?.action?.target}; ${r.json?.summary}`, r.ms);
  notes.passwordSheet = await passwordSheet(check, expect, notes.device?.os);

  r = dev("screenshot", "--source", "runner");
  expect("runner screenshot", r, "passed", (j) => existsSync(j.data.path));
  notes.runnerScreenshot = { width: r.json?.data?.width, height: r.json?.data?.height, screens: r.json?.data?.screens, ms: r.ms };
  r = dev("screenshot", "--source", "host");
  expect("host screenshot (simctl, size and content checked)", r, "passed", (j) => existsSync(j.data.path));
  r = dev("info");
  expect("info", r);
  notes.info = r.json?.data && { screens: r.json.data.screens, deviceOrientation: r.json.data.deviceOrientation, hinge: r.json.data.hinge, runnerScreen: r.json.data.runnerScreen, apps: r.json.data.apps };

  // Refusals: token, allowlist, stale ref, a second session.
  const s = JSON.parse(readFileSync(sessionFile(udid), "utf8"));
  let h = await http(s.host, s.port, "/v1/snapshot", "POST", null, {});
  check("runner refuses a request without a token (401)", h.status === 401, JSON.stringify(h.body));
  h = await http(s.host, s.port, "/v1/snapshot", "POST", "0".repeat(64), {});
  check("runner refuses a wrong token (401)", h.status === 401, JSON.stringify(h.body));
  h = await http(s.host, s.port, "/v1/app", "POST", s.token, { action: "activate", bundleId: "com.apple.Preferences" });
  check("runner refuses an app outside the allowlist (403)", h.status === 403 && h.body?.error?.code === "not-allowed", JSON.stringify(h.body));
  r = dev("app", "activate", "com.apple.Preferences");
  expect("CLI reports that refusal as blocked", r, "blocked");
  r = dev("tap", "@e999999");
  expect("a ref that isn't on screen is refused", r, "failed", (j) => /stale-ref/.test(j.summary));
  const otherHome = mkdtempSync(join(tmpdir(), "duobridge-e2e-other-"));
  r = duo(["session", "start", "-d", udid, "--no-activate"], { DUOBRIDGE_HOME: otherHome });
  expect("a second session on the same device is refused (lease)", r, "blocked", (j) => /in use by another DuoBridge session/.test(j.summary));
  rmSync(otherHome, { recursive: true, force: true });

  // Kill the runner mid-session; the next command restarts it.
  const before = await http(s.host, s.port, "/v1/health", "GET", s.token);
  const pid = before.body?.pid;
  if (pid) process.kill(pid, "SIGKILL");
  const killedAt = Date.now();
  r = dev("snapshot");
  const after = JSON.parse(readFileSync(sessionFile(udid), "utf8"));
  expect("after killing the runner, snapshot restarts it and reads", r, "passed", (j) => /restarted/.test(j.data.recovered ?? "") && /#countLabel/.test(j.data.snapshot ?? ""));
  notes.recoveryMs = Date.now() - killedAt;
  check("new runner process and token", after.runnerPid !== pid && after.token !== s.token, `pid ${pid} → ${after.runnerPid}`);
  r = dev("tap", "#addButton");
  expect("actions work after recovery", r);

  // What the joined build added: back with nothing to go back to, home, background, edges,
  // overlays, an app that leaves the front, crash reports by the app's real executable name.
  r = dev("press", "back");
  expect("press back with no back control: failed, saying what was searched", r, "failed", (j) => /^no back control found \(searched/.test(j.summary));
  r = dev("press", "home");
  expect(foldable ? "press home on the Duo: failed, home had no effect" : "press home: the app left the front", r, foldable ? "failed" : "passed",
    (j) => !foldable || /home had no effect on this device/.test(j.summary));
  if (!foldable) dev("app", "activate", "dev.duobridge.demo");
  r = dev("background");
  expect("background: DuoBridge's own app forward, the demo read back in the background", r, "passed", (j) => /background|suspended/.test(j.data.state));
  r = dev("app", "activate", "dev.duobridge.demo");
  expect("activate the demo again", r);
  r = dev("swipe", "--from", "200,8", "--to", "200,400");
  expect("a swipe starting at the top edge is refused", r, "failed", (j) => /edge-gesture/.test(j.summary));
  // The session as it is now (the runner was restarted above: new port and token).
  const cur = () => JSON.parse(readFileSync(sessionFile(udid), "utf8"));
  const call = (command, body = {}) => { const c = cur(); return http(c.host, c.port, `/v1/${command}`, "POST", c.token, body); };
  for (const [action, name] of [["open", "Notification Center"], ["control", "Control Center"]]) {
    let o = await call("e2e-overlay", { action });
    check(`${name} opened (test-only command) and noticed`, o.body?.overlay === name, JSON.stringify(o.body));
    r = dev("tap", "#addButton");
    expect(`no tap while ${name} shows (blocked); the app brought back`, r, "blocked", (j) => new RegExp(name).test(j.summary) && /brought back/.test(j.summary));
    let g = await call("guard");
    check(`${name} gone after that (guard reads no overlay)`, g.body?.overlay === null && g.body?.front === "dev.duobridge.demo", JSON.stringify(g.body));
    o = await call("e2e-overlay", { action });
    r = dev("screenshot", "--source", "runner");
    expect(`no runner screenshot while ${name} shows (blocked)`, r, "blocked", (j) => /Nothing was captured/.test(j.summary) && !j.data.path);
    g = await call("guard");
    check(`${name} gone after the refused screenshot`, g.body?.overlay === null, JSON.stringify(g.body));
  }
  // The crash button is a screen away from the home screen, out of a hand's way.
  dev("tap", "#faultsLink", "--expect", "#crashButton exists");
  r = dev("tap", "#crashButton");
  expect("an action after which the app is gone: failed", r, "failed", (j) => /no longer running|left the foreground/.test(j.summary));
  // The report is written a few seconds after the crash.
  for (let i = 0; i < 10; i++) {
    r = dev("crashes", "--app", "dev.duobridge.demo");
    if ((r.json?.data?.files ?? []).length) break;
    await new Promise((done) => setTimeout(done, 3000));
  }
  expect("crashes finds the demo's report by its executable name", r, "passed", (j) => j.data.process === "DuoBridgeDemo" && (j.data.files ?? []).length >= 1);
  r = dev("app", "launch", "dev.duobridge.demo");
  expect("relaunch the demo", r);

  if (foldable) notes.rehearsal = await rehearse(check);
  if (foldable) notes.banner = await bannerCheck(check);

  if (foldable) {
    const lines = existsSync(relayFile) ? readFileSync(relayFile, "utf8").trim().split("\n") : [];
    const wellFormed = lines.every((l) => /^(ASK|DONE|BLOCKED)\|\d+\|[^|]+$|^RESULT\|[^|]+\|(passed|failed|blocked|inconclusive|not-run)\|[^|]+$|^INFO\|[^|]+$|^FATAL\|[^|]+$/.test(l));
    const leaks = lines.filter((l) => l.includes(udid) || /duobridge-device/.test(l) || /\bf[cd][0-9a-f]{2}:/i.test(l));
    const asks = new Set(lines.filter((l) => l.startsWith("ASK|")).map((l) => l.split("|")[1]));
    const closed = new Set(lines.filter((l) => /^(DONE|BLOCKED)\|/.test(l)).map((l) => l.split("|")[1]));
    check("relay lines well formed, every ASK answered, no names or identifiers", lines.length > 0 && wellFormed && leaks.length === 0 && [...asks].every((n) => closed.has(n)), `${lines.length} lines, ${leaks.length} leaks`);
    notes.relaySample = lines.slice(-4);
  }
  const { token: lastToken, runDir, owner } = JSON.parse(readFileSync(sessionFile(udid), "utf8"));
  r = dev("session", "stop");
  expect("session stop (port closed, read back)", r);
  const leftovers = spawnSync("grep", ["-rl", lastToken, runDir, join(home, "sessions")], { encoding: "utf8" }).stdout.trim();
  const bundles = existsSync(join(home, "sessions")) ? spawnSync("ls", [join(home, "sessions")], { encoding: "utf8" }).stdout.split("\n").filter((f) => f.includes(udid) || f.startsWith(`session-${owner.slice(0, 16)}`)) : [];
  check("the token is in no run file, and the runner's result bundles and logs are gone from the cache", !leftovers && bundles.length === 0, `${leftovers} ${bundles.join(" ")}`);
  check("lease released", !existsSync(leaseFile), leaseFile);
  check("session file removed", !existsSync(sessionFile(udid)), sessionFile(udid));
  h = await http(after.host, after.port, "/v1/health", "GET", after.token);
  check("nothing listens on the old port", h.status === 0, JSON.stringify(h.body));
  r = duo(["report", r.json?.run ?? ""]);
  expect("report written", r, "passed", (j) => existsSync(j.data.markdown));
  notes.report = r.json?.data?.markdown;
  return { checks, notes };
}

/**
 * A sheet the system puts over the app: iOS can offer to save a sign-in password once the screen
 * with the field is left ("Save Password?", in the app's own tree; seen on the simulator,
 * 2026-11-17). With it up an action is refused and names it, `alert` (system) reads it and its
 * buttons, Save is refused (the phone's rule, on here through the test hooks), its Not Now closes
 * it, and the same action is then accepted. Where no sheet comes up (iOS 27.1), nothing here is
 * counted: not run, never passed. The form exists in simulator builds only, so on a phone this is
 * never typed into. Ends back on the main screen.
 */
async function passwordSheet(check, expect, os) {
  let r = dev("tap", "#detailsLink", "--expect", "#signInLink exists");
  if (r.json?.result === "passed") r = dev("tap", "#signInLink", "--expect", "#signInPassword exists");
  const opened = r.json?.result === "passed";
  let sheet;
  if (opened) {
    dev("type", "bea", "--into", "#signInName");
    dev("type", "demo-pass-1", "--into", "#signInPassword");
    r = dev("tap", "#signInButton");
    for (let i = 0; i < 10 && !sheet; i++) {
      sheet = (dev("alert", "list", "--system").json?.data?.alerts ?? []).find((a) => a.kind === "sheet");
      if (!sheet) await new Promise((done) => setTimeout(done, 1000));
    }
  }
  let out;
  if (!sheet) {
    const why = opened ? `no sheet came up within 10 s of leaving the sign-in screen (iOS ${os})` : `the sign-in screen didn't open: ${r.json?.summary}`;
    console.log(`  skip password sheet checks (not run): ${why}`);
    out = { notRun: why };
  } else {
    check("a sheet over the app: alert (system) reads it and its buttons", sheet.buttons?.length > 0, JSON.stringify(sheet));
    r = dev("tap", "#signedInButton");
    expect("an action while the sheet shows is refused and names it", r, "blocked", (j) => /takes every touch/.test(j.summary) && j.summary.includes(sheet.title));
    // The rule for a phone (test hooks turn it on here): only the dismissing button of a sheet that
    // would change the person's passwords may be tapped.
    if (sheet.buttons.includes("Save")) {
      r = dev("alert", "tap", "Save", "--system");
      expect("alert tap Save is refused: on a phone only the dismissing button may be tapped", r, "blocked", (j) => /dismissing button/.test(j.summary));
    }
    const dismiss = sheet.buttons.find((b) => /^not now$/i.test(b));
    r = dismiss ? dev("alert", "tap", dismiss, "--system") : { json: { result: "not-run", summary: `no Not Now among ${sheet.buttons.join(", ")}` } };
    expect(`alert tap ${dismiss ?? "Not Now"}: the sheet closes`, r, "passed", (j) => /in the sheet over the app; it closed/.test(j.summary));
    r = dev("tap", "#signedInButton", "--expect", "#signedInTaps label~Taps: 1");
    expect("the same action is then accepted", r);
    out = { title: sheet.title, buttons: sheet.buttons };
  }
  // Back to the main screen; if something is still in the way, start the demo again.
  for (let i = 0; i < 4 && !/#countLabel/.test(dev("snapshot").json?.data?.snapshot ?? ""); i++) dev("press", "back");
  if (!/#countLabel/.test(dev("snapshot").json?.data?.snapshot ?? "")) {
    dev("app", "terminate", "dev.duobridge.demo");
    dev("app", "launch", "dev.duobridge.demo");
    out.relaunched = true;
  }
  return out;
}

/**
 * The request banner, on a simulator standing in for the phone: allow the runner's notifications
 * (this test's own simulator, so the test taps Allow), then wait for an unfold with the banner
 * shown again every 5 s, unfold after ~13 s, and check the banner was posted at least 3 times, is
 * gone when the step is done, and isn't in the next screenshot.
 */
async function bannerCheck(check) {
  const out = {};
  // Runtimes listed in DUOBRIDGE_SKIP_BANNERS_ON have a notification service that doesn't answer
  // the runner's permission read: banners are checked on the others and on the phone.
  const skipBannersOn = (process.env.DUOBRIDGE_SKIP_BANNERS_ON ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  if (skipBannersOn.includes(simulatorRuntime(udid))) {
    console.log("  skip banner checks: this simulator runtime's notification service doesn't answer the runner's permission read; banners are checked on 27.1 and on the phone");
    return { skipped: "this simulator runtime's notification service doesn't answer" };
  }
  dev("phone-notify", "authorize");
  let shown = false;
  for (let i = 0; i < 10 && !shown; i++) {
    shown = (dev("alert", "list", "--system").json?.data?.alerts ?? []).some((a) => a.source === "system");
    if (!shown) await new Promise((done) => setTimeout(done, 500));
  }
  if (shown) dev("alert", "tap", "Allow", "--system");
  // The 27.1 simulator's notification server answers only minutes after boot: waited for, up to 6.
  const permission = await permissionAfterWaiting(udid, () => dev("phone-notify", "status").json?.data?.authorization ?? "unknown", (ms) => new Promise((r) => setTimeout(r, ms)));
  const status = permission.auth;
  if (status !== "authorized") {
    console.log(`  skip banner checks: ${status === "unknown" ? permission.line : `runner notifications are ${status} on this simulator`}`);
    return { skipped: status === "unknown" ? permission.line : `runner notifications ${status}` };
  }
  out.permissionWaitS = permission.waitedS;
  check("runner notifications allowed on the simulator", true, status);
  const env = { ...process.env, DUOBRIDGE_NOTIFY_ON_DEVICE: "1", DUOBRIDGE_REMINDER_SECONDS: "5" };
  const waiter = spawn("node", [cli, "await-human", "unfold", "--timeout", "120", "--quiet", "-d", udid], { stdio: ["ignore", "pipe", "pipe"], env });
  let waited = "";
  waiter.stdout.on("data", (c) => (waited += c));
  const exited = new Promise((r) => waiter.on("exit", r));
  await new Promise((r) => setTimeout(r, 13_000));
  duo(["unfold", "-d", udid]);
  await exited;
  let r = null;
  try {
    r = JSON.parse(waited);
  } catch {
    r = null;
  }
  out.notices = r?.data?.phoneNotices;
  out.phoneBanner = r?.data?.phoneBanner;
  out.seconds = r?.data?.seconds;
  // Where the hinge can't be read (iOS 27.1), an unfold is only seen as opened: inconclusive, by design.
  const unfolded = r?.result === "passed" || (r?.result === "inconclusive" && /opened/.test(r?.summary ?? ""));
  if (r?.data?.phoneBanner === "unconfirmed") {
    // Posts the notification service didn't answer aren't banners that weren't shown.
    check("await-human unfold went out and was observed while its banner was unconfirmed", unfolded, `${r?.result}: ${r?.summary}`);
    console.log(`  skip the banner's reminders: the system didn't answer some posts (${r?.data?.phoneNotices} answered over ${r?.data?.seconds} s)`);
  } else {
    check("await-human unfold with the banner shown again every 5 s", unfolded && r?.data?.phoneNotices >= 3 && r?.data?.phoneBanner === "posted", `${r?.result}: ${r?.data?.phoneNotices} notices (${r?.data?.phoneBanner}) over ${r?.data?.seconds} s; ${r?.summary}`);
  }
  const showing = dev("phone-notify", "showing").json?.data?.showing;
  check("banner gone once the step is done", showing === false, String(showing));
  const shot = dev("screenshot", "--source", "runner").json?.data ?? {};
  out.screenshotBannerWaitMs = shot.bannerWaitMs;
  check("next screenshot taken without a banner", dev("phone-notify", "showing").json?.data?.showing === false, JSON.stringify(shot.bannerWaitMs));
  duo(["fold", "-d", udid]);
  return out;
}

/** Folds, unfolds and turns a Duo simulator mid-session; records what the runner and devicectl see. */
async function rehearse(check) {
  const rows = [];
  const look = (label) => {
    const info = dev("info").json?.data ?? {};
    const snap = dev("snapshot").json?.data?.snapshot ?? "";
    const st = dev("status", "--no-runner").json?.data ?? {};
    const row = {
      posture: label,
      devicectl: `${st.posture?.posture}/${st.posture?.activePanel}, held ${st.posture?.heldOrientation}, panels ${(st.panels ?? []).map((p) => `${p.role}:${p.active ? "on" : "off"}:${p.rotation}`).join(" ")}`,
      header: snap.split("\n")[0],
      windowLabel: snap.match(/"(Window [^"]+)"/)?.[1],
      screens: info.screens,
      deviceOrientation: info.deviceOrientation,
      hinge: info.hinge,
      runnerScreen: info.runnerScreen,
      appWindow: info.apps?.[0]?.window,
      sizeClass: info.apps?.[0]?.sizeClass,
    };
    const tap = dev("tap", "#addButton");
    row.tap = `${tap.json?.result} ${tap.json?.data?.diff?.split("\n")[1] ?? tap.json?.summary}`;
    const rs = dev("screenshot", "--source", "runner").json?.data ?? {};
    row.runnerScreenshot = `${rs.width}×${rs.height} (screen ${rs.screen} of ${rs.screens})`;
    check(`${label}: runner screenshot is the app's panel`, rs.matchedWindow === true || rs.screens === 1, row.runnerScreenshot);
    const hs = dev("screenshot", "--source", "host").json ?? {};
    row.hostScreenshot = `${hs.result}: ${hs.data?.display?.role ?? "?"} ${hs.data?.width}×${hs.data?.height}`;
    rows.push(row);
    check(`${label}: tap lands`, tap.json?.result === "passed", row.tap, tap.ms);
    console.log(`    ${label}: ${row.devicectl} | ${row.header} | ${row.windowLabel} | screens ${row.screens} | hinge ${JSON.stringify(row.hinge)} | runner shot ${row.runnerScreenshot} | host shot ${row.hostScreenshot}`);
  };
  console.log("  rehearsal: fold/unfold/rotate during the session");
  // A person folding or turning the phone, simulated: await-human waits while DuoBridge's own
  // simulator command makes the change alongside it.
  const human = async (action, cmd) => {
    const waiter = spawn("node", [cli, "await-human", action, "--timeout", "120", "--quiet", "-d", udid], { stdio: ["ignore", "pipe", "pipe"] });
    let waited = "";
    waiter.stdout.on("data", (c) => (waited += c));
    const exited = new Promise((r) => waiter.on("exit", r));
    duo([...cmd, "-d", udid]);
    await exited;
    let r = null;
    try {
      r = JSON.parse(waited);
    } catch {
      r = null;
    }
    rows.push({ step: `await-human ${action}`, result: r?.result, summary: r?.summary });
    // A runner that can't read the hinge (built before XCUIHinge) can only see an unfold as
    // opened: that is inconclusive by rule, never passed.
    const hingeReadable = typeof dev("info").json?.data?.hinge?.degrees === "number";
    const ok = r?.result === "passed" || (!hingeReadable && action === "unfold" && r?.result === "inconclusive" && /opened/.test(r?.summary ?? ""));
    check(`await-human ${action} observed${!hingeReadable && action === "unfold" ? " (opened; no hinge reading here)" : ""}`, ok, r?.summary);
  };
  look("folded");
  await human("unfold", ["unfold"]);
  look("unfolded");
  await human("rotate-upright", ["rotate", "landscape-left"]);
  look("unfolded, upright (landscape-left)");
  await human("rotate-back", ["rotate", "portrait"]);
  look("unfolded, portrait");
  await human("fold", ["fold"]);
  look("folded again");
  return rows;
}

const all = [];
for (let n = 1; n <= runs; n++) {
  const started = Date.now();
  const r = await oneRun(n);
  const failed = r.checks.filter((c) => !c.ok);
  all.push({ run: n, ms: Date.now() - started, passed: r.checks.length - failed.length, total: r.checks.length, failed: failed.map((c) => c.name), notes: r.notes, load: loadavg() });
  console.log(`== run ${n}: ${r.checks.length - failed.length}/${r.checks.length} checks passed in ${Math.round((Date.now() - started) / 1000)} s`);
  writeFileSync(join(out, `run-${n}.json`), JSON.stringify({ ...all[all.length - 1], checks: r.checks }, null, 2));
}
writeFileSync(join(out, "summary.json"), JSON.stringify(all, null, 2));
console.log("\nSUMMARY");
for (const a of all) console.log(`  run ${a.run}: ${a.passed}/${a.total} in ${Math.round(a.ms / 1000)} s${a.failed.length ? ` — failed: ${a.failed.join("; ")}` : ""}`);
const ok = all.every((a) => a.failed.length === 0);
console.log(ok ? `PASS: ${all.length} consecutive run(s); details in ${out}` : `FAIL; details in ${out}`);
process.exit(ok ? 0 : 1);
