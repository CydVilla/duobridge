#!/usr/bin/env node
// The second session on a physical iPhone Duo: what the joined build changed and only hardware can
// show. Everything that builds runs first, hands-free; then the person's steps, few and one
// physical action each: folded, Control Center, unfolded; then the UI-test run that asks the
// person through the XCTest helper. A request not done in time is asked once more at the end.
//
//   S7  (hands-free, first) test run of the demo's UI tests without --person: it builds and
//       installs them, the folding tests are blocked at once, nothing fails
//   S1  press back on the folded cover, one level deep in the demo app: passed only when the
//       previous screen is read back; records which Back was found (in the app or beside it)
//   S2  press back with nothing to go back to (folded and unfolded): says what was searched,
//       taps nothing (the screen's generation, read before and after, doesn't change)
//   S5  a screenshot of the panel the app isn't on is refused, saying only that panel is captured
//   S4  a tap blocked while Control Center is over the app (the person pulls it down once; the
//       runner brings the app back), then accepted. Never Notification Center: it shows other
//       apps' notifications. Control Center is noticed by its container's identifier only
//   S3  press home: no effect on the Duo, the app still in front; background: the app leaves
//       the front (read back), then comes back
//   S8  DuoBridge's own runner banner must be noticed by a banner's markers (not by its text) and
//       kept out of a screenshot; no other app's notification is read
//   S9  (hands-free) the reminder: a notice saying no action is needed, posted, seen by a banner's
//       markers, posted again 30 s later as await-human does, seen again, cleared and gone
//   S6t the turns alone first (testTurnsByAPerson): upright, then back, each asked and confirmed by
//       the app's window and the demo's own size label while the Duo stays flat; and the
//       measurement: every reading side by side at each step (the device orientation, the window
//       XCTest reports, the demo's label, the hinge, devicectl's active panel and hold). They need
//       Portrait Orientation Lock off (said before the first request; never read or changed). A
//       turn the phone made while the app didn't follow ends early, blocked, saying so.
//   S6  test run of the demo's UI tests with --person (built already in S7): each helper request
//       relayed and confirmed by the hinge; the notification permission as its own request,
//       confirmed by the permission (asked in whichever run comes first); the first request's
//       reminder after 30 s, seen on screen by the helper. Its two turns are asked only if S6t
//       passed (otherwise S6r says not-run, and why). Nothing here passes on a person's word.
//
// S6 and S7 install one more DuoBridge app on the phone (dev.duobridge.demo.uitests.xctrunner) and
// need the demo's project in testProjects; they run only with --allow-install-uitests. The demo's
// sign-in form (which raises "Save Password?") is in simulator builds only, so nothing here can
// reach it.
//
// Usage: node scripts/hardware-session2.mjs [-d DEVICE] [--relay FILE] [--only S1,S2,…] [--allow-install-uitests] [--slice] [--plan]
// --slice runs the hands-free vertical slice on the demo app (status, launch, screenshot, snapshot,
// tap, verify, navigate, logs, report) right after the session starts, before the first request.
// --plan prints the plan (how many requests, minutes hands-on, when the phone can be put down) and exits.
// DEVICE defaults to defaultDevice in the config; the phone must be listed there. Nothing here
// contacts any device before it is run.
import { spawnSync } from "node:child_process";
import { Interrupted, interruptions } from "./lib/interruption.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as relayLines from "../dist/device/relay.js";
import { cacheDir } from "../dist/device/config.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const device = opt("-d");
const only = opt("--only")?.split(",").map((s) => s.trim().toUpperCase());
const allowUiTests = argv.includes("--allow-install-uitests");
const DEMO = "dev.duobridge.demo";
const PROJECT = join(root, "runner", "DuoBridgeRunner.xcodeproj");
const PERSON_TEST = "DuoBridgeDemoUITests/DuoHelperUITests/testAPersonAnswers";
// The turns first and alone (the steps least proven on a phone), then the whole person test.
const TURNS_TEST = "DuoBridgeDemoUITests/DuoHelperUITests/testTurnsByAPerson";
const HUMAN_TIMEOUT = "240";
// Every request of S6t (its open-flat too, not only its turns) waits 90 s: a turn the app doesn't
// follow (Portrait Orientation Lock, say) costs at most that, with every reading logged.
const TURN_TIMEOUT = "90";
const wants = (id) => !only || only.includes(id);
const uiTests = (wants("S6") || wants("S7")) && allowUiTests;
const withSlice = argv.includes("--slice");

