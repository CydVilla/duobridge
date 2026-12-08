import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { cacheDir, loadConfig, refusalWords, sessionAllowlist, sessionReadThrough } from "./config.js";
import * as dctl from "./devicectl.js";
import { ensureRunnerBuild } from "./build.js";
import { acquireLease, readLease, releaseLease, updateLease } from "./lease.js";
import { commandLine, pidAlive, proc, sleep, startTime } from "./proc.js";
import { forgetRun, Run, runLabel } from "./runs.js";
import { deviceStatus, deviceWords, resolveTarget, type Target } from "./targets.js";
import { redact } from "./relay.js";
import { HttpTransport, TransportError, type RunnerReply } from "./transport.js";
import { xcodeFor } from "./xcode.js";

/** Everything needed to reach a running session's runner. Stored 0600: it holds the token. */
export interface SessionState {
  version: 1;
  deviceId: string;
  deviceName: string;
  kind: Target["kind"];
  destinationId: string;
  osVersion: string | null;
  productType?: string;
  foldable: boolean;
  developerDir: string;
  xcodeVersion: string;
  xctestrun: string;
  buildDir: string;
  host: string;
  port: number;
  token: string;
  allow: string[];
  /**
   * Processes the runner may read besides the allowed apps (the share sheet's own, when the
   * config's readThrough lists it and the device may have it); fixed for the session's life.
   */
  readThrough?: string[];
  /** Why something the config's readThrough lists doesn't apply to this session, if anything. */
  readThroughNote?: string;
  idleSeconds: number;
  xcodebuildPid: number;
  /** xcodebuild's start time as ps reports it: a pid is only ever killed if it still matches. */
  xcodebuildStarted?: string | null;
  runnerPid: number | null;
  owner: string;
  runDir: string;
  logPath: string;
  startedAt: string;
  restarts: string[];
  /** The allowed app last brought to the front; re-activated after a runner restart. */
  activeApp?: string | null;
}

/** A session couldn't start or continue for a reason a person has to fix (locked phone, …). */
export class BlockedError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** The runner restarted in the middle of an action, so whether the action happened is unknown. */
export class InterruptedError extends Error {}

/**
 * The runner couldn't establish what the step needs (the system didn't answer whether something
 * is over the app): nothing was captured or done, and the step is inconclusive.
 */
export class CouldntTellError extends InterruptedError {}

const FORBIDDEN_PORTS = new Set([5173, 5199, 5619, 5620]);
// A phone's first test session can spend minutes preparing the device (symbols, the disk image).
// A brand-new simulator's first test session can also take minutes on a loaded Mac.
const START_TIMEOUT_MS = { simulator: 600_000, physical: 900_000 };
const MAX_RESTARTS = 3;

/** The end-to-end checks' hooks apply to simulators only, and only with DUOBRIDGE_E2E=1. */
const e2e = (target: Pick<Target, "kind">) => process.env.DUOBRIDGE_E2E === "1" && target.kind === "simulator";
const RESTART_WINDOW_MS = 10 * 60_000;

const sessionsDir = () => join(cacheDir(), "sessions");
/** The runner's result bundle holds its environment, token included: it stays in the private cache and goes at stop. */
/** A session's files are named by the session (part of its owner id), never by the device. */
const sessionKey = (owner: string) => `session-${owner.slice(0, 16)}`;
const runnerResultBundle = (owner: string, attempt: number) => join(sessionsDir(), `${sessionKey(owner)}-runner-${attempt}.xcresult`);
const runnerLog = (owner: string, attempt: number) => join(sessionsDir(), `${sessionKey(owner)}-runner-${attempt}.log`);
const sessionFile = (deviceId: string) => join(sessionsDir(), `${deviceId.replace(/[^\w.-]/g, "_")}.json`);

export function readSession(deviceId: string): SessionState | null {
  try {
    return JSON.parse(readFileSync(sessionFile(deviceId), "utf8")) as SessionState;
  } catch {
    return null;
  }
}

