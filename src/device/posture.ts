import { DEVICE_ORIENTATIONS, VerificationError, type DeviceOrientation, type FoldResult, type RotateResult } from "../backend.js";
import { DEFAULT_COMMAND_TIMEOUT_S, withDeadline } from "../exec.js";
import * as simOps from "../ops.js";
import { awaitHuman, type HumanAction } from "./human.js";
import { guarded, type OpResult } from "./ops.js";
import type { StepResult } from "./runs.js";
import { deviceWords } from "./targets.js";

/**
 * One posture operation for every device. On a simulator DuoBridge moves the hinge or turns the
 * device and reads it back; on a phone the same request goes to the person holding it
 * (`await-human`), and the reading confirms it. Nothing ever sets a phone's hinge.
 */
export const POSTURE_ACTIONS = ["fold", "unfold", "half-open", "hinge", "rotate", "upright", "turn-back"] as const;
export type PostureAction = (typeof POSTURE_ACTIONS)[number];

export interface PostureOptions {
  /** hinge: the angle (0–180); half-open: defaults to 90. */
  angle?: number;
  /** rotate: portrait, landscape-left or landscape-right. */
  orientation?: DeviceOrientation;
  /** Simulator: the whole move's limit (default 180 s). Phone: how long to wait for the person. */
  timeoutS?: number;
  /** Phone: words added to the request. */
  message?: string;
  /** Phone: no Mac notification (the printed line, relay line and phone banner still go out). */
  quiet?: boolean;
  log?: (line: string) => void;
}

/** What a posture request means on a simulator: an angle or an orientation. */
export function simulatorMove(action: PostureAction, opts: PostureOptions): { angle: number } | { orientation: DeviceOrientation } {
  switch (action) {
    case "fold":
      return { angle: 0 };
    case "unfold":
      return { angle: 180 };
    case "half-open":
      return { angle: opts.angle ?? 90 };
    case "hinge":
      if (opts.angle === undefined || !(opts.angle >= 0 && opts.angle <= 180)) throw new VerificationError("hinge needs an angle from 0 to 180.");
      return { angle: opts.angle };
    case "upright":
      return { orientation: "landscape-left" };
    case "turn-back":
      return { orientation: "portrait" };
    case "rotate":
      if (!opts.orientation || !DEVICE_ORIENTATIONS.includes(opts.orientation)) {
        throw new VerificationError(`rotate needs an orientation: ${DEVICE_ORIENTATIONS.join(", ")}.`);
      }
      return { orientation: opts.orientation };
  }
}

/**
 * What the same request asks of a person. Within 10° of closed or flat is a fold or an unfold
 * (a hand can't hit 5°), as in the XCTest helper; landscape either way turns the inner display
 * upright, portrait turns it back.
 */
export function personAction(action: PostureAction, opts: PostureOptions): { action: HumanAction; message?: string } {
  const move = simulatorMove(action, opts);
  if ("angle" in move) {
    if (move.angle <= 10) return { action: "fold" };
    if (move.angle >= 170) return { action: "unfold" };
    return { action: "half-open", message: action === "half-open" && opts.angle === undefined ? undefined : `Aim for about ${Math.round(move.angle)}°` };
  }
  return { action: move.orientation === "portrait" ? "rotate-back" : "rotate-upright" };
}

/** The angle a person is asked to open the Duo to (a half-open), for the request window; else undefined. */
export function personAngle(action: PostureAction, opts: PostureOptions): number | undefined {
  if (personAction(action, opts).action !== "half-open") return undefined;
  const move = simulatorMove(action, opts);
  return "angle" in move ? Math.round(move.angle) : undefined;
}

export async function posture(device: string | undefined, action: PostureAction, opts: PostureOptions = {}): Promise<OpResult> {
  const args = { action, angle: opts.angle, orientation: opts.orientation, timeoutS: opts.timeoutS };
  return guarded(`posture ${action}`, device, args, async (target) => {
    if (target.kind === "simulator") {
      const move = simulatorMove(action, opts);
      const seconds = opts.timeoutS ?? (Number(process.env.DUOBRIDGE_TIMEOUT) || DEFAULT_COMMAND_TIMEOUT_S);
      try {
        const result = await withDeadline<FoldResult | RotateResult>(
          () => ("angle" in move ? simOps.fold(target.id, { angle: move.angle }) : simOps.rotate(target.id, move.orientation)),
          seconds * 1000,
          () => new VerificationError(`posture ${action} did not finish within ${seconds} s.`),
        );
        const what = "targetAngle" in result
          ? `hinge at ${result.angle}°, ${result.activeDisplay ?? "no"} display active`
          : `turned ${result.orientation}, UI ${result.layout ?? "?"}${result.uiFollowed ? "" : " (the UI didn't follow)"}`;
        return { outcome: { result: "passed", summary: `${what} on ${deviceWords(target)} (read back)`, data: { route: "simulator", ...result } } };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const details = err instanceof VerificationError ? err.details : {};
        return { outcome: { result: "failed", summary: message, data: { route: "simulator", error: message, details } } };
      }
    }
    if (!target.foldable && action !== "rotate" && action !== "turn-back" && action !== "upright") {
      return { outcome: { result: "failed", summary: `${deviceWords(target)} has no hinge; there is nothing to fold.`, data: { route: "a person" } } };
    }
    if (!target.foldable) {
      return {
        outcome: { result: "failed", summary: "Asking a person to turn a phone is built for the iPhone Duo only so far.", data: { route: "a person" } },
      };
    }
    const ask = personAction(action, opts);
    const message = [ask.message, opts.message].filter(Boolean).join(". ") || undefined;
    const r = await awaitHuman(target, ask.action, { message, angle: personAngle(action, opts), timeoutS: opts.timeoutS, quiet: opts.quiet, log: opts.log });
    const result: StepResult = r.status === "done-verified" ? "passed" : r.status === "blocked" ? "blocked" : "inconclusive";
    return {
      outcome: {
        result,
        summary: `${r.request} → ${r.status === "blocked" || r.status === "confirmed-by-person" ? `${r.status}: ${r.reading}` : `${r.reading}, seen after ${r.seconds} s`}`,
        data: { route: "a person", ...r },
      },
    };
  });
}
