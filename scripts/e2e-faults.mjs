#!/usr/bin/env node
// Fault injection on one simulator of yours, for what the ordinary runs never meet. Each check
// ends in an ok or FAIL line, or blocked or inconclusive when it couldn't be tried or nothing
// confirms it (F6 without a readable permission); the summary is PASS, FAIL or NOT DECIDED
// (exit 0, 1 or 3):
//
//   F1  the runner's watchdog: a command that holds the main thread (a Debug-only, test-only
//       runner command) past a shortened deadline ends the runner; the next read restarts it
//   F2  the host's hung-runner rule: a call that gets no answer in its (shortened) time finds the
//       runner still busy with an older command, restarts it at once, and the new one answers the read
//   F3  restarts counted, and the limit: a runner that can't start (it is handed a token it
//       refuses) fails three restarts, the fourth is refused as blocked, nothing is left running
//   F4  MCP cleanup: SIGINT ends a server that started a session (stopped, lease freed, request
//       cleared); stdin closed plus SIGINT, then SIGINT again, run one cleanup; SIGHUP ends one
//       that only reused a session (left running)
//   F5  overlays the simulator can show besides Notification Center and Control Center (those are
//       in e2e-device): the app switcher and Spotlight's search
//   F6  a notification banner is noticed by its markers (not by our text) and waited out before
//       a screenshot
//   F7  a test run whose caller is interrupted (SIGINT) stops: xcodebuild gone, the device freed
//       (uses the demo app's UI tests, built by an earlier test run in the same DUOBRIDGE_HOME)
//   F8  a runner stuck inside a SpringBoard query (a test-only stall, armed with e2e-hang):
//       (a) before a screenshot: the runner answers for it within about 16 s and stops; the host
//           restarts it at once; the screenshot is inconclusive ("couldn't tell whether something
//           was over the app") and nothing is captured; the session works afterwards;
//       (b) while a person is asked (await-human, a fold): the runner stuck on the request's notice
//           is restarted, the request is still served and confirmed by reading the device, its
//           notice posted again on the new runner and cleared at the end;
//       (c) the same with a plain hang outside any query: found by the call's 20 s limit instead;
//       (d) a restart that fails while a person is asked: the request ends blocked at once, saying
//           so, long before its own timeout, and nothing is left running;
//       (e) the notification service stops answering while a person is asked: the runner keeps
//           answering, and the request is still confirmed by reading the device;
//       (f) a second stall in one request: blocked at once, not restarted twice;
//       (g) another caller's long command beside a person's wait, within its own limit: not killed;
//       (h) the request's time running out during a stuck call: blocked on time, saying so, and
//           the command returns only once the runner is back
//
// The hooks work only with DUOBRIDGE_E2E=1 and on simulators (and the hang command only in
// Debug builds of the runner). Set DUOBRIDGE_HOME to a folder of your own.
//
// Usage: node scripts/e2e-faults.mjs <simulator-udid> [--only F1,F3] [--out DIR]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { permissionAfterWaiting } from "./lib/notices-wait.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const mcp = join(root, "dist", "mcp.js");
const args = process.argv.slice(2);
const udid = args.find((a) => !a.startsWith("--") && !/^F\d/.test(a));
if (!udid) {
  console.error("usage: node scripts/e2e-faults.mjs <simulator-udid> [--only F1,F3] [--out DIR]");
  process.exit(2);
}
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const only = opt("--only", "F1,F2,F3,F4,F5,F6,F7,F8").split(",");
const out = resolve(opt("--out", join(root, ".duobridge", "e2e-faults")));
mkdirSync(out, { recursive: true });
process.env.DUOBRIDGE_E2E = "1";
const cache = process.env.DUOBRIDGE_HOME ? join(resolve(process.env.DUOBRIDGE_HOME), "cache") : join(homedir(), "Library", "Caches", "duobridge");
const sessionFile = join(cache, "sessions", `${udid}.json`);
const leaseFile = join(homedir(), "Library", "Caches", "duobridge", "leases", `${udid}.json`);
const session = () => (existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, "utf8")) : null);

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 400) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `: ${String(detail).slice(0, 300)}`}`);
};
/** A check that couldn't be tried (blocked) or whose outcome nothing confirms (inconclusive): never ok, never FAIL. */
const notDecided = (name, result, why) => {
  checks.push({ name, ok: null, result, detail: String(why).slice(0, 400) });
  console.log(`  ${result.padEnd(4).slice(0, 5)} ${name}: ${String(why).slice(0, 300)}`);
};

function duo(cmd, env = {}) {
  const started = Date.now();
  const r = spawnSync("node", [cli, ...cmd, "-d", udid], { encoding: "utf8", timeout: 20 * 60_000, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    json = null;
  }
  return { json, ms: Date.now() - started, stderr: r.stderr };
}

/**
 * A runner command over its own HTTP, as the CLI sends it, with a call id and its own limit (the
 * host counts another caller's command as stuck only past that limit); resolves with the status or
 * the error.
 */
function runner(command, body = {}, timeoutMs = 60_000, limitMs = timeoutMs) {
  const s = session();
  return new Promise((done) => {
    if (!s) return done({ status: 0, error: "no session" });
    const payload = Buffer.from(JSON.stringify(body));
    const headers = { Authorization: `Bearer ${s.token}`, "Content-Type": "application/json", "Content-Length": payload.length,
      "X-DuoBridge-Call": `e2e-${Math.random().toString(16).slice(2, 10)}`, "X-DuoBridge-Limit-Ms": limitMs };
    const req = request({ host: s.host, port: s.port, path: `/v1/${command}`, method: "POST", headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => done({ status: res.statusCode, body: (() => { try { return JSON.parse(text); } catch { return text; } })() }));
    });
    req.on("error", (e) => done({ status: 0, error: e.message }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error("timeout")));
    req.write(payload);
    req.end();
  });
}

/** The runner's health (GET), with its process id. */
function runnerHealth() {
  const s = session();
  return new Promise((done) => {
    if (!s) return done({ error: "no session" });
    const req = request({ host: s.host, port: s.port, path: "/v1/health", headers: { Authorization: `Bearer ${s.token}` } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => done((() => { try { return JSON.parse(text); } catch { return { error: text }; } })()));
    });
    req.on("error", (e) => done({ error: e.message }));
    req.end();
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
const runnersFor = () => spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n").filter((l) => /xcodebuild/.test(l) && /testServe/.test(l) && l.includes(udid));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const start = (env = {}) => duo(["session", "start"], env);
const stop = () => duo(["session", "stop"]);

console.log(`== faults on ${udid} (load ${loadavg().map((l) => l.toFixed(0)).join(" ")})`);
stop();

if (only.includes("F1")) {
  console.log("F1 the runner's watchdog");
  const r = start({ DUOBRIDGE_E2E_COMMAND_DEADLINE: "20" });
  check("F1 session started with a 20 s command deadline", r.json?.result === "passed", r.json?.summary);
  const before = session();
  const t0 = Date.now();
  const hang = await runner("e2e-hang", { seconds: 300 }, 200_000);
  const took = Math.round((Date.now() - t0) / 1000);
  check("F1 a command holding the main thread ends the runner within about a minute", hang.status === 0 && took < 90, `${JSON.stringify(hang).slice(0, 120)} after ${took} s`);
  const log = before ? join(cache, "sessions", `session-${before.owner.slice(0, 16)}-runner-1.log`) : "";
  check("F1 the runner logged why", existsSync(log) && /DUOBRIDGE_RUNNER_HUNG e2e-hang ran past 20 s/.test(readFileSync(log, "utf8")), log);
  const snap = duo(["snapshot"]);
  check("F1 the next read restarts the runner and answers", snap.json?.result === "passed" && /restarted/.test(snap.json?.data?.recovered ?? ""), snap.json?.summary);
  check("F1 the hung runner's xcodebuild is gone", before && !alive(before.xcodebuildPid), before?.xcodebuildPid);
  check("F1 stopped cleanly", stop().json?.result === "passed");
}

if (only.includes("F2")) {
  console.log("F2 the host's hung-runner rule");
  const r = start();
  check("F2 session started", r.json?.result === "passed", r.json?.summary);
  const before = session();
  // Another caller's command past its own limit (5 s) is stuck; within it, it would be left alone (F8g).
  void runner("e2e-hang", { seconds: 600 }, 700_000, 5_000);
  await sleep(4000);
  const snap = duo(["snapshot"], { DUOBRIDGE_E2E_CALL_TIMEOUT_S: "15" });
  check("F2 a runner still busy when the call's time ran out is restarted at once, and the read answered", snap.json?.result === "passed" && /hung for/.test(snap.json?.data?.recovered ?? "") && snap.ms < 15_000 + 20_000 + 120_000 + 5_000, `${snap.json?.result} in ${Math.round(snap.ms / 1000)} s: ${snap.json?.summary} ${snap.json?.data?.recovered ?? ""}`);
  check("F2 the hung runner's xcodebuild was stopped", before && !alive(before.xcodebuildPid), before?.xcodebuildPid);
  check("F2 one runner left", runnersFor().length === 1, runnersFor().join(" | "));
  check("F2 stopped cleanly", stop().json?.result === "passed");
}

if (only.includes("F3")) {
  console.log("F3 restarts counted, and the limit");
  const r = start();
  check("F3 session started", r.json?.result === "passed", r.json?.summary);
  const health = await runnerHealth();
  if (health.pid) process.kill(health.pid, "SIGKILL");
  check("F3 the runner answered before it was killed", Boolean(health.pid), JSON.stringify(health));
  const results = [];
  for (let i = 1; i <= 4; i++) {
    const s = duo(["snapshot"], { DUOBRIDGE_E2E_BREAK_RESTART: "1" });
    results.push(`${s.json?.result}: ${String(s.json?.summary).slice(0, 90)}`);
  }
  check("F3 three restarts that can't start each fail", results.slice(0, 3).every((x) => x.startsWith("failed")), results.slice(0, 3).join(" | "));
  check("F3 the fourth is refused as blocked (3 restarts in 10 minutes)", /^blocked: .*restarted 3 times/.test(results[3]), results[3]);
  check("F3 all three counted in the session", (session()?.restarts ?? []).length >= 3, JSON.stringify(session()?.restarts ?? []));
  check("F3 no runner left running", runnersFor().length === 0, runnersFor().join(" | "));
  const stopped = stop();
  check("F3 stop frees the device", ["passed", "not-run"].includes(stopped.json?.result) && !existsSync(leaseFile) && !existsSync(sessionFile), stopped.json?.summary);
}

/** An MCP server: initialize, then calls; resolves each call with its parsed first text block. */
function mcpServer(env = {}, log = null) {
  const p = spawn("node", [mcp], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  // Closing stdin on purpose (F4) mustn't end this script with EPIPE.
  p.stdin.on("error", () => undefined);
  p.stderr.on("data", (c) => { if (log) writeFileSync(log, c, { flag: "a" }); });
  let buf = "";
  let next = 1;
  const waiting = new Map();
  p.stdout.on("data", (c) => {
    buf += c;
    for (let i; (i = buf.indexOf("\n")) >= 0; ) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  const send = (method, params) =>
    new Promise((done) => {
      const id = next++;
      waiting.set(id, done);
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const exited = new Promise((done) => p.on("exit", (code, signal) => done({ code, signal })));
  const ready = send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-faults", version: "0" } }).then(() =>
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"),
  );
  const call = async (name, args) => {
    await ready;
    const r = await send("tools/call", { name, arguments: args });
    try {
      return JSON.parse(r.result.content[0].text);
    } catch {
      return { result: "unknown", raw: r };
    }
  };
  return { p, call, exited };
}

if (only.includes("F4")) {
  console.log("F4 MCP cleanup on SIGINT and SIGHUP");
  const env = { DUOBRIDGE_NOTIFY_ON_DEVICE: "1", DUOBRIDGE_REMINDER_SECONDS: "5" };
  let server = mcpServer(env, join(out, "f4-sigint-server.log"));
  const started = await server.call("session", { device: udid, action: "start" });
  check("F4 the server started a session", started.result === "passed" && started.data?.reused === false, started.summary);
  const s1 = session();
  // "unfolded" contains "folded": the word is matched whole.
  const folded = !/\bunfolded\b/.test(duo(["status", "--no-runner"]).json?.summary ?? "");
  void server.call("await_human", { device: udid, action: folded ? "unfold" : "fold", timeoutSeconds: 300 });
  await sleep(8000);
  const h = await runnerHealth();
  check("F4 the runner answers while the request waits", h.ok === true, `busy ${h.busy} ${h.command ?? ""} ${h.busyMs ?? ""} ms; ${h.error ?? ""}`);
  const sent = Date.now();
  server.p.kill("SIGINT");
  const end = await Promise.race([server.exited, sleep(150_000).then(() => null)]);
  const took = Math.round((Date.now() - sent) / 1000);
  check("F4 SIGINT: the server exits within 60 s", end !== null && took <= 60, `${JSON.stringify(end)} after ${took} s; the server's own lines: ${join(out, "f4-sigint-server.log")}`);
  check("F4 SIGINT: its session is stopped and the device freed", !existsSync(sessionFile) && !existsSync(leaseFile) && s1 && !alive(s1.xcodebuildPid), s1?.xcodebuildPid);
  const port = await new Promise((done) => {
    const req = request({ host: s1?.host ?? "127.0.0.1", port: s1?.port ?? 1, path: "/v1/health" }, () => done(true));
    req.on("error", () => done(false));
    req.end();
  });
  check("F4 SIGINT: nothing listens on the old port", !port);

  // Two triggers at once (the client closes stdin and sends SIGINT), then SIGINT again while the
  // cleanup runs: one cleanup that every trigger waits for, then the exit.
  server = mcpServer(env, join(out, "f4-twice-server.log"));
  const again = await server.call("session", { device: udid, action: "start" });
  check("F4 (twice) the server started a session", again.result === "passed" && again.data?.reused === false, again.summary);
  const s2 = session();
  void server.call("await_human", { device: udid, action: folded ? "unfold" : "fold", timeoutSeconds: 300 });
  await sleep(8000);
  const sent2 = Date.now();
  server.p.stdin.end();
  server.p.kill("SIGINT");
  await sleep(2000);
  server.p.kill("SIGINT");
  const end3 = await Promise.race([server.exited, sleep(150_000).then(() => null)]);
  const took3 = Math.round((Date.now() - sent2) / 1000);
  const log3 = existsSync(join(out, "f4-twice-server.log")) ? readFileSync(join(out, "f4-twice-server.log"), "utf8") : "";
  check("F4 stdin closed plus SIGINT, then SIGINT again: one cleanup, exit within 60 s",
    end3?.code === 0 && took3 <= 60 && (log3.match(/stopped the session it started/g) ?? []).length === 1 && /during cleanup; still waiting/.test(log3),
    `${JSON.stringify(end3)} after ${took3} s; ${log3.trim().split("\n").join(" | ")}`);
  check("F4 (twice) its session is stopped and the device freed", !existsSync(sessionFile) && !existsSync(leaseFile) && s2 && !alive(s2.xcodebuildPid), s2?.xcodebuildPid);

  const own = start();
  check("F4 a session started outside the server", own.json?.result === "passed", own.json?.summary);
  server = mcpServer(env, join(out, "f4-sighup-server.log"));
  const reused = await server.call("session", { device: udid, action: "start" });
  check("F4 the server only reuses it", reused.result === "passed" && reused.data?.reused === true, reused.summary);
  server.p.kill("SIGHUP");
  const end2 = await Promise.race([server.exited, sleep(60_000).then(() => null)]);
  check("F4 SIGHUP: the server exits", end2 !== null, JSON.stringify(end2));
  const still = duo(["session", "status"]);
  check("F4 SIGHUP: the session it didn't start keeps running", still.json?.result === "passed", still.json?.summary);
  check("F4 stopped cleanly", stop().json?.result === "passed");
}

