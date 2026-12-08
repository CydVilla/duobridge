import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { cacheDir, loadConfig, neverAutomated, sessionAllowlist } from "./config.js";
import { notifyMac, requestText, signalsEndTheProcess, type HumanAction } from "./human.js";
import { acquireLease, LeaseHeldError, releaseLease, updateLease } from "./lease.js";
import type { OpResult } from "./ops.js";
import { pidAlive, proc, sleep } from "./proc.js";
import * as relay from "./relay.js";
import * as requestWindow from "./request-window.js";
import { Run, runLabel, STEP_RESULTS, type StepResult } from "./runs.js";
import { bootSimulator, foreignTestSession, readSession, transportFor } from "./session.js";
import { deviceStatus, deviceWords, resolveTarget, TargetError, type Target } from "./targets.js";
import { liveResult, LiveLog, readXcresult, type TestOutcome } from "./xcresult.js";
import { xcodeFor, xcodeAt, type XcodeInstall } from "./xcode.js";

export interface TestRunOptions {
  project?: string;
  workspace?: string;
  scheme: string;
  configuration?: string;
  testPlan?: string;
  /** -only-testing identifiers (Target/Class/test). */
  onlyTesting?: string[];
  skipTesting?: string[];
  /** test-without-building: the products from an earlier build in the same derived data. */
  withoutBuilding?: boolean;
  /** Let the XCTest helper ask a person (TEST_RUNNER_DUOBRIDGE_HUMAN=1) and relay its requests. */
  person?: boolean;
  /** Seconds the helper waits for each person step (TEST_RUNNER_DUOBRIDGE_HUMAN_TIMEOUT). */
  personTimeoutS?: number;
  /** Each test's allowance (xcodebuild's per-test timeouts). */
  testTimeoutS?: number;
  /** The whole run's limit; past it xcodebuild is stopped and the report says what ran. */
  backstopS?: number;
  derivedData?: string;
  /** Extra KEY=VALUE build settings. */
  buildSettings?: string[];
  /** No Mac notification (the printed line and the relay line still go out). */
  quiet?: boolean;
  log?: (line: string) => void;
}

/** A request the helper printed, waiting for its DONE or TIMEOUT line. */
interface Pending {
  n: number;
  words: string;
  test: string | null;
  /** When the line was read here, and when its ASK line had been written (the host's clock). */
  arrived: number;
  at: number;
  /** When the helper printed it, by its own clock (the `at` it adds); null from an older helper. */
  printed: number | null;
  /** The helper's own wait for it, in seconds. */
  wait: number;
  /** Every reading while it waited, side by side: the helper's, and on a phone devicectl's. */
  readings: Array<Record<string, string>>;
  /** What the person was told when the device read done in part and contradicted in part. */
  mismatches: string[];
}

/**
 * Said once before the first request of a `test run --person` on a phone, as an INFO line (with
 * the printed line and the Mac notification): a Focus keeps the requests' banners off the phone's
 * screen. A caller that has said it already sets DUOBRIDGE_FOCUS_NOTE_SAID=1.
 */
export const FOCUS_NOTE = "If a Focus is on (Sleep, Work or another), allow DuoBridge's test apps in it or turn it off now. It hides these requests on the phone";

/** At most this many readings are kept per request (they come only when one changes). */
const MAX_READINGS = 200;

/**
 * How long after a request's own wait (the helper's timeoutSeconds) the host closes it itself when
 * the helper has said nothing: the test stopped answering (its process hung inside a call, or ended).
 */
export const PERSON_GRACE_S = 30;

/** The helper's request (`DUOBRIDGE-HUMAN-REQUEST {json}`), in await-human's words. */
export function helperRequestWords(req: Record<string, unknown>, target: { foldable: boolean; kind: string }): string {
  // The helper's first request may ask to wait for its reminder first (DUOBRIDGE_HUMAN_FIRST_WAIT).
  const wait = typeof req.firstWait === "number" && req.firstWait > 0 ? `, but first wait until this request shows a second time (about ${req.firstWait} s)` : "";
  return baseRequestWords(req, target) + wait;
}

