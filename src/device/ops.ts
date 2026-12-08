import { spawn } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { withDeadline } from "../exec.js";
import * as simOps from "../ops.js";
import { ensureRunnerBuild } from "./build.js";
import { cacheDir, loadConfig, sessionAllowlist } from "./config.js";
import * as dctl from "./devicectl.js";
import { awaitHuman, cannotBeDone, type HumanAction } from "./human.js";
import { LeaseHeldError } from "./lease.js";
import { pidAlive, proc, sleep } from "./proc.js";
import { redact } from "./relay.js";
import { forgetRun, Run, runLabel, type Step, type StepResult } from "./runs.js";
import {
  BlockedError,
  callRunner,
  CouldntTellError,
  ensureInstalled,
  InterruptedError,
  noteActiveApp,
  readSession,
  requireSession,
  startSession,
  stopSession,
  transportFor,
  type SessionState,
} from "./session.js";
import { deviceStatus, deviceWords, listTargets, resolveTarget, TargetError, type Target } from "./targets.js";
import { xcodeFor } from "./xcode.js";

/** What every device operation returns, to the CLI (as JSON) and to MCP tools alike. */
export interface OpResult {
  result: StepResult;
  summary: string;
  data: Record<string, unknown>;
  /** The run folder this step was recorded in, and its number there. */
  run?: string;
  step?: number;
}

// MARK: - Runs

let processRun: Run | undefined;

/**
 * Steps go to the device's session run when one exists, else to one run per process. A session
 * that can read the share sheet's own process keeps every step in its own run folder, made again
 * if it is gone, whatever DUOBRIDGE_RUN_DIR says: that is the folder session stop deletes
 * (review M1, 2026-11-29).
 */
function runFor(target: Target | null): Run {
  const s = target ? readSession(target.id) : null;
  if (s && (s.readThrough ?? []).length) return Run.at(s.runDir, { kind: s.kind, os: s.osVersion, foldable: s.foldable });
  if (process.env.DUOBRIDGE_RUN_DIR) return new Run(resolve(process.env.DUOBRIDGE_RUN_DIR));
  if (s && existsSync(s.runDir)) return new Run(s.runDir);
  // A run deleted at session stop (its session could read the share sheet's process) isn't written to again.
  if (processRun && !existsSync(processRun.dir)) processRun = undefined;
  processRun ??= Run.create(
    target ? `adhoc-${runLabel(target)}` : "adhoc",
    target ? { kind: target.kind, os: target.osVersion, foldable: target.foldable } : undefined,
  );
  return processRun;
}

const ARG_SECRETS = new Set(["token"]);

/**
 * Typed text as a run file may keep it: never what went into a secure field (only its length),
 * nor any text when the caller or the config withholds it; otherwise as typed (runs stay on this Mac).
 */
export function typedTextForRecord(text: unknown, opts: { secure: boolean | null; withhold: boolean }): unknown {
  if (typeof text !== "string") return text;
  if (opts.secure !== false) return `(${text.length} characters${opts.secure ? ", secure field" : ", not kept: the field couldn't be checked"})`;
  if (opts.withhold) return `(${text.length} characters, withheld)`;
  return text;
}

function finish(
  run: Run,
  command: string,
  target: Target | null,
  args: Record<string, unknown>,
  started: number,
  outcome: Omit<OpResult, "run" | "step">,
  evidence?: Step["evidence"],
): OpResult {
  const cleanArgs = Object.fromEntries(Object.entries(args).filter(([k, v]) => v !== undefined && !ARG_SECRETS.has(k)));
  const step = run.record({
    command,
    device: target ? `${deviceWords(target)} (${target.productType})` : undefined,
    args: cleanArgs,
    result: outcome.result,
    summary: outcome.summary,
    ms: Date.now() - started,
    evidence,
  });
  // Errors say the kind and OS, never the device's name, identifier or this Mac's paths.
  return { ...outcome, summary: redact(outcome.summary), run: run.dir, step: step.seq };
}

async function phoneLocked(deviceId: string): Promise<boolean> {
  return dctl.lockState(deviceId).then((l) => Boolean(l?.passcodeRequired), () => false);
}

/** Turns thrown errors into results: blocked when a person or another session must act, failed otherwise. */
function failure(err: unknown): Omit<OpResult, "run" | "step"> {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof BlockedError || err instanceof LeaseHeldError) {
    return { result: "blocked", summary: message, data: { error: message, ...(err instanceof BlockedError ? err.details : { lease: err.lease }) } };
  }
  if (err instanceof InterruptedError) return { result: "inconclusive", summary: message, data: { error: message } };
  if (err instanceof TargetError) return { result: "blocked", summary: message, data: { error: message } };
  return { result: "failed", summary: message, data: { error: message } };
}

/**
 * Resolves the device, runs the operation and records it as a step. The run is chosen after the
 * operation, so a step that starts a session lands in that session's run.
 */
export async function guarded(
  command: string,
  device: string | undefined,
  args: Record<string, unknown>,
  body: (target: Target, run: () => Run) => Promise<{ outcome: Omit<OpResult, "run" | "step">; evidence?: Step["evidence"] }>,
): Promise<OpResult> {
  const started = Date.now();
  let target: Target | null = null;
  try {
    target = await resolveTarget(device);
  } catch (err) {
    return finish(runFor(null), command, null, args, started, failure(err));
  }
  const t = target;
  try {
    const { outcome, evidence } = await body(t, () => runFor(t));
    return finish(runFor(t), command, t, args, started, outcome, evidence);
  } catch (err) {
    const outcome = failure(err);
    if (t.kind === "physical" && outcome.result !== "blocked" && (await phoneLocked(t.id))) {
      outcome.result = "blocked";
      outcome.summary = `The phone is locked (${outcome.summary}). Unlock it: duobridge await-human unlock`;
    }
    return finish(runFor(t), command, t, args, started, outcome);
  }
}

// MARK: - Devices and status

/**
 * Simulators by UDID and name; configured phones by their label from the config (never their own
 * name or identifier); any other paired phone only as a count, with how to add one.
 */
export async function devices(): Promise<OpResult> {
  const started = Date.now();
  try {
    const shown = listing(await listTargets(), (id) => Boolean(readSession(id)));
    return { result: "passed", summary: shown.summary, data: { ...shown.data, ms: Date.now() - started } };
  } catch (err) {
    return failure(err);
  }
}