function writeSession(state: SessionState) {
  mkdirSync(sessionsDir(), { recursive: true, mode: 0o700 });
  const tmp = `${sessionFile(state.deviceId)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, sessionFile(state.deviceId));
}

function removeSession(s: Pick<SessionState, "deviceId" | "owner" | "restarts" | "runDir">) {
  try {
    unlinkSync(sessionFile(s.deviceId));
  } catch {
    /* gone */
  }
  const runDir = s.runDir;
  for (let attempt = 1; attempt <= s.restarts.length + 1; attempt++) {
    rmSync(runnerResultBundle(s.owner, attempt), { recursive: true, force: true });
    const log = runnerLog(s.owner, attempt);
    if (!existsSync(log)) continue;
    if (runDir && existsSync(runDir)) writeFileSync(join(runDir, `runner-${attempt}.log`), redact(readFileSync(log, "utf8")), { mode: 0o600 });
    rmSync(log, { force: true });
  }
}

export const transportFor = (s: Pick<SessionState, "host" | "port" | "token">) => new HttpTransport(s.host, s.port, s.token);

/** A free port on loopback (the simulator's runner shares the Mac's network). */
async function pickPort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const p = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(p));
      });
    });
    if (port >= 1024 && !FORBIDDEN_PORTS.has(port)) return port;
  }
}

export async function bootSimulator(target: Target, developerDir: string, log: (s: string) => void) {
  if (target.state === "Booted") return;
  log(`booting ${target.name}`);
  const env = { DEVELOPER_DIR: developerDir };
  await proc("xcrun", ["simctl", "boot", target.id], { env, timeoutMs: 300_000 });
  const r = await proc("xcrun", ["simctl", "bootstatus", target.id, "-b"], { env, timeoutMs: 600_000 });
  if (r.code !== 0) throw new Error(`The simulator didn't finish booting: ${(r.stderr || r.stdout).trim().slice(-300)}`);
}

