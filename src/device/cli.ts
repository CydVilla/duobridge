import { DEVICE_ORIENTATIONS, type DeviceOrientation } from "../backend.js";
import { HUMAN_ACTIONS, type HumanAction } from "./human.js";
import * as ops from "./ops.js";
import type { OpResult } from "./ops.js";
import { posture, POSTURE_ACTIONS, type PostureAction } from "./posture.js";
import { testRun } from "./testrun.js";

/** Usage text for the commands that work on phones and simulators alike. */
export const DEVICE_USAGE = `Phones and simulators (a phone must be listed in ~/Library/Application Support/duobridge/config.json;
-d is required unless the config names a defaultDevice; a phone can be named by its label there):

  devices                                iPhones and simulators, and which have a session
  status [--no-runner]                   Connection, lock, panels, posture, orientation, session; a Duo
                                         simulator's hinge angle read in the guest
  posture ACTION [ANGLE|ORIENTATION] [--timeout S] [--message TEXT] [--quiet]
                                         ACTION: ${POSTURE_ACTIONS.join(", ")}. A simulator moves and is read
                                         back; on a phone a person is asked, and the reading confirms it
  build                                  Build the runner and demo app for the device (signing read back)
  install [APP]                          Install an app (default: the demo app); confirms it's there
  launch BUNDLE [--arg A]… [--env K=V]…  Launch an allowlisted app; its console goes to the run's logs/
  terminate BUNDLE                       Quit an allowlisted app; confirms it stopped
  session start [--allow ID,ID] [--no-activate] [--idle SECONDS]
  session stop | session status
  snapshot [--full] [--no-frames] [--app BUNDLE]
  tap TARGET [--expect COND]             TARGET: @e5, #identifier, X,Y, or an exact label
  double-tap TARGET | long-press TARGET [--duration S]
  swipe DIRECTION [--in TARGET] | swipe --from X,Y --to X,Y [--duration S]
  scroll DIRECTION [--in TARGET] [--until TARGET] [--max N]
  type TEXT [--into TARGET] [--replace] [--submit] [--withhold]   --withhold: runs keep only the length
  press KEY                              back, home, return, delete, tab, space, escape, volume-up, volume-down
  background [--app BUNDLE]              Bring DuoBridge's own app forward; confirms the app went to the background
  wait TARGET [--state STATE] [--pattern RE] [--timeout S]
                                         STATE: exists (default), gone, visible, label, value, enabled, disabled
  alert [list | tap BUTTON] [--system]
  app activate|launch|terminate|state|background [BUNDLE]
  app open BUNDLE --url URL              Open an http(s) link in that allowlisted app (Safari, say); confirms it came to the front
  info                                   The runner's view: screens, orientation, hinge, app windows
  screenshot --source runner|host [--display …] [--jpeg] [-o FILE]   On a phone: only the panel the allowed app is on
  logs [--runner] [--app BUNDLE] [--lines N] [--grep RE]
  crashes [--app BUNDLE] [--since ISO-TIME]
  phone-notify authorize|status|post TEXT|clear|showing TEXT   A notification on the phone, from the runner
  await-human ACTION [--message TEXT] [--timeout S] [--quiet]
                                         ACTION: ${HUMAN_ACTIONS.join(", ")}
  test run --project P|--workspace W --scheme S [--only-testing ID]… [--skip-testing ID]…
           [--without-building] [--person] [--test-timeout S] [--backstop S] [--configuration C]
                                         A project's own XCUITest suite on the device, read into a report
  report [RUN_DIR]                       Write report.md and report.json for a run (default: the latest)

Target options: --type TYPE, --index N, --label-matches RE.
--expect "TARGET STATE[~PATTERN]", e.g. --expect "#countLabel label~Count: 1" or --expect "#doneLabel exists".
Evidence: --evidence auto|diff|snapshot|both. --text prints the summary and snapshot/diff as text.
--relay FILE appends one line per request and result for whoever relays them to the person
(ASK|n|…, DONE|n|…, BLOCKED|n|…, RESULT|name|status|…, FATAL|…; see docs/human-steps.md).
These answer {ok, result, summary, data}: result is passed, failed, blocked, inconclusive or not-run.
Exit 0 means passed (verified); 1 means anything else; 2 is a usage error.`;

