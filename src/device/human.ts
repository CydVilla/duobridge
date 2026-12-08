import { loadConfig } from "./config.js";
import { proc, sleep } from "./proc.js";
import * as relay from "./relay.js";
import * as requestWindow from "./request-window.js";
import { callRunner, InterruptedError, readSession, RunnerDown, transportFor } from "./session.js";
import { deviceStatus, type DeviceStatus, type Target } from "./targets.js";
import { TransportError } from "./transport.js";

/** Physical things only a person can do to the phone. */
export const HUMAN_ACTIONS = [
  "fold", "unfold", "half-open", "rotate-upright", "rotate-back", "lock", "unlock",
  "allow-notifications", "plug-in", "unplug", "other",
] as const;
export type HumanAction = (typeof HUMAN_ACTIONS)[number];

/**
 * The requests' wording: one action, plain words, and what must stay true while doing it, said
 * first. These worded requests are what worked with a person holding an iPhone Duo. A turn says
 * "rotate the whole phone" and never a word that reads as bending it or standing it up: "so the
 * inner screen stands upright" was once taken as bending the open Duo like a laptop (2026-11-18).
 */
const PROMPTS: Record<HumanAction, string> = {
  fold: "Please fold the phone fully closed",
  unfold: "Please open the phone fully flat, like a tablet, and leave it there",
  "half-open": "Please open the phone part way (about 90°) and hold it there",
  "rotate-upright": "Please keep the phone fully open, flat like a tablet. Rotate the whole phone a quarter turn, from wide to tall. Don't bend it",
  "rotate-back": "Please keep the phone fully open, flat like a tablet. Rotate the whole phone a quarter turn back, from tall to wide. Don't bend it",
  lock: "Please lock the phone (press the side button once)",
  unlock: "Please unlock the phone",
  "allow-notifications": "On the phone, a prompt asks whether DuoBridgeRunner may send notifications: please tap Allow",
  "plug-in": "Please connect the phone to this Mac with a USB cable",
  unplug: "Please unplug the phone's USB cable (it stays on Wi-Fi)",
  other: "",
};

export interface HumanResult {
  /**
   * done-verified: observed. opened-only: an unfold seen as opened (inner screen active) where
   * the hinge can't be read, so flatness is unknown. confirmed-by-person: only the person's word.
   * blocked: not seen in time.
   */
  status: "done-verified" | "opened-only" | "blocked" | "confirmed-by-person";
  action: HumanAction;
  /** Exactly what the person was asked. */
  request: string;
  /** The reading that confirmed it (or the last reading, when blocked), in words. */
  reading: string;
  seconds: number;
  waitedMs: number;
  /** The relay line number (ASK|n), 0 without a relay file. */
  relay: number;
  /** How many times the runner answered that it posted the request on the phone (unanswered posts aren't counted). */
  phoneNotices: number;
  /** The banner on the phone, from every post's answer (see phoneBannerOf); never "posted" unless each post was answered so. */
  phoneBanner: ReturnType<typeof phoneBannerOf>;
  observed: Record<string, unknown>;
  checks: string[];
  /** Each restart of the runner while the person was asked, and why (empty when none). */
  restarts: string[];
}

/**
 * A phone that doesn't fold is only rotated: its own words, with no "open", "flat" or "bend".
 * "Sideways" is what a turn to landscape asks of it (in a test run); `await-human rotate-upright`
 * on it is answered at once instead (cannotBeDone).
 */
const PLAIN_TURNS: Partial<Record<HumanAction, string>> = {
  "rotate-back": "Please rotate the phone a quarter turn back, so it is tall (portrait)",
  "rotate-upright": "Please rotate the phone a quarter turn, so it is wide (landscape)",
};

/** A request in the agreed words: one action, plain words, what must stay true. */
export function requestText(action: HumanAction, target: { foldable: boolean; kind: string }, message?: string): string {
  const thing = target.foldable ? "the Duo" : target.kind === "physical" ? "the iPhone" : "the simulator";
  const words = (!target.foldable && PLAIN_TURNS[action]) || PROMPTS[action];
  return ([words.replace("the phone", thing), message ?? ""].filter(Boolean).join(". ") || "Please help with the phone") + ".";
}

