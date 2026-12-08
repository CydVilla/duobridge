#!/usr/bin/env node
// Hardware experiments on a physical iPhone (built for the iPhone Duo), in an order that keeps a
// person's hands-on time short. Every physical step is asked for through `duobridge
// await-human` (a macOS notification and a printed line) and confirmed by reading the device.
// Each experiment ends as passed, failed, blocked or inconclusive, with the evidence (step numbers,
// snapshots, screenshots of the demo app only) in the session's run folder, plus
// experiments.md and experiments.json there.
//
//   E1  start the runner: UI-automation authorization, start time
//   E2  the runner over the CoreDevice tunnel: Wi-Fi, then USB, then Wi-Fi again
//   E5  postures: snapshot, coordinates and taps folded, unfolded, upright, back
//   E7  screenshots: the runner's and devicectl's per panel, sizes against bounds and nativeSize
//   E6  folding and unfolding mid-session, with the app in front and with the home screen in front
//   E8  hinge angle reads (never set)
//   E4  locking mid-session: blocked while locked, back after unlocking
//   E9  console capture at launch, and a crash report from the demo's crash button
//   E3  hands-free: does the idle tunnel (and the runner) survive 5, 15 and 60 minutes
//
// After the experiments it runs a hands-free vertical slice with the demo app as its own recorded run
// (status, launch, screenshot, snapshot, find a control, tap, verify, navigate, logs, report).
//
// Usage: node scripts/hardware-check.mjs [-d DEVICE] [--relay FILE] [--only E1,E2,…] [--no-usb]
//                                        [--no-slice] [--e3-minutes 5,15]
// DEVICE defaults to defaultDevice in DuoBridge's config; the phone must be listed there.
// With --relay FILE (or relayFile in the config), every request to the person and every result is
// also appended to that file, one line each (docs/human-steps.md); no names or identifiers.
import { spawnSync } from "node:child_process";
import { Interrupted, interruptions } from "./lib/interruption.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as relayLines from "../dist/device/relay.js";
import { runsDir } from "../dist/device/config.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const device = opt("-d");
const only = opt("--only")?.split(",").map((s) => s.trim().toUpperCase());
const e3Minutes = (opt("--e3-minutes") ?? "5,15").split(",").map(Number);
const noUsb = argv.includes("--no-usb");
const noSlice = argv.includes("--no-slice");
const relayArg = opt("--relay");
if (relayArg) {
  relayLines.setRelayFile(relayArg);
  process.env.DUOBRIDGE_RELAY = relayArg; // the CLI commands this script runs write to it too
}

/** The relay (docs/human-steps.md): ASK|n|…, DONE|n|…, BLOCKED|n|…, RESULT|name|status|…, INFO|…, FATAL|…. */
function relay(kind, ...parts) {
  if (kind === "ASK") return relayLines.ask(parts[0]);
  if (kind === "DONE") return relayLines.done(parts[0], parts[1]);
  if (kind === "BLOCKED") return relayLines.blocked(parts[0], parts[1]);
  if (kind === "RESULT") return relayLines.result(parts[0], parts[1], parts[2]);
  if (kind === "INFO") return relayLines.info(parts[0]);
  if (kind === "FATAL") return relayLines.fatal(parts[0]);
}
const DEMO = "dev.duobridge.demo";
const HUMAN_TIMEOUT = "300";
// Ctrl-C or SIGTERM ends the experiments, never the cleanup: the session is stopped and what is
// still held is said (scripts/lib/interruption.mjs).
const stops = interruptions();

/** One CLI call; returns the parsed result line. */
function duo(...cmd) {
  const started = Date.now();
  const args = [cli, ...cmd, ...(device ? ["-d", device] : [])];
  const r = stops.runSync("node", args, { timeout: 30 * 60_000 });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    json = { result: "failed", summary: `no JSON from: duobridge ${cmd.join(" ")}`, data: {} };
  }
  const entry = { cmd: cmd.join(" "), result: json.result, summary: json.summary, step: json.step, ms: Date.now() - started };
  console.log(`    ${entry.result.padEnd(12)} ${entry.cmd}: ${String(entry.summary).slice(0, 160)}`);
  stops.check();
  return { ...json, entry };
}