/** What `devices` shows of a list of targets (pure, for the fixture test). */
export function listing(all: Target[], hasSession: (id: string) => boolean): { summary: string; data: Record<string, unknown> } {
  const simulators = all.filter((t) => t.kind === "simulator").map((t) => ({ ...t, session: hasSession(t.id) ? "running" : null }));
  const phones = all
    .filter((t) => t.kind === "physical" && t.allowed)
    .map((t) => ({
      label: t.label ?? "phone",
      kind: t.kind,
      productType: t.productType,
      osVersion: t.osVersion,
      foldable: t.foldable,
      state: t.state,
      session: hasSession(t.id) ? "running" : null,
      device: `-d ${t.label ?? "phone"}`,
    }));
  const others = all.filter((t) => t.kind === "physical" && !t.allowed).length;
  return {
    summary: `${phones.length} configured phone(s), ${simulators.length} simulators` + (others ? `, ${others} other paired phone(s) not in the config` : ""),
    data: {
      devices: [...phones, ...simulators],
      otherPhysicalDevices: others,
      ...(others
        ? { howToAddAPhone: "Add its identifier to physicalDevices in ~/Library/Application Support/duobridge/config.json (from Xcode › Devices and Simulators, or `xcrun devicectl list devices`), optionally with a label: {\"id\": \"…\", \"label\": \"duo\"}." }
        : {}),
    },
  };
}

export async function status(device?: string, opts: { runner?: boolean } = {}): Promise<OpResult> {
  return guarded("status", device, opts, async (target) => {
    const st = await deviceStatus(target);
    const s = readSession(target.id);
    let session: Record<string, unknown> | null = null;
    if (s) {
      const health = await transportFor(s).health(5_000).then((r) => r.body, (e: Error) => ({ ok: false, error: e.message }));
      session = { running: Boolean(health?.ok), health, startedAt: s.startedAt, allow: s.allow, runDir: s.runDir, restarts: s.restarts.length };
      if (health?.ok && opts.runner !== false) {
        // Through callRunner: a runner stuck on a SpringBoard query is restarted and asked again.
        let state = s;
        const read = async (command: string) => {
          try {
            const call = await callRunner(state, command, {}, { mutating: false, timeoutMs: 30_000 });
            state = call.state;
            if (call.recovered) session!.recovered = `The runner was restarted (${call.recovered}).`;
            return call.reply.body as Record<string, any>;
          } catch (err) {
            return { ok: false, error: { message: err instanceof Error ? err.message : String(err) } };
          }
        };
        const info = await read("info");
        if (info?.ok) session.runner = info;
        // What is in front of the allowed app, as yes/no and names only (no text of the system's).
        const g = await read("guard");
        if (g?.ok) session.inFront = { front: g.front ?? null, overlay: g.overlay ?? null, systemAlert: g.alert === true, banner: g.banner === true, bannerByMarkers: g.bannerByMarkers === true };
        else session.inFront = { couldntTell: String(g?.error?.message ?? "no answer") };
      }
    }
    // A Duo simulator's hinge angle and orientation as the guest reads them (as `state` does).
    let guest: Record<string, unknown> | null = null;
    if (target.kind === "simulator" && target.foldable && target.state === "Booted") {
      guest = await withDeadline(() => simOps.state(target.id), 60_000, () => new Error("the guest didn't answer within 60 s"))
        .then((g) => ({ hinge: g.hinge, orientation: g.orientation }), (e: Error) => ({ error: e.message }));
    }
    const p = st.posture;
    const parts = [
      `${st.kind} ${st.productType} iOS ${st.os ?? "?"}`,
      st.connection ? `tunnel ${st.connection.tunnel}${st.connection.transport ? ` over ${st.connection.transport}` : ""}` : null,
      st.lock ? (st.lock.locked ? "locked" : "unlocked") : null,
      p.posture ? `${p.posture} (${p.activePanel} panel active)` : p.activePanel ? `${p.activePanel} panel` : null,
      p.heldOrientation ? `held ${p.heldOrientation}` : null,
      guest && typeof (guest.hinge as { angle?: number } | null)?.angle === "number" ? `hinge ${(guest.hinge as { angle: number }).angle}° (guest)` : null,
      session ? (session.running ? "session running" : "session not answering") : "no session",
    ].filter(Boolean);
    return { outcome: { result: "passed", summary: parts.join(", "), data: { ...st, guest, session } } };
  });
}

// MARK: - Sessions

export async function sessionStart(device: string | undefined, opts: { allow?: string[]; activate?: boolean; idleSeconds?: number; log?: (s: string) => void }): Promise<OpResult> {
  return guarded("session start", device, { allow: opts.allow, activate: opts.activate }, async (target) => {
    // The MCP server records into its own run; the CLI gets a new run per session.
    const started = await startSession({ device: target.id, allow: opts.allow, idleSeconds: opts.idleSeconds, run: processRun, log: opts.log });
    const s = started.state;
    const health = await transportFor(s).health(5_000);
    const data: Record<string, unknown> = {
      device: s.kind === "physical" ? (target.label ?? "phone") : s.deviceId,
      kind: s.kind,
      allow: s.allow,
      readThrough: s.readThrough ?? [],
      ...(s.readThroughNote ? { readThroughNote: s.readThroughNote } : {}),
      reused: started.reused,
      built: started.built,
      installed: started.installed,
      startMs: started.startMs,
      xcode: s.xcodeVersion,
      runDir: s.runDir,
      health: health.body,
    };
    let evidence: Step["evidence"];
    if (opts.activate !== false) {
      const { reply } = await callRunner(s, "app", { action: "activate", bundleId: s.allow[0] }, { mutating: true });
      if (!reply.body.ok) {
        return { outcome: { result: "failed", summary: `Runner up, but ${s.allow[0]} didn't come to the front: ${reply.body.error?.message}`, data: { ...data, activate: reply.body } } };
      }
      noteActiveApp(s.deviceId, s.allow[0]);
      data.generation = reply.body.generation;
      data.snapshot = reply.body.snapshot;
      evidence = { snapshot: new Run(s.runDir).save("snapshots", `start-s${reply.body.generation}.txt`, String(reply.body.snapshot)) };
    }
    return {
      outcome: { result: health.body?.ok ? "passed" : "failed", summary: sessionStartSummary(s, started, opts.activate !== false), data },
      evidence,
    };
  });
}

/**
 * session start's summary. It says why readThrough is off or narrowed when the config lists it
 * (the MCP server has no progress log to say it in; review S-b, 2026-11-29).
 */
export function sessionStartSummary(
  s: Pick<SessionState, "kind" | "foldable" | "allow" | "readThroughNote">,
  started: { reused: boolean; startMs: number; ended?: string },
  activated: boolean,
): string {
  return `${started.reused ? "Reused" : "Started"} the runner on ${deviceWords(s)} in ${Math.round(started.startMs / 1000)} s; health read back` +
    (activated ? `; ${s.allow[0]} in front` : "") + (started.ended ? `; ${started.ended}` : "") +
    (s.readThroughNote ? `; ${s.readThroughNote}` : "");
}