/**
 * Why a request can never be done on this device, said at once instead of waiting for a person;
 * null when it can. A turn upright needs the Duo unfolded, which a phone with no hinge never is
 * (answered as `posture fold` on such a phone is: failed, saying it has no hinge).
 */
export function cannotBeDone(action: HumanAction, target: { foldable: boolean; kind: string }): string | null {
  if (!target.foldable && action === "rotate-upright") {
    return `${target.kind === "physical" ? "the phone" : "the simulator"} has no hinge; turning it upright needs the Duo unfolded, so nobody was asked.`;
  }
  return null;
}

/** A local macOS notification with a sound; no network. The message is an argument, never script. */
export async function notifyMac(message: string) {
  await proc(
    "osascript",
    ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "DuoBridge needs a hand" sound name "Glass"', "-e", "end run", message],
    { timeoutMs: 10_000 },
  );
}

/** A local dialog for requests the host can't observe; true when the person clicks Done. */
async function askPerson(message: string, timeoutS: number): Promise<boolean> {
  const r = await proc(
    "osascript",
    [
      "-e", "on run argv",
      "-e", `display dialog (item 1 of argv) with title "DuoBridge" buttons {"Can't", "Done"} default button "Done" giving up after ${timeoutS}`,
      "-e", "end run",
      message,
    ],
    { timeoutMs: (timeoutS + 10) * 1000 },
  );
  return r.code === 0 && /button returned:Done/.test(r.stdout) && !/gave up:true/.test(r.stdout);
}

/** A runner call's limit while a person waits: past it the runner's health is asked at once. */
export const REQUEST_CALL_MS = 20_000;
/** How long a runner restarted while a person waits may take to answer before the request ends. */
export const REQUEST_RESTART_MS = 120_000;

/**
 * The runner stopped answering while a person was asked and won't be brought back for this
 * request: it couldn't be restarted, or (`again`) it stopped again after the request's one restart.
 */
export class RunnerGone extends Error {
  constructor(
    message: string,
    readonly again = false,
  ) {
    super(message);
  }
}

/** How a call made while a person waits may recover: who hears of a restart, and whether one is still allowed. */
interface RequestCall {
  restarted?: (why: string) => void;
  /** False once this request has had its one restart. */
  allowRestart?: boolean;
}

/**
 * Calls the session's runner while a person is asked; null when there's no session or no answer
 * this time. A runner that is stuck or gone is restarted at once (callRunner), within
 * REQUEST_RESTART_MS, once per request, and `restarted` hears why; one that can't be (the restart
 * limit, a failed start), or that stops again after that one restart, throws RunnerGone, which
 * ends the request. Once DuoBridge is stopping, nothing restarts.
 */
async function runnerCall(target: Target, command: string, body: Record<string, unknown>, how: RequestCall = {}): Promise<Record<string, any> | null> {
  const answer = await runnerAnswer(target, command, body, how);
  return answer?.ok ? answer : null;
}

/** As runnerCall, but with the runner's answer as it came, a refusal included; null when there was none. */
async function runnerAnswer(target: Target, command: string, body: Record<string, unknown>, how: RequestCall = {}): Promise<Record<string, any> | null> {
  const restarted = how.restarted;
  const s = readSession(target.id);
  if (!s) return null;
  if (stopping) {
    const reply = await transportFor(s).call(command, body, 5_000).catch(() => null);
    return (reply?.body as Record<string, any> | undefined) ?? null;
  }
  // Every restart this call made, said once, from the session's own record (also one whose read
  // then failed): "<time> <reason>".
  const before = s.restarts.length;
  const note = () => {
    for (const entry of (readSession(target.id)?.restarts ?? []).slice(before)) restarted?.(entry.replace(/^\S+ /, ""));
  };
  try {
    const call = await callRunner(s, command, body, {
      mutating: false, timeoutMs: REQUEST_CALL_MS, restartTimeoutMs: REQUEST_RESTART_MS, noRestart: how.allowRestart === false, singleRestart: true,
    });
    note();
    return (call.reply.body as Record<string, any> | undefined) ?? null;
  } catch (err) {
    note();
    // Couldn't tell this time (the system didn't answer; a lost reply; another caller's command
    // ahead of this one): not yet.
    if (err instanceof InterruptedError || err instanceof TransportError) return null;
    throw new RunnerGone(err instanceof Error ? err.message : String(err), err instanceof RunnerDown);
  }
}