if (only.includes("F5")) {
  console.log("F5 the app switcher and Spotlight");
  const r = start();
  check("F5 session started", r.json?.result === "passed", r.json?.summary);
  for (const [action, name] of [["switcher", "The app switcher"], ["spotlight", "Spotlight"]]) {
    const o = await runner("e2e-overlay", { action }, 60_000);
    duo(["screenshot", "--display", "active", "-o", join(out, `${action}.png`)]);
    check(`F5 ${name} shown (test-only command) and noticed`, o.body?.overlay === name, `${JSON.stringify(o.body)}; screenshot ${join(out, `${action}.png`)}`);
    const tap = duo(["tap", "#addButton"]);
    check(`F5 no tap while ${name} shows (blocked); the app brought back`, tap.json?.result === "blocked" && /brought back/.test(tap.json?.summary ?? ""), tap.json?.summary);
    const g = await runner("guard");
    check(`F5 ${name} gone afterwards`, g.body?.overlay === null && g.body?.front === "dev.duobridge.demo", JSON.stringify(g.body));
  }
  check("F5 stopped cleanly", stop().json?.result === "passed");
}

if (only.includes("F6")) {
  console.log("F6 notification banners before a screenshot");
  const r = start();
  check("F6 session started", r.json?.result === "passed", r.json?.summary);
  // The permission first: asked (the runner's own prompt, tapped through DuoBridge's alert path)
  // and read back before any banner. Unread ("unknown": the system didn't answer the read) or
  // refused, no banner can be posted, and the banner checks say so instead of failing.
  // The 27.1 simulator's notification server answers nothing until a few minutes after boot
  // (scripts/lib/notices-wait.mjs): the permission is read until it answers, up to 6 minutes after
  // the boot, then asked for when undecided.
  const waited = await permissionAfterWaiting(udid, () => duo(["phone-notify", "status"]).json?.data?.authorization ?? "unknown", sleep);
  console.log(`  F6 ${waited.line}`);
  let auth = waited.auth;
  if (auth !== "authorized" && auth !== "provisional" && auth !== "unknown") {
    duo(["phone-notify", "authorize"]);
    for (let i = 0; i < 10; i++) {
      const alerts = duo(["alert", "list", "--system"]).json?.data?.alerts ?? [];
      if (alerts.some((a) => a.source === "system")) {
        duo(["alert", "tap", "Allow", "--system"]);
        break;
      }
      await sleep(500);
    }
    auth = duo(["phone-notify", "status"]).json?.data?.authorization;
  }
  const allowed = auth === "authorized" || auth === "provisional";
  if (allowed) check("F6 notifications allowed for the runner on this simulator (read back)", true, auth);
  else notDecided("F6 notifications allowed for the runner on this simulator", auth === "unknown" ? "inconclusive" : "blocked",
    auth === "unknown" ? waited.line : `no permission to post a banner (${auth})`);
  let seen = false;
  let posted = false;
  if (allowed) {
    const post = await runner("notify", { action: "post", text: "DuoBridge banner check" });
    posted = post.body?.ok === true;
    // On the iOS 27.1 simulator the banner reaches SpringBoard's tree late: 10.3 s after the post
    // in the read timed on it (2026-11-18, research.md), after the 6 to 10 s the earlier checks
    // looked. So look for up to 20 s, by the markers and, to tell a miss from a late banner, by
    // our own text too.
    const t0 = Date.now();
    let byText = null;
    let byMarkers = null;
    while (Date.now() - t0 < 20_000 && byMarkers === null) {
      if ((await runner("guard")).body?.bannerByMarkers === true) byMarkers = Date.now() - t0;
      if (byText === null && (await runner("notify", { action: "showing" })).body?.showing === true) byText = Date.now() - t0;
      if (byMarkers === null) await sleep(500);
    }
    seen = byMarkers !== null;
    // A post the system didn't answer isn't a banner that wasn't noticed: undecided, not failed;
    // nor is a banner that never reached the tree (not found by our text either).
    if (seen) check("F6 the banner is noticed by its markers", true, `${byMarkers} ms after the post`);
    else if (byText !== null) check("F6 the banner is noticed by its markers", false, `our banner was in SpringBoard's tree (found by its text ${byText} ms after the post), but the marker search never saw it in 20 s`);
    else if (posted) notDecided("F6 the banner is noticed by its markers", "inconclusive", "no banner reached SpringBoard's tree in 20 s after the post (neither its markers nor our text were found)");
    else notDecided("F6 the banner is noticed by its markers", "inconclusive", `the post wasn't confirmed (${post.body?.error?.code ?? post.error ?? "no answer"}), and no banner was noticed`);
  } else {
    notDecided("F6 the banner is noticed by its markers", auth === "unknown" ? "inconclusive" : "blocked", "no permission to post a banner, so none was posted");
  }
  const shot = duo(["screenshot", "--source", "runner"]);
  if (allowed && (seen || posted)) {
    check("F6 the screenshot waited it out (or refused), never captured it", (shot.json?.result === "passed" && shot.json?.data?.bannerWaitMs > 0) || /a notification is on screen/.test(shot.json?.summary ?? ""), `${shot.json?.result}: ${shot.json?.summary} (waited ${shot.json?.data?.bannerWaitMs} ms)`);
  } else {
    notDecided("F6 the screenshot waited it out (or refused), never captured it", !allowed && auth !== "unknown" ? "blocked" : "inconclusive", `no banner was posted to wait out, or its post wasn't confirmed (screenshot ${shot.json?.result})`);
  }
  await runner("notify", { action: "clear" });
  check("F6 no banner left", (await runner("guard")).body?.banner === false);
  check("F6 stopped cleanly", stop().json?.result === "passed");
}

