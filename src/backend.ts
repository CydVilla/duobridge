import type { SimDevice } from "./simctl.js";

/** "main" on single-display devices; "inner"/"outer" on foldables. */
export type DisplayRole = "main" | "inner" | "outer";
export type DisplaySelector = DisplayRole | "active";
export type Posture = "folded" | "partial" | "unfolded";

/**
 * Device orientations the iPhone Duo's orientation control accepts (Device Hub's picker).
 * It has no upside-down portrait.
 */
export const DEVICE_ORIENTATIONS = ["portrait", "landscape-left", "landscape-right"] as const;
export type DeviceOrientation = (typeof DEVICE_ORIENTATIONS)[number];

/** Read back from the guest, not echoed from the last command. */
export interface OrientationState {
  /** CoreMotion's device orientation (portrait, landscape-left, landscape-right, face-up, …). */
  device: string;
  /** The interface orientation SpringBoard applied on the active panel. */
  interface: string;
}

export interface DisplayInfo {
  role: DisplayRole;
  name: string;
  uniqueId: string;
  width: number;
  height: number;
  /** Whether the UI is on this display; null when the host can't tell. */
  active: boolean | null;
  backlight: string | null;
  orientation: string | null;
}

export interface DeviceState {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  deviceType: string;
  backend: string;
  foldable: boolean;
  /** Read back from the guest (CoreMotion), not echoed from the last command. */
  hinge: { angle: number; posture: Posture } | null;
  /** Read back from the guest; null where DuoBridge can't rotate the device. */
  orientation: OrientationState | null;
  displays: DisplayInfo[];
  activeDisplay: DisplayRole | null;
}

/**
 * How a hinge angle is checked. 0° and 180° are end stops and must read back exactly. In between,
 * from iOS 27.2 the first move of a gesture stops about 5% short; the in-guest helper then sends
 * the target nudged 0.001° inward, which lands, so the reading must be within 0.05°.
 */
export interface AngleCheck {
  rule: "exact" | "tolerance";
  toleranceDegrees: number;
}

export const angleCheckFor = (target: number): AngleCheck =>
  target === 0 || target === 180 ? { rule: "exact", toleranceDegrees: 0.01 } : { rule: "tolerance", toleranceDegrees: 0.05 };

export interface FoldResult {
  targetAngle: number;
  angle: number;
  /** Which rule the angle was checked by. */
  check: AngleCheck;
  /** Hinge events the helper sent for the last move (more than one: a resend or a nudge). */
  events: number;
  posture: Posture;
  activeDisplay: DisplayRole | null;
  /** Each independent check that passed, in order. */
  verified: string[];
}

export interface RotateResult {
  targetOrientation: DeviceOrientation;
  /** Device orientation read back from CoreMotion in the guest. */
  orientation: string;
  /** Interface orientation SpringBoard applied on the active panel, read in the guest. */
  interfaceOrientation: string;
  activeDisplay: DisplayRole | null;
  /** The active panel's rotation as devicectl reports it (rot0, rot90, rot180, rot270). */
  displayRotation: string | null;
  /** Shape of the UI on the active panel. On the unfolded Duo, portrait is the inner display held upright. */
  layout: "portrait" | "landscape" | null;
  /** Whether the UI turned the way this orientation turns it; false when the app doesn't support it. */
  uiFollowed: boolean;
  /** Each independent check that passed, in order. */
  verified: string[];
  warnings: string[];
}

export interface ScreenshotResult {
  path: string;
  display: DisplayInfo;
  width: number;
  height: number;
  lit: boolean;
  verified: string[];
  warnings: string[];
}

/** Thrown when a command ran but its outcome could not be confirmed. */
export class VerificationError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * One way of driving a kind of simulator. Every method checks its own outcome and throws
 * VerificationError rather than reporting success on a zero exit code alone.
 */
export interface SimulatorBackend {
  readonly id: string;
  handles(device: SimDevice): boolean;
  state(device: SimDevice): Promise<DeviceState>;
  screenshot(device: SimDevice, display: DisplaySelector, outPath: string): Promise<ScreenshotResult>;
  /** Present only on backends for devices with a hinge. 0 = closed, 180 = flat. */
  setHingeAngle?(device: SimDevice, angle: number): Promise<FoldResult>;
  /** Present only on backends that can rotate the device and read the orientation back. */
  setOrientation?(device: SimDevice, orientation: DeviceOrientation): Promise<RotateResult>;
}

/**
 * The UI's pixel size on a panel at its current rotation: the native size at rot0/rot180,
 * swapped at rot90/rot270. Null when the rotation is unknown.
 */
export function uiSize(display: DisplayInfo): { width: number; height: number } | null {
  const turn = display.orientation?.match(/^rot(0|90|180|270)$/)?.[1];
  if (turn === undefined) return null;
  return turn === "90" || turn === "270"
    ? { width: display.height, height: display.width }
    : { width: display.width, height: display.height };
}

export const postureFor = (angle: number): Posture =>
  angle <= 30 ? "folded" : angle >= 120 ? "unfolded" : "partial";