/** What became of one post of the request's banner, from the runner's answer (null: none came). */
export type PostOutcome = "posted" | "unconfirmed" | "refused" | "failed";

export function postOutcome(answer: Record<string, any> | null): PostOutcome {
  if (answer?.ok) return "posted";
  const code = answer?.error?.code;
  // No answer, or the system didn't answer the runner: whether it went up can't be told.
  if (!answer || ["notify-no-answer", "permission-unknown", "runner-stuck"].includes(code)) return "unconfirmed";
  return code === "not-authorized" ? "refused" : "failed";
}

/**
 * The request's banner on the phone, from every post: "posted" only when each one was answered
 * as posted; "unconfirmed" when any went unanswered (the request went out on the other channels
 * all the same, and nothing may treat the banner as shown); else "failed" or "not-allowed";
 * "off" when the phone wasn't asked to show it.
 */
export function phoneBannerOf(posts: PostOutcome[]): "off" | "posted" | "unconfirmed" | "failed" | "not-allowed" {
  if (!posts.length) return "off";
  if (posts.every((p) => p === "posted")) return "posted";
  if (posts.includes("unconfirmed")) return "unconfirmed";
  return posts.includes("failed") ? "failed" : "not-allowed";
}

/** The record's line for a banner that isn't plainly posted; null when it is (or wasn't asked for). */
export function phoneBannerLine(posts: PostOutcome[]): string | null {
  const state = phoneBannerOf(posts);
  const count = (o: PostOutcome) => posts.filter((p) => p === o).length;
  const others = "the printed line, the relay and the Mac notification went out";
  switch (state) {
    case "unconfirmed":
      return `the request's banner on the phone is unconfirmed: the system didn't answer ${count("unconfirmed")} of ${posts.length} posts (${others})`;
    case "failed":
      return `the request's banner on the phone wasn't posted: the system refused ${count("failed")} of ${posts.length} posts with an error (${others})`;
    case "not-allowed":
      return `the request's banner wasn't shown on the phone: the runner isn't allowed to post notifications (${others})`;
    default:
      return null;
  }
}

/**
 * The hinge as the runner reads it. `unreadable` is known before asking anything of the person
 * (no session, a runner built without XCUIHinge, an OS that doesn't report it); `missed` is a
 * reading that failed this time (a tunnel blip, a busy runner): it never confirms a request.
 */
export type HingeReading = { kind: "angle"; degrees: number } | { kind: "unreadable"; why: string } | { kind: "missed" };

export function hingeFromInfo(info: Record<string, any> | null, hasSession: boolean): HingeReading {
  if (!hasSession) return { kind: "unreadable", why: "no runner session" };
  if (!info) return { kind: "missed" };
  const h = info.hinge;
  if (typeof h?.degrees === "number") return { kind: "angle", degrees: h.degrees };
  if (h === null || h?.available === false) return { kind: "unreadable", why: h?.reason ?? "the runner has no hinge reading" };
  return { kind: "unreadable", why: "the hinge reports no angle on this OS" };
}

async function runnerHinge(target: Target, how: RequestCall = {}): Promise<HingeReading> {
  const hasSession = Boolean(readSession(target.id));
  return hingeFromInfo(hasSession ? await runnerCall(target, "info", {}, how) : null, hasSession);
}

/** What the request window is told of a request (its own feed only; no relay line changes). */
export function windowMeta(action: HumanAction, target: Target, opts: { angle?: number; timeoutS: number; quiet?: boolean }): requestWindow.AskMeta {
  return { kind: action, device: target, timeoutS: opts.timeoutS, quiet: opts.quiet, ...(action === "half-open" && typeof opts.angle === "number" ? { angle: opts.angle } : {}) };
}

