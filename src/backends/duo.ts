import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_ORIENTATIONS,
  VerificationError,
  angleCheckFor,
  postureFor,
  type DeviceOrientation,
  type DeviceState,
  type DisplayInfo,
  type DisplayRole,
  type FoldResult,
  type OrientationState,
  type RotateResult,
} from "../backend.js";
import { FOLDABLE_DEVICE_TYPES, hostCapabilities } from "../capabilities.js";
import { run, sleep } from "../exec.js";
import { runHelper } from "../helper.js";
import type { SimDevice } from "../simctl.js";
import { SimctlBackend } from "./simctl.js";

const PANEL_SWITCH_TIMEOUT_MS = 20_000;
const STAGING_ANGLE = 170;
const ROTATION_TIMEOUT_MS = 6_000;

/**
 * How far each panel turns for each device orientation (observed on iOS 27.1). The inner panel
 * is mounted a quarter turn from the cover: held in portrait, the unfolded Duo shows a landscape
 * UI with the fold running down the middle; in landscape-left or landscape-right it shows a
 * portrait UI with the fold running across (the inner display held upright).
 */
const PANEL_ROTATION: Record<"inner" | "outer", Record<DeviceOrientation, string>> = {
  outer: { portrait: "rot0", "landscape-left": "rot270", "landscape-right": "rot90" },
  inner: { portrait: "rot90", "landscape-left": "rot0", "landscape-right": "rot180" },
};

/** The interface orientation SpringBoard reports for each panel rotation, on either panel. */
const INTERFACE_FOR_ROTATION: Record<string, string> = {
  rot0: "portrait",
  rot90: "landscape-right",
  rot180: "portrait-upside-down",
  rot270: "landscape-left",
};

/**
 * The iPhone Duo simulator. Folds by running a tiny helper inside the guest that posts the
 * HID event Device Hub's hinge slider sends, then verifies through two independent sources:
 * CoreMotion's angle inside the guest and devicectl's active-display report on the host.
 */
export class DuoBackend extends SimctlBackend {
  override readonly id = "duo-direct";

  override handles(device: SimDevice): boolean {
    return FOLDABLE_DEVICE_TYPES.includes(device.deviceTypeIdentifier);
  }

  async hingeAngle(device: SimDevice): Promise<number> {
    const reply = await runHelper(device.udid, ["get"]);
    if (!reply.ok || typeof reply.angle !== "number") {
      throw new VerificationError(`Could not read the hinge angle: ${reply.error ?? "no angle"}`, { reply });
    }
    return reply.angle;
  }

  /** Device and interface orientation, read in a fresh guest process. */
  async orientation(device: SimDevice): Promise<OrientationState> {
    const reply = await runHelper(device.udid, ["orientation"]);
    if (!reply.ok || typeof reply.orientation !== "string" || typeof reply.interface !== "string") {
      throw new VerificationError(`Could not read the orientation: ${reply.error ?? "no orientation"}`, { reply });
    }
    return { device: reply.orientation, interface: reply.interface };
  }

  override async state(device: SimDevice): Promise<DeviceState> {
    const base = await super.state(device);
    const booted = device.state === "Booted";
    const angle = booted ? await this.hingeAngle(device) : null;
    return {
      ...base,
      backend: this.id,
      foldable: true,
      hinge: angle === null ? null : { angle, posture: postureFor(angle) },
      orientation: booted ? await this.orientation(device) : null,
    };
  }

