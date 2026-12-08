import { parseArgs } from "node:util";
import { DEVICE_ORIENTATIONS, VerificationError, type DeviceOrientation, type DisplaySelector } from "./backend.js";
import { hostCapabilities } from "./capabilities.js";
import { DEVICE_COMMANDS, DEVICE_USAGE, deviceCommand, parsePosture, UsageError, type Values } from "./device/cli.js";
import { configuredPhones } from "./device/config.js";
import type { OpResult } from "./device/ops.js";
import { stepJson } from "./device/output.js";
import { scrubOutput, setRelayFile } from "./device/relay.js";
import { DEFAULT_COMMAND_TIMEOUT_S, withDeadline } from "./exec.js";
import * as ops from "./ops.js";
import { listDevices } from "./simctl.js";

export const USAGE = `duobridge <command> [options]

Simulators (as before; the iPhone Duo folds, unfolds and turns):
  doctor                         Report Xcode and simulator capabilities
  list                           List iOS simulators and their backend
  state      [-d DEVICE]         Device, displays, and (on a Duo) the hinge angle and orientation read back
  unfold     [-d DEVICE]         Open the Duo flat (180°) and verify
  fold       [-d DEVICE]         Close the Duo (0°) and verify
  hinge ANGLE [-d DEVICE]        Set the hinge to 0–180° and verify
  rotate ORIENTATION [-d DEVICE] Turn the Duo to portrait, landscape-left or landscape-right and verify
                                 (unfolded, landscape-left shows the inner display upright)
  screenshot [-d DEVICE] [--display active|inner|outer|main] [-o FILE]

DEVICE is a UDID or exact name. Without -d they use the only booted simulator; prefer -d, since
on a shared Mac the booted one may not be yours.
--timeout SECONDS caps the whole command (default ${DEFAULT_COMMAND_TIMEOUT_S}, or DUOBRIDGE_TIMEOUT).
Output is JSON. Exit code 0 means the outcome was verified, 1 means it was not, 2 is a usage error.
Given a configured phone with -d, state, fold, unfold, hinge, rotate and screenshot answer like
status, posture and screenshot below.

${DEVICE_USAGE}`;

/** What the simulator commands call; replaced in tests (test/cli-compat.mjs). */
export interface CliDeps {
  capabilities: () => Promise<unknown>;
  list: () => Promise<unknown>;
  state: (device?: string) => Promise<unknown>;
  fold: (device: string | undefined, opts: { folded?: boolean; angle?: number }) => Promise<unknown>;
  rotate: (device: string | undefined, orientation: DeviceOrientation) => Promise<unknown>;
  screenshot: (device: string | undefined, display: DisplaySelector, out?: string) => Promise<unknown>;
  /** Whether -d names a simulator (UDID, exact name, or "booted"). */
  isSimulator: (device: string) => Promise<boolean>;
  /** Whether -d names a phone in the config (identifier or label): only those take the phone path. */
  isPhone: (device: string) => boolean;
  device: (command: string, rest: string[], v: Values, progress: (line: string) => void) => Promise<OpResult>;
}

export const defaultDeps: CliDeps = {
  capabilities: hostCapabilities,
  list: ops.list,
  state: ops.state,
  fold: ops.fold,
  rotate: ops.rotate,
  screenshot: ops.screenshot,
  isSimulator: async (device) => {
    if (device === "booted") return true;
    const w = device.toLowerCase();
    return (await listDevices()).some((d) => d.udid.toLowerCase() === w || d.name === device);
  },
  isPhone: (device) => configuredPhones().some((p) => p.id.toLowerCase() === device.toLowerCase() || p.label === device),
  device: deviceCommand,
};

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const stdio: Io = { out: (t) => console.log(t), err: (t) => console.error(t) };

const LEGACY = new Set(["doctor", "list", "state", "fold", "unfold", "hinge", "rotate", "screenshot"]);

const OPTIONS = {
  device: { type: "string", short: "d" },
  display: { type: "string" },
  out: { type: "string", short: "o" },
  timeout: { type: "string" },
  help: { type: "boolean", short: "h" },
  text: { type: "boolean" },
  allow: { type: "string" },
  "no-activate": { type: "boolean" },
  idle: { type: "string" },
  full: { type: "boolean" },
  "no-frames": { type: "boolean" },
  app: { type: "string" },
  "max-lines": { type: "string" },
  type: { type: "string" },
  index: { type: "string" },
  "label-matches": { type: "string" },
  url: { type: "string" },
  expect: { type: "string" },
  evidence: { type: "string" },
  via: { type: "string" },
  "no-settle": { type: "boolean" },
  duration: { type: "string" },
  from: { type: "string" },
  to: { type: "string" },
  in: { type: "string" },
  until: { type: "string" },
  max: { type: "string" },
  distance: { type: "string" },
  into: { type: "string" },
  replace: { type: "boolean" },
  submit: { type: "boolean" },
  withhold: { type: "boolean" },
  state: { type: "string" },
  pattern: { type: "string" },
  system: { type: "boolean" },
  arg: { type: "string", multiple: true },
  env: { type: "string", multiple: true },
  "no-console": { type: "boolean" },
  "no-runner": { type: "boolean" },
  source: { type: "string" },
  jpeg: { type: "boolean" },
  runner: { type: "boolean" },
  lines: { type: "string" },
  grep: { type: "string" },
  since: { type: "string" },
  message: { type: "string" },
  quiet: { type: "boolean" },
  relay: { type: "string" },
  project: { type: "string" },
  workspace: { type: "string" },
  scheme: { type: "string" },
  configuration: { type: "string" },
  "test-plan": { type: "string" },
  "only-testing": { type: "string", multiple: true },
  "skip-testing": { type: "string", multiple: true },
  "without-building": { type: "boolean" },
  person: { type: "boolean" },
  "person-timeout": { type: "string" },
  "test-timeout": { type: "string" },
  backstop: { type: "string" },
  "derived-data": { type: "string" },
  "build-setting": { type: "string", multiple: true },
} as const;

