#!/usr/bin/env node
// The share sheet read through its own process (route 1; docs/research.md, 2026-11-28 and 29) on
// one simulator of yours. The demo's "Share a link" opens the system's share sheet, then, with the
// config's readThrough on:
//   elements: as a simulator shows it (its elements in the app's tree): a tap by label on More;
//   process:  the app's tree emptied of the sheet, as on the physical Duo, so the sheet is read
//             through com.apple.SharingUIService: the header says so, the process's windows are
//             listed by frame (only windows on the sheet are used), a tap on More lands there;
//   refusals: the sheet's container itself, and an app element behind the sheet, aren't touched;
//   a session can't be reused once the config's readThrough changed; session stop deletes the
//   run folder.
// Then with readThrough off: the sheet is unread and its header says why, a tap by label in it is
// not-found and nothing is touched (the sheet stays as it was), the run folder is kept.
// Only More and the demo's own elements are tapped; a simulator has no people in its sheet.
//
// Usage: DUOBRIDGE_HOME=<a folder of yours> node scripts/e2e-share-sheet.mjs <simulator-udid>
// Simulators only: any other id is refused. DUOBRIDGE_HOME is required, so the owner's config is
// never touched: this script sets readThrough in that folder's config.json and puts it back after.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const udid = process.argv[2];
const SHARE = "com.apple.SharingUIService";
if (!udid || !process.env.DUOBRIDGE_HOME) {
  console.error("usage: DUOBRIDGE_HOME=<a folder of yours> node scripts/e2e-share-sheet.mjs <simulator-udid>");
  process.exit(2);
}
// Simulators only: the id must be one of this Mac's simulators (a phone's sheet shows its owner's contacts).
const sims = JSON.parse(spawnSync("xcrun", ["simctl", "list", "devices", "-j"], { encoding: "utf8", timeout: 60_000 }).stdout || "{}");
if (!Object.values(sims.devices ?? {}).flat().some((d) => d.udid === udid)) {
  console.error(`${udid} isn't one of this Mac's simulators; this check runs on simulators only.`);
  process.exit(2);
}
process.env.DUOBRIDGE_E2E = "1";
const home = resolve(process.env.DUOBRIDGE_HOME);
const configPath = join(home, "config.json");
const original = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
const setReadThrough = (on) => {
  const config = original ? JSON.parse(original) : {};
  if (on) config.readThrough = [SHARE];
  else delete config.readThrough;
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
};
const load = () => loadavg().map((l) => l.toFixed(0)).join(" ");