// The plan, as the person needs it: one physical action per request.
const requests = [
  ...(wants("S1") || wants("S2") || wants("S5") ? ["fold the Duo"] : []),
  ...(wants("S4") ? ["pull down Control Center"] : []),
  ...(wants("S2") || wants("S5") || wants("S3") || wants("S8") ? ["open the Duo flat"] : []),
];
// Everything that can be asked, so the plan says "up to": the notification permission (only if it
// hasn't been answered before), S6t's open-flat first (when the Duo isn't already flat) and its 2
// turns, then testAPersonAnswers' 9 (fold, open, 5°, 175°, 100°, open, upright, back, fold; its
// 2 turns only when S6t passed).
const testRequests = uiTests && wants("S6") ? 1 + 3 + 9 : 0;
// An unlock, if the phone is locked when the session starts.
const unlockRequest = ["S1", "S2", "S3", "S4", "S5", "S8", "S9"].some(wants) ? 1 : 0;
const minutes = Math.round(requests.length * 1.5 + testRequests * 0.9 + (testRequests ? 0.6 : 0));
const sessionWanted = ["S1", "S2", "S3", "S4", "S5", "S8", "S9"].some(wants);
const handsFree = (uiTests ? 8 : 0) + (sessionWanted ? 2 : 0) + (sessionWanted && withSlice ? 3 : 0) + (wants("S9") ? 1 : 0);
const total = unlockRequest + requests.length + testRequests;
const builds = [uiTests ? "the UI tests are built and run once" : null, sessionWanted ? "the session starts" : null,
  sessionWanted && withSlice ? "a hands-free run through the demo app" : null, wants("S9") ? "the reminder check (two banners saying no action is needed)" : null]
  .filter(Boolean).join(", then ");
const lines = ["DuoBridge, session 2 on the phone."];
if (handsFree === 0 && total === 0) lines.push("  Nothing to run with these options.");
if (handsFree) lines.push(`  First about ${handsFree} minutes hands-free (${builds}): keep the phone unlocked, no need to hold it.`);
if (total) {
  const parts = [unlockRequest ? "an unlock if the phone is locked" : null, requests.length ? `${requests.length} for the session` : null,
    testRequests ? `up to ${testRequests} during the UI tests (the notification permission only if it hasn't been answered before, an open-flat only if the Duo isn't flat)` : null]
    .filter(Boolean).join(", then ");
  lines.push(`  Then up to ${total} request${total === 1 ? "" : "s"}: ${parts}; about ${minutes} minutes hands-on${requests.length ? ", plus one more try of any of the session's requests not done in time" : ""}.`);
  if (testRequests) lines.push(`  The UI tests start with a turns-only run, where every request waits up to ${TURN_TIMEOUT} s; after it, each request waits up to ${HUMAN_TIMEOUT} s.`);
  lines.push("  Each request shows here, on the Mac and on the phone, one action at a time. Keep the phone unlocked throughout.");
  const last = testRequests ? "the UI tests' last request (\"fold\")" : `the last request ("${requests[requests.length - 1]}")`;
  lines.push(`  After ${last} you can put the phone down, unlocked, in the posture it then has; the rest runs on its own.`);
} else if (handsFree) {
  lines.push("  No requests: nothing needs your hands.");
}
if (!uiTests && (wants("S6") || wants("S7"))) lines.push("  S6 and S7 are skipped: they need --allow-install-uitests (one more DuoBridge test app on the phone).");
// 2a: said before anything is asked, on every channel (here, the relay, the Mac, and the phone when a session is up).
const LOCK_NOTE = "If Portrait Orientation Lock is on, turn it off in Control Center now. DuoBridge can't check it";
// A Focus keeps the requests' banners off the phone's screen (Sleep Focus, 2026-11-18): said
// before the first request, here, and not again by the session's test runs.
const FOCUS_NOTE = "If a Focus is on (Sleep, Work or another), allow DuoBridge's test apps in it or turn it off now. It hides these requests on the phone";
process.env.DUOBRIDGE_FOCUS_NOTE_SAID = "1";
if (total) lines.push(`  ${FOCUS_NOTE}.`);
if (testRequests) lines.push(`  ${LOCK_NOTE}.`);
console.log(lines.join("\n") + "\n");

// --plan: the plan above and nothing else (no device is contacted).
if (argv.includes("--plan")) process.exit(0);