/** Installs an app unless this exact build is already on the device. */
export async function ensureInstalled(target: Target, appPath: string, bundleId: string, developerDir: string, buildKey: string) {
  const recordFile = join(cacheDir(), "installed", `${target.id}.json`);
  let record: Record<string, string> = {};
  try {
    record = JSON.parse(readFileSync(recordFile, "utf8")) as Record<string, string>;
  } catch {
    /* none yet */
  }
  const present =
    target.kind === "simulator"
      ? (await proc("xcrun", ["simctl", "get_app_container", target.id, bundleId], { timeoutMs: 60_000 })).code === 0
      : (await dctl.installedApps(target.id, bundleId)).length > 0;
  if (present && record[bundleId] === buildKey) return false;
  if (target.kind === "simulator") {
    const r = await proc("xcrun", ["simctl", "install", target.id, appPath], { env: { DEVELOPER_DIR: developerDir }, timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(`Installing ${bundleId} failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  } else {
    await dctl.installApp(target.id, appPath, developerDir);
  }
  record[bundleId] = buildKey;
  mkdirSync(join(cacheDir(), "installed"), { recursive: true, mode: 0o700 });
  writeFileSync(recordFile, JSON.stringify(record, null, 2), { mode: 0o600 });
  return true;
}

/** Another test session on this device (Xcode, Appium, another DuoBridge) would fight ours. */
export async function foreignTestSession(destinationId: string, ours: number[]): Promise<string | null> {
  const r = await proc("ps", ["-axo", "pid=,command="], { timeoutMs: 15_000 });
  for (const line of r.stdout.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const [pid, cmd] = [Number(m[1]), m[2]];
    if (ours.includes(pid)) continue;
    if (/xcodebuild/.test(cmd) && /test(-without-building)?\b/.test(cmd) && cmd.includes(destinationId)) return `${pid} ${cmd.slice(0, 160)}`;
  }
  return null;
}

/** Reasons xcodebuild gives when the phone, not DuoBridge, is the problem. */
const BLOCKERS: Array<[RegExp, string]> = [
  [/passcode|device is locked|unlock/i, "The phone is locked or asked for its passcode. Unlock it, then start the session again."],
  [/Enable UI Automation|UI Automation/i, "UI Automation is off: on the phone, open Settings › Developer and turn on Enable UI Automation, then start again."],
  [/Developer Mode/i, "Developer Mode is off on the phone (Settings › Privacy & Security › Developer Mode)."],
  [/not been explicitly trusted|Untrusted Developer|untrusted/i, "The developer isn't trusted: on the phone, open Settings › General › VPN & Device Management, tap the developer entry and tap Trust."],
  [/Authentication canceled/i, "The passcode prompt for UI automation was dismissed on the phone. Start again and enter the passcode."],
];

function blockerIn(text: string): string | null {
  for (const [pattern, message] of BLOCKERS) if (pattern.test(text)) return message;
  return null;
}

const tail = (path: string, lines = 30) => {
  try {
    return readFileSync(path, "utf8").split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
};

interface Launch {
  host: string;
  port: number;
  token: string;
  xcodebuildPid: number;
  xcodebuildStarted: string | null;
  logPath: string;
}

function spawnRunner(
  target: Target,
  s: Pick<SessionState, "developerDir" | "xctestrun" | "buildDir" | "allow" | "readThrough" | "idleSeconds" | "runDir" | "owner">,
  host: string,
  port: number,
  attempt: number,
): Launch {
  // scripts/e2e-faults.mjs: a runner that can't start on a restart (a token it refuses), to see
  // restarts counted and the limit reached. Simulators and DUOBRIDGE_E2E=1 only.
  const token = e2e(target) && process.env.DUOBRIDGE_E2E_BREAK_RESTART === "1" && attempt > 1 ? "too-short" : randomBytes(32).toString("hex");
  // The runner's log names the device and this Mac's paths: it stays in the private cache, and a
  // redacted copy goes into the run when the session ends.
  mkdirSync(sessionsDir(), { recursive: true, mode: 0o700 });
  const logPath = runnerLog(s.owner, attempt);
  const fd = openSync(logPath, "a", 0o600);
  const platform = target.kind === "simulator" ? "iOS Simulator" : "iOS";
  const args = [
    "test-without-building",
    "-xctestrun", s.xctestrun,
    "-destination", `platform=${platform},id=${target.destinationId}`,
    "-only-testing:DuoBridgeRunner/RunnerTests/testServe",
    "-test-timeouts-enabled", "NO",
    "-collect-test-diagnostics", "never",
    "-derivedDataPath", s.buildDir,
    "-resultBundlePath", runnerResultBundle(s.owner, attempt),
  ];
  try {
    const child = spawn("xcodebuild", args, {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: {
        ...process.env,
        DEVELOPER_DIR: s.developerDir,
        // xcodebuild hands these to the runner without the TEST_RUNNER_ prefix.
        TEST_RUNNER_DUOBRIDGE_TOKEN: token,
        TEST_RUNNER_DUOBRIDGE_PORT: String(port),
        TEST_RUNNER_DUOBRIDGE_LISTEN: host,
        TEST_RUNNER_DUOBRIDGE_ALLOW: s.allow.join(","),
        TEST_RUNNER_DUOBRIDGE_READ_THROUGH: (s.readThrough ?? []).join(","),
        TEST_RUNNER_DUOBRIDGE_IDLE_SECONDS: String(s.idleSeconds),
        // The end-to-end checks' test-only commands and a shorter command deadline, on simulators only.
        ...(e2e(target) ? { TEST_RUNNER_DUOBRIDGE_E2E: "1" } : {}),
        ...(e2e(target) && process.env.DUOBRIDGE_E2E_COMMAND_DEADLINE ? { TEST_RUNNER_DUOBRIDGE_COMMAND_DEADLINE: process.env.DUOBRIDGE_E2E_COMMAND_DEADLINE } : {}),
      },
    });
    child.unref();
    if (!child.pid) throw new Error("xcodebuild didn't start");
    return { host, port, token, xcodebuildPid: child.pid, logPath, xcodebuildStarted: null };
  } finally {
    closeSync(fd);
  }
}

/** Waits for the runner's health check, failing fast when xcodebuild ends or the log names a blocker. */
async function waitForRunner(launch: Launch, timeoutMs: number) {
  const transport = transportFor(launch);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const log = tail(launch.logPath, 200);
    if (/DUOBRIDGE_RUNNER_(REFUSED|FAILED)/.test(log)) {
      throw new Error(`The runner refused to start: ${log.match(/DUOBRIDGE_RUNNER_(?:REFUSED|FAILED)[^\n]*/)?.[0]}`);
    }
    if (!pidAlive(launch.xcodebuildPid)) {
      const blocker = blockerIn(log);
      if (blocker) throw new BlockedError(blocker, { log: tail(launch.logPath, 15) });
      throw new Error(`xcodebuild ended before the runner answered. Last lines of ${launch.logPath}:\n${tail(launch.logPath, 15)}`);
    }
    try {
      const reply = await transport.health(3_000);
      if (reply.status === 200 && reply.body?.ok) return reply.body as { pid: number; version: string };
    } catch {
      /* not up yet */
    }
    await sleep(1_000);
  }
  throw new Error(`The runner didn't answer within ${Math.round(timeoutMs / 1000)} s. Log: ${launch.logPath}`);
}

/**
 * Whether `pid` is still the runner's xcodebuild: its command line is an xcodebuild serving the
 * runner's test and, when known, it started when the session recorded. A reused pid is never ours.
 */
export async function isOurRunner(pid: number, started: string | null | undefined): Promise<boolean> {
  if (!pidAlive(pid)) return false;
  const cmd = await commandLine(pid);
  if (!cmd || !/xcodebuild/.test(cmd) || !/RunnerTests\/testServe/.test(cmd)) return false;
  if (started) return (await startTime(pid)) === started;
  return true;
}

/** Ends the runner's xcodebuild process group (SIGTERM, then SIGKILL), only if it is still ours. */
async function killRunner(pid: number, started?: string | null, waits: { term: number; kill: number } = { term: 15_000, kill: 5_000 }) {
  if (!pidAlive(pid)) return "gone";
  if (!(await isOurRunner(pid, started))) return "not ours (left alone)";
  for (const [signal, waitMs] of [["SIGTERM", waits.term], ["SIGKILL", waits.kill]] as const) {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        /* gone */
      }
    }
    const until = Date.now() + waitMs;
    while (pidAlive(pid) && Date.now() < until) await sleep(250);
    if (!pidAlive(pid)) return signal === "SIGTERM" ? "terminated" : "killed";
  }
  return "still-running";
}

export interface StartOptions {
  device?: string;
  /** Bundle ids the runner may automate. Default: the demo app plus the config's `allow`. */
  allow?: string[];
  idleSeconds?: number;
  run?: Run;
  log?: (line: string) => void;
}

export interface StartResult {
  state: SessionState;
  reused: boolean;
  built: boolean;
  installed: boolean;
  startMs: number;
  run: Run;
  /** What was done with an ended session's run folder that could read the share sheet's process. */
  ended?: string;
}

/** Address for the runner to listen on and the host to call: loopback, or the tunnel address. */
async function runnerHost(target: Target): Promise<string> {
  if (target.kind === "simulator") return "127.0.0.1";
  const d = await dctl.details(target.id);
  if (d.tunnelState !== "connected" || !d.tunnelAddress) {
    throw new BlockedError(`${deviceWords(target)}'s CoreDevice tunnel is ${d.tunnelState ?? "down"}; keep the phone nearby, awake and on the same network (or plug it in).`);
  }
  return d.tunnelAddress;
}

export async function startSession(opts: StartOptions = {}): Promise<StartResult> {
  const log = opts.log ?? (() => {});
  const started = Date.now();
  const target = await resolveTarget(opts.device);
  const existing = readSession(target.id);
  let ended: string | undefined;
  if (existing) {
    // A slow answer on a loaded Mac isn't a dead runner: ask a few times before giving up on it.
    const healthy = await answers(existing);
    // Reusing a session can't change what it may touch: a different allowlist needs a new session.
    const wanted = opts.allow?.length ? sessionAllowlist(opts.allow).allow : null;
    if (healthy && wanted && (wanted.length !== existing.allow.length || wanted.some((id) => !existing.allow.includes(id)))) {
      throw new BlockedError(`A session is already running with the allowlist ${existing.allow.join(", ")}; stop it (session stop) to start one with ${wanted.join(", ")}.`);
    }
    // Nor what it may read: readThrough switched on or off in the config takes a new session.
    const reads = sessionReadThrough(target).readThrough;
    const had = existing.readThrough ?? [];
    if (healthy && (reads.length !== had.length || reads.some((id) => !had.includes(id)))) {
      throw new BlockedError(`A session is already running with readThrough ${had.length ? had.join(", ") : "off"}; the config now says ${reads.length ? reads.join(", ") : "off"}. Stop it (session stop), then start it again.`);
    }
    if (healthy) {
      return { state: existing, reused: true, built: false, installed: false, startMs: Date.now() - started, run: new Run(existing.runDir) };
    }
    ended = await cleanUp(existing, log);
  }

  const config = loadConfig();
  const owner = randomBytes(16).toString("hex");
  // The allowlist only narrows what the owner's config allows: an Apple app only when the config
  // lists its exact id, and never one on the never-list.
  const asked = sessionAllowlist(opts.allow, config);
  if (asked.refused.length) throw new BlockedError(refusalWords(asked.refused));
  if (asked.ignored.length) log(`ignored in the config's allow list (no bundle id, or never automated): ${asked.ignored.join(", ")}`);
  if (!asked.allow.length) throw new BlockedError("The allowlist is empty.");
  // What it may read besides those apps: the config's readThrough, on a simulator or a phone it names.
  const reads = sessionReadThrough(target, config);
  if (reads.note) log(reads.note);
  await acquireLease(target.id, owner);
  let launch: Launch | undefined;
  try {
    const foreign = await foreignTestSession(target.destinationId, []);
    if (foreign) throw new BlockedError(`Another test session is using ${deviceWords(target)} (xcodebuild pid ${foreign.split(" ")[0]}).`);

    if (target.kind === "physical") {
      const status = await deviceStatus(target);
      if (status.connection?.developerMode && status.connection.developerMode !== "enabled") {
        throw new BlockedError("Developer Mode is off on the phone (Settings › Privacy & Security › Developer Mode).");
      }
      if (status.lock?.locked) throw new BlockedError(`${deviceWords(target)} is locked. Unlock it, then start the session again.`);
    }
    const xcode = await xcodeFor(target.osVersion, config);
    if (target.kind === "simulator") await bootSimulator(target, xcode.developerDir, log);
    const build = await ensureRunnerBuild(xcode, target.kind === "physical" ? "device" : "simulator", config, log);
    const allow = asked.allow;
    const installed = allow.includes(build.bundleIds.demo)
      ? await ensureInstalled(target, build.demoApp, build.bundleIds.demo, xcode.developerDir, build.dir)
      : false;

    // A run deleted with the ended session above (the MCP server's one run, say) isn't reused.
    const run = opts.run && existsSync(opts.run.dir) ? opts.run : Run.create(runLabel(target), { kind: target.kind, os: target.osVersion, foldable: target.foldable });
    const base = {
      developerDir: xcode.developerDir,
      xctestrun: build.xctestrun,
      buildDir: build.dir,
      allow,
      readThrough: reads.readThrough,
      idleSeconds: opts.idleSeconds ?? config.idleSeconds ?? 1800,
      runDir: run.dir,
      owner,
    };
    const host = await runnerHost(target);
    launch = spawnRunner(target, base, host, await pickPort(), 1);
    updateLease(target.id, owner, { pid: launch.xcodebuildPid });
    launch.xcodebuildStarted = await startTime(launch.xcodebuildPid);
    log(`runner starting (xcodebuild pid ${launch.xcodebuildPid}); log ${launch.logPath}`);
    const health = await waitForRunner(launch, START_TIMEOUT_MS[target.kind]);
    const state: SessionState = {
      version: 1,
      deviceId: target.id,
      deviceName: target.name,
      kind: target.kind,
      destinationId: target.destinationId,
      osVersion: target.osVersion,
      productType: target.productType,
      foldable: target.foldable,
      xcodeVersion: xcode.version,
      ...base,
      readThroughNote: reads.note,
      host: launch.host,
      port: launch.port,
      token: launch.token,
      xcodebuildPid: launch.xcodebuildPid,
      xcodebuildStarted: launch.xcodebuildStarted,
      runnerPid: health.pid ?? null,
      owner,
      logPath: launch.logPath,
      startedAt: new Date().toISOString(),
      restarts: [],
    };
    writeSession(state);
    return { state, reused: false, built: build.built, installed, startMs: Date.now() - started, run, ended };
  } catch (err) {
    if (launch) await killRunner(launch.xcodebuildPid, launch.xcodebuildStarted);
    if (launch) {
      rmSync(runnerResultBundle(owner, 1), { recursive: true, force: true });
      rmSync(runnerLog(owner, 1), { force: true });
    }
    releaseLease(target.id, owner);
    throw err;
  }
}

/**
 * Removes what a dead session left: its xcodebuild, lease and session file. One that could read
 * the share sheet's own process (the runner stopped itself after its idle time, say) also loses
 * its run folder, the runner's logs just copied in included: it may hold the people the sheet
 * suggests (owner, 2026-11-28; review S1, 2026-11-29).
 */
export async function cleanUp(s: SessionState, log: (line: string) => void): Promise<string | undefined> {
  await killRunner(s.xcodebuildPid, s.xcodebuildStarted);
  releaseLease(s.deviceId, s.owner);
  removeSession(s);
  if (!(s.readThrough ?? []).length) return undefined;
  const line = forgetRun(s.runDir)
    ? "the ended session's run folder was deleted (it could read the share sheet's process)"
    : `the ended session's run folder couldn't be deleted (it could read the share sheet's process): delete ${s.runDir} by hand`;
  log(line);
  return line;
}

/** Up to three health checks, 5, 10 and 15 s each: true when one answers. A refused connection (nothing listens) ends it at once. */
async function answers(s: Pick<SessionState, "host" | "port" | "token">): Promise<boolean> {
  return (await healthOf(s)) !== null;
}

/**
 * The runner's health, or null when it doesn't answer: up to three checks of 5, 10 and 15 s (a
 * slow answer on a loaded Mac or a tunnel blip isn't a dead runner), but only one when the
 * connection is refused, since then nothing listens on the runner's port.
 */
async function healthOf(s: Pick<SessionState, "host" | "port" | "token">, refused = false): Promise<Record<string, any> | null> {
  for (const ms of refused ? [2_000] : [5_000, 10_000, 15_000]) {
    const answer = await transportFor(s).health(ms).then(
      (r) => (r.status === 200 && r.body?.ok === true ? (r.body as Record<string, any>) : null),
      (e: unknown) => (e instanceof TransportError && e.code === "ECONNREFUSED" ? "refused" : null),
    );
    if (answer === "refused") return null;
    if (answer) return answer;
  }
  return null;
}

export interface StopResult {
  stopped: boolean;
  how: string;
  ms: number;
  runDir: string | null;
  /** The session could read the share sheet's own process: its run folder goes once its result is written. */
  readThrough?: string[];
}

/** Asks the runner to finish, waits for xcodebuild to exit, then frees the device. */
/**
 * How long each step of a stop may take. "quick" is the MCP server's own shutdown, whose whole
 * cleanup (a 5 s clear first) must end well inside the 60 s F4 allows: 8 + 25 + 8 + 4 + 2 = 47 s.
 */
const STOP_BUDGETS = {
  normal: { call: 10_000, exit: 60_000, term: 15_000, kill: 5_000, health: 2_000 },
  quick: { call: 8_000, exit: 25_000, term: 8_000, kill: 4_000, health: 2_000 },
} as const;

export async function stopSession(deviceId: string, pace: keyof typeof STOP_BUDGETS = "normal"): Promise<StopResult> {
  const budget = STOP_BUDGETS[pace];
  const started = Date.now();
  const s = readSession(deviceId);
  if (!s) return { stopped: false, how: "no session", ms: 0, runDir: null };
  let how = "shutdown";
  try {
    await transportFor(s).call("shutdown", {}, budget.call);
  } catch {
    how = "runner unreachable";
  }
  // A runner that took the shutdown ends its test and xcodebuild exits; one that didn't answer
  // won't, so it is stopped at once rather than waited for.
  const until = Date.now() + (how === "shutdown" ? budget.exit : 0);
  while (pidAlive(s.xcodebuildPid) && Date.now() < until) await sleep(500);
  if (pidAlive(s.xcodebuildPid)) how = await killRunner(s.xcodebuildPid, s.xcodebuildStarted, budget);
  // While the runner's process is known to be alive, the device stays leased to this session.
  if (how === "still-running") {
    return {
      stopped: false,
      how: `still running: the runner's xcodebuild (pid ${s.xcodebuildPid}) didn't end after SIGTERM and SIGKILL; the session and its lease are kept`,
      ms: Date.now() - started,
      runDir: s.runDir,
    };
  }
  const listening = await transportFor(s).health(budget.health).then(() => true, () => false);
  if (listening) throw new Error("The runner still answers on its port after stopping; the session and its lease are kept.");
  releaseLease(s.deviceId, s.owner);
  removeSession(s);
  return { stopped: true, how, ms: Date.now() - started, runDir: s.runDir, readThrough: s.readThrough ?? [] };
}

/**
 * Restarts a dead, unreachable or stuck runner (new token and port, fresh tunnel address), at most
 * 3 times in 10 minutes, failed restarts included. `startTimeoutMs` limits how long the new one may
 * take to answer (default: a first start's limit, 10 minutes on a simulator, 15 on a phone), and
 * `activateTimeoutMs` bringing the app back to the front (default 120 s).
 */
export async function recoverSession(s: SessionState, reason: string, opts: { startTimeoutMs?: number; activateTimeoutMs?: number } = {}): Promise<SessionState> {
  // One restart per device at a time in this process: a second caller gets the same new runner.
  const inFlight = restarting.get(s.deviceId);
  if (inFlight) return inFlight;
  const run = (async () => {
    // Read again: another caller (here or in another process) may have restarted it already, or
    // the session may have been stopped.
    const current = readSession(s.deviceId);
    if (!current || current.owner !== s.owner) throw new BlockedError("The session was stopped or replaced while its runner was being restarted.");
    if (current.token !== s.token && (await transportFor(current).health(3_000).then((r) => r.body?.ok === true, () => false))) return current;
    return restartRunner(current, reason, opts);
  })().finally(() => restarting.delete(s.deviceId));
  restarting.set(s.deviceId, run);
  return run;
}

/** Restarts in progress, by device. */
const restarting = new Map<string, Promise<SessionState>>();

async function restartRunner(s: SessionState, reason: string, opts: { startTimeoutMs?: number; activateTimeoutMs?: number }): Promise<SessionState> {
  const now = Date.now();
  const recent = s.restarts.filter((r) => now - Date.parse(r.split(" ")[0]) < RESTART_WINDOW_MS);
  if (recent.length >= MAX_RESTARTS) {
    throw new BlockedError(`The runner restarted ${recent.length} times in 10 minutes; not trying again. Last reason: ${reason}`);
  }
  const lease = readLease(s.deviceId);
  if (lease && lease.owner !== s.owner) throw new BlockedError("Another session took this device over.");
  // Counted before trying, so failed restarts count towards the limit too.
  const counted: SessionState = { ...s, restarts: [...s.restarts, `${new Date().toISOString()} ${reason}`] };
  writeSession(counted);
  await killRunner(s.xcodebuildPid, s.xcodebuildStarted);
  const target = await resolveTarget(s.deviceId);
  if (target.kind === "physical") {
    const lock = await dctl.lockState(target.id);
    if (lock?.passcodeRequired) throw new BlockedError(`${deviceWords(target)} is locked; unlock it and try again.`);
  }
  const host = await runnerHost(target);
  const launch = spawnRunner(target, s, host, target.kind === "simulator" ? await pickPort() : s.port, counted.restarts.length + 1);
  if (lease) updateLease(s.deviceId, s.owner, { pid: launch.xcodebuildPid });
  launch.xcodebuildStarted = await startTime(launch.xcodebuildPid);
  let health: { pid: number };
  try {
    health = await waitForRunner(launch, opts.startTimeoutMs ?? START_TIMEOUT_MS[target.kind]);
  } catch (err) {
    // Don't leave an xcodebuild nobody tracks.
    await killRunner(launch.xcodebuildPid, launch.xcodebuildStarted);
    throw err;
  }
  const next: SessionState = {
    ...counted,
    host: launch.host,
    port: launch.port,
    token: launch.token,
    xcodebuildPid: launch.xcodebuildPid,
    xcodebuildStarted: launch.xcodebuildStarted,
    runnerPid: health.pid ?? null,
    logPath: launch.logPath,
  };
  // XCTest ends the apps a test session launched when its runner dies; bring ours back.
  if (s.activeApp) {
    const reply = await transportFor(next).call("app", { action: "activate", bundleId: s.activeApp }, opts.activateTimeoutMs ?? 120_000).catch(() => null);
    next.restarts[next.restarts.length - 1] += reply?.body?.ok ? `; relaunched ${s.activeApp}` : `; could not relaunch ${s.activeApp}`;
  }
  writeSession(next);
  return next;
}

/** Remembers which allowed app is in front, so a restart can bring it back. */
export function noteActiveApp(deviceId: string, bundleId: string | null) {
  const s = readSession(deviceId);
  if (s && s.activeApp !== bundleId) writeSession({ ...s, activeApp: bundleId });
}

export interface CallOptions {
  /** A mutating command isn't retried after a restart: it may already have happened. */
  mutating: boolean;
  timeoutMs?: number;
  /** How long a restart's new runner may take to answer (default: a first start's limit). */
  restartTimeoutMs?: number;
  /** Don't restart: a runner that would need it throws RunnerDown instead (a person's request has had its one restart). */
  noRestart?: boolean;
  /** At most one restart in this call: a read stuck again right after it throws RunnerDown (a person waits). */
  singleRestart?: boolean;
}

/** The runner needs a restart that the caller didn't allow (CallOptions.noRestart). */
export class RunnerDown extends BlockedError {}

export interface CallResult {
  reply: RunnerReply;
  state: SessionState;
  recovered: string | null;
}

/** The runner's `runner-stuck` answer (runner/Runner/Watch.swift): which query didn't return, and whether the command had begun to act. */
export function stuckOf(body: unknown): { what: string; command: string; seconds: number; acted: boolean } | null {
  const b = body as Record<string, any> | null;
  if (b?.ok !== false || b?.error?.code !== "runner-stuck") return null;
  const s = (b.stuck ?? {}) as Record<string, unknown>;
  // Without the field, assume it may have acted: never claim nothing happened unread.
  return { what: String(s.what ?? "a query"), command: String(s.command ?? "?"), seconds: Number(s.seconds) || 15, acted: s.acted !== false };
}

/**
 * After a call that got no answer in its time, from the runner's health, which names the command
 * running and the call and limit it came with: "stuck" when that is this call's own command, or
 * another caller's past its own limit; "queued" when another caller's command is running within
 * its limit (this call waits behind it; nothing is wrong with the runner, and nothing is
 * restarted); "lost" when it isn't busy (the reply went missing); "gone" when it doesn't answer.
 */
export function afterNoAnswer(health: Record<string, any> | null, timeoutMs: number, callId?: string): "stuck" | "queued" | "lost" | "gone" {
  if (!health?.ok) return "gone";
  if (!health.busy) return "lost";
  if (typeof health.call === "string" && callId) {
    if (health.call === callId) return "stuck";
    const limit = Number(health.limitMs);
    return limit > 0 && Number(health.busyMs) > limit ? "stuck" : "queued";
  }
  // A command that came without a call id (an older host, a script): judged by this call's time.
  return Number(health.busyMs) >= timeoutMs - 5_000 ? "stuck" : "queued";
}

/**
 * Calls the runner. A runner that answers `runner-stuck` (a SpringBoard query that didn't return
 * in 15 s; it is ending itself) is restarted at once. A call without an answer in its time gets a
 * health check at once: a runner still busy since before then, or one that doesn't answer, is
 * restarted at once. Read-only commands are then repeated once; a mutating one throws
 * InterruptedError (it may or may not have happened; or, stuck before it began, it wasn't done);
 * a screenshot that couldn't tell what was over the app is never taken (CouldntTellError).
 */
export async function callRunner(s: SessionState, command: string, body: Record<string, unknown>, opts: CallOptions): Promise<CallResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  // With a restart limit (a person is waiting), bringing the app back gets 30 s, not 120 s.
  const restartOpts = { startTimeoutMs: opts.restartTimeoutMs, activateTimeoutMs: opts.restartTimeoutMs ? 30_000 : undefined };
  const restart = (state: SessionState, reason: string) => {
    if (opts.noRestart) throw new RunnerDown(`the runner needs restarting (${reason})`);
    return recoverSession(state, reason, restartOpts);
  };
  const callId = randomBytes(8).toString("hex");
  let reply: RunnerReply;
  try {
    reply = await transportFor(s).call(command, body, timeoutMs, callId);
  } catch (err) {
    if (!(err instanceof TransportError)) throw err;
    const health = await healthOf(s, err.code === "ECONNREFUSED");
    const how = afterNoAnswer(health, timeoutMs, callId);
    if (how === "lost") {
      if (opts.mutating) throw new InterruptedError(`The reply to ${command} was lost (${err.message}); it may or may not have happened. Take a snapshot to see.`);
      return { reply: await transportFor(s).call(command, body, timeoutMs, randomBytes(8).toString("hex")), state: s, recovered: null };
    }
    if (how === "queued") {
      // Behind another caller's command that is still within its own limit: nothing restarted,
      // nothing asked again (it would only queue again).
      // Nothing cancels it: it runs when that one ends, so the words say so plainly.
      const other = `another caller's ${health?.command} (${Math.round(Number(health?.busyMs) / 1000)} s of its ${Math.round(Number(health?.limitMs) / 1000) || "?"} s)`;
      throw new InterruptedError(`${command} got no answer in ${Math.round(timeoutMs / 1000)} s: it is still queued behind ${other} and may run when that ends; wait, then take a snapshot.`);
    }
    const reason = how === "stuck" ? `${health?.command} hung for ${Math.round(Number(health?.busyMs) / 1000)} s` : `${command}: ${err.message}`;
    const next = await restart(s, reason);
    if (opts.mutating) {
      throw new InterruptedError(`The runner was restarted during ${command} (${reason}); it may or may not have happened. Take a snapshot to see.`);
    }
    return { reply: await transportFor(next).call(command, body, timeoutMs, randomBytes(8).toString("hex")), state: next, recovered: reason };
  }
  const stuck = stuckOf(reply.body);
  if (!stuck) return { reply, state: s, recovered: null };

  const words = `the system didn't answer ${stuck.what} within ${stuck.seconds} s`;
  const reason = `${command}: ${stuck.what} didn't return within ${stuck.seconds} s`;
  const next = await restart(s, reason);
  if (command === "screenshot") {
    throw new CouldntTellError(`couldn't tell whether something was over the app (${words}); nothing was captured. The runner was restarted.`);
  }
  if (opts.mutating) {
    throw stuck.acted
      ? new InterruptedError(`The runner stopped answering during ${command}, after it had begun (${words}); it may or may not have happened. The runner was restarted; take a snapshot to see.`)
      : new CouldntTellError(`couldn't tell whether something was over the app before the ${command} (${words}); nothing was sent to the app. The runner was restarted.`);
  }
  // A read: once more, on the new runner.
  const again = await transportFor(next).call(command, body, timeoutMs, randomBytes(8).toString("hex"));
  const twice = stuckOf(again.body);
  if (twice) {
    if (opts.singleRestart) throw new RunnerDown(`${twice.what} didn't return within ${twice.seconds} s again, right after a restart`);
    await restart(next, `${command} again: ${twice.what} didn't return within ${twice.seconds} s`);
    throw new CouldntTellError(`couldn't tell: the system didn't answer ${twice.what} within ${twice.seconds} s, twice; the runner was restarted each time.`);
  }
  return { reply: again, state: next, recovered: reason };
}

/** The session for a device, or a clear error saying how to start one. */
export async function requireSession(device?: string): Promise<{ target: Target; state: SessionState }> {
  const target = await resolveTarget(device);
  const state = readSession(target.id);
  if (!state) throw new BlockedError(`No session on ${deviceWords(target)}. Start one: duobridge session start -d <device>`);
  return { target, state };
}

export function sessionExists(deviceId: string) {
  return existsSync(sessionFile(deviceId));
}