/** Devices with a request showing on the phone from this process. */
export const waitingOn = new Set<string>();

/** Whether a signal during a wait ends the process (the CLI) or is left to its owner (the MCP server). */
let exitOnSignal = true;
export function leaveSignalsToCaller() {
  exitOnSignal = false;
}
export const signalsEndTheProcess = () => exitOnSignal;

/** Set when the process is shutting down: a wait in progress shows nothing more and ends. */
let stopping = false;
export function stopRequests() {
  stopping = true;
}

/** Clears a request left showing on the phone (an MCP server ending mid-request, say). */
export async function clearPhoneRequest(deviceId: string, timeoutMs = 20_000): Promise<void> {
  const s = readSession(deviceId);
  if (!s) return;
  await transportFor(s).call("notify", { action: "clear", id: NOTICE_ID }, timeoutMs).catch(() => null);
}

/** Whether the request shows on the phone too: phones by default, any device when asked to. */
function phoneNoticesOn(target: Target): boolean {
  const config = loadConfig();
  if (process.env.DUOBRIDGE_NOTIFY_ON_DEVICE === "1") return true;
  return target.kind === "physical" && config.notifyOnPhone !== false;
}

interface Verdict {
  ok: boolean;
  /** Each reading against what was asked. */
  checks: string[];
  /** The confirming reading in a few words, for the DONE line. */
  reading: string;
  /** A turn that reads right while the Duo is no longer flat: said to the person, never done. */
  turnedNotFlat?: boolean;
}

const angleText = (hinge: number | null) => (hinge === null ? "no hinge reading" : `${hinge}°`);

const NEEDS_HINGE: HumanAction[] = ["half-open", "fold", "unfold"];

/**
 * Whether the device now shows everything that was asked, from the host's own reading (and the
 * runner's hinge angle where it can read one). A different change (closing it when a turn was
 * asked for) is a mismatch, never done.
 */