// One relay file for this script and every CLI command it runs, so requests are numbered 1, 2, 3
// across all of them (without a file, each command would start again at 1).
const relayPath = opt("--relay") ?? join(cacheDir(), "relay", `session2-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
mkdirSync(dirname(relayPath), { recursive: true, mode: 0o700 });
relayLines.setRelayFile(relayPath);
process.env.DUOBRIDGE_RELAY = relayPath;

const results = [];
let runDir = null;
// Ctrl-C or SIGTERM: noticed even while a command runs (scripts/lib/interruption.mjs).
const stops = interruptions();
const stopIfInterrupted = () => stops.check();
let inCleanup = false;
const cleaningUp = () => inCleanup;

/** A runner that stalled: the run ends with its cleanup rather than keep a person waiting on it. */
class Stalled extends Error {}
/** The phone stayed locked: the run ends, blocked (a person's step not done), never failed. */
class PhoneLocked extends Error {}
// Builds, test runs and waits for a person may take minutes. Any other command has stalled when it
// runs past its own limit, the one the host itself gives that runner call (docs/devices.md, "When
// the runner stops answering": 300 s for app and scroll, a wait's timeout plus 60 s, 120 s for the
// rest), with 15 s for the CLI itself; or when it needed the runner restarted. A slow call inside
// its own limit (a scroll --until, an app activate on a phone) is not a stall.
const LONG_VERBS = new Set(["session", "test", "await-human"]);
// launch waits up to 60 s for the app's process on a phone (devicectl) and can take minutes on a
// loaded Mac: 300 s. logs reads the console launch already saved in the run folder, on this Mac,
// with no device call: 30 s.
const OWN_LIMIT_S = { app: 300, scroll: 300, launch: 300, logs: 30 };
function limitFor(cmd) {
  const verb = cmd[0];
  if (LONG_VERBS.has(verb)) return Infinity;
  const timeout = cmd.includes("--timeout") ? Number(cmd[cmd.indexOf("--timeout") + 1]) : NaN;
  const own = verb === "wait" ? (Number.isFinite(timeout) ? timeout : 5) + 60 : OWN_LIMIT_S[verb] ?? 120;
  return (own + 15) * 1000;
}
let beforeRequests = true;

/** One CLI command, its JSON answer. A command ended by a signal (or exiting 130) is an interruption. */
async function duo(...cmd) {
  return duoWith({}, ...cmd);
}

/** The same, with extra environment for the command (TEST_RUNNER_… for a test run). */
async function duoWith(env, ...cmd) {
  const started = Date.now();
  const end = await stops.run("node", [cli, ...cmd, ...(device ? ["-d", device] : [])], { env: { ...process.env, ...env } });
  let json;
  try {
    json = JSON.parse(end.stdout);
  } catch {
    json = { result: "failed", summary: `no JSON from: duobridge ${cmd.join(" ")}${end.signal ? ` (ended by ${end.signal})` : ""}`, data: {} };
  }
  const ms = Date.now() - started;
  console.log(`    ${String(json.result).padEnd(12)} ${cmd.join(" ")}: ${relayLines.scrub(String(json.summary)).slice(0, 160)} (${Math.round(ms / 1000)} s)`);
  stopIfInterrupted();
  const limit = limitFor(cmd);
  const restarted = typeof json.data?.recovered === "string";
  if (!cleaningUp() && (ms > limit || restarted || /session not answering|Runner not answering/.test(String(json.summary ?? "")))) {
    throw new Stalled(`the runner stalled: "${cmd.join(" ")}" ${ms > limit ? `took ${Math.round(ms / 1000)} s` : restarted ? "needed the runner restarted" : "found it not answering"}`);
  }
  return { ...json, ms };
}

/** What is in front of the app, as the CLI reports it (names and yes/no only). */
const inFront = async () => (await duo("status")).data?.session?.inFront ?? null;

const sleep = (ms) => stops.sleep(ms);

/** Information for the person, not a request: printed, an INFO relay line, the Mac, and the phone when a session is up. */
async function inform(words) {
  console.log(`\n--- ${words}.\n`);
  relayLines.info(words);
  spawnSync("osascript", ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "DuoBridge"', "-e", "end run", `${words}.`]);
  if (sessionUp) {
    await duo("phone-notify", "post", `${words}.`);
    await sleep(10_000);
    await duo("phone-notify", "clear");
  }
}

/** A physical step DuoBridge's await-human verbs don't cover: asked on every channel, confirmed by `seen`. */
async function ask(words, seen, timeoutS = 240) {
  const n = relayLines.ask(words);
  console.log(`\n>>> Request ${n}: ${words}.\n`);
  spawnSync("osascript", ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "DuoBridge needs a hand" sound name "Glass"', "-e", "end run", `${words}.`]);
  await duo("phone-notify", "post", `${words}.`);
  const started = Date.now();
  let reading = null;
  try {
    while (Date.now() - started < timeoutS * 1000 && !reading) {
      reading = await seen();
      if (!reading) await sleep(1000);
      stopIfInterrupted();
    }
  } finally {
    await duo("phone-notify", "clear");
  }
  const s = Math.round((Date.now() - started) / 1000);
  if (reading) relayLines.done(n, `${reading}, seen after ${s} s`);
  else relayLines.blocked(n, `not seen within ${timeoutS} s`);
  return Boolean(reading);
}

function record(id, result, summary, evidence = {}) {
  results.push({ id, result, summary: relayLines.redact(String(summary)), evidence });
  relayLines.result(id, result, String(summary).slice(0, 300));
  console.log(`== ${id}: ${result} — ${relayLines.scrub(String(summary))}`);
  save();
}

function save() {
  if (!runDir) return;
  const at = new Date().toISOString();
  writeFileSync(join(runDir, "session2.json"), relayLines.redact(JSON.stringify({ at, device: "the phone", results }, null, 2)), { mode: 0o600 });
  const md = ["# Hardware session 2", "", "| Check | Result | Summary |", "|---|---|---|", ...results.map((r) => `| ${r.id} | **${r.result}** | ${String(r.summary).replace(/\|/g, "/")} |`), ""];
  writeFileSync(join(runDir, "session2.md"), relayLines.redact(md.join("\n")), { mode: 0o600 });
}

const generation = async () => (await duo("snapshot")).data?.generation;
const home = () => duo("app", "activate", DEMO);
/** Asked again at the end, once, if not done in time. */
const retries = [];
// An unfold the runner can't confirm as flat (no hinge reading) still counts as open for the checks below.
const humanStep = async (action) => {
  const r = await duo("await-human", action, "--timeout", HUMAN_TIMEOUT);
  return r.result === "passed" || (action === "unfold" && r.result === "inconclusive" && /opened/.test(r.summary ?? ""));
};

let sessionUp = false;
/** The last session stop's answer: the phone is free only when it was read back. */
let stopped = null;
async function stopSession() {
  stopped = await duo("session", "stop");
  if (stopped.result === "passed" || stopped.result === "not-run") sessionUp = false;
}

async function main() {
  // --- Hands-free first: the UI tests are built (and run once without a person) ----------------
  if ((wants("S6") || wants("S7")) && !allowUiTests) {
    for (const id of ["S6", "S7"]) if (wants(id)) record(id, "not-run", "not started: it installs the demo's UI-test runner on the phone, which needs --allow-install-uitests (the owner's yes)");
  }
  let uiBuilt = false;
  if (uiTests) {
    // The CLI decides whether the project is trusted (testProjects, ~ expanded) and builds first.
    const run = await duo("test", "run", "--project", PROJECT, "--scheme", "DuoBridgeDemo");
    // Built and installed when its tests ran at all.
    uiBuilt = (run.data?.tests ?? []).length > 0;
    if (wants("S7")) {
      const tests = run.data?.tests ?? [];
      const blockedFast = tests.filter((t) => t.result === "blocked" && (t.seconds ?? 0) < 30).length;
      const failed = tests.filter((t) => t.result === "failed").length;
      const verdict = !uiBuilt ? run.result : failed ? "failed" : tests.length && blockedFast >= 8 ? "passed" : "inconclusive";
      record("S7", verdict, `${run.summary}; ${blockedFast} blocked within 30 s each, ${failed} failed`, { run: run.run });
    }
    if (!uiBuilt && wants("S6")) record("S6", run.result === "blocked" ? "blocked" : "not-run", `not started: the UI tests weren't built or aren't allowed (${run.summary})`);
  }

  // --- A session ------------------------------------------------------------------------------
  if (!sessionWanted) return uiS6(uiBuilt);
  const start = await duo("session", "start", "--allow", DEMO);
  runDir = start.data?.runDir ?? null;
  if (start.result !== "passed") {
    relayLines.fatal(`the session didn't start: ${start.summary}`);
    record("S0", start.result, `session start: ${start.summary}`);
    return;
  }
  sessionUp = true;

  const coming = requests.length + (uiTests && uiBuilt && wants("S6") ? testRequests : 0);
  const locked = Boolean((await duo("status", "--no-runner")).data?.lock?.locked);
  // A Focus hides the requests' banners: said before the first request, the unlock included, so a
  // hidden unlock banner is explained before it is asked.
  if (locked || coming) await inform(FOCUS_NOTE);
  // A locked phone is the person's: one request, confirmed by the reading. Not done: nothing more
  // is asked (every step would be blocked).
  if (locked) {
    const unlocked = await humanStep("unlock");
    record("S0", unlocked ? "passed" : "blocked", unlocked ? "the phone was unlocked on request (read back)" : `the phone stayed locked: the unlock request wasn't done within ${HUMAN_TIMEOUT} s`);
    if (!unlocked) throw new PhoneLocked("the phone stayed locked, so nothing more is asked");
  }
  if (withSlice) await slice();
  if (wants("S9")) await reminderCheck();
  // Before the first request: what is coming, for whoever relays it to the person.
  beforeRequests = false;
  relayLines.info(`ready: ${coming ? `up to ${coming} request(s), about ${Math.round(requests.length * 1.5 + (uiTests && uiBuilt && wants("S6") ? testRequests * 0.9 + 0.6 : 0))} minutes hands-on; the first comes now` : "no requests"}`);
  if (uiTests && uiBuilt && wants("S6")) await inform(LOCK_NOTE);

  const folded = async () => {
    const ok = await humanStep("fold");
    if (!ok) retries.push("fold");
    return ok;
  };
  const opened = async () => {
    const ok = await humanStep("unfold");
    if (!ok) retries.push("unfold");
    return ok;
  };

  const foldedChecks = async () => {
    if (wants("S1")) {
      await home();
      const into = await duo("tap", "#listLink", "--expect", "#row-1 exists");
      const back = await duo("press", "back", "--expect", "#countLabel exists");
      const how = `${back.data?.action?.via ?? "?"}: ${back.data?.action?.target ?? "?"}`;
      record("S1", into.result !== "passed" ? "inconclusive" : back.result, `back on the folded cover via ${how}; ${back.summary}`, { via: back.data?.action?.via, target: back.data?.action?.target });
    }
    if (wants("S2")) await noBack("S2a", "folded");
    if (wants("S5")) await shotRefused("S5a", "inner", "folded, the inner panel");
  };
  const noBack = async (id, where) => {
    await home();
    const g1 = await generation();
    const none = await duo("press", "back");
    const g2 = await generation();
    const read = Number.isInteger(g1) && Number.isInteger(g2);
    const ok = none.result === "failed" && /^no back control found \(searched/.test(none.summary ?? "") && read && g1 === g2;
    record(id, !read ? "inconclusive" : ok ? "passed" : "failed", `${where}, nothing to go back to: ${none.summary} (screen ${read ? `s${g1} → s${g2}` : "not read before and after"})`);
  };
  const shotRefused = async (id, display, what) => {
    const shot = await duo("screenshot", "--source", "host", "--display", display);
    const ok = shot.result === "blocked" && !shot.data?.path && /only that panel is captured/.test(shot.summary ?? "");
    record(id, ok ? "passed" : "failed", `${what} refused: ${shot.result}: ${shot.summary}`);
  };

  if (wants("S1") || wants("S2") || wants("S5")) {
    if (await folded()) await foldedChecks();
    else for (const id of ["S1", "S2a", "S5a"]) if (wants(id.slice(0, 2))) record(id, "blocked", "the Duo wasn't folded (asked again at the end)");
  }

  // --- Control Center over the app -----------------------------------------------------------
  const controlCenter = async () => {
    await home();
    // What stays true is said only from the posture read now; nothing unread is stated.
    const posture = (await duo("status", "--no-runner")).data?.posture?.posture;
    const keep = posture === "folded" ? "Please keep the Duo folded. " : posture === "unfolded" ? "Please keep the Duo open. " : "";
    const shown = await ask(`${keep}${keep ? "Pull" : "Please pull"} down Control Center from the top right corner and leave it open`,
      async () => ((await inFront())?.overlay === "Control Center" ? "Control Center over the app" : null));
    if (!shown) {
      retries.push("control");
      return record("S4", "blocked", "Control Center wasn't seen over the app in time (asked again at the end)");
    }
    const refused = await duo("tap", "#addButton");
    const accepted = await duo("tap", "#addButton");
    const ok = refused.result === "blocked" && /Control Center/.test(refused.summary ?? "") && accepted.result === "passed";
    record("S4", ok ? "passed" : "failed", `blocked while Control Center showed (${refused.summary}); then ${accepted.result}`);
  };
  if (wants("S4")) await controlCenter();

  // --- Unfolded --------------------------------------------------------------------------------
  const openChecks = async () => {
    if (wants("S2")) await noBack("S2b", "unfolded");
    if (wants("S5")) await shotRefused("S5b", "outer", "unfolded, the cover");
    if (wants("S8")) await bannerCheck();
    if (wants("S3")) {
      await home();
      const homePress = await duo("press", "home");
      const still = await duo("app", "state", DEMO);
      const bg = await duo("background");
      const back = await duo("app", "activate", DEMO);
      const ok = homePress.result === "failed" && /home had no effect/.test(homePress.summary ?? "") && /foreground/.test(still.summary ?? "") &&
        bg.result === "passed" && back.result === "passed";
      record("S3", ok ? "passed" : "failed", `home: ${homePress.summary}; then ${still.summary}; background: ${bg.summary}; back: ${back.result}`);
    }
  };
  const bannerCheck = async () => {
    const auth = (await duo("phone-notify", "status")).data?.authorization;
    if (auth !== "authorized" && auth !== "provisional") {
      // No banner can be posted: said as what it is, never as a banner not seen.
      return record("S8", auth === "unknown" || auth === undefined ? "inconclusive" : "blocked", auth === "unknown" || auth === undefined
        ? "the runner's notification permission couldn't be read (the system didn't answer), so no banner was posted"
        : `no permission to post a banner (the runner's notifications are ${auth})`);
    }
    await home();
    const post = await duo("phone-notify", "post", "DuoBridge banner check: no action needed");
    let seen = false;
    for (let i = 0; i < 6 && !seen; i++) seen = (await inFront())?.bannerByMarkers === true;
    // A post the system didn't answer (inconclusive) or refused isn't a banner that wasn't seen.
    if (!seen && post.result !== "passed") {
      await duo("phone-notify", "clear");
      return record("S8", post.result, `the post came back ${post.result} (${post.summary}) and no banner was noticed, so whether one went up can't be told`);
    }
    const shot = await duo("screenshot", "--source", "runner");
    await duo("phone-notify", "clear");
    const kept = (shot.result === "passed" && shot.data?.bannerWaitMs > 0) || /a notification is on screen/.test(shot.summary ?? "");
    record("S8", seen && kept ? "passed" : "failed",
      `${seen ? "the banner was noticed by its markers" : "the banner was NOT noticed by its markers (only our own text would find it)"}; screenshot ${shot.result} after waiting ${shot.data?.bannerWaitMs ?? "?"} ms. Other apps' banners: not checked on hardware (it would mean reading someone's notification).`);
  };
  if (wants("S2") || wants("S5") || wants("S3") || wants("S8")) {
    if (await opened()) await openChecks();
    else for (const id of ["S2b", "S5b", "S8", "S3"]) if (wants(id.slice(0, 2))) record(id, "blocked", "the Duo wasn't opened flat (asked again at the end)");
  }

  // --- Requests not done in time, once more ----------------------------------------------------
  for (const what of [...new Set(retries)]) {
    console.log(`\nOnce more: a request that wasn't done in time.`);
    if (what === "fold" && (await folded())) await foldedChecks();
    if (what === "control") await controlCenter();
    if (what === "unfold" && (await opened())) await openChecks();
  }
  await stopSession();
  await uiS6(uiBuilt);
}