if (only.includes("F7")) {
  console.log("F7 a test run stops with its caller");
  const run = spawn("node", [cli, "test", "run", "--project", join(root, "runner", "DuoBridgeRunner.xcodeproj"), "--scheme", "DuoBridgeDemo", "-d", udid,
    "--without-building", "--quiet", "--only-testing", "DuoBridgeDemoUITests/DuoHelperUITests/testRepeatedCycles"], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  const exited = new Promise((done) => run.on("exit", (code, signal) => done({ code, signal })));
  const testing = () => spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n").filter((l) => /xcodebuild/.test(l) && /test-without-building|\btest\b/.test(l) && l.includes(udid) && !/testServe/.test(l));
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    up = testing().length > 0 && existsSync(leaseFile);
    if (!up) await sleep(1000);
  }
  check("F7 the test run started (xcodebuild running, the device leased)", up, testing().join(" | "));
  await sleep(15_000);
  run.kill("SIGINT");
  const end = await Promise.race([exited, sleep(60_000).then(() => null)]);
  check("F7 SIGINT ends the test run's process", end !== null, JSON.stringify(end));
  let gone = false;
  for (let i = 0; i < 30 && !gone; i++) {
    gone = testing().length === 0;
    if (!gone) await sleep(1000);
  }
  check("F7 its xcodebuild is stopped", gone, testing().join(" | "));
  check("F7 the device is freed (lease released)", !existsSync(leaseFile), leaseFile);
}