  /**
   * Turns the Duo by posting the event Device Hub's orientation control sends, then verifies:
   * CoreMotion's device orientation in the guest, the active panel's rotation on the host
   * (devicectl) and SpringBoard's interface orientation in the guest, and a capture of the
   * active panel whose width and height match that rotation.
   */
  async setOrientation(device: SimDevice, target: DeviceOrientation): Promise<RotateResult> {
    this.requireBooted(device);
    if (!DEVICE_ORIENTATIONS.includes(target)) {
      throw new VerificationError(`Orientation must be ${DEVICE_ORIENTATIONS.join(", ")}; got ${target}.`);
    }
    const verified: string[] = [];
    const warnings: string[] = [];

    // 1. Send, and wait inside the guest until CoreMotion reports the new device orientation.
    const reply = await runHelper(device.udid, ["rotate", target, "5"]);
    if (!reply.ok || reply.orientation !== target) {
      throw new VerificationError(`The simulator did not take orientation ${target}: ${reply.error ?? "mismatch"}`, {
        reply,
      });
    }
    verified.push(`CoreMotion reported ${reply.orientation} after sending ${target}`);

    const caps = await hostCapabilities();
    if (!caps.devicectlDisplays) {
      const state = await this.orientation(device);
      warnings.push("active display not checked: this Xcode's devicectl can't report displays");
      return {
        targetOrientation: target,
        orientation: state.device,
        interfaceOrientation: state.interface,
        activeDisplay: null,
        displayRotation: null,
        layout: null,
        uiFollowed: false,
        verified,
        warnings,
      };
    }

    // 2. Wait until the active panel has turned (devicectl, on the host) and SpringBoard's
    //    interface orientation (in the guest, fresh process) agrees with it.
    let active: DisplayInfo | undefined;
    let state: OrientationState;
    let want: string | null = null;
    const deadline = Date.now() + ROTATION_TIMEOUT_MS;
    for (;;) {
      active = (await this.displays(device)).find((d) => d.active);
      state = await this.orientation(device);
      want = active && active.role !== "main" ? PANEL_ROTATION[active.role][target] : null;
      const settled =
        want !== null && active?.orientation === want && state.interface === INTERFACE_FOR_ROTATION[want];
      if (settled || Date.now() >= deadline) break;
      await sleep(500);
    }
    if (state.device !== target) {
      throw new VerificationError(`Device orientation drifted to ${state.device} after setting ${target}.`, { state });
    }
    verified.push(`re-read device orientation: ${state.device}`);

    const uiFollowed =
      want !== null && active?.orientation === want && state.interface === INTERFACE_FOR_ROTATION[want];
    if (active && uiFollowed) {
      verified.push(`devicectl: ${active.role} display (${active.name}) at ${active.orientation}`);
      verified.push(`SpringBoard interface orientation: ${state.interface}`);
    } else if (active && want) {
      warnings.push(
        `The ${active.role} display stayed at ${active.orientation} (${state.interface} UI) instead of ${want}: ` +
          `the frontmost app or the home screen doesn't support ${INTERFACE_FOR_ROTATION[want]}.`,
      );
    } else {
      warnings.push("No single panel is active (hinge part-way open), so the UI's rotation wasn't checked.");
    }

    // 3. Capture the active panel; the screenshot check requires its width and height to match
    //    the panel's current rotation (swapped at rot90/rot270).
    let layout: RotateResult["layout"] = null;
    if (active) {
      const dir = await mkdtemp(join(tmpdir(), "duobridge-"));
      try {
        const shot = await this.screenshot(device, active.role, join(dir, "rotate.png"));
        if (uiFollowed && shot.display.orientation !== want) {
          throw new VerificationError(
            `The ${active.role} display turned back to ${shot.display.orientation} before the capture.`,
            { shot },
          );
        }
        layout = shot.width < shot.height ? "portrait" : "landscape";
        verified.push(`screenshot ${shot.width}x${shot.height}: ${layout} UI on the ${active.role} display`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    return {
      targetOrientation: target,
      orientation: state.device,
      interfaceOrientation: state.interface,
      activeDisplay: active?.role ?? null,
      displayRotation: active?.orientation ?? null,
      layout,
      uiFollowed,
      verified,
      warnings,
    };
  }

  async setHingeAngle(device: SimDevice, target: number): Promise<FoldResult> {
    this.requireBooted(device);
    if (!(target >= 0 && target <= 180)) throw new VerificationError(`Hinge angle must be 0–180, got ${target}.`);
    const verified: string[] = [];

    // Observed on iOS 27.1: opening straight to a flat hinge while the home screen shows starts a
    // SpringBoard panel transition that never completes, and every later fold is then ignored
    // until the simulator reboots. Opening to STAGING_ANGLE first lets the transition finish; the
    // last few degrees to flat then need no panel swap. Newer runtimes complete it either way, so
    // there it opens straight. See docs/undocumented-apis.md.
    if (needsStaging(device) && target > STAGING_ANGLE && (await this.hingeAngle(device)) < STAGING_ANGLE) {
      await this.moveTo(device, STAGING_ANGLE, verified);
    }
    const { active, events } = await this.moveTo(device, target, verified);

    // Read the angle again in a fresh process, so the result isn't the helper echoing itself.
    const check = angleCheckFor(target);
    const angle = await this.hingeAngle(device);
    if (Math.abs(angle - target) > check.toleranceDegrees) {
      throw new VerificationError(`Hinge angle drifted to ${angle}° after setting ${target}°.`, { check });
    }
    verified.push(`re-read hinge angle: ${angle}° (${describeCheck(target)})`);

    return {
      targetAngle: target,
      angle,
      check,
      events,
      posture: postureFor(angle),
      activeDisplay: active?.role ?? null,
      verified,
    };
  }

  /** Sends one angle and waits for both CoreMotion and the expected active panel. */
  private async moveTo(
    device: SimDevice,
    target: number,
    verified: string[],
  ): Promise<{ active: DisplayInfo | undefined; events: number }> {
    // 1. Send, and wait inside the guest until CoreMotion reports the new angle (the helper
    //    resends, nudged for in-between angles, until it lands).
    const check = angleCheckFor(target);
    const reply = await runHelper(device.udid, ["set", String(target), "8"]);
    if (!reply.ok || typeof reply.angle !== "number" || Math.abs(reply.angle - target) > check.toleranceDegrees) {
      const snapped =
        check.rule === "tolerance" && typeof reply.angle === "number" && (reply.angle === 0 || reply.angle === 180);
      throw new VerificationError(
        `The simulator did not take hinge angle ${target}: ${reply.error ?? "mismatch"}` +
          (typeof reply.angle === "number" ? ` (it reads ${reply.angle}°)` : "") +
          (snapped ? ". This iOS snaps angles below 5° to 0° and above 170° to 180°." : ""),
        { reply, check },
      );
    }
    const events = reply.events ?? 1;
    verified.push(
      `CoreMotion reported ${reply.angle}° after sending ${target}°` +
        (events > 1 ? ` (${events} events: ${check.rule === "exact" ? "resent" : "nudged"})` : ""),
    );

    // 2. On the host, wait for the expected panel to be active and lit. Between 30° and 120°
    //    the panel is up to SpringBoard, so only the angle is checked there.
    const posture = postureFor(target);
    const expected: DisplayRole | null = posture === "unfolded" ? "inner" : posture === "folded" ? "outer" : null;
    const caps = await hostCapabilities();
    if (!caps.devicectlDisplays) {
      if (expected) verified.push("active display not checked: this Xcode's devicectl can't report displays");
      return { active: undefined, events };
    }
    let displays: DisplayInfo[] = [];
    let active: DisplayInfo | undefined;
    const deadline = Date.now() + PANEL_SWITCH_TIMEOUT_MS;
    for (;;) {
      displays = await this.displays(device);
      active = displays.find((d) => d.active);
      const settled = expected === null || (active?.role === expected && active.backlight !== "off");
      if (settled || Date.now() >= deadline) break;
      await sleep(500);
    }
    if (expected && active?.role !== expected) {
      const springBoard = await lastPanelSwap(device.udid);
      throw new VerificationError(
        `Hinge is at ${reply.angle}° but the ${expected} display never became active (active: ${active?.role ?? "none"}). ` +
          "SpringBoard's fold transition may be wedged; rebooting the simulator clears it.",
        { displays, springBoard },
      );
    }
    if (active) verified.push(`devicectl: ${active.role} display (${active.name}) active, backlight ${active.backlight}`);
    return { active, events };
  }
}

const describeCheck = (target: number) => {
  const check = angleCheckFor(target);
  return check.rule === "exact" ? "exact at an end stop" : `within ${check.toleranceDegrees}°`;
};

/** Older runtimes wedge when opened straight to flat at the home screen (the cut-off below). */
export function needsStaging(device: SimDevice): boolean {
  const version = device.runtime.match(/^iOS-(\d+)-(\d+)/);
  if (!version) return true;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major < 27 || (major === 27 && minor < 3);
}

/**
 * SpringBoard's last panel swaps (STARTING / COMPLETED), for the error when the expected panel
 * never became active: a STARTING without a COMPLETED is a wedge; a COMPLETED to the right panel
 * means devicectl's view lagged behind SpringBoard.
 */
async function lastPanelSwap(udid: string): Promise<string[]> {
  const r = await run(
    "xcrun",
    [
      "simctl", "spawn", udid, "log", "show", "--last", "1m", "--style", "compact", "--predicate",
      'process == "SpringBoard" AND category == "DisplayContentMode" AND (eventMessage BEGINSWITH "STARTING" OR eventMessage BEGINSWITH "COMPLETED")',
    ],
    { timeoutMs: 30_000 },
  );
  return r.stdout.split("\n").filter((line) => /STARTING|COMPLETED/.test(line)).slice(-4).map((line) => line.slice(0, 200));
}