function baseRequestWords(req: Record<string, unknown>, target: { foldable: boolean; kind: string }): string {
  const action = String(req.action ?? "");
  const orientation = String(req.orientation ?? "");
  let human: HumanAction = "other";
  let extra: string | undefined;
  // The helper's own permission request (on a phone, once per run): the UI test runner asks, not DuoBridge's runner.
  if (action === "allow-notifications") return "Please tap Allow when the phone asks whether DuoBridge may send notifications";
  if (action === "fold") human = "fold";
  else if (action === "unfold") human = "unfold";
  else if (action === "hinge") {
    const posture = String(req.posture ?? "");
    if (posture === "folded") human = "fold";
    else if (posture === "flat") human = "unfold";
    else {
      human = "half-open";
      if (typeof req.degrees === "number") extra = `Aim for about ${Math.round(req.degrees)}°`;
    }
  } else if (action === "rotate") {
    // A phone that doesn't fold is only rotated: its own words (requestText), never "closed" or "flat".
    if (!target.foldable) return requestText(orientation === "portrait" ? "rotate-back" : "rotate-upright", target).replace(/\.$/, "");
    if (req.folded === true) {
      // Turning the closed Duo: the cover screen goes landscape or back to portrait. What stays
      // true first, then the whole phone rotated (the same words as the helper's).
      return orientation === "portrait"
        ? "Please keep the Duo closed. Rotate the whole phone a quarter turn back, from wide to tall"
        : "Please keep the Duo closed. Rotate the whole phone a quarter turn, from tall to wide";
    }
    human = orientation === "portrait" ? "rotate-back" : "rotate-upright";
  }
  if (human === "other") return `Please ${String(req.message ?? "help with the phone")}`;
  return requestText(human, target, extra).replace(/\.$/, "");
}

/**
 * The step a helper request asks for, for the request window's picture only (its words are
 * baseRequestWords'): the same reading of the helper's fields, as a machine-readable kind.
 */
export function helperRequestKind(req: Record<string, unknown>, target: { foldable: boolean }): { kind: requestWindow.StepKind; angle?: number } {
  const action = String(req.action ?? "");
  const portrait = String(req.orientation ?? "") === "portrait";
  if (action === "allow-notifications" || action === "fold" || action === "unfold") return { kind: action };
  if (action === "hinge") {
    const posture = String(req.posture ?? "");
    if (posture === "folded") return { kind: "fold" };
    if (posture === "flat") return { kind: "unfold" };
    return { kind: "half-open", ...(typeof req.degrees === "number" ? { angle: Math.round(req.degrees) } : {}) };
  }
  if (action === "rotate") {
    if (target.foldable && req.folded === true) return { kind: portrait ? "rotate-closed-tall" : "rotate-closed-wide" };
    return { kind: portrait ? "rotate-back" : "rotate-upright" };
  }
  return { kind: "other" };
}

/** The helper's DONE line, as a reading: "folded at 0°", "open flat at 180°", "turned upright". */
export function helperDoneReading(req: Record<string, unknown> | undefined, done: Record<string, unknown>): string {
  const angle = typeof done.angle === "number" ? `${done.angle}°` : null;
  const orientation = typeof done.orientation === "string" ? done.orientation : null;
  const action = String(done.action ?? req?.action ?? "");
  const posture = String(req?.posture ?? "");
  const where = (what: string) => (angle ? `${what} at ${angle}` : `${what} (the app's window on that panel; hinge not readable)`);
  if (done.confirmed === "opened") return "opened (the inner screen shows the app); whether it is flat can't be read on this OS";
  if (action === "allow-notifications") return `notifications ${String(done.authorization ?? "unknown")} (the permission, read on the phone)`;
  if (action === "fold" || (action === "hinge" && posture === "folded")) return where("folded");
  if (action === "unfold" || (action === "hinge" && posture === "flat")) return where("open flat");
  if (action === "hinge") return where("part open");
  if (action === "rotate") {
    // Said as the person did it ("turned upright, hinge 162°"): the open Duo upright or back, the
    // closed one's cover upright or sideways; the device's own orientation is in the readings.
    const asked = String(req?.orientation ?? orientation ?? "");
    const word = !asked ? "as asked (the app's window turned)"
      : req?.folded === true ? (asked === "portrait" ? "with the cover upright" : "with the cover sideways")
      : asked === "portrait" ? "back" : "upright";
    return `turned ${word}${angle ? `, hinge ${angle}` : ""}`;
  }
  return "done";
}

const seconds = (ms: number) => Math.round(ms / 1000);

/** A person request the helper made during a run, as it ended. */
export interface PersonRequest {
  n: number;
  words: string;
  result: StepResult;
  reading: string;
  seconds: number;
  test: string | null;
  /** The helper's action: fold, unfold, hinge, rotate, allow-notifications. */
  action: string;
  /**
   * How often the helper posted its banner on the phone for it (tried: the post itself gets no
   * answer), and how often it then saw it on screen; only a sighting confirms the banner.
   */
  shown: number;
  seen: number;
  /** "seen" when the banner was seen on screen at least once, "unconfirmed" when posted but never seen, "off" when not posted (a simulator). */
  phoneBanner: "off" | "seen" | "unconfirmed";
  /** When the request was relayed (its ASK line written, the Mac notified), as the host's clock read it. */
  askedAt: string;
  /** When the helper printed it, by the device's clock (the same clock as the host's on a simulator); null if it didn't say. */
  printedAt: string | null;
  /** From the helper's print to the ASK line, in ms (on a phone, across two clocks); null if the helper didn't say. */
  relayLagMs: number | null;
  /**
   * Every reading while it waited, each with the host's time: the helper's (device orientation,
   * the window XCTest reports and its panel, the hinge, the app's own size) and, on a phone,
   * devicectl's (the active panel, how it is held, the inner panel's rotation).
   */
  readings: Array<Record<string, string>>;
  /** What the person was told when a reading contradicted part of the request (turned, but not flat). */
  mismatches: string[];
}