// --- S9: the reminder, hands-free -----------------------------------------------------------------
// What await-human does while a request waits, with nobody asked anything: the request's notice
// posted, seen by a banner's markers, posted again 30 s later (the reminder), seen again, cleared
// and gone. The notice says no action is needed.
async function reminderCheck() {
  const auth = (await duo("phone-notify", "status")).data?.authorization;
  if (auth !== "authorized" && auth !== "provisional") {
    return record("S9", auth === "unknown" || auth === undefined ? "inconclusive" : "blocked", auth === "unknown" || auth === undefined
      ? "the runner's notification permission couldn't be read, so no notice was posted"
      : `no permission to post a banner (the runner's notifications are ${auth})`);
  }
  await home();
  const seenNow = async () => {
    for (let i = 0; i < 4; i++) if ((await inFront())?.bannerByMarkers === true) return true;
    return false;
  };
  const text = "DuoBridge reminder check: no action needed";
  const t0 = Date.now();
  const posts = [await duo("phone-notify", "post", text)];
  const first = await seenNow();
  await sleep(Math.max(0, 30_000 - (Date.now() - t0)));
  posts.push(await duo("phone-notify", "post", text));
  const second = await seenNow();
  await duo("phone-notify", "clear");
  const after = await inFront();
  const gone = after?.banner === false && after?.bannerByMarkers === false;
  // A post the system didn't answer isn't a banner that wasn't seen: that sighting can't be decided.
  const unanswered = posts.map((p, i) => (p.result === "passed" || [first, second][i] ? null : `post ${i + 1} came back ${p.result} (${p.summary})`)).filter(Boolean);
  if (unanswered.length && gone) return record("S9", unanswered.some((u) => /came back failed/.test(u)) ? "failed" : "inconclusive", `${unanswered.join("; ")}, and its banner wasn't noticed, so whether it went up can't be told`);
  record("S9", first && second && gone ? "passed" : "failed",
    `the notice ${first ? "was seen" : "was NOT seen"} by a banner's markers, posted again after 30 s and ${second ? "seen again" : "NOT seen again"}; after clearing, ${gone ? "no banner is left" : "a banner is still reported"}`);
}