export async function sessionStop(device?: string): Promise<OpResult> {
  const started = Date.now();
  let target: Target;
  try {
    target = await resolveTarget(device);
  } catch (err) {
    return finish(runFor(null), "session stop", null, {}, started, failure(err));
  }
  const s = readSession(target.id);
  const run = s && existsSync(s.runDir) ? new Run(s.runDir) : runFor(target);
  let outcome: Omit<OpResult, "run" | "step">;
  try {
    const r = await stopSession(target.id);
    outcome = r.stopped
      ? { result: "passed", summary: `Stopped (${r.how}) in ${r.ms} ms; the port no longer answers`, data: { ...r } }
      : r.how === "no session"
        ? { result: "not-run", summary: `No session on ${deviceWords(target)}.`, data: { ...r } }
        : { result: "failed", summary: `Not stopped: ${r.how}.`, data: { ...r } };
  } catch (err) {
    outcome = failure(err);
  }
  const result = finish(run, "session stop", target, {}, started, outcome);
  if (s) {
    run.writeMeta({ ...run.meta(), endedAt: new Date().toISOString() });
    const r = run.writeReport();
    result.data = { ...result.data, report: r.markdown, totals: r.totals };
    // A session that could read the share sheet's own process: its snapshots may hold the people
    // the sheet suggests, so its own run folder (runFor kept every step there), and only that,
    // goes as soon as its result is written (owner, 2026-11-28; review M1). The totals and every
    // step's summary were already returned to the caller.
    if ((s.readThrough ?? []).length) {
      if (outcome.result === "passed") {
        result.data = { ...result.data, report: null, runDeleted: forgetRun(s.runDir) };
        result.summary += result.data.runDeleted ? "; the run folder was deleted (the session could read the share sheet's process)" : "; the run folder couldn't be deleted: delete it by hand";
      } else {
        result.summary += "; the run folder may hold the people the share sheet suggests: delete it once the session has ended";
      }
    }
  }
  return result;
}

export { forgetRun };

export async function sessionStatus(device?: string): Promise<OpResult> {
  return guarded("session status", device, {}, async (target) => {
    const s = readSession(target.id);
    if (!s) return { outcome: { result: "not-run", summary: `No session on ${deviceWords(target)}.`, data: {} } };
    const health = await transportFor(s).health(5_000).then((r) => r.body, (e: Error) => ({ ok: false, error: e.message }));
    const { token: _token, owner: _owner, host: _host, deviceName: _name, deviceId, destinationId, ...visible } = s;
    // A phone is named by its config label; a simulator's UDID is fine to show.
    Object.assign(visible, s.kind === "physical" ? { device: target.label ?? "phone" } : { deviceId, destinationId });
    return {
      outcome: {
        result: health?.ok ? "passed" : "failed",
        summary: health?.ok ? `Runner answering (busy: ${health.busy})` : `Runner not answering: ${health?.error}`,
        data: { ...visible, health, xcodebuildAlive: pidAlive(s.xcodebuildPid) },
      },
    };
  });
}

// MARK: - Runner commands

/**
 * A step refused because the session's app isn't in front, with how it clears: which app this
 * session acts on, how to act on another (`app activate`, or a new session started for it), and
 * that a system screen in front is the person's to close.
 */