/**
 * The XCTest helper's person protocol, from xcodebuild's output lines: `DUOBRIDGE-HUMAN-REQUEST`
 * (relayed as a request in await-human's words), `-NOTICE` (its banner on the phone posted, and
 * whether it was then seen), `-INFO` (words for the person, never a check), `-DONE` (passed, or
 * inconclusive for an unfold seen only as opened) and `-TIMEOUT` (blocked). Any other line is
 * ignored. Used by `test run --person`, and by the fixtures with a recorded output.
 */
export class PersonRequests {
  readonly requests: PersonRequest[] = [];
  /** The UI test runner's notification permission as the helper read it on the phone, if it said. */
  permission: string | null = null;
  /** Every INFO line said during the run, in order (the Focus note, the helper's own). */
  readonly infos: string[] = [];
  private readonly pending = new Map<string, Pending>();
  private readonly byId = new Map<string, Record<string, unknown>>();
  private readonly notices = new Map<string, { shown: number; seen: number }>();
  private readonly now: () => number;
  private focusNoteDue: boolean;

  constructor(
    private readonly opts: {
      target: { foldable: boolean; kind: string; label?: string };
      personTimeoutS?: number;
      quiet?: boolean;
      /** Say FOCUS_NOTE before the first request (a phone, unless the caller said it already). */
      focusNote?: boolean;
      log?: (line: string) => void;
      record?: (step: { request: string; test: string | null; result: StepResult; summary: string; ms: number }) => void;
      now?: () => number;
    },
  ) {
    this.now = opts.now ?? Date.now;
    this.focusNoteDue = opts.focusNote === true;
  }

  /** Words for the person, neither a request nor a result: the relay's INFO line, printed, and the Mac notified. */
  private info(words: string) {
    const text = words.replace(/\.$/, "");
    this.infos.push(text);
    relay.info(text);
    this.opts.log?.(`${text}.`);
    if (!this.opts.quiet) void notifyMac(`${text}.`);
  }