/** The commands above, by name. */
export const DEVICE_COMMANDS = new Set([
  "devices", "status", "posture", "build", "install", "launch", "terminate", "session", "snapshot", "tap", "double-tap",
  "long-press", "swipe", "scroll", "type", "press", "background", "wait", "alert", "app", "info", "logs", "crashes",
  "phone-notify", "await-human", "test", "report",
]);

export class UsageError extends Error {}

/** The options every command shares; parsed once by the CLI. */
export interface Values {
  device?: string;
  text?: boolean;
  allow?: string;
  "no-activate"?: boolean;
  idle?: string;
  full?: boolean;
  "no-frames"?: boolean;
  app?: string;
  "max-lines"?: string;
  type?: string;
  index?: string;
  "label-matches"?: string;
  url?: string;
  expect?: string;
  evidence?: string;
  via?: string;
  "no-settle"?: boolean;
  duration?: string;
  from?: string;
  to?: string;
  in?: string;
  until?: string;
  max?: string;
  distance?: string;
  into?: string;
  replace?: boolean;
  submit?: boolean;
  withhold?: boolean;
  state?: string;
  pattern?: string;
  timeout?: string;
  system?: boolean;
  arg?: string[];
  env?: string[];
  "no-console"?: boolean;
  "no-runner"?: boolean;
  source?: string;
  display?: string;
  jpeg?: boolean;
  out?: string;
  runner?: boolean;
  lines?: string;
  grep?: string;
  since?: string;
  message?: string;
  quiet?: boolean;
  relay?: string;
  // test run
  project?: string;
  workspace?: string;
  scheme?: string;
  configuration?: string;
  "test-plan"?: string;
  "only-testing"?: string[];
  "skip-testing"?: string[];
  "without-building"?: boolean;
  person?: boolean;
  "person-timeout"?: string;
  "test-timeout"?: string;
  backstop?: string;
  "derived-data"?: string;
  "build-setting"?: string[];
}

export const num = (s: string | undefined, name: string) => {
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new UsageError(`${name} must be a number`);
  return n;
};

/** `@e5`, `@e5~s3`, `#id`, `X,Y`, or an exact label; plus --type/--index/--label-matches. */
export function parseTarget(text: string | undefined, extra: { type?: string; index?: string; labelMatches?: string } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (text !== undefined) {
    if (/^@?e\d+(~s\d+)?$/.test(text)) out.ref = text.startsWith("@") ? text : `@${text}`;
    else if (text.startsWith("#")) out.id = text.slice(1);
    else if (/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(text)) {
      const [x, y] = text.split(",").map(Number);
      out.x = x;
      out.y = y;
    } else out.label = text;
  }
  if (extra.type) out.type = extra.type;
  if (extra.index !== undefined) out.index = num(extra.index, "--index");
  if (extra.labelMatches) out.labelPattern = extra.labelMatches;
  return out;
}

/** "TARGET STATE[~PATTERN]" → a wait/expect body. */
export function parseCondition(text: string): Record<string, unknown> {
  const m = text.match(/^(\S+)\s+(exists|gone|visible|enabled|disabled|label|value)(?:~(.*))?$/);
  if (!m) throw new UsageError(`--expect must look like "#id label~pattern" or "@e5 gone"; got "${text}"`);
  const body: Record<string, unknown> = { ...parseTarget(m[1]), state: m[2] };
  if (m[3] !== undefined) body.pattern = m[3];
  if ((m[2] === "label" || m[2] === "value") && m[3] === undefined) throw new UsageError(`${m[2]} needs ~pattern`);
  return body;
}

const point = (s: string | undefined, name: string) => {
  if (!s) return undefined;
  const m = s.match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/);
  if (!m) throw new UsageError(`${name} must be X,Y`);
  return { x: Number(m[1]), y: Number(m[2]) };
};

