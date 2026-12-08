import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheDir, loadConfig, stateHome } from "./config.js";

/**
 * The request window's feed (docs/request-window.md): one JSON line per person-request event,
 * appended to `<cache>/request-window/events.jsonl`, which the small Mac window in `window/` reads.
 * It is written beside the relay line DuoBridge already makes, from the same calls, and nothing
 * else reads it: no printed line, MCP answer or relay line changes, so no agent reads or writes a
 * token more. Every write is best effort: a failure here is swallowed and never slows or stops a
 * request.
 *
 * Off when the window isn't built (`window/build/DuoBridge Requests.app` next to this build), when
 * the config says `"requestWindow": false` or DUOBRIDGE_REQUEST_WINDOW=0, and while DUOBRIDGE_HOME
 * is set (tests) unless DUOBRIDGE_REQUEST_WINDOW=1.
 *
 * Lines (v 1; fields may be added, readers ignore what they don't know):
 *   {"v":1,"t":"ask","id","n","at","pid","text","kind","angle"?,"device"?,"timeoutS"?,"quiet"?}
 *   {"v":1,"t":"reask","id","n","at","pid","text"}                a clarification of request n
 *   {"v":1,"t":"banner","id","n","at","pid","state"}              posted | seen | unconfirmed | failed | not-allowed
 *   {"v":1,"t":"done","id","n","at","pid","text","state"}         done | opened-only | inconclusive | confirmed-by-person
 *   {"v":1,"t":"blocked","id","n","at","pid","text","timedOut"}
 *   {"v":1,"t":"info","at","pid","text"}
 * `text` is the relay line's own words (already scrubbed). `device` is {label, foldable,
 * simulator}: a phone's config label ("duo"), never its own name. The window is for real phones:
 * a request to a simulator writes nothing (another session's e2e run never reaches the window),
 * nor do the lines after it, and an INFO line goes only while this process has a request open.
 */

/** The step asked, for the window's picture: an await-human action, or a turn of the closed Duo. */
export type StepKind =
  | "fold" | "unfold" | "half-open" | "rotate-upright" | "rotate-back" | "rotate-closed-wide" | "rotate-closed-tall"
  | "lock" | "unlock" | "allow-notifications" | "plug-in" | "unplug" | "other";

export interface WindowDevice {
  label: string;
  foldable: boolean;
  /** Always false: simulators write nothing (kept for the line's shape). */
  simulator: boolean;
}

export interface AskMeta {
  kind?: StepKind;
  angle?: number;
  device?: { kind: string; foldable: boolean; label?: string };
  timeoutS?: number;
  /** `--quiet`: shown if the window is open, but it isn't opened or brought forward for it. */
  quiet?: boolean;
}

/** The app bundle this build opens: `window/build/` in the same checkout as `dist/`. */
export function windowApp(): string {
  if (process.env.DUOBRIDGE_REQUEST_WINDOW_APP) return resolve(process.env.DUOBRIDGE_REQUEST_WINDOW_APP);
  return fileURLToPath(new URL("../../window/build/DuoBridge Requests.app", import.meta.url));
}

/** Whether events are written at all (see the header); never throws. */
export function windowOn(): boolean {
  try {
    const env = process.env.DUOBRIDGE_REQUEST_WINDOW;
    if (env === "0") return false;
    if (stateHome() && env !== "1") return false;
    if (loadConfig().requestWindow === false) return false;
    return existsSync(windowApp());
  } catch {
    return false;
  }
}

export function eventsDir(): string {
  return join(cacheDir(), "request-window");
}

export function eventsFile(): string {
  return join(eventsDir(), "events.jsonl");
}

/** How the window is opened: in the background (it brings its own panel forward, without taking the keyboard). */
export function launchArgs(app: string, dir: string): string[] {
  return ["-g", "-a", app, "--args", "--dir", dir];
}

/** A file past this is started again (the window reads only the last half hour anyway). */
const MAX_BYTES = 1_000_000;

/** One id per open request in this process, by its relay number (a simulator's never gets one). */
const ids = new Map<number, string>();

const deviceOf = (d: AskMeta["device"]): WindowDevice | undefined =>
  d && { label: d.label ?? (d.foldable ? "the Duo" : "the phone"), foldable: d.foldable, simulator: false };

function write(event: Record<string, unknown>): boolean {
  try {
    if (!windowOn()) return false;
    const file = eventsFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (existsSync(file) && statSync(file).size > MAX_BYTES) writeFileSync(file, "", { mode: 0o600 });
    appendFileSync(file, `${JSON.stringify({ v: 1, ...event, at: Date.now(), pid: process.pid })}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Opens the window if it isn't open (LaunchServices keeps one); never awaited, never throws. */
function launch() {
  try {
    const child = spawn("open", launchArgs(windowApp(), eventsDir()), { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // The window is extra: a request goes on without it.
  }
}

export function asked(n: number, text: string, meta: AskMeta = {}) {
  ids.delete(n);
  // A person can't fold a simulator: its requests are tests' own, not the person's.
  if (meta.device && meta.device.kind !== "physical") return;
  const id = `${process.pid}-${Date.now()}-${n}`;
  ids.set(n, id);
  const event: Record<string, unknown> = { t: "ask", id, n, text, kind: meta.kind ?? null };
  if (typeof meta.angle === "number") event.angle = meta.angle;
  const device = deviceOf(meta.device);
  if (device) event.device = device;
  if (typeof meta.timeoutS === "number") event.timeoutS = meta.timeoutS;
  if (meta.quiet) event.quiet = true;
  if (write(event) && !meta.quiet) launch();
}

export function reasked(n: number, text: string) {
  const id = ids.get(n);
  if (id) write({ t: "reask", id, n, text });
}

export function done(n: number, text: string, state = "done") {
  const id = ids.get(n);
  if (!id) return;
  ids.delete(n);
  write({ t: "done", id, n, text, state });
}

export function blocked(n: number, text: string, timedOut = false) {
  const id = ids.get(n);
  if (!id) return;
  ids.delete(n);
  write({ t: "blocked", id, n, text, timedOut });
}

/** The request's banner on the phone: posted, seen, unconfirmed, failed or not-allowed. */
export function banner(n: number, state: string) {
  const id = ids.get(n);
  if (id) write({ t: "banner", id, n, state });
}

/** Words for the person, while one of this process's requests to a phone is open. */
export function info(text: string) {
  if (ids.size) write({ t: "info", text });
}