  line(text: string, test: string | null) {
    const marker = text.match(/DUOBRIDGE-HUMAN-(REQUEST|DONE|TIMEOUT|NOTICE|READINGS|MISMATCH|INFO) (\{.*\})\s*$/);
    if (!marker) return;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(marker[2]) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = String(body.id ?? "");
    if (typeof body.authorization === "string") this.permission = body.authorization;
    if (marker[1] === "NOTICE" && typeof body.permission === "string") {
      this.permission = body.permission;
      return;
    }
    if (marker[1] === "READINGS") {
      const p = this.pending.get(id);
      const { id: _id, at, ...fields } = body;
      if (p && p.readings.length < MAX_READINGS) {
        p.readings.push({ at: new Date(this.now()).toISOString(), source: "helper", ...(typeof at === "number" ? { printedAt: new Date(at).toISOString() } : {}),
          ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])) });
      }
      return;
    }
    if (marker[1] === "INFO") {
      // The helper's words for the person (a banner posted but never seen: a Focus may hide it).
      if (typeof body.words === "string" && body.words) this.info(body.words);
      return;
    }
    if (marker[1] === "MISMATCH") {
      // Done in part and contradicted in part: the person is told, the request stays open.
      const p = this.pending.get(id);
      const words = typeof body.words === "string" ? body.words : "";
      if (p && words) {
        p.mismatches.push(words);
        relay.reask(p.n, words);
        this.opts.log?.(`request ${p.n}: ${words}.`);
        if (!this.opts.quiet) void notifyMac(`${words}.`);
      }
      return;
    }
    if (marker[1] === "NOTICE") {
      const was = this.notices.get(id) ?? { shown: 0, seen: 0 };
      this.notices.set(id, { shown: Math.max(was.shown, Number(body.shown) || 0), seen: was.seen + (body.seen === true ? 1 : 0) });
      const p = this.pending.get(id);
      if (p) requestWindow.banner(p.n, body.seen === true ? "seen" : "posted");
    } else if (marker[1] === "REQUEST") {
      if (this.pending.has(id) || this.byId.has(id)) return;
      if (this.focusNoteDue) {
        this.focusNoteDue = false;
        this.info(FOCUS_NOTE);
      }
      const arrived = this.now();
      this.byId.set(id, body);
      const words = helperRequestWords(body, this.opts.target);
      const wait = typeof body.timeoutSeconds === "number" ? body.timeoutSeconds : this.opts.personTimeoutS ?? 180;
      const n = relay.ask(words, { ...helperRequestKind(body, this.opts.target), device: this.opts.target, timeoutS: wait, quiet: this.opts.quiet });
      const printed = typeof body.at === "number" && Number.isFinite(body.at) ? body.at : null;
      this.pending.set(id, { n, words, test, arrived, at: this.now(), printed, wait, readings: [], mismatches: [] });
      this.opts.log?.(`waiting up to ${wait} s for a person: ${words}.`);
      if (!this.opts.quiet) void notifyMac(`${words}.`);
    } else if (marker[1] === "DONE") {
      // Opened, but whether it's flat couldn't be read (no hinge reading on this OS): not passed.
      this.close(id, body.confirmed === "opened" ? "inconclusive" : "passed", helperDoneReading(this.byId.get(id), body));
    } else {
      const wait = this.byId.get(id)?.timeoutSeconds;
      this.close(id, "blocked", typeof body.authorization === "string" && body.authorization !== "not-determined"
        ? `notifications ${body.authorization} (the permission, read on the phone): not allowed`
        // The helper's own watchdog: its test stopped answering while the person was asked.
        : typeof body.reason === "string" && body.reason ? body.reason
        : `not seen within ${typeof wait === "number" ? wait : "the helper's"} s`);
    }
  }

  /**
   * Closes, as blocked, each open request that is PERSON_GRACE_S past its own wait with no word
   * from the helper (its test is hung or gone), so nobody is left waiting on it. Called every
   * second during a run.
   */
  tick() {
    const now = this.now();
    for (const [id, p] of [...this.pending]) {
      if (now - p.arrived > (p.wait + PERSON_GRACE_S) * 1000) {
        this.close(id, "blocked", `no word from the test ${PERSON_GRACE_S} s after its own ${p.wait} s wait: it stopped answering, so nothing can confirm the step`);
      }
    }
  }

  /** Whether a request is open (the host then reads the phone beside the helper). */
  get waiting(): boolean {
    return this.pending.size > 0;
  }

  /** A reading the host made (devicectl, on a phone), kept with every open request. */
  hostReading(fields: Record<string, string>) {
    for (const p of this.pending.values()) {
      if (p.readings.length < MAX_READINGS) p.readings.push({ at: new Date(this.now()).toISOString(), source: "devicectl", ...fields });
    }
  }

  /** A test ended (passed, failed or skipped) with a request of its still open: that request is closed, blocked. */
  testEnded(test: string, how: string) {
    for (const [id, p] of [...this.pending]) if (p.test === test) this.close(id, "blocked", `the test ended (${how}) before the request was done`);
  }

  /** Closes every open request as blocked: the run ended (or was cut short) first. */
  closeAll(reading: string) {
    for (const id of [...this.pending.keys()]) this.close(id, "blocked", reading);
  }

  /** Stopped from outside: every open request is relayed as blocked at once; nothing more is recorded. */
  abandon(reading: string) {
    for (const p of this.pending.values()) relay.blocked(p.n, reading);
    this.pending.clear();
  }

  private close(id: string, result: StepResult, reading: string) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    const ms = this.now() - p.at;
    const s = seconds(ms);
    if (result === "blocked") relay.blocked(p.n, reading, reading.startsWith("not seen within"));
    else relay.done(p.n, `${reading}, seen after ${s} s`, result === "passed" ? "done" : result);
    this.opts.log?.(result === "blocked" ? `request ${p.n} not done: ${reading}` : `request ${p.n} done: ${reading}, seen after ${s} s`);
    const seenOnPhone = this.notices.get(id) ?? { shown: 0, seen: 0 };
    const phoneBanner = seenOnPhone.shown === 0 ? "off" : seenOnPhone.seen > 0 ? "seen" : "unconfirmed";
    this.requests.push({ n: p.n, words: p.words, result, reading, seconds: s, test: p.test, action: String(this.byId.get(id)?.action ?? ""), ...seenOnPhone, phoneBanner,
      askedAt: new Date(p.at).toISOString(), printedAt: p.printed === null ? null : new Date(p.printed).toISOString(),
      relayLagMs: p.printed === null ? null : p.at - p.printed, readings: p.readings, mismatches: p.mismatches });
    this.opts.record?.({ request: p.words, test: p.test, result, summary: `${p.words} → ${reading}${result === "blocked" ? "" : `, seen after ${s} s`}`, ms });
  }
}

/** A derived-data folder per project, scheme, Xcode and platform, in DuoBridge's cache. */
function derivedDataFor(container: string, scheme: string, xcode: XcodeInstall, platform: string): string {
  const key = createHash("sha256").update(`${resolve(container)}|${scheme}|${xcode.developerDir}|${xcode.build}|${platform}`).digest("hex").slice(0, 12);
  return join(cacheDir(), "test-builds", `${scheme.replace(/[^\w.-]+/g, "-")}-${key}`);
}

/**
 * Runs a project's XCUITest suite on one device with xcodebuild, holding the device's lease,
 * relays the XCTest helper's person requests as they are printed, then reads the .xcresult into a
 * run report: one step per test.
 */