/** `posture ACTION [ANGLE|ORIENTATION]` and the legacy verbs' arguments, checked. */
export function parsePosture(rest: string[]): { action: PostureAction; angle?: number; orientation?: DeviceOrientation } {
  const action = rest[0] as PostureAction;
  if (!POSTURE_ACTIONS.includes(action)) throw new UsageError(`posture needs one of ${POSTURE_ACTIONS.join(", ")}`);
  if (action === "hinge" || (action === "half-open" && rest[1] !== undefined)) {
    const angle = Number(rest[1]);
    if (rest.length !== 2 || !Number.isFinite(angle) || angle < 0 || angle > 180) throw new UsageError(`${action} needs one ANGLE between 0 and 180`);
    return { action, angle };
  }
  if (action === "rotate") {
    const orientation = rest[1] as DeviceOrientation;
    if (rest.length !== 2 || !DEVICE_ORIENTATIONS.includes(orientation)) {
      throw new UsageError(`rotate needs one ORIENTATION: ${DEVICE_ORIENTATIONS.join(", ")}`);
    }
    return { action, orientation };
  }
  if (rest.length !== 1) throw new UsageError(`posture ${action} takes no other argument`);
  return { action };
}

/** Runs one of the phone-and-simulator commands; throws UsageError for bad arguments. */
export async function deviceCommand(command: string, rest: string[], v: Values, progress: (line: string) => void): Promise<OpResult> {
  const d = v.device;
  const common = () => {
    const body: Record<string, unknown> = {};
    if (v.app) body.bundleId = v.app;
    if (v.evidence) body.evidence = v.evidence;
    if (v.via) body.via = v.via;
    if (v["no-settle"]) body.settle = false;
    if (v["no-frames"]) body.frames = false;
    if (v.expect) body.expect = parseCondition(v.expect);
    return body;
  };
  const targetOpts = { type: v.type, index: v.index, labelMatches: v["label-matches"] };
  const needs = (n: number, what: string) => {
    if (rest.length < n) throw new UsageError(`${command} needs ${what}`);
  };

  switch (command) {
    case "devices":
      return ops.devices();
    case "status":
      return ops.status(d, { runner: !v["no-runner"] });
    case "posture": {
      const p = parsePosture(rest);
      return posture(d, p.action, { ...p, timeoutS: num(v.timeout, "--timeout"), message: v.message, quiet: v.quiet, log: progress });
    }
    case "build":
      return ops.build(d);
    case "install":
      return ops.install(d, rest[0]);
    case "launch": {
      needs(1, "a bundle id");
      const env = Object.fromEntries((v.env ?? []).map((kv) => {
        const i = kv.indexOf("=");
        if (i < 1) throw new UsageError("--env needs KEY=VALUE");
        return [kv.slice(0, i), kv.slice(i + 1)];
      }));
      return ops.launch(d, rest[0], { args: v.arg, env, console: !v["no-console"] });
    }
    case "terminate":
      needs(1, "a bundle id");
      return ops.terminate(d, rest[0]);
    case "session": {
      const sub = rest[0];
      if (sub === "start") {
        return ops.sessionStart(d, {
          allow: v.allow?.split(",").map((s) => s.trim()).filter(Boolean),
          activate: !v["no-activate"],
          idleSeconds: num(v.idle, "--idle"),
          log: progress,
        });
      }
      if (sub === "stop") return ops.sessionStop(d);
      if (sub === "status") return ops.sessionStatus(d);
      throw new UsageError("session needs start, stop or status");
    }
    case "snapshot":
      return ops.runner(d, "snapshot", { ...common(), full: v.full, maxLines: num(v["max-lines"], "--max-lines") });
    case "tap":
    case "double-tap":
    case "long-press":
      needs(1, "a TARGET");
      return ops.runner(d, command, { ...common(), ...parseTarget(rest[0], targetOpts), duration: num(v.duration, "--duration") });
    case "swipe": {
      const body: Record<string, unknown> = { ...common(), duration: num(v.duration, "--duration"), distance: num(v.distance, "--distance") };
      if (v.from || v.to) {
        body.from = point(v.from, "--from");
        body.to = point(v.to, "--to");
        if (!body.from || !body.to) throw new UsageError("swipe needs both --from and --to");
      } else {
        needs(1, "a DIRECTION (up, down, left, right: the way the finger moves) or --from/--to");
        body.direction = rest[0];
        Object.assign(body, parseTarget(v.in, targetOpts));
      }
      return ops.runner(d, "swipe", body);
    }
    case "scroll":
      needs(1, "a DIRECTION (down shows what's further down)");
      return ops.runner(d, "scroll", {
        ...common(),
        direction: rest[0],
        ...parseTarget(v.in, targetOpts),
        until: v.until ? parseTarget(v.until) : undefined,
        max: num(v.max, "--max"),
        distance: num(v.distance, "--distance"),
      });
    case "type":
      needs(1, "TEXT");
      return ops.runner(d, "type", { ...common(), text: rest[0], ...parseTarget(v.into, targetOpts), replace: v.replace, submit: v.submit, withhold: v.withhold });
    case "press":
      needs(1, "a KEY");
      return ops.runner(d, "press", { ...common(), key: rest[0] });
    case "background":
      return ops.runner(d, "app", { ...common(), action: "background", bundleId: rest[0] ?? v.app });
    case "wait":
      needs(1, "a TARGET");
      return ops.runner(d, "wait", {
        ...common(),
        ...parseTarget(rest[0], targetOpts),
        state: v.state ?? "exists",
        pattern: v.pattern,
        timeout: num(v.timeout, "--timeout"),
      });
    case "alert": {
      const action = rest[0] ?? "list";
      if (action === "tap") needs(2, "tap BUTTON");
      return ops.runner(d, "alert", { ...common(), action, button: rest[1], system: v.system });
    }
    case "app":
      needs(1, "activate, launch, terminate, state, background or open");
      if (rest[0] === "open" && !v.url) throw new UsageError("app open needs --url URL (http or https)");
      return ops.runner(d, "app", { ...common(), action: rest[0], bundleId: rest[1] ?? v.app, arguments: v.arg, url: v.url });
    case "info":
      return ops.runner(d, "info", {});
    case "screenshot": {
      const source = v.source as "runner" | "host" | undefined;
      if (source && !["runner", "host"].includes(source)) throw new UsageError("--source is runner or host");
      const display = v.display as "active" | "inner" | "outer" | "main" | undefined;
      if (display && !["active", "inner", "outer", "main"].includes(display)) throw new UsageError("--display is active, inner, outer or main");
      return ops.screenshot(d, { source, display, format: v.jpeg ? "jpeg" : "png", out: v.out });
    }
    case "logs":
      return ops.logs(d, { source: v.runner ? "runner" : "app", bundleId: v.app, lines: num(v.lines, "--lines"), grep: v.grep });
    case "crashes":
      return ops.crashes(d, { bundleId: v.app, since: v.since });
    case "await-human": {
      needs(1, `an ACTION (${HUMAN_ACTIONS.join(", ")})`);
      if (!HUMAN_ACTIONS.includes(rest[0] as HumanAction)) throw new UsageError(`ACTION must be one of ${HUMAN_ACTIONS.join(", ")}`);
      return ops.humanStep(d, rest[0] as HumanAction, { message: v.message, timeoutS: num(v.timeout, "--timeout"), quiet: v.quiet, log: progress });
    }
    case "test": {
      if (rest[0] !== "run") throw new UsageError("test needs run");
      if (!v.scheme || (!v.project && !v.workspace)) throw new UsageError("test run needs --scheme and --project or --workspace");
      return testRun(d, {
        project: v.project,
        workspace: v.workspace,
        scheme: v.scheme,
        configuration: v.configuration,
        testPlan: v["test-plan"],
        onlyTesting: v["only-testing"],
        skipTesting: v["skip-testing"],
        withoutBuilding: v["without-building"],
        person: v.person,
        personTimeoutS: num(v["person-timeout"], "--person-timeout"),
        testTimeoutS: num(v["test-timeout"], "--test-timeout"),
        backstopS: num(v.backstop, "--backstop"),
        derivedData: v["derived-data"],
        buildSettings: v["build-setting"],
        quiet: v.quiet,
        log: progress,
      });
    }
    case "report":
      return ops.report(rest[0]);
    case "phone-notify":
      needs(1, "authorize, status, post TEXT, clear or showing TEXT");
      return ops.runner(d, "notify", { action: rest[0], text: rest[1] });
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}