function notifyOnly(message) {
  console.log(`\n>>> ${message}\n`);
  spawnSync("osascript", ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "DuoBridge" sound name "Glass"', "-e", "end run", message]);
}

const experiments = [];
let runDir = null;
/** E5's readings in each posture, which E7 judges for screenshots. */
let postureRows = [];

/** Runs one experiment; `body` returns {result, summary, observations}. */
async function experiment(id, title, body) {
  if (only && !only.includes(id)) return null;
  console.log(`\n== ${id}: ${title}`);
  const steps = [];
  const call = (...cmd) => {
    const r = duo(...cmd);
    steps.push(r.entry);
    return r;
  };
  const human = (action, message) => {
    const r = call("await-human", action, "--timeout", HUMAN_TIMEOUT, ...(message ? ["--message", message] : []));
    return r.result === "passed";
  };
  let outcome;
  try {
    outcome = await body(call, human);
  } catch (err) {
    if (err instanceof Interrupted) throw err;
    outcome = { result: "failed", summary: `script error: ${err.message}` };
  }
  const e = { id, title, ...outcome, steps };
  const previous = experiments.findIndex((x) => x.id === id);
  if (previous >= 0) experiments[previous] = { ...e, retried: true };
  else experiments.push(e);
  console.log(`== ${id}: ${e.result} — ${e.summary}`);
  relay("RESULT", id, e.result, String(e.summary).slice(0, 300));
  save();
  return e;
}

/** The single verdict for several checks: blocked or failed wins, then inconclusive, else passed. */
function combine(results) {
  for (const r of ["blocked", "failed", "inconclusive", "not-run"]) if (results.includes(r)) return r;
  return "passed";
}

function save() {
  if (!runDir) return;
  writeFileSync(join(runDir, "experiments.json"), JSON.stringify({ device: "the phone", at: new Date().toISOString(), experiments }, null, 2));
  const md = [
    "# Hardware experiments",
    "",
    "| Experiment | Result | Summary |",
    "|---|---|---|",
    ...experiments.map((e) => `| ${e.id} ${e.title} | **${e.result}** | ${String(e.summary).replace(/\|/g, "\\|")} |`),
    "",
    ...experiments.flatMap((e) => [
      `## ${e.id}: ${e.title} — ${e.result}`,
      "",
      e.summary,
      "",
      ...(e.observations ? ["```json", JSON.stringify(e.observations, null, 2), "```", ""] : []),
      "| Step | Command | Result | ms | Summary |",
      "|---|---|---|---|---|",
      ...e.steps.map((s) => `| ${s.step ?? ""} | \`${s.cmd}\` | ${s.result} | ${s.ms} | ${String(s.summary).replace(/\|/g, "\\|").slice(0, 200)} |`),
      "",
    ]),
  ];
  writeFileSync(join(runDir, "experiments.md"), md.join("\n"));
}

const count = (snapshotText) => Number(snapshotText?.match(/"Count: (\d+)" #countLabel/)?.[1] ?? NaN);

/** Everything read in one posture: status, runner info, snapshot, a tap, both screenshots. */
function probe(call, label) {
  const st = call("status", "--no-runner").data ?? {};
  const info = call("info").data ?? {};
  const snap = call("snapshot");
  const n = count(snap.data?.snapshot);
  const tap = call("tap", "#addButton", "--expect", `#countLabel label~Count: ${Number.isFinite(n) ? n + 1 : "\\d+"}`);
  const rs = call("screenshot", "--source", "runner");
  const hs = call("screenshot", "--source", "host", "--display", "active");
  return {
    label,
    posture: st.posture,
    panels: (st.panels ?? []).map((p) => ({ role: p.role, active: p.active, rotation: p.rotation, bounds: p.bounds, nativeSize: p.nativeSize, backlight: p.backlight })),
    runner: { screens: info.screens, deviceOrientation: info.deviceOrientation, hinge: info.hinge, runnerScreen: info.runnerScreen, apps: info.apps },
    snapshotHeader: snap.data?.snapshot?.split("\n")[0],
    snapshotReadMs: snap.data?.readMs,
    tap: { result: tap.result, action: tap.data?.action, timing: tap.data?.timing },
    runnerScreenshot: { result: rs.result, width: rs.data?.width, height: rs.data?.height, screen: rs.data?.screen, screens: rs.data?.screens, matchedWindow: rs.data?.matchedWindow, path: rs.data?.path },
    hostScreenshot: { result: hs.result, summary: hs.summary, path: hs.data?.path },
    results: { snapshot: snap.result, tap: tap.result, runnerShot: rs.result, hostShot: hs.result },
    consistent: agree(snap.data?.snapshot?.split("\n")[0], info.apps?.[0]?.window, rs.data),
  };
}

/** Whether the snapshot's window, the runner's window and the screenshot all have the same shape. */
function agree(header, infoWindow, shot) {
  const m = header?.match(/window -?[\d.]+,-?[\d.]+ (\d+)×(\d+)/);
  const shapes = {
    snapshot: m ? (Number(m[1]) > Number(m[2]) ? "landscape" : "portrait") : null,
    info: infoWindow ? (infoWindow[2] > infoWindow[3] ? "landscape" : "portrait") : null,
    screenshot: shot?.width ? (shot.width > shot.height ? "landscape" : "portrait") : null,
  };
  const values = Object.values(shapes).filter(Boolean);
  return { ...shapes, agree: values.length === 3 && values.every((v) => v === values[0]) };
}

// ---------------------------------------------------------------------------------------------

console.log("DuoBridge hardware experiments. Physical steps are asked for with a notification; each waits up to 5 minutes.");
const pre = duo("status", "--no-runner");
relayLines.hideName(pre.data?.name, "the phone");
if (pre.result !== "passed" || pre.data?.kind !== "physical") {
  console.error(`Not a usable physical device: ${pre.summary}`);
  process.exit(1);
}

async function main() {
  const e1 = await experiment("E1", "start the runner (UI-automation authorization)", async (call, human) => {
    if (pre.data.lock?.locked && !human("unlock")) return { result: "blocked", summary: "the phone stayed locked" };
    const thing = /Duo/i.test(pre.data.productType ?? "") || pre.data.posture?.posture ? "the Duo" : "the iPhone";
    const attempts = [];
    let start = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const text = `The test runner is starting on ${thing}. If it asks for the passcode or to allow UI Automation, please enter or allow it`;
      const n = relay("ASK", text);
      notifyOnly(`${text}.`);
      start = call("session", "start");
      attempts.push({ attempt, result: start.result, summary: start.summary, ms: start.entry.ms });
      if (start.result === "passed") {
        relay("DONE", n, `runner started after ${Math.round(start.entry.ms / 1000)} s`);
        break;
      }
      relay("BLOCKED", n, String(start.summary).slice(0, 200));
      if (/locked/i.test(start.summary ?? "")) {
        if (!human("unlock")) break;
        continue;
      }
      const where = start.summary?.match(/open Settings[^.]*/)?.[0];
      if (!where) break;
      // The setting can't be read from the Mac: give the person three minutes, then try again.
      const m = relay("ASK", `On ${thing}, please ${where}`);
      notifyOnly(`On ${thing}, please ${where}.`);
      await stops.sleep(180_000);
      relay("DONE", m, "trying again");
    }
    runDir = start?.data?.runDir ?? start?.run ?? null;
    return {
      result: start?.result ?? "failed",
      summary: `${start?.summary} (start ${start?.entry.ms} ms, Xcode ${start?.data?.xcode}, built ${start?.data?.built}, demo installed ${start?.data?.installed}, attempts ${attempts.length})`,
      observations: { startMs: start?.data?.startMs, attempts },
    };
  });
  if (!e1) {
    // E1 not selected: carry on in the running session and add to its experiments.
    const ss = duo("session", "status");
    if (ss.result !== "passed") {
      relay("FATAL", "no running session to continue; start one first");
      process.exit(1);
    }
    runDir = ss.data?.runDir ?? null;
    const file = runDir ? join(runDir, "experiments.json") : null;
    if (file && existsSync(file)) experiments.push(...JSON.parse(readFileSync(file, "utf8")).experiments);
  } else if (e1.result !== "passed") {
    {
      relay("FATAL", `the test runner did not start on the phone: ${String(e1.summary).slice(0, 200)}`);
      console.log("\nThe runner didn't start, so the other experiments can't run. See the run folder for the log.");
    }
    process.exit(e1 ? 1 : 0);
  }

  const runE2 = () => experiment("E2", "the runner over the CoreDevice tunnel (Wi-Fi, USB, Wi-Fi)", async (call, human) => {
    const legs = [];
    const leg = (name) => {
      const st = call("status", "--no-runner").data ?? {};
      const snap = call("snapshot");
      const ss = call("session", "status").data ?? {};
      legs.push({ name, transport: st.connection?.transport, tunnel: st.connection?.tunnel, host: ss.host, port: ss.port, restarts: ss.restarts?.length, snapshot: snap.result, recovered: snap.data?.recovered ?? null });
      return snap.result;
    };
    const r = [leg("wifi")];
    if (noUsb) {
      legs.push({ name: "usb", result: "not-run", note: "no cable to hand" });
    } else {
      r.push(human("plug-in") ? leg("usb") : "blocked");
      r.push(human("unplug") ? leg("wifi-again") : "blocked");
    }
    const changed = new Set(legs.filter((l) => l.host).map((l) => l.host)).size > 1;
    return {
      result: combine(r),
      summary:
        legs.map((l) => (l.result === "not-run" ? `${l.name}: not-run (${l.note})` : `${l.name}: ${l.transport}, snapshot ${l.snapshot}${l.recovered ? " after a runner restart" : ""}`)).join("; ") +
        (changed ? "; the tunnel address changed" : ""),
      observations: { legs },
    };
  });

  const runE5 = () => experiment("E5", "postures: snapshot, coordinates and taps (with E7's screenshots)", async (call, human) => {
    const rows = [];
    const st = call("status", "--no-runner").data ?? {};
    if (st.posture?.posture !== "folded" && !human("fold")) return { result: "blocked", summary: "the phone wasn't folded" };
    rows.push(probe(call, "folded"));
    for (const [action, label] of [["unfold", "unfolded"], ["rotate-upright", "unfolded, upright"], ["rotate-back", "unfolded, back"]]) {
      if (!human(action)) {
        rows.push({ label, results: { human: "blocked" } });
        break;
      }
      rows.push(probe(call, label));
    }
    postureRows = rows;
    const results = rows.flatMap((r) => [r.results.human, r.results.snapshot, r.results.tap].filter(Boolean));
    return {
      result: combine(results),
      summary: rows.map((r) => `${r.label}: tap ${r.results.tap ?? r.results.human}, window ${r.snapshotHeader?.match(/window ([^·]+)/)?.[1]?.trim() ?? "?"}`).join("; "),
      observations: { rows },
    };
  });

  const runE7 = () => experiment("E7", "screenshots per panel: runner vs devicectl", async () => {
    const rows = postureRows;
    if (!rows.length) return { result: "not-run", summary: "needs E5's postures" };
    const results = rows.flatMap((r) => [r.results.runnerShot, r.results.hostShot].filter(Boolean));
    return {
      result: combine(results),
      summary: rows
        .map((r) => `${r.label}: runner ${r.runnerScreenshot?.width}×${r.runnerScreenshot?.height} (screen ${r.runnerScreenshot?.screen} of ${r.runnerScreenshot?.screens}), host ${r.hostScreenshot?.result}: ${String(r.hostScreenshot?.summary ?? "").replace(/^devicectl capture of the /, "").slice(0, 90)}`)
        .join("; "),
      observations: { shots: rows.map((r) => ({ label: r.label, runner: r.runnerScreenshot, host: r.hostScreenshot, panels: r.panels })) },
    };
  });

  const runE6 = () => experiment("E6", "folding and unfolding mid-session", async (call, human) => {
    const out = {};
    // With the app in front: fold, then see how long until the runner reads a different window size.
    const windowOf = (header) => header?.match(/window ([^·]+)/)?.[1]?.trim() ?? null;
    const before = call("snapshot").data?.snapshot?.split("\n")[0];
    if (!human("fold")) return { result: "blocked", summary: "not folded" };
    const t0 = Date.now();
    let header = "";
    for (let i = 0; i < 10; i++) {
      header = call("snapshot").data?.snapshot?.split("\n")[0] ?? "";
      if (windowOf(header) && windowOf(header) !== windowOf(before)) break;
    }
    out.appInFront = { before, after: header, msAfterFoldSeen: Date.now() - t0 };
    const tap1 = call("tap", "#addButton");
    // With the home screen in front: press home, unfold, bring the app back.
    const home = call("press", "home");
    const unfolded = human("unfold");
    const back = call("app", "activate", DEMO);
    const tap2 = call("tap", "#addButton");
    out.homeInFront = { home: home.result, unfolded, activate: back.result, header: back.data?.snapshot?.split("\n")[0] };
    return {
      result: combine([tap1.result, home.result, unfolded ? "passed" : "blocked", back.result, tap2.result]),
      summary: `folded with the app in front: runner read the new window ${out.appInFront.msAfterFoldSeen} ms after the fold was seen; unfolded on the home screen, app back: ${back.result}`,
      observations: out,
    };
  });

  const runE8 = () => experiment("E8", "hinge angle reads (read only)", async (call, human) => {
    const reads = [];
    const read = (label) => reads.push({ label, hinge: call("info").data?.hinge ?? null });
    const half = human("half-open");
    read("half-open");
    const open = human("unfold");
    read("unfolded");
    const folded = human("fold");
    read("folded");
    const available = reads.some((r) => r.hinge?.available && typeof r.hinge.degrees === "number");
    return {
      result: !available ? "inconclusive" : combine([half ? "passed" : "blocked", open ? "passed" : "blocked", folded ? "passed" : "blocked"]),
      summary: reads.map((r) => `${r.label}: ${r.hinge?.degrees ?? r.hinge?.reason ?? "no reading"}°`).join(", "),
      observations: { reads },
    };
  });

  const runE4 = () => experiment("E4", "locking mid-session", async (call, human) => {
    if (!human("lock")) return { result: "blocked", summary: "not locked" };
    const locked = call("snapshot");
    const lockedOk = locked.result === "blocked";
    if (!human("unlock")) return { result: "blocked", summary: "not unlocked" };
    let after = call("snapshot");
    if (after.result !== "passed") after = call("app", "activate", DEMO);
    return {
      result: combine([lockedOk ? "passed" : "failed", after.result]),
      summary: `while locked: ${locked.result} (${locked.summary}); after unlocking: ${after.result}${after.data?.recovered ? " after a runner restart" : ""}`,
      observations: { locked: locked.entry, after: after.entry },
    };
  });

  const runE9 = () => experiment("E9", "console capture and crash reports", async (call) => {
    const launch = call("launch", DEMO);
    const logs = call("logs", "--app", DEMO, "--lines", "20");
    call("tap", "#faultsLink", "--expect", "#crashButton exists");
    const crash = call("tap", "#crashButton");
    let reports = { result: "failed", data: { files: [] } };
    for (let i = 0; i < 6 && !(reports.data?.files?.length > 0); i++) reports = call("crashes", "--app", DEMO);
    const back = call("app", "activate", DEMO);
    const found = reports.data?.files?.length ?? 0;
    return {
      result: combine([launch.result, logs.result, found > 0 ? "passed" : "failed", back.result]),
      summary: `launch with console: ${launch.result}; ${logs.data?.lines?.length ?? 0} console lines; crash tap: ${crash.result}; ${found} crash report(s) copied (${reports.data?.scanned ?? "?"} files listed)`,
      observations: { console: logs.data?.file, crashFiles: reports.data?.files, lastLines: logs.data?.lines?.slice(-5) },
    };
  });

  const runE3 = () => experiment("E3", "idle tunnel survival (hands-free)", async (call) => {
    const handsFree = relay("ASK", "Hands-free from here: please leave the phone on the desk, unlocked if you can, for about an hour; nothing else to do");
    notifyOnly("Hands-free from here: leave the phone on the desk, unlocked if you can, for about an hour. DuoBridge checks the connection now and then.");
    const checks = [];
    let waited = 0;
    for (const minutes of e3Minutes) {
      const ms = minutes * 60_000 - waited;
      if (ms > 0) await stops.sleep(ms);
      waited = minutes * 60_000;
      // First the runner directly (no devicectl call, which would wake the tunnel), then recover if needed.
      const health = call("session", "status");
      let snap = null;
      if (health.result !== "passed") snap = call("snapshot");
      const st = call("status", "--no-runner").data ?? {};
      checks.push({ minutes, runnerAnswered: health.result === "passed", recovered: snap ? snap.result : null, tunnel: st.connection?.tunnel, transport: st.connection?.transport, locked: st.lock?.locked });
    }
    relay("DONE", handsFree, "hands-free checks finished; you can use the phone again");
    const allUp = checks.every((c) => c.runnerAnswered);
    const recovered = checks.every((c) => c.runnerAnswered || c.recovered === "passed");
    return {
      result: allUp ? "passed" : recovered ? "inconclusive" : "failed",
      summary: checks.map((c) => `${c.minutes} min: ${c.runnerAnswered ? "runner answered" : `runner unreachable, recovery ${c.recovered}`}`).join("; "),
      observations: { checks },
    };
  });

  // Retakes asked for after the first pass on hardware (clearer requests, angle-checked folds).
  const runE5B = () => experiment("E5B", "retake: unfolded and turned back, with readings checked against the screenshot", async (call, human) => {
    const rows = [];
    if (!human("unfold")) return { result: "blocked", summary: "not opened flat" };
    rows.push(probe(call, "unfolded (book)"));
    if (!human("rotate-upright")) return { result: "blocked", summary: "not turned upright", observations: { rows } };
    rows.push(probe(call, "unfolded, upright"));
    if (!human("rotate-back")) return { result: "blocked", summary: "not turned back", observations: { rows } };
    rows.push(probe(call, "unfolded, back"));
    const results = rows.flatMap((r) => [r.results.snapshot, r.results.tap, r.consistent.agree ? "passed" : "inconclusive"]);
    return {
      result: combine(results),
      summary: rows.map((r) => `${r.label}: tap ${r.results.tap}, snapshot/info/screenshot ${r.consistent.agree ? "agree" : `disagree (${JSON.stringify(r.consistent)})`} (${r.consistent.screenshot})`).join("; "),
      observations: { rows },
    };
  });

  const runE6B = () => experiment("E6B", "retake: fold and unfold with the app in front, then tap at once", async (call, human) => {
    const out = {};
    const tapNow = (label) => {
      const n = count(call("snapshot").data?.snapshot);
      const t = call("tap", "#addButton", "--expect", `#countLabel label~Count: ${Number.isFinite(n) ? n + 1 : "\\d+"}`);
      out[label] = { result: t.result, action: t.data?.action, timing: t.data?.timing };
      return t.result;
    };
    const back = (label) => {
      const open = call("tap", "#listLink", "--expect", "#row-1 exists");
      const b = call("press", "back", "--expect", "#countLabel exists");
      out[`back ${label}`] = { open: open.result, back: b.result, via: b.data?.action?.via };
      return combine([open.result, b.result]);
    };
    if (!human("fold")) return { result: "blocked", summary: "not folded" };
    const r1 = tapNow("right after folding");
    const b1 = back("folded");
    if (!human("unfold")) return { result: "blocked", summary: "not opened flat", observations: out };
    const r2 = tapNow("right after unfolding");
    const b2 = back("unfolded");
    return {
      result: combine([r1, r2, b1, b2]),
      summary: `tap right after folding: ${r1}; back folded: ${b1} (${out["back folded"].via}); right after unfolding: ${r2}; back unfolded: ${b2} (${out["back unfolded"].via})`,
      observations: out,
    };
  });

  const runE8B = () => experiment("E8B", "retake: hinge angles, with fold and flat confirmed by the angle", async (call, human) => {
    const reads = [];
    const read = (label, ok) => reads.push({ label, confirmed: ok, hinge: call("info").data?.hinge ?? null });
    read("half-open", human("half-open"));
    read("flat", human("unfold"));
    read("closed", human("fold"));
    const wrong = reads.filter((r) => {
      const d = r.hinge?.degrees;
      if (typeof d !== "number") return true;
      return r.label === "flat" ? d < 150 : r.label === "closed" ? d > 20 : d <= 30 || d >= 150;
    });
    return {
      result: reads.some((r) => !r.confirmed) ? "blocked" : wrong.length ? "failed" : "passed",
      summary: reads.map((r) => `${r.label}: ${r.hinge?.degrees ?? "no reading"}°${r.confirmed ? "" : " (not confirmed)"}`).join(", "),
      observations: { reads },
    };
  });

  /**
   * The first real-hardware vertical slice, recorded as its own run (same runner session):
   * status → launch → screenshot → snapshot → find a control → tap → verify → navigate → logs → report.
   */
  async function slice() {
    console.log("\n== SLICE: demo app end to end");
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
    const dir = join(runsDir(), `${stamp}-hardware-slice`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "run.json"), JSON.stringify({ label: "hardware-slice", startedAt: new Date().toISOString(), notes: ["one runner session, recorded apart from the experiments"] }, null, 2));
    const env = { ...process.env, DUOBRIDGE_RUN_DIR: dir };
    const step = (...cmd) => {
      const r = stops.runSync("node", [cli, ...cmd, ...(device ? ["-d", device] : [])], { env, timeout: 30 * 60_000 });
      let j;
      try {
        j = JSON.parse(r.stdout);
      } catch {
        j = { result: "failed", summary: "no JSON", data: {} };
      }
      console.log(`    ${j.result.padEnd(12)} ${cmd.join(" ")}: ${String(j.summary).slice(0, 160)}`);
      stops.check();
      return j;
    };
    const results = [];
    results.push(step("status").result);
    results.push(step("launch", DEMO).result);
    results.push(step("screenshot", "--source", "runner").result);
    const snap = step("snapshot");
    results.push(snap.result);
    const ref = snap.data?.snapshot?.match(/(@e\d+) \[button\] "Add one" #addButton/)?.[1];
    const n = count(snap.data?.snapshot);
    results.push(ref ? "passed" : "failed");
    results.push(step("tap", ref ?? "#addButton", "--expect", `#countLabel label~Count: ${Number.isFinite(n) ? n + 1 : "\\d+"}`).result);
    results.push(step("tap", "#listLink", "--expect", "#row-1 exists").result);
    results.push(step("scroll", "down", "--until", "#row-30").result);
    results.push(step("tap", "#row-30", "--expect", "#selectedRow label~Row 30").result);
    results.push(step("press", "back", "--expect", "#countLabel exists").result);
    results.push(step("screenshot", "--source", "host", "--display", "active").result);
    results.push(step("logs", "--app", DEMO, "--lines", "30").result);
    const report = step("report", dir);
    const result = combine(results);
    relay("RESULT", "SLICE", result, `demo app end to end on the phone; report ${report.data?.markdown ?? dir}`);
    console.log(`== SLICE: ${result}; ${report.data?.markdown ?? dir}`);
    experiments.push({ id: "SLICE", title: "real-hardware vertical slice with the demo app", result, summary: `report: ${report.data?.markdown ?? dir}`, steps: [] });
    save();
  }

  // The order that keeps hands-on time short; anything a person didn't get to is tried once more.
  for (const run of [runE2, runE5, runE7, runE6, runE8, runE4, runE9, runE5B, runE6B, runE8B]) {
    if (run === runE5B || run === runE6B || run === runE8B) {
      if (only) await run();
    } else await run();
  }
  const again = only ? [] : experiments.filter((e) => e.result === "blocked" && e.id !== "E7").map((e) => e.id);
  if (again.length) console.log(`\nTrying once more: ${again.join(", ")}`);
  for (const id of again) {
    await { E2: runE2, E5: runE5, E6: runE6, E8: runE8, E4: runE4, E9: runE9 }[id]?.();
    if (id === "E5") await runE7();
  }
  if (!noSlice && (!only || only.includes("SLICE"))) await slice();
  await runE3();
}

let fatal = null;
let stop = null;
try {
  await main();
} catch (err) {
  fatal = err instanceof Interrupted ? err.message : `stopped: ${err instanceof Error ? err.message : String(err)}`;
  relay("FATAL", fatal);
  console.log(`\n${fatal}`);
} finally {
  // Whatever happened: no session left running on the phone.
  stops.cleanUp();
  stop = duo("session", "stop");
}

save();
console.log("\nSUMMARY");
for (const e of experiments) console.log(`  ${e.id.padEnd(3)} ${e.result.padEnd(12)} ${e.title}`);
if (runDir) console.log(`\nEvidence: ${runDir}/experiments.md`);
if (fatal) {
  // Stopped part way: what ran stands; the whole is inconclusive (a signal) or failed (an error).
  relay("RESULT", "hardware-check", /^stopped by SIG/.test(fatal) ? "inconclusive" : "failed", fatal);
}
if (stop && (stop.result === "passed" || stop.result === "not-run")) {
  console.log("The phone is free to use again.");
} else {
  console.log(`The session is still held (${relayLines.scrub(String(stop?.summary ?? "not stopped"))}): DuoBridge's runner may still be running on the phone, and the device stays leased. Free it with: duobridge session stop${device ? ` -d ${device}` : ""}`);
}
process.exit(fatal ? 1 : 0);