export async function testRun(device: string | undefined, opts: TestRunOptions): Promise<OpResult> {
  let target: Target;
  try {
    target = await resolveTarget(device);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { result: err instanceof TargetError ? "blocked" : "failed", summary: message, data: { error: message } };
  }
  const container = opts.workspace ?? opts.project;
  if (!container) return { result: "failed", summary: "test run needs a project or a workspace", data: {} };
  if (!existsSync(container)) return { result: "failed", summary: `${container} doesn't exist`, data: {} };

  const config = loadConfig();
  const run = Run.create(`test-${opts.scheme}-${runLabel(target)}`, { kind: target.kind, os: target.osVersion, foldable: target.foldable });
  const log = opts.log ?? (() => {});
  const started = Date.now();
  relay.hideName(target.name, target.kind === "physical" ? "the phone" : "the simulator");
  const done = (result: StepResult, summary: string, data: Record<string, unknown> = {}): OpResult => {
    run.record({ command: "test run", device: `${deviceWords(target)} (${target.productType})`, args: { scheme: opts.scheme }, result, summary, ms: Date.now() - started });
    run.writeMeta({ ...run.meta(), endedAt: new Date().toISOString() });
    const report = run.writeReport();
    return { result, summary, data: { ...data, report: report.markdown, totals: report.totals }, run: run.dir };
  };

  // One XCUITest session per device: a runner session or another test run holds the lease.
  const session = readSession(target.id);
  if (session) {
    const alive = await transportFor(session).health(3_000).then((r) => r.status === 200, () => false);
    if (alive) return done("blocked", `A DuoBridge runner session is using ${deviceWords(target)}; stop it first (session stop).`);
  }
  const owner = randomBytes(16).toString("hex");
  try {
    await acquireLease(target.id, owner);
  } catch (err) {
    if (err instanceof LeaseHeldError) return done("blocked", err.message);
    throw err;
  }
  // Stopped from outside (Ctrl-C, a closing MCP client, the process ending), the run stops too:
  // xcodebuild's group is ended, open requests are closed as blocked, the device is freed.
  let child: ChildProcess | undefined;
  const people = new PersonRequests({
    target,
    personTimeoutS: opts.personTimeoutS,
    quiet: opts.quiet,
    // The banners only go up on a phone; a caller that said the note already sets DUOBRIDGE_FOCUS_NOTE_SAID=1.
    focusNote: target.kind === "physical" && process.env.DUOBRIDGE_FOCUS_NOTE_SAID !== "1",
    log,
    record: (r) => run.record({ command: "person request (test run)", args: { request: r.request, test: r.test }, result: r.result, summary: r.summary, ms: r.ms }),
  });
  const stopOnExit = () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        /* gone */
      }
    }
    people.abandon("the test run was stopped before it was done");
    releaseLease(target.id, owner);
  };
  const onSignal = () => {
    stopOnExit();
    if (signalsEndTheProcess()) process.exit(130);
  };
  process.once("exit", stopOnExit);
  for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"] as const) process.once(signal, onSignal);
  try {
    const foreign = await foreignTestSession(target.destinationId, []);
    if (foreign) return done("blocked", `Another test session is using ${deviceWords(target)} (xcodebuild pid ${foreign.split(" ")[0]}).`);

    const xcode = process.env.DEVELOPER_DIR ? await xcodeAt(process.env.DEVELOPER_DIR) : await xcodeFor(target.osVersion, config);
    if (target.kind === "simulator") await bootSimulator(target, xcode.developerDir, log);
    const platform = target.kind === "simulator" ? "iOS Simulator" : "iOS";
    const derived = opts.derivedData ? resolve(opts.derivedData) : derivedDataFor(container, opts.scheme, xcode, platform);
    // The result bundle names the device and this Mac's paths: it stays in the private cache.
    mkdirSync(join(cacheDir(), "test-results"), { recursive: true, mode: 0o700 });
    const resultBundle = join(cacheDir(), "test-results", `${run.dir.split("/").pop()}.xcresult`);
    const person = Boolean(opts.person);
    const testTimeout = Math.max(60, opts.testTimeoutS ?? (person ? 1800 : 300));
    const backstop = Math.max(120, opts.backstopS ?? (person ? 7200 : 3600));
    const destination = ["-destination", `platform=${platform},id=${target.destinationId}`];
    const source = [
      opts.workspace ? "-workspace" : "-project", resolve(container),
      "-scheme", opts.scheme,
      ...(opts.configuration ? ["-configuration", opts.configuration] : []),
      ...(opts.testPlan ? ["-testPlan", opts.testPlan] : []),
    ];
    const settings: string[] = [];
    if (target.kind === "physical") {
      if (config.allowProvisioningUpdates) settings.push("-allowProvisioningUpdates");
      if (config.developmentTeam) settings.push(`DEVELOPMENT_TEAM=${config.developmentTeam}`);
    }
    for (const setting of opts.buildSettings ?? []) {
      if (!/^[A-Z_][A-Z0-9_]*=/.test(setting)) return done("failed", `--build-setting must be KEY=VALUE, got "${setting}"`);
      settings.push(setting);
    }
    const testing = [
      "-resultBundlePath", resultBundle,
      "-parallel-testing-enabled", "NO",
      "-test-timeouts-enabled", "YES",
      "-default-test-execution-time-allowance", String(testTimeout),
      "-maximum-test-execution-time-allowance", String(testTimeout),
      ...(opts.onlyTesting ?? []).map((t) => `-only-testing:${t}`),
      ...(opts.skipTesting ?? []).map((t) => `-skip-testing:${t}`),
    ];
    const env: Record<string, string> = { ...process.env as Record<string, string>, DEVELOPER_DIR: xcode.developerDir, NSUnbufferedIO: "YES" };
    if (person) {
      env.TEST_RUNNER_DUOBRIDGE_HUMAN = "1";
      env.TEST_RUNNER_DUOBRIDGE_HUMAN_TIMEOUT = String(opts.personTimeoutS ?? 180);
    }
    mkdirSync(derived, { recursive: true, mode: 0o700 });
    const logPath = run.path("xcodebuild.log");
    const logFile = createWriteStream(logPath, { mode: 0o600 });
    const xcodebuild = (args: string[], onLine: (text: string) => void) => {
      const c = spawn("xcodebuild", args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      child = c;
      if (c.pid) updateLease(target.id, owner, { pid: c.pid });
      createInterface({ input: c.stdout! }).on("line", onLine);
      createInterface({ input: c.stderr! }).on("line", onLine);
      return { child: c, exit: new Promise<number>((r) => c.on("exit", (code, signal) => r(code ?? (signal ? 128 : 1)))) };
    };

    // On a phone, only a trusted project's suite runs, and only once its built products are known
    // to install nothing but allowed apps (and their own test runners).
    let args: string[];
    if (target.kind === "physical") {
      const trusted = (config.testProjects ?? []).map((p) => resolve(p.replace(/^~(?=\/|$)/, homedir())));
      if (!trusted.includes(resolve(container))) {
        return done("blocked", `${basename(container)} isn't in testProjects in the config. On a phone only listed projects run: once a suite runs, its UI tests can drive anything XCUITest reaches.`);
      }
      if (!opts.withoutBuilding) {
        log(`xcodebuild build-for-testing for ${opts.scheme} with Xcode ${xcode.version} (installs nothing)`);
        const build = xcodebuild(["build-for-testing", ...source, ...destination, "-derivedDataPath", derived, ...settings], (t) => logFile.write(`${relay.redact(t)}\n`));
        const code = await build.exit;
        if (code !== 0) return done("failed", `build-for-testing exited ${code}; nothing was installed (see xcodebuild.log)`, { log: logPath });
      }
      const xctestrun = newestXctestrun(join(derived, "Build", "Products"), opts.scheme);
      if (!xctestrun) return done("failed", "No .xctestrun was built for the phone; nothing was installed.");
      const check = await installsAllowed(xctestrun, sessionAllowlist(undefined, config).allow);
      if (check.refused.length) {
        return done("blocked", `Not installing: ${check.refused.join(", ")} ${check.refused.length > 1 ? "aren't" : "isn't"} in the config's allow list. Nothing was installed.`, { apps: check.apps });
      }
      args = ["test-without-building", "-xctestrun", xctestrun, ...destination, ...testing];
    } else {
      args = [opts.withoutBuilding ? "test-without-building" : "test", ...source, ...destination, "-derivedDataPath", derived, ...settings, ...testing];
    }
    log(`xcodebuild ${args[0]} for ${opts.scheme} on ${deviceWords(target)} with Xcode ${xcode.version} (each test up to ${testTimeout} s, the run up to ${backstop} s)`);
    if (person) log("the XCTest helper may ask a person; requests are relayed as they come");

    const live = new LiveLog();
    const onLine = (text: string) => {
      logFile.write(`${relay.redact(text)}\n`);
      const finished = live.line(text);
      if (finished) {
        const result = liveResult(finished.state, finished.message);
        relay.result(finished.id, result, finished.message ?? finished.state);
        if (person) people.testEnded(finished.id, finished.state);
      }
      // Requests go to a person only with --person (a test may ask by itself, as the helper's own
      // "nobody answers" test does; then its outcome says what happened).
      if (person) people.line(text, live.unfinished);
    };
    const test = xcodebuild(args, onLine);
    if (!test.child.pid) return done("failed", "xcodebuild didn't start");
    // A request the test went quiet on is closed by the host (PersonRequests.tick).
    const ticker = person ? setInterval(() => people.tick(), 1_000) : undefined;
    ticker?.unref();
    // On a phone, while a request waits, devicectl's readings beside the helper's every 3 s: the
    // active panel and how the phone is held, so one run shows what follows what.
    let polling = false;
    const phoneReadings = person && target.kind === "physical" ? setInterval(() => {
      if (polling || !people.waiting) return;
      polling = true;
      void deviceStatus(target).then((st) => people.hostReading({
        activePanel: st.posture.activePanel ?? "none",
        held: st.posture.heldOrientation ?? "unknown",
        innerRotation: st.panels.find((x) => x.role === "inner")?.rotation ?? "unknown",
      }), () => undefined).finally(() => (polling = false));
    }, 3_000) : undefined;
    phoneReadings?.unref();

    let stoppedByBackstop = false;
    const timer = setTimeout(() => {
      stoppedByBackstop = true;
      log(`the run passed its ${backstop} s backstop; stopping xcodebuild`);
      void stopGroup(test.child.pid!);
    }, backstop * 1000);
    const code = await test.exit;
    clearTimeout(timer);
    if (ticker) clearInterval(ticker);
    if (phoneReadings) clearInterval(phoneReadings);
    await new Promise<void>((r) => logFile.end(() => r()));
    people.closeAll(stoppedByBackstop ? "the run was stopped before it was done" : "the test run ended before it was done");
    const requests = people.requests;
    const permission = people.permission;

    // The report: one step per test, from the result bundle; the live log where it can't say.
    const reading = await readXcresult(resultBundle, xcode.developerDir, run);
    const tests: TestOutcome[] = reading.tests;
    // Whether any test ran at all, before named-but-missing tests are added.
    const ran = tests.length + live.seen.size;
    if (!reading.readable || tests.length === 0) {
      for (const [id, seen] of live.seen) {
        if (tests.some((t) => t.id.endsWith(id))) continue;
        const result: StepResult = seen.state === "started" ? "inconclusive" : liveResult(seen.state, seen.message);
        tests.push({ id, result, summary: seen.state === "started" ? "started, and the run ended before it finished" : seen.message ?? seen.state, seconds: null, attachments: [] });
      }
    }
    const unfinished = live.unfinished;
    if (unfinished && !tests.some((t) => t.id.endsWith(unfinished))) {
      tests.push({ id: unfinished, result: "inconclusive", summary: "started, and the run ended before it finished", seconds: null, attachments: [] });
    }
    for (const wanted of opts.onlyTesting ?? []) {
      // A named test with no result: a wrong name, or the run ended first. Either way, unknown.
      if (wanted.split("/").length === 3 && !tests.some((t) => t.id === wanted)) {
        tests.push({ id: wanted, result: "inconclusive", summary: stoppedByBackstop ? "no result: not reached before the backstop" : "no result (check the name)", seconds: null, attachments: [] });
      }
    }
    for (const t of tests) {
      run.record({
        command: `test ${t.id}`,
        device: `${deviceWords(target)} (${target.productType})`,
        result: t.result,
        summary: t.summary,
        ms: t.seconds === null ? 0 : Math.round(t.seconds * 1000),
        evidence: t.attachments.length ? { files: t.attachments } : undefined,
      });
    }
    const totals = Object.fromEntries(STEP_RESULTS.map((r) => [r, tests.filter((t) => t.result === r).length])) as Record<StepResult, number>;
    const counts = STEP_RESULTS.filter((r) => totals[r]).map((r) => `${totals[r]} ${r}`).join(", ") || "no tests";
    const buildFailed = code !== 0 && ran === 0 && !stoppedByBackstop;
    const overall = buildFailed ? "failed" : overallResult(totals, { exitCode: code, cutShort: stoppedByBackstop });
    const where = `${target.kind === "simulator" ? "a simulator" : "a phone"}, iOS ${target.osVersion ?? "?"}, Xcode ${xcode.version}`;
    const summary = buildFailed
      ? `xcodebuild exited ${code} before any test ran (build or launch failed; see xcodebuild.log)`
      : `${tests.length} tests on ${where}: ${counts}` +
        (code !== 0 ? `; xcodebuild exited ${code}` : "") +
        (stoppedByBackstop ? `; stopped at the ${backstop} s backstop` : "") +
        (requests.length ? `; ${requests.length} person request(s), ${requests.filter((r) => r.result !== "blocked").length} done` : "");
    const last = buildFailed ? (await proc("tail", ["-n", "15", logPath])).stdout.split("\n").filter((l) => /error/i.test(l)).slice(-5) : [];
    return done(overall, summary, {
      tests,
      requests,
      permission,
      // Words said to the person during the run (the Focus note, a banner posted but never seen).
      infos: people.infos,
      xcodebuildExit: code,
      stoppedByBackstop,
      xcresult: reading.readable ? resultBundle : null,
      xcresultError: reading.error,
      log: logPath,
      xcode: xcode.version,
      errors: last,
    });
  } finally {
    process.removeListener("exit", stopOnExit);
    for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"] as const) process.removeListener(signal, onSignal);
    releaseLease(target.id, owner);
  }
}