function duo(cmd, route) {
  const started = Date.now();
  const env = { ...process.env };
  if (route) env.DUOBRIDGE_E2E_SHARE_ROUTE = route;
  else delete env.DUOBRIDGE_E2E_SHARE_ROUTE;
  const r = spawnSync("node", [cli, ...cmd, "-d", udid], { encoding: "utf8", timeout: 15 * 60_000, env, maxBuffer: 64 * 1024 * 1024 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { json = null; }
  return { json, ms: Date.now() - started, stderr: r.stderr };
}

const checks = [];
const check = (name, ok, detail = "", ms = 0) => {
  checks.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 400) });
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name} (${ms} ms)${ok ? "" : `: ${detail}`}`);
  return Boolean(ok);
};
const said = (r) => `${r.json?.result}: ${r.json?.summary ?? r.stderr?.slice(-300)}`;
const text = (r) => r.json?.data?.snapshot ?? "";
const header = (r) => text(r).split("\n")[0];

/** The demo on its details screen with the share sheet open (a fresh launch each time). */
function openSheet() {
  duo(["app", "terminate", "dev.duobridge.demo"]);
  let r = duo(["app", "launch", "dev.duobridge.demo"]);
  if (r.json?.result !== "passed") return r;
  r = duo(["tap", "#detailsLink", "--expect", "#detailText exists"]);
  if (r.json?.result !== "passed") return r;
  return duo(["tap", "#shareLink", "--expect", "#ShareSheet.RemoteContainerView exists"]);
}

/** Stops with what is in front, when the sheet can't be opened (once on the unfolded Duo: a system alert). */
function requireSheet(r) {
  if (check("the share sheet opens over the demo's details screen", r.json?.result === "passed", said(r), r.ms)) return;
  const alerts = duo(["alert", "list", "--system"]).json?.data?.alerts ?? [];
  throw new Error(`stopped: ${alerts.map((a) => `${a.source} ${a.kind} "${a.title}"`).join("; ") || "nothing named in front"}`);
}

/** The container's line and the lines under it in a full snapshot (indented by depth), with frames. */
const FRAME = /^(\s*)@e(\d+) \[([^\]]+)\].*\((-?\d+),(-?\d+) (\d+)×(\d+)\)/;
function sheetParts(full) {
  const lines = full.split("\n");
  const at = lines.findIndex((l) => l.includes("#ShareSheet.RemoteContainerView"));
  if (at < 0) return null;
  const m = lines[at].match(FRAME);
  if (!m) return null;
  const depth = m[1].length;
  const frame = m.slice(4, 8).map(Number);
  const under = [];
  let i = at + 1;
  for (; i < lines.length && (lines[i].match(/^(\s*)/)[1].length > depth); i++) under.push(lines[i]);
  // Elements of the app outside the sheet's subtree.
  const app = [...lines.slice(1, at), ...lines.slice(i)].map((l) => l.match(FRAME)).filter(Boolean).map((x) => ({ ref: `@e${x[2]}`, type: x[3], frame: x.slice(4, 8).map(Number) }));
  return { ref: `@e${m[2]}`, frame, under, app };
}
const inside = ([x, y, w, h], [px, py]) => px >= x && px <= x + w && py >= y && py <= y + h;

let device = {};
let firstRun = null;
let failedHard = false;
console.log(`== share sheet, route 1, on ${udid} (load ${load()})`);
try {
  // 1. readThrough on.
  setReadThrough(true);
  let r = duo(["session", "start", "--no-activate", "--allow", "dev.duobridge.demo"]);
  if (!check("readThrough on: session start, the session says so", r.json?.result === "passed" && JSON.stringify(r.json?.data?.readThrough) === JSON.stringify([SHARE]), said(r), r.ms)) throw new Error("no session");
  firstRun = r.json?.data?.runDir ?? null;
  device = duo(["status", "--no-runner"]).json?.data ?? {};
  console.log(`   ${device.name} · iOS ${device.os} · load ${load()}`);

  // 1a. As a simulator shows it.
  requireSheet(openSheet());
  r = duo(["snapshot"]);
  // The window says the posture (466×678 folded, 951×669 unfolded on the Duo), as the app lays out.
  console.log(`   ${header(r).match(/window [^·]+· size class \S+/)?.[0] ?? header(r)}`);
  check("elements: the sheet's cells are in the app's tree", /"More"/.test(text(r)) && !/read through/.test(header(r)), header(r), r.ms);
  r = duo(["tap", "More", "--type", "cell", "--expect", "#Apps exists"]);
  check("elements: a tap by label on More opens the apps list (route elements)", r.json?.result === "passed" && r.json?.data?.action?.route === "elements", said(r), r.ms);
  // The sheet's own Close button, by ref: part of the sheet, so the rule for points inside it lets it through.
  r = duo(["tap", "Done", "--expect", "#ShareSheet.RemoteContainerView exists"]);
  const close = text(duo(["snapshot"])).match(/(@e\d+) \[button\] "Close"/)?.[1];
  if (r.json?.result === "passed" && close) {
    r = duo(["tap", close, "--expect", "#ShareSheet.RemoteContainerView gone"]);
    check("elements: the sheet's own Close button, by ref, closes it (not refused as outside the sheet)", r.json?.result === "passed", said(r), r.ms);
  } else {
    console.log(`   (the sheet's Close button not tried: ${r.json?.result === "passed" ? "none in the snapshot" : said(r)})`);
  }

  // 1b. Through the process, the app's tree emptied of the sheet.
  requireSheet(openSheet());
  r = duo(["snapshot", "--full"], "process");
  console.log(`   header: ${header(r)}`);
  const parts = sheetParts(text(r));
  // The process's windows, by frame only (what is in them isn't printed).
  const windows = (parts?.under ?? []).filter((l) => /\[window\]/.test(l)).map((l) => l.match(/\((-?\d+,-?\d+ \d+×\d+)\)/)?.[1] ?? "?");
  console.log(`   container ${parts ? `(${parts.frame[0]},${parts.frame[1]} ${parts.frame[2]}×${parts.frame[3]})` : "not found"}; process windows used: ${windows.join(", ") || "none"}`);
  const viaProcess = check("process: the snapshot says the sheet was read through com.apple.SharingUIService", /share sheet read through com\.apple\.SharingUIService/.test(header(r)), header(r), r.ms);
  if (viaProcess) {
    check("process: the sheet's More cell is read through the process", (parts?.under ?? []).some((l) => /"More"/.test(l)), "");
    r = duo(["tap", "More", "--expect", "#Apps exists"], "process");
    check("process: a tap by label on More lands (route share-sheet-process)", r.json?.result === "passed" && r.json?.data?.action?.route === "share-sheet-process" && /read through its own process/.test(r.json?.summary ?? ""), said(r), r.ms);
  }

  // 1c. Refusals: nothing is touched that isn't in the sheet, at a point inside it.
  requireSheet(openSheet());
  r = duo(["snapshot", "--full"], "process");
  const sheet = sheetParts(text(r));
  if (sheet) {
    let t = duo(["tap", sheet.ref], "process");
    // Refused by the share sheet rule, or as covered when a sheet in the tree wraps the cells only.
    check("refused: a tap on the sheet's container itself (blocked, nothing touched)", t.json?.result === "blocked" && /container itself|covered/.test(t.json?.summary ?? ""), said(t), t.ms);
    console.log(`   ${t.json?.summary}`);
    const behind = sheet.app.find((e) => ["button", "text", "link", "cell", "image"].includes(e.type) && inside(sheet.frame, [e.frame[0] + e.frame[2] / 2, e.frame[1] + e.frame[3] / 2]));
    if (behind) {
      t = duo(["tap", behind.ref], "process");
      // Refused as covered (something in the app's tree wraps the sheet) or by the share sheet rule.
      check(`refused: the demo's ${behind.type} behind the sheet, its middle inside it (blocked, nothing touched)`, t.json?.result === "blocked" && /inside the share sheet|covered|under /.test(t.json?.summary ?? ""), said(t), t.ms);
      console.log(`   ${t.json?.summary}`);
    } else {
      console.log("   (no demo element behind the sheet to try)");
    }
    const still = duo(["snapshot"], "process");
    check("refused: the sheet is still up, as it was", /read through com\.apple\.SharingUIService/.test(header(still)) && !/#Apps/.test(text(still)), header(still), still.ms);
  } else {
    check("refusals: the container was found in the full snapshot", false, header(r));
  }

  // 1d. A session can't be reused once readThrough changed in the config.
  setReadThrough(false);
  r = duo(["session", "start", "--no-activate", "--allow", "dev.duobridge.demo"]);
  check("readThrough switched off in the config: the running session isn't reused (blocked)", r.json?.result === "blocked" && /readThrough/.test(r.json?.summary ?? ""), said(r), r.ms);
  setReadThrough(true);

  duo(["app", "terminate", "dev.duobridge.demo"]);
  r = duo(["session", "stop"]);
  check("readThrough on: session stop deletes the run folder once its result is written", r.json?.result === "passed" && r.json?.data?.runDeleted === true && firstRun && !existsSync(firstRun), said(r), r.ms);

  // 2. readThrough off.
  setReadThrough(false);
  r = duo(["session", "start", "--no-activate", "--allow", "dev.duobridge.demo"]);
  if (!check("readThrough off: session start, the session says so", r.json?.result === "passed" && JSON.stringify(r.json?.data?.readThrough) === "[]", said(r), r.ms)) throw new Error("no session");
  const secondRun = r.json?.data?.runDir ?? null;
  requireSheet(openSheet());
  r = duo(["snapshot"], "process");
  check("off: the sheet is unread and the header says why", /share sheet's contents not readable here \(reading com\.apple\.SharingUIService isn't allowed \(add it to readThrough in config\.json; on a phone, also name the phone in readThroughPhones\)\)/.test(header(r)), header(r), r.ms);
  r = duo(["tap", "More"], "process");
  check("off: a tap by label in the sheet is not-found, saying the sheet wasn't read; nothing touched", r.json?.result === "failed" && /not-found/.test(r.json?.summary ?? "") && /share sheet over the app wasn't read/.test(r.json?.summary ?? ""), said(r), r.ms);
  const off = sheetParts(text(duo(["snapshot", "--full"], "process")));
  if (off) {
    const t = duo(["tap", off.ref], "process");
    check("off: a tap on the unread sheet's container is refused (blocked)", t.json?.result === "blocked" && /weren't read/.test(t.json?.summary ?? ""), said(t), t.ms);
  }
  r = duo(["snapshot"]);
  check("off: the sheet is still up, as it was (no tap was sent)", /"More"/.test(text(r)) && !/#Apps/.test(text(r)), header(r), r.ms);
  duo(["app", "terminate", "dev.duobridge.demo"]);
  r = duo(["session", "stop"]);
  check("readThrough off: session stop keeps the run folder", r.json?.result === "passed" && r.json?.data?.runDeleted === undefined && secondRun && existsSync(secondRun), said(r), r.ms);
} catch (e) {
  failedHard = true;
  check("the run went to the end", false, e.message);
} finally {
  if (failedHard) {
    duo(["app", "terminate", "dev.duobridge.demo"]);
    duo(["session", "stop"]);
  }
  if (original === null) writeFileSync(configPath, "{}\n", { mode: 0o600 });
  else writeFileSync(configPath, original, { mode: 0o600 });
}
const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length} of ${checks.length} passed on ${device.name ?? udid} (iOS ${device.os ?? "?"}), load ${load()}`);
process.exit(failed.length ? 1 : 0);