export function satisfied(action: HumanAction, status: DeviceStatus, hinge: number | null, notices: string | null): Verdict {
  const p = status.posture;
  const panel = p.activePanel ?? "no";
  const inner = status.panels.find((x) => x.role === "inner");
  switch (action) {
    // The inner panel is already active at about 90°, so where the hinge can be read, the angle
    // decides: closed is 20° or less, flat is 150° or more (a hand's tolerance).
    case "fold":
      return {
        ok: p.posture === "folded" && (hinge === null || hinge <= 20),
        checks: [`${panel} panel active (want outer)`, hinge === null ? "hinge not readable: only the panel was checked" : `hinge ${hinge}° (want ≤ 20°)`],
        reading: `folded at ${angleText(hinge)}, cover panel active`,
      };
    case "unfold":
      return {
        ok: p.posture === "unfolded" && (hinge === null || hinge >= 150),
        checks: [`${panel} panel active (want inner)`, hinge === null ? "hinge not readable: only the panel was checked" : `hinge ${hinge}° (want ≥ 150°)`],
        reading: `open flat at ${angleText(hinge)}, inner panel active`,
      };
    case "half-open":
      return {
        ok: hinge !== null && hinge > 30 && hinge < 150,
        checks: [hinge === null ? "hinge not readable (needs a runner built with an Xcode that has XCUIHinge)" : `hinge ${hinge}° (want 30–150°)`],
        reading: `part open at ${angleText(hinge)}`,
      };
    // devicectl reports how the phone is held relative to the active panel (unfolded: the usual
    // book position reads landscape, upright reads portrait). The inner panel's own rotation
    // follows the UI; either one turning counts, and both are reported.
    // A turn of the open Duo keeps it flat: where the hinge can be read, 150° or more (a hand's
    // tolerance, as for an unfold). The inner panel is active from about 90°, so the panel alone
    // would take a Duo sagging to 120° as still open.
    case "rotate-upright": {
      const held = p.heldOrientation === "portrait" || p.heldOrientation === "portrait-upside-down";
      const turned = inner?.rotation === "rot0" || inner?.rotation === "rot180";
      const flat = hinge === null || hinge >= 150;
      return {
        ok: p.posture === "unfolded" && (held || turned) && flat,
        checks: [`posture ${p.posture} (want unfolded)`, `held ${p.heldOrientation ?? "unknown"} (want portrait)`, `inner panel ${inner?.rotation ?? "?"} (want rot0 or rot180)`,
          hinge === null ? "hinge not readable: flatness not checked" : `hinge ${hinge}° (want ≥ 150°: kept flat)`],
        reading: `upright: inner panel active, held ${p.heldOrientation ?? "?"}, panel ${inner?.rotation ?? "?"}${hinge === null ? "" : `, hinge ${hinge}°`}`,
        turnedNotFlat: p.posture === "unfolded" && (held || turned) && !flat,
      };
    }
    case "rotate-back": {
      const foldable = p.posture !== null;
      const held = foldable ? p.heldOrientation === "landscape-left" || p.heldOrientation === "landscape-right" : p.heldOrientation === "portrait";
      const turned = foldable && (inner?.rotation === "rot90" || inner?.rotation === "rot270");
      const flat = !foldable || hinge === null || hinge >= 150;
      return {
        ok: (!foldable || p.posture === "unfolded") && (held || turned) && flat,
        checks: [`posture ${p.posture}${foldable ? " (want unfolded)" : ""}`, `held ${p.heldOrientation ?? "unknown"}`, `inner panel ${inner?.rotation ?? "?"}`,
          ...(foldable ? [hinge === null ? "hinge not readable: flatness not checked" : `hinge ${hinge}° (want ≥ 150°: kept flat)`] : [])],
        reading: `turned back: ${p.posture ?? "one panel"}, held ${p.heldOrientation ?? "?"}, panel ${inner?.rotation ?? "?"}${hinge === null ? "" : `, hinge ${hinge}°`}`,
        turnedNotFlat: foldable && p.posture === "unfolded" && (held || turned) && !flat,
      };
    }
    case "lock":
      return status.lock
        ? { ok: status.lock.locked, checks: [`locked: ${status.lock.locked}`], reading: "locked" }
        : { ok: false, checks: ["this device has no lock"], reading: "no lock" };
    case "unlock":
      return status.lock
        ? { ok: !status.lock.locked, checks: [`locked: ${status.lock.locked}`], reading: "unlocked" }
        : { ok: true, checks: ["this device has no lock"], reading: "no lock to open" };
    case "allow-notifications":
      return { ok: notices === "authorized", checks: [`runner notifications: ${notices ?? "unknown"} (want authorized)`], reading: `notifications ${notices ?? "unknown"}` };
    case "plug-in":
    case "unplug": {
      const transport = status.connection?.transport ?? null;
      const wired = transport !== null && transport !== "localNetwork";
      return {
        ok: action === "plug-in" ? wired : transport === "localNetwork",
        checks: [`transport ${transport ?? "unknown"} (want ${action === "plug-in" ? "not localNetwork" : "localNetwork"})`],
        reading: `connected over ${transport ?? "unknown"}`,
      };
    }
    default:
      return { ok: false, checks: [], reading: "" };
  }
}

const NOTICE_ID = "duobridge-request";

/**
 * Asks a person to do something to the phone and confirms it by reading the device until it shows
 * the change or the timeout passes. The request goes out as a printed line, a relay line, a Mac
 * notification and (on a phone, by default) a banner on the phone, shown again every
 * `phoneReminderSeconds` while waiting. The session keeps running throughout.
 */