/**
 * The run's result from its tests (decided 2026-11-17): failed if any failed; else blocked if any
 * is blocked; else inconclusive if xcodebuild exited non-zero, the run was cut short, or any test
 * has no result; else passed when at least one ran and every test that ran passed. Tests skipped
 * by their own choice are not-run and don't change it; with nothing run, the run is not-run.
 */
export function overallResult(totals: Record<StepResult, number>, how: { exitCode: number; cutShort: boolean }): StepResult {
  if (totals.failed) return "failed";
  if (totals.blocked) return "blocked";
  if (how.exitCode !== 0 || how.cutShort || totals.inconclusive) return "inconclusive";
  return totals.passed ? "passed" : "not-run";
}

/** The newest .xctestrun built for a phone for this scheme. */
export function newestXctestrun(products: string, scheme: string): string | null {
  if (!existsSync(products)) return null;
  const found = readdirSync(products)
    .filter((n) => n.endsWith(".xctestrun") && n.startsWith(`${scheme}_`) && /iphoneos/.test(n))
    .map((n) => join(products, n))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return found[0] ?? null;
}

/**
 * Every app a built .xctestrun would install, read from the built products (never from the
 * caller's flags), against the allowlist: an app under test must be allowed; a UI-test runner
 * (`….xctrunner`) is allowed with the app it tests.
 */