// --- The hands-free vertical slice on the demo app ------------------------------------------------
async function slice() {
  console.log("\n== SLICE: the demo app end to end, hands-free");
  const steps = [];
  const step = async (name, ...cmd) => {
    const r = await duo(...cmd);
    steps.push(r.result);
    relayLines.result(`slice ${name}`, r.result, String(r.summary ?? "").slice(0, 200));
    return r;
  };
  await step("status", "status");
  await step("launch", "launch", DEMO);
  await step("runner screenshot", "screenshot", "--source", "runner");
  const snap = await step("snapshot", "snapshot");
  const ref = snap.data?.snapshot?.match(/(@e\d+) \[button\] "Add one" #addButton/)?.[1];
  const n = Number(/"Count: (\d+)" #countLabel/.exec(snap.data?.snapshot ?? "")?.[1]);
  await step("tap and verify", "tap", ref ?? "#addButton", "--expect", `#countLabel label~Count: ${Number.isFinite(n) ? n + 1 : "\\d+"}`);
  await step("navigate", "tap", "#listLink", "--expect", "#row-1 exists");
  await step("scroll", "scroll", "down", "--until", "#row-30");
  await step("tap a row", "tap", "#row-30", "--expect", "#selectedRow label~Row 30");
  await step("back", "press", "back", "--expect", "#countLabel exists");
  await step("host screenshot", "screenshot", "--source", "host", "--display", "active");
  await step("logs", "logs", "--app", DEMO, "--lines", "30");
  const word = steps.includes("failed") ? "failed" : steps.includes("blocked") ? "blocked" : steps.includes("inconclusive") ? "inconclusive" : "passed";
  record("SLICE", word, `hands-free on the demo app: ${steps.filter((r) => r === "passed").length} of ${steps.length} steps passed (${steps.join(", ")})`);
  // A slice that failed means the runner on this phone isn't sound: nobody is asked for anything.
  if (word === "failed") throw new Stalled("the hands-free run through the demo app failed; not asking the person for anything");
}

// --- The demo's UI tests with a person ---------------------------------------------------------
async function uiS6(uiBuilt) {
  if (uiTests && uiBuilt && wants("S6")) {
    // With no session part (--only S6), the ready line comes here, before the UI tests' first request.
    if (beforeRequests) {
      beforeRequests = false;
      relayLines.info(`ready: up to ${testRequests} request(s), about ${Math.round(testRequests * 0.9 + 0.6)} minutes hands-on; the first comes in about 15 s`);
      await inform(FOCUS_NOTE);
      await inform(LOCK_NOTE);
    }
    // The turns first and alone: upright, then back (the person starts with the Duo open flat).
    const turns = await duo("test", "run", "--project", PROJECT, "--scheme", "DuoBridgeDemo", "--without-building", "--person", "--person-timeout", TURN_TIMEOUT, "--only-testing", TURNS_TEST);
    const turnAll = turns.data?.requests ?? [];
    const turnReqs = turnAll.filter((r) => r.action !== "allow-notifications");
    record("S6t", turns.result, `${turns.summary}; ${turnReqs.map((r) => `${r.words.replace(/^Please /, "")} → ${r.reading} (${r.seconds} s)${r.mismatches?.length ? `; told: ${r.mismatches.join(" / ")}` : ""}`).join("; ") || "no request made"}`,
      { run: turns.run, requests: turnReqs.map((r) => `${r.n}: ${r.result} ${r.reading} (${r.seconds} s)`), readings: turnReqs.map((r) => ({ n: r.n, action: r.action, readings: r.readings ?? [] })) });
    // The measurement, whatever the outcome: every reading side by side, step by step.
    for (const r of turnReqs) {
      console.log(`    S6t request ${r.n} (${r.action}): ${r.result}, ${r.reading}`);
      for (const x of r.readings ?? []) {
        console.log(`      ${x.at.slice(11, 19)} ${x.source === "devicectl" ? `devicectl: panel ${x.activePanel}, held ${x.held}, inner ${x.innerRotation}`
          : `helper: device ${x.deviceOrientation}, window ${x.window} (${x.panel}), app says ${x.appSize}, hinge ${x.angle}°`}`);
      }
    }
    // The turns are asked again in the whole person test only if they passed on their own.
    const skipTurns = turns.result === "passed" ? "" : `testTurnsByAPerson was ${turns.result}`;
    // The requests' words stay plain; the reminder is checked hands-free in S9, and seen here only
    // if the person happens to take longer than 30 s.
    const run = await duoWith(skipTurns ? { TEST_RUNNER_DUOBRIDGE_SKIP_TURNS: skipTurns } : {},
      "test", "run", "--project", PROJECT, "--scheme", "DuoBridgeDemo", "--without-building", "--person", "--person-timeout", HUMAN_TIMEOUT, "--only-testing", PERSON_TEST);
    if (skipTurns) record("S6r", "not-run", `the two turns weren't asked again in testAPersonAnswers: ${skipTurns} (see S6t)`);
    const reqs = run.data?.requests ?? [];
    // The permission is asked in whichever person run comes first (now S6t's): looked for in both.
    const allow = [...turnAll, ...reqs].find((r) => r.action === "allow-notifications");
    const postures = reqs.filter((r) => r.action !== "allow-notifications");
    const byHinge = postures.filter((r) => /°/.test(r.reading)).length;
    record("S6a", run.result === "passed" && postures.length > 0 && byHinge === postures.length ? "passed" : run.result === "passed" ? "inconclusive" : run.result,
      `${run.summary}; ${byHinge} of ${postures.length} posture requests confirmed by the hinge angle`,
      { run: run.run, requests: postures.map((r) => `${r.n}: ${r.result} ${r.reading} (${r.seconds} s)`) });
    const permission = turns.data?.permission ?? run.data?.permission ?? null;
    const canPost = permission === "authorized" || permission === "provisional";
    record("S6b", allow ? allow.result : permission === "unknown" ? "inconclusive" : permission === "denied" ? "blocked" : "not-run",
      allow ? `the notification permission: ${allow.reading}`
        : permission === "unknown" ? "the UI test runner's notification permission couldn't be read on the phone (the system didn't answer)"
        : permission === "denied" ? "no permission to post a banner: notifications for the UI test runner were turned off before this run"
        : `the permission was settled before this run (${permission ?? "not reported"}), so it wasn't asked (nothing to confirm)`);
    // The first posture request's reminder, as it happened (S6t's first, now): never blamed on the person.
    const first = [...turnReqs, ...postures][0];
    let reminder;
    let why;
    if (!first) [reminder, why] = ["not-run", "no posture request was made"];
    else if (!canPost) [reminder, why] = [permission === "denied" ? "blocked" : "inconclusive", `no permission to post a banner (${permission ?? "not reported"}), so the reminder couldn't be shown`];
    else if (first.shown >= 2 && first.seen >= 2) [reminder, why] = ["passed", `the first request was posted ${first.shown} times and seen on screen ${first.seen} times by the helper: shown again after 30 s`];
    else if (first.shown >= 2) [reminder, why] = ["inconclusive", `the first request was posted ${first.shown} times, but the helper saw it on screen only ${first.seen} time(s)${first.seen === 0 ? "; a Focus may have hidden it" : ""}`];
    else if (first.result === "blocked") [reminder, why] = ["not-run", `the first request ended after ${first.seconds} s without being done (${first.reading}), before the reminder was due`];
    else [reminder, why] = ["not-run", `the person acted before the reminder was due (done after ${first.seconds} s); the reminder is checked hands-free in S9`];
    record("S6c", reminder, why);
  }
}

let fatal = null;
let fatalWord = "failed";
try {
  await main();
} catch (err) {
  if (err instanceof PhoneLocked) fatalWord = "blocked";
  fatal = err instanceof Interrupted ? err.message : err instanceof Stalled ? `stopped: ${err.message}; the session is being stopped` : `stopped: ${err instanceof Error ? err.message : String(err)}`;
  relayLines.fatal(fatal);
  console.log(`\n${fatal}`);
} finally {
  // Whatever happened: nothing left on the phone, no session running. A test run stops on the same
  // signal by itself (it is in this process group) and frees the device.
  stops.cleanUp();
  inCleanup = true;
  if (sessionUp) {
    await duo("phone-notify", "clear");
    await stopSession();
  }
}

const counts = Object.fromEntries(["passed", "failed", "blocked", "inconclusive", "not-run"].map((r) => [r, results.filter((x) => x.result === r).length]));
const ran = results.length - counts["not-run"];
// A failed check is never hidden by how the run ended: failed first, then the stop's own word.
const overall = counts.failed ? "failed" : fatal ? (/^stopped by SIG/.test(fatal) ? "inconclusive" : fatalWord) : counts.blocked ? "blocked" : counts.inconclusive ? "inconclusive" : ran ? "passed" : "not-run";
console.log(`\nSession 2: ${overall}: ${Object.entries(counts).filter(([, n]) => n).map(([r, n]) => `${n} ${r}`).join(", ") || "nothing run"}${runDir ? `; evidence in ${relayLines.redact(runDir)}` : ""}`);
if (sessionUp) {
  console.log(`The session is still held (${relayLines.scrub(String(stopped?.summary ?? "not stopped"))}): DuoBridge's runner may still be running on the phone, and the device stays leased. Free it with: duobridge session stop${device ? ` -d ${device}` : ""}`);
} else {
  console.log("The phone is free to use again.");
}
relayLines.result("session-2", overall, Object.entries(counts).map(([r, n]) => `${n} ${r}`).join(", "));
save();
process.exit(overall === "passed" ? 0 : 1);