export async function awaitHuman(
  target: Target,
  action: HumanAction,
  opts: { message?: string; angle?: number; timeoutS?: number; pollMs?: number; quiet?: boolean; log?: (s: string) => void } = {},
): Promise<HumanResult> {
  const config = loadConfig();
  const timeoutS = Math.min(Math.max(opts.timeoutS ?? 180, 5), 1800);
  const thing = target.foldable ? "the Duo" : target.kind === "physical" ? "the iPhone" : "the simulator";
  relay.hideName(target.name, target.kind === "physical" ? "the phone" : "the simulator");
  const request = requestText(action, target, opts.message);
  // A runner that stopped answering is restarted at once and the wait goes on; each restart is
  // said in the result, and the notice goes up again on the new runner straight away.
  const restarts: string[] = [];
  let lastNotice = 0;
  const restarted = (why: string) => {
    restarts.push(why);
    lastNotice = 0;
    opts.log?.(`the runner stopped answering (${why}) and was restarted; still waiting for: ${request}`);
  };
  // One restart per request: after it, a runner that stops again ends the request.
  const how = (): RequestCall => ({ restarted, allowRestart: restarts.length === 0 });
  // Whether the hinge can be read is settled before asking; later, a missed reading only means "not yet".
  let hingeReadable: boolean | null = null;
  if (NEEDS_HINGE.includes(action) || (target.foldable && (action === "rotate-upright" || action === "rotate-back"))) {
    try {
      for (let attempt = 0; attempt < 3 && hingeReadable === null; attempt++) {
        const r = await runnerHinge(target, how());
        if (r.kind !== "missed") hingeReadable = r.kind === "angle";
        else await sleep(1_000);
      }
    } catch (err) {
      if (!(err instanceof RunnerGone)) throw err;
      // Nobody has been asked yet: the request doesn't go out at all.
      const why = `the runner isn't answering and couldn't be restarted (${err.message}); nobody was asked`;
      return { status: "blocked", action, request, reading: why, seconds: 0, waitedMs: 0, relay: 0, phoneNotices: 0, phoneBanner: "off", observed: {}, checks: [why], restarts };
    }
    // Three missed readings with a session: treat it as readable, so nothing is confirmed without one.
    hingeReadable ??= true;
  }
  const started = Date.now();
  opts.log?.(`waiting up to ${timeoutS} s for a person: ${request}`);
  const n = relay.ask(request.replace(/\.$/, ""), windowMeta(action, target, { ...opts, timeoutS }));
  if (!opts.quiet) await notifyMac(request);

  // The banner on the phone, shown again while the request waits (a banner lasts about 6 s).
  const reminderMs = Math.max(Number(process.env.DUOBRIDGE_REMINDER_SECONDS) || config.phoneReminderSeconds || 30, 5) * 1000;
  // `quiet` only silences the Mac; the phone still shows the request.
  const useNotices = phoneNoticesOn(target);
  // Each post's outcome. One the system didn't answer may still have gone up, so it is cleared too,
  // and it is never counted as shown.
  const posts: PostOutcome[] = [];
  // Stopped mid-wait (Ctrl-C), the request mustn't stay set on the phone. In the MCP server the
  // server's own handler ends the process (after stopping its sessions); here only the CLI exits.
  const onSignal = () => void clearPhoneRequest(target.id).finally(() => (exitOnSignal ? process.exit(130) : undefined));
  if (useNotices) {
    waitingOn.add(target.id);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, onSignal);
  }
  const showOnPhone = async () => {
    if (!useNotices || stopping) return;
    const outcome = postOutcome(await runnerAnswer(target, "notify", { action: "post", id: NOTICE_ID, title: "DuoBridge", text: request }, how()));
    posts.push(outcome);
    requestWindow.banner(n, outcome === "refused" ? "not-allowed" : outcome);
    // Also after a post that needed the runner restarted: it was posted again on the new one.
    lastNotice = Date.now();
  };
  type Outcome = Omit<HumanResult, "seconds" | "relay" | "phoneNotices" | "phoneBanner" | "request" | "action" | "waitedMs" | "restarts"> & { why?: string; timedOut?: boolean };
  const finish = async (res: Outcome): Promise<HumanResult> => {
    // The person hears first: the relay line goes out now, before anything is waited for.
    const waitedMs = Date.now() - started;
    const seconds = Math.round(waitedMs / 1000);
    if (res.status === "blocked") relay.blocked(n, res.why ?? `not seen within ${timeoutS} s; last reading: ${res.reading}`, res.timedOut);
    else relay.done(n, `${res.reading}, seen after ${seconds} s`, res.status === "done-verified" ? "done" : res.status);
    // A call the deadline overtook (a restart under way) ends on its own limits before the clear,
    // so no runner is left half-started.
    if (overtaken) await overtaken;
    // Clears the request on the phone; the runner waits for the banner to leave the screen. A
    // restarted runner clears what the old one posted (the same app and notice). When the process
    // is stopping, its own cleanup has cleared it already.
    const checks = [...res.checks];
    const tried = posts.length;
    const bannerLine = phoneBannerLine(posts);
    if (bannerLine) checks.push(bannerLine);
    if (useNotices && tried > 0 && runnerGone) {
      checks.push("the request may still show in Notification Center on the phone until DuoBridge's runner starts again (it clears it then), or until it is swiped away");
    } else if (useNotices && tried > 0 && !stopping) {
      const cleared = await runnerCall(target, "notify", { action: "clear", id: NOTICE_ID }, how()).catch((err: Error) => {
        checks.push(`the request may still show in Notification Center on the phone: the runner couldn't be restarted to clear it (${err.message})`);
        return null;
      });
      if (cleared && cleared.removed === false) checks.push("the request may still show in Notification Center on the phone: the notification service didn't answer the clear");
    }
    if (useNotices) {
      waitingOn.delete(target.id);
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(signal, onSignal);
    }
    if (restarts.length) checks.push(`the runner was restarted ${restarts.length === 1 ? "once" : `${restarts.length} times`} while waiting (${restarts.join("; ")})`);
    const { why: _why, timedOut: _timedOut, ...rest } = res;
    return { ...rest, checks, action, request, waitedMs, seconds, relay: n, phoneNotices: posts.filter((p) => p === "posted").length, phoneBanner: phoneBannerOf(posts), restarts };
  };
  /** The last reading, for a request that ends without one that confirms it. */
  let last: { status: DeviceStatus | null; hinge: number | null; verdict: Verdict | null; error?: string } = { status: null, hinge: null, verdict: null };
  /** The runner won't be brought back for this request: it ends now, blocked, saying so, with the last reading. */
  let runnerGone = false;
  const gone = (err: RunnerGone) => {
    runnerGone = true;
    const what = err.again
      ? `the runner stopped answering again after it was restarted during this request (${err.message}); it isn't restarted twice while a person waits`
      : `the runner stopped answering and couldn't be restarted (${err.message})`;
    const lastReading = last.verdict?.reading ?? "none";
    return finish({
      status: "blocked",
      reading: lastReading,
      why: `${what}; nothing can confirm the step; last reading: ${lastReading}`,
      observed: last.status ? summary(last.status, last.hinge) : {},
      checks: [...(last.verdict?.checks ?? []), what],
    });
  };
  // The request's own deadline bounds every wait inside it: a read the deadline overtakes (a
  // restart under way, a slow devicectl) ends the request then, blocked, saying so; the read is
  // left to finish on its own limits before the end (finish awaits it).
  let deadline = Number.POSITIVE_INFINITY;
  let overtaken: Promise<unknown> | null = null;
  let overtakenWhile = "";
  const sessionRestartsAtStart = readSession(target.id)?.restarts.length ?? 0;
  const restartsAtStart = restarts.length;
  const LATE = Symbol("late");
  const inTime = async <T>(what: string, work: Promise<T>): Promise<T | typeof LATE> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<typeof LATE>((done) => (timer = setTimeout(() => done(LATE), Math.max(0, deadline - Date.now()))));
    try {
      const r = await Promise.race([work, late]);
      if (r === LATE) {
        overtaken = work.catch(() => undefined);
        overtakenWhile = what;
      }
      return r;
    } finally {
      clearTimeout(timer);
    }
  };

  if (action === "other") {
    try {
      await showOnPhone();
    } catch (err) {
      if (!(err instanceof RunnerGone)) throw err;
    }
    const ok = await askPerson(request, timeoutS);
    return finish({
      status: ok ? "confirmed-by-person" : "blocked",
      reading: ok ? "the person said it's done (not observed)" : "no answer",
      observed: {},
      checks: [ok ? "the person clicked Done (not observed by DuoBridge)" : "no confirmation before the timeout"],
    });
  }

  deadline = started + timeoutS * 1000;
  let mismatchSaid = false;
  let notFlatSaid: { angle: number; at: number } | null = null;
  while (Date.now() < deadline && !stopping) {
    try {
      if (useNotices && Date.now() - lastNotice >= reminderMs && (await inTime("posting the request on the phone", showOnPhone())) === LATE) break;
      const status = await inTime("reading the device", deviceStatus(target));
      if (status === LATE) break;
      const reading = hingeReadable ? await inTime("reading the hinge", runnerHinge(target, how())) : null;
      if (reading === LATE) break;
      const hinge = reading?.kind === "angle" ? reading.degrees : null;
      const notices = action === "allow-notifications" ? await inTime("reading the permission", runnerCall(target, "notify", { action: "status" }, how())) : null;
      if (notices === LATE) break;
      const noticesState = notices?.authorization ?? null;
      const verdict = satisfied(action, status, hinge, noticesState);
      // A hinge that can be read but wasn't this time never confirms anything.
      if (hingeReadable && hinge === null) verdict.ok = false;
      last = { status, hinge, verdict };
      if (verdict.ok) {
        // Without a hinge reading an unfold is only seen as opened: never reported flat.
        if (action === "unfold" && hinge === null) {
          return finish({
            status: "opened-only",
            reading: "opened (inner screen active); whether it is flat can't be read on this OS",
            observed: summary(status, hinge),
            checks: [...verdict.checks, "opened, not confirmed flat: no hinge reading here"],
          });
        }
        return finish({ status: "done-verified", reading: verdict.reading, observed: summary(status, hinge), checks: verdict.checks });
      }
      // Closing the phone while a turn was asked for is a mismatch: say so once, keep waiting.
      if ((action === "rotate-upright" || action === "rotate-back") && status.posture.posture === "folded" && !mismatchSaid) {
        mismatchSaid = true;
        relay.reask(n, `${thing.charAt(0).toUpperCase()}${thing.slice(1)} was closed instead. Please open it fully again, flat like a tablet, and rotate the whole phone as asked`);
      }
      // Turned, but no longer flat: said in words (again when the angle moves 10° or 30 s later).
      if (verdict.turnedNotFlat && hinge !== null && (!notFlatSaid || Math.abs(notFlatSaid.angle - hinge) >= 10 || Date.now() - notFlatSaid.at >= 30_000)) {
        notFlatSaid = { angle: hinge, at: Date.now() };
        relay.reask(n, `Turned, but ${thing} is at ${Math.round(hinge)}°, not flat. Please open it fully again, flat like a tablet, and don't bend it`);
      }
    } catch (err) {
      if (err instanceof RunnerGone) return gone(err);
      // A tunnel blip while someone handles the phone isn't the end of the wait.
      last = { ...last, error: err instanceof Error ? err.message : String(err) };
    }
    await sleep(opts.pollMs ?? 1_000);
  }
  // Never silently: what the time ran out on, if it was a read still under way.
  const underWay = (readSession(target.id)?.restarts.length ?? 0) - sessionRestartsAtStart > restarts.length - restartsAtStart;
  const ranOut = overtaken
    ? `the time ran out while ${overtakenWhile}${underWay ? " and the runner was being restarted" : ""}`
    : null;
  const lastReading = last.verdict?.reading ?? last.error ?? "no reading";
  return finish({
    status: "blocked",
    reading: lastReading,
    why: ranOut ? `not seen within ${timeoutS} s: ${ranOut}; last reading: ${lastReading}` : undefined,
    timedOut: !stopping,
    observed: last.status ? summary(last.status, last.hinge) : { error: last.error },
    checks: [...(last.verdict?.checks ?? []), stopping ? "the wait ended: DuoBridge is shutting down" : ranOut ?? `not observed within ${timeoutS} s`],
  });
}

function summary(s: DeviceStatus, hinge: number | null) {
  return { ...s.posture, hinge, locked: s.lock?.locked ?? null, panels: s.panels.map((p) => `${p.role}:${p.active ? "active" : "inactive"}:${p.rotation}`) };
}