/**
 * The whole command line. The simulator commands keep the answers they always gave
 * (`{ok: true, result: …}` or `{ok: false, error, details}`); everything else answers with a step
 * (`{ok, result: passed|failed|blocked|inconclusive|not-run, summary, data}`).
 */
export async function cliMain(argv: string[], deps: CliDeps = defaultDeps, io: Io = stdio): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The simulator commands always answered an unknown option with a JSON error and exit 1.
    const first = argv.find((a) => !a.startsWith("-"));
    if (first === undefined || LEGACY.has(first)) {
      io.out(JSON.stringify({ ok: false, error: message }, null, 2));
      return 1;
    }
    io.err(`${message}\n\n${USAGE}`);
    return 2;
  }
  const { positionals, values } = parsed;
  const v = values as Values & { help?: boolean };
  const [command, ...rest] = positionals;
  if (!command || v.help || command === "help") {
    io.out(USAGE);
    return command || v.help ? 0 : 2;
  }
  if (v.relay) {
    setRelayFile(v.relay);
    // Children (scripts that run CLI commands) write to the same file.
    process.env.DUOBRIDGE_RELAY = v.relay;
  }
  const progress = (line: string) => io.err(scrubOutput(`duobridge: ${line}`));

  try {
    if (LEGACY.has(command)) {
      // A configured phone named with -d goes to the command that works on phones (the answer is
      // then a step). Anything else, an unknown or deleted UDID included, answers as before.
      const phone = v.device !== undefined && command !== "doctor" && command !== "list" && deps.isPhone(v.device) && !(await deps.isSimulator(v.device));
      if (!phone && !(command === "screenshot" && v.source)) return await legacy(command, rest, v, deps, io);
      const mapped = command === "state" ? "status" : command === "screenshot" ? "screenshot" : "posture";
      const args = mapped === "posture" ? legacyPostureArgs(command, rest) : rest;
      return printStep(await deps.device(mapped, args, v, progress), v, io);
    }
    if (DEVICE_COMMANDS.has(command)) return printStep(await deps.device(command, rest, v, progress), v, io);
    throw new UsageError(`unknown command "${command}"`);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    const details = err instanceof VerificationError ? err.details : undefined;
    io.out(scrubOutput(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err), details }, null, 2)));
    return 1;
  }
}

/** fold, unfold, hinge N and rotate O as posture arguments. */
function legacyPostureArgs(command: string, rest: string[]): string[] {
  const args = [command, ...rest];
  parsePosture(args);
  return args;
}

function printStep(result: OpResult, v: Values, io: Io): number {
  if (v.text) {
    io.out(scrubOutput(`${result.result}: ${result.summary}`));
    for (const key of ["diff", "snapshot"]) if (typeof result.data[key] === "string") io.out(scrubOutput(`\n${result.data[key]}`));
  } else {
    io.out(stepJson(result));
  }
  return result.result === "passed" ? 0 : 1;
}

/** The simulator commands, exactly as before: the same arguments, JSON and exit codes. */
async function legacy(command: string, rest: string[], v: Values, deps: CliDeps, io: Io): Promise<number> {
  const seconds = Number(v.timeout ?? process.env.DUOBRIDGE_TIMEOUT ?? DEFAULT_COMMAND_TIMEOUT_S);
  if (!(seconds > 0)) throw new UsageError("--timeout must be a positive number of seconds");
  // Arguments are checked before anything runs, so a usage error is always exit 2.
  let work: () => Promise<unknown>;
  switch (command) {
    case "doctor":
      work = deps.capabilities;
      break;
    case "list":
      work = deps.list;
      break;
    case "state":
      work = () => deps.state(v.device);
      break;
    case "fold":
    case "unfold":
      work = () => deps.fold(v.device, { folded: command === "fold" });
      break;
    case "hinge": {
      const angle = Number(rest[0]);
      if (rest.length !== 1 || !Number.isFinite(angle)) throw new UsageError("hinge needs one ANGLE between 0 and 180");
      work = () => deps.fold(v.device, { angle });
      break;
    }
    case "rotate": {
      const orientation = rest[0] as DeviceOrientation;
      if (rest.length !== 1) throw new UsageError("rotate needs one ORIENTATION");
      if (orientation === ("portrait-upside-down" as string)) {
        throw new UsageError("the Duo's orientation control has no upside-down portrait; use portrait, landscape-left or landscape-right");
      }
      if (!DEVICE_ORIENTATIONS.includes(orientation)) throw new UsageError(`unknown orientation "${orientation}"`);
      work = () => deps.rotate(v.device, orientation);
      break;
    }
    case "screenshot": {
      const display = (v.display ?? "active") as DisplaySelector;
      if (!["active", "inner", "outer", "main"].includes(display)) throw new UsageError(`unknown display "${display}"`);
      work = () => deps.screenshot(v.device, display, v.out);
      break;
    }
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
  const result = await withDeadline(work, seconds * 1000, () => new VerificationError(`${command} did not finish within ${seconds} s.`));
  io.out(JSON.stringify({ ok: true, result }, null, 2));
  return 0;
}