if (only.includes("F8")) {
  console.log("F8 a runner stuck inside a SpringBoard query");
  const runnerLog = (s) => (s ? join(cache, "sessions", `session-${s.owner.slice(0, 16)}-runner-${s.restarts.length + 1}.log`) : "");
  const text = (file) => (file && existsSync(file) ? readFileSync(file, "utf8") : "");
  const shots = (s) => (s && existsSync(join(s.runDir, "screenshots")) ? readdirSync(join(s.runDir, "screenshots")).length : 0);
  const restartsOf = () => (session()?.restarts ?? []).length;
  /**
   * Waits (bounded) until the session has counted a restart past `n` and the new runner is in the
   * session file (written once it answers); the ms that took, or null.
   */
  const restartAfter = async (n, limitMs) => {
    const t = Date.now();
    const token = session()?.token;
    while (Date.now() - t < limitMs) {
      if (restartsOf() > n && session()?.token !== token) return Date.now() - t;
      await sleep(500);
    }
    return null;
  };
  /** await-human in the background, as an agent's CLI call would be; resolves with its JSON. */
  const askPerson = (action, relayFile, env = {}, timeoutS = 180) => {
    rmSync(relayFile, { force: true });
    const p = spawn("node", [cli, "await-human", action, "--timeout", String(timeoutS), "--quiet", "--relay", relayFile, "-d", udid],
      { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, DUOBRIDGE_NOTIFY_ON_DEVICE: "1", DUOBRIDGE_REMINDER_SECONDS: "5", ...env } });
    let stdout = "";
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => writeFileSync(`${relayFile}.err`, c, { flag: "a" }));
    return new Promise((done) => p.on("exit", () => done((() => { try { return JSON.parse(stdout); } catch { return { result: "unknown", summary: stdout.slice(0, 300) }; } })())));
  };
  const relayLines = (file) => text(file).trim().split("\n").filter(Boolean);
  /**
   * Every request here is a fold, from an unfolded device (moved there first by the simulator
   * command): it reads back as done on 27.1 too, where the runner (built with Xcode 27.1) can't
   * read the hinge and an unfold is only "opened". So the runner calls while the person is asked
   * are the request's notices (notify), on every runtime; the stalls are armed there.
   */
  const unfoldFirst = () => {
    const r = duo(["unfold"]);
    return r.json?.ok === true || /unfolded/.test(JSON.stringify(r.json ?? {}));
  };
  /** The runner's notification permission, asked for (and Allow tapped, as F6 does) when not yet decided. */
  const notificationsAllowed = async () => {
    // Waited for as F6 does: the simulator's notification server answers only minutes after boot.
    const waited = await permissionAfterWaiting(udid, () => duo(["phone-notify", "status"]).json?.data?.authorization ?? "unknown", sleep);
    console.log(`  F8b ${waited.line}`);
    let auth = waited.auth;
    if (auth !== "authorized" && auth !== "provisional" && auth !== "unknown") {
      duo(["phone-notify", "authorize"]);
      for (let i = 0; i < 10; i++) {
        if ((duo(["alert", "list", "--system"]).json?.data?.alerts ?? []).some((a) => a.source === "system")) {
          duo(["alert", "tap", "Allow", "--system"]);
          break;
        }
        await sleep(500);
      }
      auth = duo(["phone-notify", "status"]).json?.data?.authorization;
    }
    return ["authorized", "provisional"].includes(auth);
  };

  // (a) Before a screenshot: first straight to the runner, to time its answer; then through the CLI.
  let r = start();
  check("F8a session started", r.json?.result === "passed", r.json?.summary);
  let s0 = session();
  let armed = await runner("e2e-hang", { arm: "screenshot", section: "banner", seconds: 120 });
  check("F8a the stall armed (a test-only, simulator-only command)", armed.body?.armed === "screenshot", JSON.stringify(armed.body ?? armed.error));
  let t0 = Date.now();
  const direct = await runner("screenshot", {}, 60_000);
  const answeredIn = Date.now() - t0;
  check("F8a the runner answers for the stuck query itself, within 15 s and its 1 s watch (not the host's timeout)",
    direct.status === 503 && direct.body?.error?.code === "runner-stuck" && direct.body?.stuck?.acted === false && answeredIn >= 15_000 && answeredIn <= 20_000,
    `${direct.status} after ${answeredIn} ms: ${JSON.stringify(direct.body ?? direct.error).slice(0, 200)}`);
  check("F8a its log says what didn't return", /DUOBRIDGE_RUNNER_STUCK screenshot: the check for a notification banner didn't return within 15 s \(before anything was done\)/.test(text(runnerLog(s0))), runnerLog(s0));
  let silent = false;
  for (let i = 0; i < 10 && !silent; i++) {
    silent = Boolean((await runnerHealth()).error);
    if (!silent) await sleep(500);
  }
  check("F8a it stopped itself: nothing answers on its port within 5 s", silent);
  t0 = Date.now();
  const back = duo(["snapshot"]);
  check("F8a the next read finds nothing listening and restarts it at once (no health retries)", back.json?.result === "passed" && /restarted/.test(back.json?.data?.recovered ?? ""),
    `${back.json?.result} in ${Math.round(back.ms / 1000)} s: ${back.json?.summary} ${back.json?.data?.recovered ?? ""}`);
  s0 = session();
  const shotsBefore = shots(s0);
  armed = await runner("e2e-hang", { arm: "screenshot", section: "banner", seconds: 120 });
  const n0 = restartsOf();
  const shot = duo(["screenshot", "--source", "runner"]);
  check("F8a through the CLI: inconclusive, \"couldn't tell whether something was over the app\", nothing captured",
    shot.json?.result === "inconclusive" && /couldn't tell whether something was over the app/.test(shot.json?.summary ?? "") && !shot.json?.data?.path && shots(s0) === shotsBefore,
    `${shot.json?.result} in ${Math.round(shot.ms / 1000)} s: ${shot.json?.summary}; screenshots ${shotsBefore} → ${shots(s0)}`);
  check("F8a the runner was restarted at once (within 15 s and one restart of at most 120 s)", restartsOf() === n0 + 1 && shot.ms <= 15_000 + 3_000 + 120_000 + 20_000, `restarts ${n0} → ${restartsOf()}, ${Math.round(shot.ms / 1000)} s`);
  const after = duo(["screenshot", "--source", "runner"]);
  check("F8a the session works afterwards: a screenshot and a snapshot pass, no restart", after.json?.result === "passed" && duo(["snapshot"]).json?.result === "passed" && restartsOf() === n0 + 1, `${after.json?.result}: ${after.json?.summary}`);
  check("F8a one runner left", runnersFor().length === 1, runnersFor().join(" | "));
  check("F8a stopped cleanly", stop().json?.result === "passed");

  // (b) While a person is asked: the request's notice gets stuck in (a stand-in for) a SpringBoard query.
  r = start();
  check("F8b session started", r.json?.result === "passed", r.json?.summary);
  const notices = await notificationsAllowed();
  check("F8b the simulator unfolded first", unfoldFirst());
  const action = "fold";
  let relayFile = join(out, "f8b-relay.log");
  let asked = askPerson(action, relayFile);
  await sleep(6000);
  check("F8b the request went out", relayLines(relayFile).some((l) => l.startsWith("ASK|")), relayLines(relayFile).join(" | "));
  let n = restartsOf();
  await runner("e2e-hang", { arm: "notify", seconds: 120 });
  // The bound: found within 16 s, the old runner stopped (up to 20 s), the new one up within 120 s.
  let restartedIn = await restartAfter(n, 180_000);
  check("F8b the stuck runner is restarted while the person is asked (found in 16 s, then one restart)", restartedIn !== null && restartedIn <= 16_000 + 20_000 + 120_000 + 5_000, `${restartedIn} ms`);
  // The person does it only now, after the restart.
  duo([action]);
  let res = await Promise.race([asked, sleep(150_000).then(() => null)]);
  check("F8b the request is still served: passed, confirmed by reading the device", res?.result === "passed" && res?.data?.status === "done-verified", `${res?.result}: ${res?.summary}`);
  check("F8b its result says the runner was restarted while waiting, and why", res?.data?.restarts?.length === 1 && /stand-in for a SpringBoard query/.test(res?.data?.restarts?.[0] ?? ""), JSON.stringify(res?.data?.restarts));
  let lines = relayLines(relayFile);
  check("F8b the relay: one ASK, then DONE, no BLOCKED", lines.filter((l) => l.startsWith("ASK|")).length === 1 && lines.some((l) => l.startsWith("DONE|")) && !lines.some((l) => l.startsWith("BLOCKED|")), lines.join(" | "));
  if (notices && res?.data?.phoneBanner === "unconfirmed") {
    notDecided("F8b the request went up again on the new runner, and is gone at the end", "inconclusive", `the system didn't answer its posts: ${(res?.data?.checks ?? []).find((c) => /banner on the phone/.test(c)) ?? ""}`);
  } else if (notices) {
    const newLog = text(runnerLog(session()));
    check("F8b the request went up again on the new runner, which cleared it at the end", /DUOBRIDGE_NOTICE posted duobridge-request/.test(newLog) && /DUOBRIDGE_NOTICE cleared duobridge-request removed=true/.test(newLog), runnerLog(session()));
    check("F8b no banner of ours on the screen afterwards", (await runner("notify", { action: "showing" })).body?.showing === false);
  } else {
    notDecided("F8b the request went up again on the new runner, and is gone at the end", "inconclusive", "the runner's notification permission isn't authorized on this simulator, or the simulator's notification service didn't answer in time, so nothing was posted");
  }
  check("F8b the session works afterwards (a snapshot, no restart)", duo(["snapshot"]).json?.result === "passed" && restartsOf() === n + 1);
  check("F8b stopped cleanly", stop().json?.result === "passed");

  // (c) The same with a plain hang outside any query: the call's 20 s limit finds it.
  r = start();
  check("F8c session started", r.json?.result === "passed", r.json?.summary);
  check("F8c the simulator unfolded first", unfoldFirst());
  relayFile = join(out, "f8c-relay.log");
  asked = askPerson(action, relayFile);
  await sleep(6000);
  n = restartsOf();
  // A hang past its own limit (10 s): the person's next call finds it stuck.
  void runner("e2e-hang", { seconds: 300 }, 400_000, 10_000);
  restartedIn = await restartAfter(n, 200_000);
  check("F8c the hung runner is restarted while the person is asked (found by the 20 s call limit, then one restart)", restartedIn !== null && restartedIn <= 20_000 + 5_000 + 20_000 + 120_000 + 5_000, `${restartedIn} ms`);
  duo([action]);
  res = await Promise.race([asked, sleep(150_000).then(() => null)]);
  check("F8c the request is still served: passed, confirmed by reading the device", res?.result === "passed" && res?.data?.status === "done-verified", `${res?.result}: ${res?.summary}`);
  check("F8c its result says the runner hung and was restarted", /e2e-hang hung for \d+ s/.test(res?.data?.restarts?.[0] ?? ""), JSON.stringify(res?.data?.restarts));
  check("F8c the session works afterwards", duo(["snapshot"]).json?.result === "passed");
  check("F8c stopped cleanly", stop().json?.result === "passed");

  // (d) A restart that fails while a person is asked: blocked at once, not at the request's 180 s.
  r = start();
  check("F8d session started", r.json?.result === "passed", r.json?.summary);
  check("F8d the simulator unfolded first", unfoldFirst());
  relayFile = join(out, "f8d-relay.log");
  asked = askPerson(action, relayFile, { DUOBRIDGE_E2E_BREAK_RESTART: "1" });
  await sleep(6000);
  await runner("e2e-hang", { arm: "notify", seconds: 120 });
  t0 = Date.now();
  res = await Promise.race([asked, sleep(170_000).then(() => null)]);
  const endedIn = Date.now() - t0;
  check("F8d the request ends blocked, saying the runner couldn't be restarted",
    res?.result === "blocked" && /couldn't be restarted/.test(res?.summary ?? ""), `${res?.result}: ${res?.summary}`);
  check("F8d within 16 s and one failed restart, long before its 180 s", res !== null && endedIn <= 16_000 + 20_000 + 60_000, `${endedIn} ms`);
  lines = relayLines(relayFile);
  check("F8d the relay says it: BLOCKED with the reason", lines.some((l) => /^BLOCKED\|\d+\|the runner stopped answering and couldn't be restarted/.test(l)), lines.join(" | "));
  check("F8d no runner left running", runnersFor().length === 0, runnersFor().join(" | "));
  const stopped = stop();
  check("F8d stop frees the device", ["passed", "not-run"].includes(stopped.json?.result) && !existsSync(leaseFile) && !existsSync(sessionFile), stopped.json?.summary);

  // (e) The notification service stops answering while a person is asked (tonight's suspect).
  r = start();
  check("F8e session started", r.json?.result === "passed", r.json?.summary);
  check("F8e the simulator unfolded first", unfoldFirst());
  relayFile = join(out, "f8e-relay.log");
  n = restartsOf();
  await runner("e2e-hang", { notices: true, seconds: 60 });
  asked = askPerson(action, relayFile);
  await sleep(8000);
  t0 = Date.now();
  const info = await runner("info", {}, 10_000);
  // At worst behind one call waiting its 5 s for the service.
  check("F8e the runner keeps answering while the notification service doesn't", info.status === 200 && info.body?.ok === true && Date.now() - t0 < 8_000, `${info.status} after ${Date.now() - t0} ms`);
  duo([action]);
  res = await Promise.race([asked, sleep(150_000).then(() => null)]);
  check("F8e the request is still confirmed by reading the device, with no restart", res?.result === "passed" && res?.data?.status === "done-verified" && restartsOf() === n, `${res?.result}: ${res?.summary}; restarts ${n} → ${restartsOf()}`);
  check("F8e stopped cleanly", stop().json?.result === "passed");

  // (f) A second stall in the same request: one restart per request, so this one ends it at once.
  r = start();
  check("F8f session started", r.json?.result === "passed", r.json?.summary);
  check("F8f the simulator unfolded first", unfoldFirst());
  relayFile = join(out, "f8f-relay.log");
  asked = askPerson(action, relayFile);
  await sleep(6000);
  n = restartsOf();
  await runner("e2e-hang", { arm: "notify", seconds: 120 });
  restartedIn = await restartAfter(n, 180_000);
  check("F8f the first stall: the runner restarted, the request still waiting", restartedIn !== null, `${restartedIn} ms`);
  await runner("e2e-hang", { arm: "notify", seconds: 120 });
  t0 = Date.now();
  res = await Promise.race([asked, sleep(120_000).then(() => null)]);
  const againIn = Date.now() - t0;
  check("F8f the second ends the request blocked, saying the runner stopped again after its restart, with the last reading",
    res?.result === "blocked" && /stopped answering again after it was restarted during this request/.test(res?.summary ?? ""), `${res?.result}: ${res?.summary}`);
  // The next notice within the 5 s reminder, then the 16 s watch.
  check("F8f at once: within the next reminder and the 16 s watch", res !== null && againIn <= 5_000 + 16_000 + 9_000, `${againIn} ms`);
  check("F8f not restarted a second time while the person waited", restartsOf() === n + 1, `restarts ${n} → ${restartsOf()}`);
  lines = relayLines(relayFile);
  check("F8f the relay says it: BLOCKED with the reason and the last reading", lines.some((l) => /^BLOCKED\|\d+\|the runner stopped answering again .*last reading: /.test(l)), lines.join(" | "));
  const later = duo(["snapshot"]);
  check("F8f outside the request the next read restarts it as usual", later.json?.result === "passed" && /restarted/.test(later.json?.data?.recovered ?? ""), `${later.json?.result}: ${later.json?.summary}`);
  check("F8f stopped cleanly", stop().json?.result === "passed");

  // (g) Another caller's long command beside a person's wait, within its own limit: left alone.
  r = start();
  check("F8g session started", r.json?.result === "passed", r.json?.summary);
  check("F8g the simulator unfolded first", unfoldFirst());
  relayFile = join(out, "f8g-relay.log");
  asked = askPerson(action, relayFile);
  await sleep(6000);
  n = restartsOf();
  // 45 s of a command whose own limit is 120 s: the person's 20 s calls wait behind it.
  const long = await runner("e2e-hang", { seconds: 45 }, 120_000);
  check("F8g the other caller's command ran to its end, not killed", long.status === 200 && long.body?.held === true, JSON.stringify(long.body ?? long.error));
  check("F8g nothing was restarted while the person waited behind it", restartsOf() === n, `restarts ${n} → ${restartsOf()}`);
  duo([action]);
  res = await Promise.race([asked, sleep(150_000).then(() => null)]);
  check("F8g the request is still served once it ends", res?.result === "passed" && res?.data?.status === "done-verified" && restartsOf() === n, `${res?.result}: ${res?.summary}`);
  check("F8g stopped cleanly", stop().json?.result === "passed");

  // (h) The request's time runs out during a stuck call: it ends on time, blocked, saying what it
  // ran out on; the command returns only once the runner is back.
  r = start();
  check("F8h session started", r.json?.result === "passed", r.json?.summary);
  check("F8h the simulator unfolded first", unfoldFirst());
  relayFile = join(out, "f8h-relay.log");
  n = restartsOf();
  asked = askPerson(action, relayFile, {}, 12);
  let askedAt = null;
  for (let i = 0; i < 120 && !askedAt; i++) {
    if (relayLines(relayFile).some((l) => l.startsWith("ASK|"))) askedAt = Date.now();
    else await sleep(250);
  }
  // The next notice, about 5 s after the first, stalls 16 s: past the request's 12 s.
  await runner("e2e-hang", { arm: "notify", seconds: 120 });
  let blockedAt = null;
  const watchRelay = (async () => {
    for (let i = 0; i < 400 && !blockedAt; i++) {
      if (relayLines(relayFile).some((l) => l.startsWith("BLOCKED|"))) blockedAt = Date.now();
      else await sleep(250);
    }
  })();
  res = await Promise.race([asked, sleep(240_000).then(() => null)]);
  const returnedAt = Date.now();
  await watchRelay;
  check("F8h blocked at its own 12 s, saying the time ran out on the notice",
    res?.result === "blocked" && /the time ran out while posting the request on the phone/.test(res?.summary ?? ""), `${res?.result}: ${res?.summary}`);
  check("F8h the relay's BLOCKED line on time: within 3 s of the request's 12 s", askedAt && blockedAt && blockedAt - askedAt <= 12_000 + 3_000, `${askedAt && blockedAt ? blockedAt - askedAt : "?"} ms after the ASK`);
  check("F8h the command returned only once the runner was back: restarted once, one runner, the session works",
    blockedAt && returnedAt >= blockedAt && restartsOf() === n + 1 && runnersFor().length === 1 && duo(["snapshot"]).json?.result === "passed" && restartsOf() === n + 1,
    `returned ${blockedAt ? returnedAt - blockedAt : "?"} ms after the BLOCKED line; restarts ${n} → ${restartsOf()}; runners ${runnersFor().length}`);
  check("F8h stopped cleanly", stop().json?.result === "passed");
}

const failed = checks.filter((c) => c.ok === false);
const undecided = checks.filter((c) => c.ok === null);
writeFileSync(join(out, "faults.json"), JSON.stringify({ udid: "a simulator", load: loadavg(), checks }, null, 2));
console.log("\nSUMMARY");
for (const f of ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8"].filter((f) => only.includes(f))) {
  // "F8a …" and "F8 …" are F8's; "F1" isn't "F10"'s.
  const mine = checks.filter((c) => new RegExp(`^${f}(?![0-9])`).test(c.name));
  const bad = mine.filter((c) => c.ok === false);
  const open = mine.filter((c) => c.ok === null);
  const word = bad.length ? "FAIL" : open.length ? open.map((c) => c.result.toUpperCase()).sort()[0] : "PASS";
  const ok = mine.filter((c) => c.ok === true).length;
  console.log(`  ${f}: ${word} (${ok}/${mine.length})${bad.length || open.length ? ` — ${[...bad, ...open].map((c) => `${c.name.slice(3)}${c.ok === null ? ` (${c.result}: ${c.detail})` : ""}`).join("; ")}` : ""}`);
}
console.log(failed.length ? `FAIL: ${failed.length} of ${checks.length} checks` : undecided.length ? `NOT DECIDED: ${undecided.length} of ${checks.length} checks blocked or inconclusive` : `PASS: ${checks.length} checks`);
process.exit(failed.length ? 1 : undecided.length ? 3 : 0);