export function notInFront(summary: string, allow: string[]): string {
  const app = summary.match(/(\S+) is(?: not|n't) in front/)?.[1];
  const others = allow.filter((id) => id !== app);
  return `${summary} This session acts on ${app ?? allow[0] ?? "the app it was started for"}: bring it to the front with app activate${app ? ` ${app}` : ""}. ` +
    (others.length
      ? `To act on another app, app activate <bundle id> (this session allows ${others.join(", ")}), or stop this session, then session start --allow <bundle id>.`
      : "To act on another app, stop this session, then session start --allow <bundle id>.") +
    " If a system screen is in front instead (a call, Siri, the App Switcher), it is the person's to close.";
}

/**
 * A runner reply's verdict for a session step: the judge's, read as locked when the phone is
 * locked (a person's job, never a failure; nothing else is advised), and with how it clears when
 * the session's app isn't in front.
 */
export function stepVerdict(command: string, reply: Record<string, any>, opts: { locked: boolean; allow: string[] }): { result: StepResult; summary: string } {
  const verdict = judge(command, reply);
  if (opts.locked && verdict.result !== "passed") return { result: "blocked", summary: `The phone is locked (${verdict.summary}). Unlock it: duobridge await-human unlock` };
  if (!reply.ok && reply.error?.code === "not-frontmost" && command !== "app") return { ...verdict, summary: notInFront(verdict.summary, opts.allow) };
  return verdict;
}

const MUTATING = new Set(["tap", "double-tap", "long-press", "swipe", "scroll", "type", "press", "app", "alert", "shutdown"]);

/** Judges a runner reply: passed only with a read-back that confirms something happened. */
export function judge(command: string, body: Record<string, any>): { result: StepResult; summary: string } {
  if (!body.ok) {
    const code = body.error?.code ?? "error";
    const message = body.error?.message ?? "the runner refused";
    // Blocked: it could not be tried because something is in the way (a system alert, a sheet,
    // an overlay, a notification, an app not in front), or the allowlist or the phone's rule for
    // passwords and money refuses it. A request that is itself unsafe (an edge gesture) is failed.
    // A touch aimed at an element that is still moving, or whose point reaches something else
    // (wrong-element: the runner's check before every touch by ref or label), isn't sent.
    const blocked = ["not-frontmost", "system-alert", "system-overlay", "not-allowed", "covered", "unauthorized", "notification", "not-authorized", "moving", "wrong-element"].includes(code);
    // Nothing confirms either way: the system didn't answer (a read of the permission, a post, a
    // SpringBoard query; a stuck runner is normally restarted by callRunner before this is seen).
    const inconclusive = ["permission-unknown", "notify-no-answer", "runner-stuck"].includes(code);
    // These say what happened in words already ("no back control found …", "home had no effect …").
    const plain = ["no-back-control", "no-effect", "system-overlay", "app-left-front", "notification", "covered", "not-authorized", "permission-unknown", "notify-no-answer", "runner-stuck", "wrong-element"].includes(code);
    return { result: blocked ? "blocked" : inconclusive ? "inconclusive" : "failed", summary: plain ? message : `${code}: ${message}` };
  }
  const action = body.action as Record<string, any> | undefined;
  // Which way a touch found its element: said only when it is the share sheet's own process.
  const route = action?.route === "share-sheet-process" ? "(the share sheet read through its own process) " : "";
  const target = action?.ref ? `${action.ref} ${route}` : action?.point ? `(${action.point.join(",")}) ` : "";
  switch (command) {
    case "snapshot":
      return { result: "passed", summary: `read s${body.generation}: ${body.shown} shown of ${body.elements} elements in ${body.readMs} ms` };
    case "info":
      return { result: "passed", summary: "read the runner's view of the device" };
    case "app":
      if (body.action === "open") return { result: "passed", summary: `${body.bundleId} opened the link and is ${body.state} (read back)` };
      if (body.action === "background") return { result: "passed", summary: `${body.bundleId} is ${body.state}, ${body.front} in front (read back)` };
      return { result: "passed", summary: `${body.bundleId} is ${body.state} (read back)` };
    case "wait": {
      const met = body.status === "met";
      return { result: met ? "passed" : "failed", summary: `${body.condition}: ${met ? "met" : "timed out"} after ${body.waitedMs} ms${body.rule ? ` (${body.rule})` : ""}` };
    }
    case "alert":
      if (body.tapped) {
        const what = body.alert?.kind === "sheet" ? "sheet over the app" : `${body.source} alert`;
        return { result: body.alertGone ? "passed" : "failed", summary: `tapped "${body.tapped}" in the ${what}; ${body.alertGone ? "it closed" : "it is still showing"}` };
      }
      return { result: "passed", summary: `${(body.alerts ?? []).length} alert(s) showing` };
    case "screenshot":
      if (!(body.bytes > 0)) return { result: "failed", summary: "the capture is empty" };
      if (body.screens > 1 && body.matchedWindow !== true) {
        return { result: "inconclusive", summary: `captured screen ${body.screen} of ${body.screens}, but no screen matches the app's window: it may be the dark panel` };
      }
      return { result: "passed", summary: `captured screen ${body.screen} of ${body.screens}: ${body.width}×${body.height}` };
    case "notify":
      if ("showing" in body) return { result: body.showing ? "passed" : "failed", summary: body.showing ? "our banner is on screen" : "our banner is not on screen" };
      if ("authorization" in body) return { result: body.authorization === "authorized" ? "passed" : "inconclusive", summary: `notifications for the runner: ${body.authorization}` };
      return { result: "passed", summary: body.posted ? `posted ${body.posted}` : body.cleared ? `cleared ${body.cleared}` : "asked for permission (answered on the phone)" };
    default: {
      // An action after which the app is no longer in front (it crashed, or something took over) failed.
      if (typeof body.state === "string" && body.state !== "foreground" && !(command === "press" && body.action?.key === "home")) {
        const gone = body.state === "notRunning";
        return {
          result: "failed",
          summary: `${command} ${target}ran, then ${body.bundleId} ${gone ? "is no longer running (did it crash? see crashes)" : `left the foreground (${body.state})`}`,
        };
      }
      const counts = body.counts ? Object.entries(body.counts).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ") : "";
      // A sheet or alert that came up over the app after the action (the system's "Save Password?",
      // say) leads the summary: the touch landed before it existed, and it now takes every touch.
      const cameUp = body.cameUp?.line ? `a ${body.cameUp.kind ?? "sheet"} came up over the app: ${body.cameUp.line}; ` : "";
      // A keyboard left up that no element has the focus of takes no keys (the iOS 27.1 Duo
      // simulator after a Return typed into the app, 2026-11-29): said first, and without an
      // expect such a step isn't passed.
      const keyboard = body.keyboardWithoutFocus ? "a keyboard is left on screen with no field focused (its keys may do nothing; tap a field to give it one); " : "";
      const lead = cameUp + keyboard;
      const unlessKeyboard = (v: { result: StepResult; summary: string }) => (keyboard && v.result === "passed" ? { ...v, result: "inconclusive" as StepResult } : v);
      if (body.expect) {
        const met = body.expect.status === "met";
        return { result: met ? "passed" : "failed", summary: `${lead}${command} ${target}then ${body.expect.condition}: ${met ? "met" : "not met"}` };
      }
      const readBack = action?.readBack as Record<string, any> | undefined;
      if (command === "type" && readBack) {
        const typed = typeReadBack(readBack);
        return unlessKeyboard({ result: typed.result, summary: `${lead}type ${target}${typed.summary}` });
      }
      // A touch through the share sheet's process changes the sheet whatever it landed on, a
      // person's cell included: only expect tells what opened (review S4, 2026-11-29).
      if (action?.route === "share-sheet-process") {
        return {
          result: "inconclusive",
          summary: `${lead}${command} ${target}landed in the share sheet; the screen ${body.changed ? "changed" : "didn't change"}, but what opened wasn't identified; pass expect with an element of what should open`,
        };
      }
      // The counts only: the diff's lines name elements, and a summary goes everywhere (review M2).
      if (body.changed) return unlessKeyboard({ result: "passed", summary: `${lead}${command} ${target}read back: ${counts || "changed"}` });
      return { result: "inconclusive", summary: `${lead}${command} ${target}ran, but nothing on screen changed; pass expect to check for a specific outcome` };
    }
  }
}

/**
 * What a type step reports when no `expect` was given, from the runner's read-back of the field
 * (lengths only; what was typed is never in it). Passed only when the field reads exactly what it
 * should; keys lost or old text left after a replace failed; anything else inconclusive.
 */
export function typeReadBack(r: Record<string, any>): { result: StepResult; summary: string } {
  const lengths = `${r.read ?? "?"} of ${r.wanted ?? "?"} characters`;
  const secure = r.secure ? " (secure field: length only)" : "";
  switch (r.status) {
    case "exact":
      return { result: "passed", summary: `read back: the field reads what it should (${r.wanted} characters)${secure}` };
    case "short":
      return { result: "failed", summary: `read back: the field holds fewer characters than it should (${lengths}): keys were lost${secure}` };
    case "old-text":
      return { result: "failed", summary: `read back: old text is still in the field after the replace (${lengths})${secure}` };
    case "different":
      return {
        result: "inconclusive",
        summary: `read back: the field reads differently from what was typed (${lengths}); the keyboard or the app may have changed it${secure}`,
      };
    case "unreadable":
      return { result: "inconclusive", summary: "read back: the field couldn't be read (it isn't on screen any more)" };
    default:
      return { result: "inconclusive", summary: "read back: no field could be identified to read back" };
  }
}

/** Sends one command to the device's runner and records the result with its evidence. */
export async function runner(device: string | undefined, command: string, body: Record<string, unknown> = {}): Promise<OpResult> {
  // What the run keeps of the arguments; typed text is decided once the runner says what the field was.
  const recorded: Record<string, unknown> = { ...body };
  const withhold = Boolean(body.withhold) || Boolean(loadConfig().withholdTypedText);
  delete body.withhold;
  if (command === "type") recorded.text = typedTextForRecord(body.text, { secure: null, withhold });
  return guarded(command, device, recorded, async (_target, getRun) => {
    const { state } = await requireSession(device);
    // Launching an app or scrolling far can take minutes on a loaded Mac; waits get their own timeout.
    let timeoutMs =
      command === "app" || command === "scroll" ? 300_000 : command === "wait" ? (Number(body.timeout ?? 5) + 60) * 1000 : 120_000;
    // scripts/e2e-faults.mjs shortens it on a simulator, to see a hung runner found and restarted.
    if (process.env.DUOBRIDGE_E2E === "1" && state.kind === "simulator" && Number(process.env.DUOBRIDGE_E2E_CALL_TIMEOUT_S) > 0) {
      timeoutMs = Number(process.env.DUOBRIDGE_E2E_CALL_TIMEOUT_S) * 1000;
    }
    // scripts/e2e-share-sheet.mjs reads a simulator's share sheet as a phone shows it ("process":
    // the sheet dropped from the app's tree, so it is read through its own process when the
    // session's readThrough allows that). The runner honours it only on a simulator whose session
    // has the test hooks.
    if (process.env.DUOBRIDGE_E2E === "1" && state.kind === "simulator" && process.env.DUOBRIDGE_E2E_SHARE_ROUTE) {
      body = { ...body, shareRoute: process.env.DUOBRIDGE_E2E_SHARE_ROUTE };
    }
    const call = await callRunner(state, command, body, {
      mutating: MUTATING.has(command) && body.action !== "list" && body.action !== "state",
      timeoutMs,
    });
    const reply = call.reply.body as Record<string, any>;
    if (command === "type") {
      const secure = typeof reply.action?.secure === "boolean" ? reply.action.secure : null;
      recorded.text = typedTextForRecord(body.text, { secure, withhold });
      // Withheld (or secure) text is masked in what comes back and what the run keeps, too.
      if ((withhold || secure !== false) && typeof body.text === "string" && body.text.length) {
        for (const key of ["snapshot", "diff"]) if (typeof reply[key] === "string") reply[key] = maskText(reply[key], body.text);
        // An error's own words too (the runner's carry lengths only; this is for any that don't).
        if (typeof reply.error?.message === "string") reply.error.message = maskText(reply.error.message, body.text);
      }
    }
    // A locked phone is a person's job, never a failure of the step.
    const locked = judge(command, reply).result !== "passed" && call.state.kind === "physical" && (await phoneLocked(call.state.deviceId));
    const verdict = stepVerdict(command, reply, { locked, allow: call.state.allow });
    if (command === "app" && reply.ok) {
      if (body.action === "activate" || body.action === "launch" || body.action === "open") noteActiveApp(call.state.deviceId, reply.bundleId);
      else if (body.action === "terminate") noteActiveApp(call.state.deviceId, null);
    }
    const run = getRun();
    const seq = run.steps().length + 1;
    const evidence: Step["evidence"] = {};
    if (typeof reply.snapshot === "string") evidence.snapshot = run.save("snapshots", `${seq}-${command}-s${reply.generation ?? "x"}.txt`, reply.snapshot);
    if (typeof reply.diff === "string") evidence.diff = run.save("snapshots", `${seq}-${command}-diff.txt`, reply.diff);
    let data: Record<string, unknown> = { ...reply };
    if (typeof reply.base64 === "string") {
      const file = run.save("screenshots", `${seq}-runner-screen${reply.screen ?? 0}.${reply.format === "jpeg" ? "jpg" : "png"}`, Buffer.from(reply.base64, "base64"));
      evidence.screenshot = file;
      delete data.base64;
      data = { ...data, path: run.path(file) };
    }
    if (call.recovered) data.recovered = `The runner was restarted first (${call.recovered}).`;
    return { outcome: { ...verdict, data }, evidence: Object.keys(evidence).length ? evidence : undefined };
  });
}

// MARK: - Host-side app commands

/** Bundle ids host-side commands may launch or terminate: the session's allowlist, else the default. */
async function allowedApps(target: Target): Promise<string[]> {
  const s = readSession(target.id);
  if (s) return s.allow;
  return sessionAllowlist(undefined).allow;
}

/** Every occurrence of `text` replaced by dots of the same length. */
export function maskText(where: string, text: string): string {
  return text ? where.split(text).join("•".repeat(text.length)) : where;
}

/** Loader and injection variables an app launch must never carry. */
export const FORBIDDEN_ENV = /^(SIMCTL_CHILD_)?(DYLD_|LD_|__XPC_DYLD_|__XPC_LD_|MallocStackLogging|NSZombie|OBJC_)/i;

/** Builds (or reuses) the runner and demo app for a device; on a phone, reads the signing back. Installs nothing. */
export async function build(device: string | undefined): Promise<OpResult> {
  return guarded("build", device, {}, async (target) => {
    const config = loadConfig();
    const xcode = await xcodeFor(target.osVersion, config);
    const b = await ensureRunnerBuild(xcode, target.kind === "physical" ? "device" : "simulator", config);
    const signing = b.signing ?? [];
    const unsigned = signing.filter((s) => !s.valid || !s.profile);
    const result: StepResult = target.kind === "physical" && unsigned.length > 0 ? "failed" : "passed";
    return {
      outcome: {
        result,
        summary:
          `${b.built ? "Built" : "Reused"} the runner and demo app with Xcode ${xcode.version} for ${b.platform}s` +
          (signing.length ? `; signing read back: ${signing.map((s) => `${s.app} ${s.valid ? "valid" : "INVALID"} (${s.profile ?? "no profile"})`).join(", ")}` : ""),
        data: { dir: b.dir, xcode: xcode.version, bundleIds: b.bundleIds, built: b.built, ms: b.buildMs, signing },
      },
    };
  });
}

export async function install(device: string | undefined, appPath?: string): Promise<OpResult> {
  return guarded("install", device, { app: appPath }, async (target) => {
    const config = loadConfig();
    const xcode = await xcodeFor(target.osVersion, config);
    let path = appPath ? resolve(appPath) : undefined;
    let bundleId: string;
    let key: string;
    if (!path) {
      const build = await ensureRunnerBuild(xcode, target.kind === "physical" ? "device" : "simulator", config);
      path = build.demoApp;
      bundleId = build.bundleIds.demo;
      key = build.dir;
    } else {
      const r = await proc("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(path, "Info.plist")]);
      if (r.code !== 0) throw new Error(`${path} isn't an app bundle (no CFBundleIdentifier).`);
      bundleId = r.stdout.trim();
      key = `${path}@${statSync(path).mtimeMs}`;
    }
    if (target.kind === "simulator" && target.state !== "Booted") throw new BlockedError("The simulator isn't booted.");
    const did = await ensureInstalled(target, path, bundleId, xcode.developerDir, key);
    const present =
      target.kind === "simulator"
        ? (await proc("xcrun", ["simctl", "get_app_container", target.id, bundleId])).code === 0
        : (await dctl.installedApps(target.id, bundleId)).length > 0;
    return {
      outcome: {
        result: present ? "passed" : "failed",
        summary: `${bundleId} ${did ? "installed" : "already installed (same build)"}; ${present ? "found on the device afterwards" : "NOT found afterwards"}`,
        data: { bundleId, path, installed: did },
      },
    };
  });
}

export async function launch(
  device: string | undefined,
  bundleId: string,
  opts: { args?: string[]; env?: Record<string, string>; console?: boolean },
): Promise<OpResult> {
  return guarded("launch", device, { bundleId, ...opts }, async (target, getRun) => {
    const run = getRun();
    const allow = await allowedApps(target);
    if (!allow.includes(bundleId)) throw new BlockedError(`${bundleId} isn't in the allowlist (${allow.join(", ")}).`);
    const bad = Object.keys(opts.env ?? {}).filter((k) => FORBIDDEN_ENV.test(k));
    if (bad.length) throw new BlockedError(`These environment variables load or inject code and are refused: ${bad.join(", ")}.`);
    mkdirSync(join(run.dir, "logs"), { recursive: true, mode: 0o700 });
    const logRel = `logs/${bundleId}.log`;
    const logPath = run.path(logRel);
    if (target.kind === "simulator") {
      const fd = openSync(logPath, "a");
      const env: Record<string, string> = { SIMCTL_CHILD_OS_ACTIVITY_DT_MODE: "YES", SIMCTL_CHILD_NSUnbufferedIO: "YES" };
      for (const [k, v] of Object.entries(opts.env ?? {})) env[`SIMCTL_CHILD_${k}`] = v;
      const child = spawn("xcrun", ["simctl", "launch", "--console-pty", "--terminate-running-process", target.id, bundleId, ...(opts.args ?? [])], {
        detached: true,
        stdio: ["ignore", fd, fd],
        env: { ...process.env, ...env },
      });
      child.unref();
      closeSync(fd);
      const until = Date.now() + 60_000;
      let pid = 0;
      while (Date.now() < until && !pid) {
        const m = readFileSync(logPath, "utf8").match(new RegExp(`${bundleId.replace(/\./g, "\\.")}: (\\d+)`));
        if (m) pid = Number(m[1]);
        else await sleep(250);
      }
      const alive = pidAlive(pid);
      return {
        outcome: {
          result: alive ? "passed" : "failed",
          summary: alive ? `${bundleId} running as pid ${pid}; console in ${logRel}` : `${bundleId} didn't start (see ${logRel})`,
          data: { pid, console: logPath },
        },
        evidence: { files: [logRel] },
      };
    }
    const r = await dctl.launch(target.id, bundleId, { args: opts.args, env: opts.env, consoleLog: opts.console === false ? undefined : logPath });
    // Read back: the app's process is on the device.
    // Matched in memory by the app's bundle folder; the phone's process list is never stored.
    const appFolder = (await dctl.installedApps(target.id, bundleId))[0]?.url?.match(/\/([^/]+\.app)\/?$/)?.[1] ?? null;
    const until = Date.now() + 60_000;
    let found: dctl.RunningProcess | undefined;
    while (Date.now() < until && !found && appFolder) {
      found = (await dctl.processes(target.id)).find((p) => p.executable.includes(`/${appFolder}/`));
      if (!found) await sleep(1_000);
    }
    return {
      outcome: {
        result: found ? "passed" : "inconclusive",
        summary: found ? `${bundleId} running as pid ${found.pid}` : `launched ${bundleId}, but its process wasn't found to confirm it`,
        data: { ...r, process: found ?? null, console: opts.console === false ? null : logPath },
      },
      evidence: opts.console === false ? undefined : { files: [logRel] },
    };
  });
}

export async function terminate(device: string | undefined, bundleId: string): Promise<OpResult> {
  const target = await resolveTarget(device).catch(() => null);
  if (target && readSession(target.id)) return runner(device, "app", { action: "terminate", bundleId });
  return guarded("terminate", device, { bundleId }, async (t) => {
    const allow = await allowedApps(t);
    if (!allow.includes(bundleId)) throw new BlockedError(`${bundleId} isn't in the allowlist (${allow.join(", ")}).`);
    if (t.kind === "simulator") {
      const r = await proc("xcrun", ["simctl", "terminate", t.id, bundleId]);
      return { outcome: { result: "inconclusive", summary: `simctl terminate exited ${r.code}; without a session nothing reads the app state back`, data: { code: r.code } } };
    }
    const appFolder = (await dctl.installedApps(t.id, bundleId))[0]?.url?.match(/\/([^/]+\.app)\/?$/)?.[1] ?? `${bundleId}.app`;
    const p = (await dctl.processes(t.id)).find((x) => x.executable.includes(`/${appFolder}/`));
    if (!p) return { outcome: { result: "passed", summary: `${bundleId} isn't running (read back from the process list)`, data: {} } };
    await dctl.terminate(t.id, p.pid);
    const still = (await dctl.processes(t.id)).some((x) => x.pid === p.pid);
    return { outcome: { result: still ? "failed" : "passed", summary: still ? `pid ${p.pid} is still running` : `pid ${p.pid} ended (read back)`, data: { pid: p.pid } } };
  });
}

// MARK: - Screenshots

/**
 * A screenshot saved with -o in a session that reads the share sheet's process lands outside the
 * run folder, so session stop doesn't delete it, and the picture may show the people the sheet
 * suggests (review S-a, 2026-11-29). The warning for its result; undefined otherwise.
 */
export function screenshotOutWarning(s: Pick<SessionState, "readThrough" | "runDir"> | null | undefined, out: string | undefined): string | undefined {
  if (!out || !s?.readThrough?.length) return undefined;
  const at = resolve(out);
  if (at.startsWith(s.runDir + "/")) return undefined;
  return `this session reads the share sheet, so the picture may show the people it suggests; ${at} is outside the run folder and isn't deleted at session stop: delete it yourself when done`;
}

/** Adds the -o warning, if any, to a screenshot's result. */
function warnOut<T extends { summary: string; data: Record<string, unknown> }>(r: T, s: Pick<SessionState, "readThrough" | "runDir"> | null | undefined, out: string | undefined): T {
  const warning = screenshotOutWarning(s, out);
  if (warning) {
    r.summary += `; warning: ${warning}`;
    r.data.warning = warning;
  }
  return r;
}

export async function screenshot(
  device: string | undefined,
  opts: { source?: "runner" | "host"; display?: "active" | "inner" | "outer" | "main"; format?: "png" | "jpeg"; out?: string },
): Promise<OpResult> {
  const target = await resolveTarget(device).catch(() => null);
  const source = opts.source ?? (target && readSession(target.id) ? "runner" : "host");
  if (source === "runner") {
    const r = await runner(device, "screenshot", { format: opts.format ?? "png" });
    if (opts.out && typeof r.data.path === "string") {
      copyFileSync(r.data.path, resolve(opts.out));
      r.data.path = resolve(opts.out);
      return warnOut(r, target ? readSession(target.id) : null, opts.out);
    }
    return r;
  }
  return guarded("screenshot (host)", device, opts, async (t, getRun) => {
    const run = getRun();
    const seq = run.steps().length + 1;
    if (t.kind === "simulator") {
      const out = opts.out ? resolve(opts.out) : run.path(`screenshots/${seq}-host-${opts.display ?? "active"}.png`);
      mkdirSync(join(run.dir, "screenshots"), { recursive: true });
      const shot = await simOps.screenshot(t.id, opts.display ?? "active", out);
      return {
        outcome: warnOut({ result: "passed", summary: `simctl capture of the ${shot.display.role} display: ${shot.width}×${shot.height}; ${shot.verified.join("; ")}`, data: { ...shot } }, readSession(t.id), opts.out),
        evidence: { screenshot: out.startsWith(run.dir) ? out.slice(run.dir.length + 1) : out },
      };
    }
    // A phone's screen can show anything: capture only the panel an allowlisted app is on, with
    // nothing of the system over it, checked right before and right after; anything else is discarded.
    let s = readSession(t.id);
    if (!s) throw new BlockedError("A host screenshot of a phone needs a running session, to confirm an allowlisted app is in front.");
    // What is in front, through the runner (a stuck runner restarted and asked once more; asked
    // twice without an answer, the capture isn't taken: CouldntTellError, inconclusive).
    const ask = async (command: string, body: Record<string, unknown>) => {
      const call = await callRunner(s!, command, body, { mutating: false, timeoutMs: 30_000 });
      s = call.state;
      return call.reply.body as { ok?: boolean; front?: string | null; overlay?: string | null; banner?: boolean } | undefined;
    };
    // No notification banner (ours or another app's) may end up in the picture: wait it out first.
    await ask("notify", { action: "settle" }).catch((e) => {
      if (e instanceof InterruptedError || e instanceof BlockedError) throw e;
      return undefined;
    });
    const guard = () => ask("guard", {}).catch((e) => {
      if (e instanceof InterruptedError) throw new CouldntTellError(`couldn't tell whether something was over the app (${e.message}); nothing was captured.`);
      if (e instanceof BlockedError) throw e;
      return undefined;
    });
    const before = await guard();
    if (!before?.ok || !before.front) throw new BlockedError("No allowlisted app is in front, so the phone's screen could show anything.");
    if (before.overlay) throw new BlockedError(`${before.overlay} is showing over the app; not capturing it.`);
    if (before.banner) throw new BlockedError("a notification is on screen; nothing was captured.");
    const disp = await dctl.displays(t.id);
    const panels = disp.panels.map((p) => ({ ...p, role: disp.panels.length === 1 ? "main" : p.primary ? "outer" : "inner" }));
    const panel = panels.find((p) => p.active) ?? (panels.length === 1 ? panels[0] : undefined);
    if (!panel) throw new Error(`No panel of ${deviceWords(t)} is active.`);
    const want = opts.display ?? "active";
    if (want !== "active" && want !== panel.role) throw new BlockedError(`The app is on the ${panel.role} panel; only that panel is captured.`);
    const rel = `screenshots/${seq}-host-${panel.role}.png`;
    mkdirSync(join(run.dir, "screenshots"), { recursive: true, mode: 0o700 });
    const out = opts.out ? resolve(opts.out) : run.path(rel);
    const started = Date.now();
    await dctl.screenshot(t.id, panel.uniqueId, out);
    // Couldn't tell what was in front afterwards: the capture goes.
    const after = await guard().catch((e) => {
      rmSync(out, { force: true });
      throw e;
    });
    const stillActive = (await dctl.displays(t.id)).panels.find((p) => p.uniqueId === panel.uniqueId)?.active ?? panels.length === 1;
    if (!after?.ok || after.front !== before.front || after.overlay || after.banner || !stillActive) {
      rmSync(out, { force: true });
      return {
        outcome: {
          result: "failed",
          summary: `discarded the capture: the screen changed while it was taken (${!stillActive ? "the panel changed" : after?.overlay ? `${after.overlay} appeared` : "the app left the front"})`,
          data: { before, after },
        },
      };
    }
    const sizeOut = await proc("sips", ["-g", "pixelWidth", "-g", "pixelHeight", out]);
    const w = Number(sizeOut.stdout.match(/pixelWidth: (\d+)/)?.[1] ?? 0);
    const h = Number(sizeOut.stdout.match(/pixelHeight: (\d+)/)?.[1] ?? 0);
    const sizes = [panel.bounds, panel.nativeSize].filter((s): s is [number, number] => Boolean(s));
    const matched = sizes.find(([a, b]) => (a === w && b === h) || (a === h && b === w));
    return {
      outcome: warnOut({
        result: w > 0 && matched ? "passed" : w > 0 ? "inconclusive" : "failed",
        summary: `devicectl capture of the ${panel.role} panel (${panel.name}): ${w}×${h} in ${Date.now() - started} ms; ` +
          (matched ? `matches its ${matched === panel.bounds ? "bounds" : "nativeSize"}` : `matches neither bounds ${panel.bounds?.join("×")} nor nativeSize ${panel.nativeSize?.join("×")}`),
        data: { path: out, width: w, height: h, panel } as Record<string, unknown>,
      }, s, opts.out),
      evidence: { screenshot: opts.out ? out : rel },
    };
  });
}

// MARK: - Logs and crashes

export async function logs(device: string | undefined, opts: { source?: "app" | "runner"; bundleId?: string; lines?: number; grep?: string }): Promise<OpResult> {
  return guarded("logs", device, opts, async (target, getRun) => {
    const run = getRun();
    const s = readSession(target.id);
    const lines = Math.min(Math.max(opts.lines ?? 50, 1), 2000);
    let file: string | undefined;
    if (opts.source === "runner") file = s?.logPath;
    else {
      const dir = join(run.dir, "logs");
      const candidates = existsSync(dir) ? readdirSync(dir).filter((n) => !opts.bundleId || n === `${opts.bundleId}.log`) : [];
      file = candidates.length ? join(dir, candidates.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)[0]) : undefined;
    }
    if (!file || !existsSync(file)) {
      return {
        outcome: {
          result: "not-run",
          summary: opts.source === "runner" ? "No runner log (no session)." : "No app console captured in this run; launch the app with `duobridge launch` to capture one.",
          data: {},
        },
      };
    }
    let text = readFileSync(file, "utf8").split("\n");
    if (opts.grep) {
      const re = new RegExp(opts.grep, "i");
      text = text.filter((l) => re.test(l));
    }
    return {
      outcome: { result: "passed", summary: `${Math.min(lines, text.length)} of ${text.length} lines from ${basename(file)}`, data: { file, lines: text.slice(-lines) } },
    };
  });
}

/** A simulator app's executable name (crash reports are named after it), from its Info.plist; null if unknown. */
export async function executableName(target: Target, bundleId: string): Promise<string | null> {
  const r = await proc("xcrun", ["simctl", "get_app_container", target.id, bundleId]);
  if (r.code !== 0) return null;
  const e = await proc("plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-", join(r.stdout.trim(), "Info.plist")]);
  return e.code === 0 ? e.stdout.trim() || null : null;
}

/** Whether a crash report (an .ips: a JSON header line, then the report) is this app's. */
export function crashIsFor(text: string, bundleId: string): boolean {
  const header = text.split("\n", 1)[0];
  try {
    const meta = JSON.parse(header) as { bundleID?: string };
    if (meta.bundleID) return meta.bundleID === bundleId;
  } catch {
    /* not an .ips header */
  }
  return text.includes(`"${bundleId}"`) || text.includes(`Identifier:          ${bundleId}`);
}

export async function crashes(device: string | undefined, opts: { bundleId?: string; since?: string }): Promise<OpResult> {
  return guarded("crashes", device, opts, async (target, getRun) => {
    const run = getRun();
    const s = readSession(target.id);
    const allow = await allowedApps(target);
    const bundleId = opts.bundleId ?? allow[0];
    if (!allow.includes(bundleId)) throw new BlockedError(`${bundleId} isn't in the allowlist (${allow.join(", ")}).`);
    const since = Date.parse(opts.since ?? s?.startedAt ?? new Date(Date.now() - 3600_000).toISOString());
    const sinceText = new Date(since).toISOString();
    const copied: string[] = [];
    let scanned = 0;
    let name: string | null = null;
    // A report counts only when the bundle id inside it is this app's.
    if (target.kind === "simulator") {
      // Simulator apps are Mac processes; their reports land in the Mac's own folder, named after
      // the executable, which the installed app's Info.plist gives.
      name = await executableName(target, bundleId);
      if (!name) {
        return { outcome: { result: "inconclusive", summary: `couldn't read ${bundleId}'s executable name (is it installed?), so its crash reports can't be told apart`, data: { bundleId } } };
      }
      const dir = join(homedir(), "Library", "Logs", "DiagnosticReports");
      const files = existsSync(dir) ? readdirSync(dir) : [];
      scanned = files.length;
      for (const f of files) {
        if (!f.toLowerCase().startsWith(name.toLowerCase()) || !/\.(ips|crash)$/.test(f)) continue;
        const full = join(dir, f);
        if (statSync(full).mtimeMs < since) continue;
        const text = readFileSync(full, "utf8");
        // This app, on this simulator (other simulators run the same apps).
        if (!crashIsFor(text, bundleId) || !text.includes(target.id)) continue;
        copied.push(run.save("crashes", f, text));
      }
    } else {
      // A phone: the executable name can't be read there, so every report since `since` is looked
      // at (staged in the private cache) and only this app's is kept. Undated ones can't be judged.
      const files = (await dctl.crashLogs(target.id)).filter((f) => /\.ips$/.test(f.path));
      const undated = files.filter((f) => !f.modified).length;
      const recent = files.filter((f) => f.modified && Date.parse(f.modified) >= since);
      scanned = recent.length;
      const staging = mkdtempSync(join(cacheDir(), "crashes-"));
      try {
        for (const f of recent) {
          const local = join(staging, basename(f.path));
          await dctl.copyCrashLog(target.id, f.path, local);
          const text = readFileSync(local, "utf8");
          rmSync(local, { force: true });
          if (!crashIsFor(text, bundleId)) continue;
          copied.push(run.save("crashes", basename(f.path), text));
        }
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
      if (!copied.length && undated) {
        return { outcome: { result: "inconclusive", summary: `no crash report for ${bundleId} among ${scanned} recent ones, but ${undated} have no date and couldn't be judged`, data: { bundleId, scanned, undated } } };
      }
    }
    return {
      outcome: {
        result: "passed",
        summary: copied.length ? `${copied.length} crash report(s) for ${bundleId} since ${sinceText}` : `no crash reports for ${bundleId} since ${sinceText} (${scanned} files checked)`,
        data: { process: name, bundleId, since: sinceText, files: copied.map((c) => run.path(c)), scanned },
      },
      evidence: copied.length ? { files: copied } : undefined,
    };
  });
}

// MARK: - People and reports

export async function humanStep(device: string | undefined, action: HumanAction, opts: { message?: string; timeoutS?: number; quiet?: boolean; log?: (s: string) => void }): Promise<OpResult> {
  return guarded("await-human", device, { action, message: opts.message, timeoutS: opts.timeoutS }, async (target) => {
    // A request this device can never show (upright on a phone with no hinge): answered at once, never a wait.
    const never = cannotBeDone(action, target);
    if (never) {
      const summary = `${never.charAt(0).toUpperCase()}${never.slice(1)}`;
      return { outcome: { result: "failed", summary, data: { route: "a person", action, asked: false } } };
    }
    const r = await awaitHuman(target, action, opts);
    const result: StepResult = r.status === "done-verified" ? "passed" : r.status === "blocked" ? "blocked" : "inconclusive";
    return {
      outcome: {
        result,
        summary: `${r.request} → ${r.status} after ${Math.round(r.waitedMs / 1000)} s (${r.checks.join("; ")})`,
        data: { ...r },
      },
    };
  });
}

export function report(runDir?: string): OpResult {
  const run = runDir ? new Run(resolve(runDir)) : Run.latest();
  if (!run || !existsSync(join(run.dir, "run.json"))) return { result: "not-run", summary: "No run found.", data: {} };
  const r = run.writeReport();
  const lines = readFileSync(r.markdown, "utf8");
  return {
    result: "passed",
    summary: `${r.steps} steps: ${Object.entries(r.totals).map(([k, n]) => `${n} ${k}`).join(", ")}`,
    data: { ...r, run: run.dir, preview: lines.split("\n").slice(0, 60).join("\n") },
    run: run.dir,
  };
}