export async function installsAllowed(xctestrun: string, allow: string[]): Promise<{ apps: Array<{ bundleId: string; role: string }>; refused: string[] }> {
  const r = await proc("plutil", ["-convert", "json", "-o", "-", xctestrun]);
  if (r.code !== 0) return { apps: [], refused: [`${basename(xctestrun)} (unreadable)`] };
  return appsOf(JSON.parse(r.stdout) as Record<string, unknown>, dirname(xctestrun), allow, bundleIdOf);
}

async function bundleIdOf(app: string): Promise<string | null> {
  const r = await proc("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Info.plist")]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** The apps in an .xctestrun (format 1 or 2) and which of them the allowlist refuses. */
export async function appsOf(
  doc: Record<string, unknown>,
  testRoot: string,
  allow: string[],
  readId: (app: string) => Promise<string | null>,
): Promise<{ apps: Array<{ bundleId: string; role: string }>; refused: string[] }> {
  type TestTarget = { DependentProductPaths?: string[]; TestHostPath?: string; UITargetAppPath?: string; TestHostBundleIdentifier?: string };
  const targets: TestTarget[] = [];
  const configs = (doc.TestConfigurations as Array<{ TestTargets?: TestTarget[] }> | undefined) ?? null;
  if (configs) for (const c of configs) targets.push(...(c.TestTargets ?? []));
  else for (const [k, v] of Object.entries(doc)) if (k !== "__xctestrun_metadata__" && v && typeof v === "object") targets.push(v as TestTarget);
  const apps: Array<{ bundleId: string; role: string }> = [];
  const refused: string[] = [];
  for (const t of targets) {
    const host = t.TestHostPath?.replace("__TESTROOT__", testRoot);
    const fix = (p: string) => p.replace("__TESTROOT__", testRoot).replace("__TESTHOST__", host ?? "");
    const target = t.UITargetAppPath ? await readId(fix(t.UITargetAppPath)) : null;
    const paths = new Set([...(t.DependentProductPaths ?? []), t.TestHostPath, t.UITargetAppPath].filter((p): p is string => Boolean(p)).map(fix));
    for (const path of paths) {
      if (!/\.app\/?$/.test(path)) continue; // test bundles inside an app ride with it
      const id = await readId(path);
      if (!id) {
        refused.push(`${basename(path)} (no bundle id)`);
        continue;
      }
      const runner = /\.xctrunner$/.test(id) || id === t.TestHostBundleIdentifier && /-Runner\.app$/.test(path);
      const role = runner ? "test runner" : id === target ? "app under test" : "installed with the tests";
      apps.push({ bundleId: id, role });
      const ok = runner ? target !== null && allow.includes(target) : allow.includes(id) && neverAutomated(id) === null;
      if (!ok && !refused.includes(id)) refused.push(id);
    }
  }
  return { apps, refused };
}
/** Ends xcodebuild's process group: SIGTERM, then SIGKILL after 15 s. */
async function stopGroup(pid: number) {
  for (const [signal, waitMs] of [["SIGTERM", 15_000], ["SIGKILL", 5_000]] as const) {
    try {
      process.kill(-pid, signal);
    } catch {
      /* gone */
    }
    const until = Date.now() + waitMs;
    while (pidAlive(pid) && Date.now() < until) await sleep(250);
    if (!pidAlive(pid)) return;
  }
}

