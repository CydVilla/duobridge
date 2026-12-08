import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cacheDir, configuredPhones, loadConfig, type ConfiguredPhone } from "./config.js";
import { hideName, hidePhoneId } from "./relay.js";
import * as dctl from "./devicectl.js";
import { listDevices as listSimulators, type SimDevice } from "../simctl.js";

/** A physical iPhone or a simulator, as DuoBridge's device commands address it. */
export interface Target {
  /** devicectl's identifier; for a simulator, its UDID. */
  id: string;
  name: string;
  kind: "physical" | "simulator";
  /** What `xcodebuild -destination id=` wants. */
  destinationId: string;
  osVersion: string | null;
  productType: string;
  /** Booted, Shutdown, connected, available, … */
  state: string;
  /** The iPhone Duo (two panels, a hinge). */
  foldable: boolean;
  /** Physical devices only: listed in the config's `physicalDevices`. */
  allowed: boolean;
  /** A configured phone's label from the config; how output names it. */
  label?: string;
}

const DUO_PRODUCT = "iPhone19,4";
const DUO_SIM_TYPE = "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo";

export class TargetError extends Error {}

/** How messages and reports name a device: never by its own name, which often holds a person's. */
export function deviceWords(t: { kind: string; foldable?: boolean }): string {
  return t.kind === "physical" ? (t.foldable ? "the Duo" : "the phone") : "the simulator";
}

function fromCore(d: dctl.CoreDevice, phones: ConfiguredPhone[]): Target {
  const phone = phones.find((p) => p.id.toLowerCase() === d.identifier.toLowerCase() || (d.udid !== null && p.id.toLowerCase() === d.udid.toLowerCase()));
  return {
    id: d.identifier,
    name: d.name,
    kind: "physical",
    destinationId: d.udid ?? d.identifier,
    osVersion: d.osVersion,
    productType: d.productType,
    state: d.tunnelState === "connected" ? "connected" : (d.tunnelState ?? d.bootState ?? "unknown"),
    foldable: d.productType === DUO_PRODUCT,
    allowed: Boolean(phone),
    label: phone?.label,
  };
}

function fromSim(s: SimDevice): Target {
  const os = s.runtime.match(/iOS-(\d+)-(\d+)(?:-(\d+))?/);
  return {
    id: s.udid,
    name: s.name,
    kind: "simulator",
    destinationId: s.udid,
    osVersion: os ? [os[1], os[2], os[3]].filter(Boolean).join(".") : null,
    productType: s.deviceTypeIdentifier.replace("com.apple.CoreSimulator.SimDeviceType.", ""),
    state: s.state,
    foldable: s.deviceTypeIdentifier === DUO_SIM_TYPE,
    allowed: true,
  };
}

/** Physical iPhones devicectl knows and available iOS simulators. */
export async function listTargets(): Promise<Target[]> {
  const phones = configuredPhones(loadConfig());
  const [cores, sims] = await Promise.all([dctl.listDevices(), listSimulators()]);
  const physical = cores.filter((d) => d.reality === "physical" && d.platform === "iOS").map((d) => fromCore(d, phones));
  // Every paired phone's name and identifiers are kept out of output from here on.
  for (const p of physical) {
    hideName(p.name, "the phone");
    hidePhoneId(p.id);
    hidePhoneId(p.destinationId);
  }
  const simulators = sims.filter((s) => s.isAvailable && /^iOS-/.test(s.runtime)).map(fromSim);
  return [...physical, ...simulators];
}

/**
 * The device a command means: `arg` (a simulator's UDID or exact name, a configured phone's
 * identifier or label), else the config's `defaultDevice`. Nothing is picked implicitly; a phone
 * the config doesn't list is refused, and never matched by its own name.
 */
export async function resolveTarget(arg?: string): Promise<Target> {
  const config = loadConfig();
  const phones = configuredPhones(config);
  let wanted = arg ?? config.defaultDevice;
  // A configured phone's label stands for its identifier.
  wanted = phones.find((p) => p.label === wanted)?.id ?? wanted;
  // A device with a running session is known already: skip listing every device (about a second).
  const known = wanted ? fromSession(wanted, phones) : null;
  if (known) return named(known);
  const all = await listTargets();
  let target: Target | undefined;
  if (wanted) {
    const w = wanted.toLowerCase();
    const byId = all.filter((t) => t.id.toLowerCase() === w || t.destinationId.toLowerCase() === w);
    // By name: simulators only. A phone's own name often holds a person's.
    const byName = byId.length ? byId : all.filter((t) => t.kind === "simulator" && t.name === wanted);
    if (byName.length > 1) {
      throw new TargetError(`${byName.length} simulators are named "${wanted}"; pass a UDID: ${byName.map((t) => t.id).join(", ")}`);
    }
    target = byName[0];
    if (!target) throw new TargetError(`No simulator or configured phone matches "${wanted}". \`duobridge devices\` shows them.`);
  } else {
    // Never "the only booted simulator": on a shared Mac that may be someone else's.
    throw new TargetError("Name a device (-d, or the device argument: an identifier, UDID or exact name), or set defaultDevice in the config.");
  }
  if (target.kind === "physical" && !target.allowed) {
    throw new TargetError("That is a physical device that isn't in the config's \"physicalDevices\", so DuoBridge won't use it.");
  }
  return named(target);
}

/** Keeps the device's own name (often a person's) out of every relay line and run file. */
function named(target: Target): Target {
  hideName(target.name, target.kind === "physical" ? "the phone" : "the simulator");
  if (target.kind === "physical") {
    hidePhoneId(target.id);
    hidePhoneId(target.destinationId);
  }
  return target;
}

/** The target as its session recorded it, when `id` names a device with a session here. */
function fromSession(id: string, phones: ConfiguredPhone[]): Target | null {
  try {
    const s = JSON.parse(readFileSync(join(cacheDir(), "sessions", `${id.replace(/[^\w.-]/g, "_")}.json`), "utf8"));
    const phone = phones.find((p) => p.id.toLowerCase() === String(s.deviceId).toLowerCase() || p.id.toLowerCase() === String(s.destinationId).toLowerCase());
    if (s.kind === "physical" && !phone) return null;
    return {
      id: s.deviceId,
      name: s.deviceName,
      kind: s.kind,
      destinationId: s.destinationId,
      osVersion: s.osVersion,
      productType: s.productType ?? "unknown",
      state: s.kind === "simulator" ? "Booted" : "connected",
      foldable: Boolean(s.foldable),
      allowed: true,
      label: phone?.label,
    };
  } catch {
    return null;
  }
}

// MARK: - Status, posture and orientation

export type PanelRole = "outer" | "inner" | "main";

export interface Panel extends dctl.PanelInfo {
  role: PanelRole;
}

export interface Posture {
  /** folded (cover panel active), unfolded (inner panel active), or unknown. */
  posture: "folded" | "unfolded" | "unknown" | null;
  activePanel: PanelRole | null;
  /** kebab-case: portrait, landscape-left, landscape-right, portrait-upside-down, face-up, face-down. */
  deviceOrientation: string | null;
  /**
   * How it's held, ignoring lying flat. devicectl reports it relative to the active panel (seen on
   * the Duo simulator): unfolded in the usual book position reads landscape, upright reads portrait.
   */
  heldOrientation: string | null;
  /** Unfolded and turned so the inner panel stands upright (portrait UI, fold running across). */
  upright: boolean | null;
  screenOn: boolean | null;
}

export const kebab = (s: string | null) => (s ? s.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase() : null);

export function panelsWithRoles(info: dctl.DisplaysInfo): Panel[] {
  return info.panels.map((p) => ({ ...p, role: info.panels.length === 1 ? "main" : p.primary ? "outer" : "inner" }));
}

export function postureOf(info: dctl.DisplaysInfo, foldable: boolean): Posture {
  const panels = panelsWithRoles(info);
  const active = panels.filter((p) => p.active === true);
  const activePanel = active.length === 1 ? active[0].role : panels.length === 1 ? "main" : null;
  const device = kebab(info.deviceOrientation);
  const flat = device === "face-up" || device === "face-down" || device === "unknown";
  const held = flat || !device ? kebab(info.nonFlatOrientation) : device;
  const posture = !foldable ? null : activePanel === "outer" ? "folded" : activePanel === "inner" ? "unfolded" : "unknown";
  return {
    posture,
    activePanel,
    deviceOrientation: device,
    heldOrientation: held,
    upright: foldable ? posture === "unfolded" && (held === "portrait" || held === "portrait-upside-down") : null,
    screenOn: info.backlight ? info.backlight !== "off" : null,
  };
}

export interface DeviceStatus {
  id: string;
  name: string;
  kind: Target["kind"];
  productType: string;
  os: string | null;
  osBuild: string | null;
  state: string;
  connection: {
    transport: string | null;
    tunnel: string | null;
    paired: boolean | null;
    developerMode: string | null;
    ddiServices: boolean | null;
  } | null;
  /** Physical only: locked means a passcode is needed right now. */
  lock: { locked: boolean; unlockedSinceBoot: boolean } | null;
  panels: Panel[];
  posture: Posture;
  readMs: number;
}

/** Reads the device fresh: details (physical), displays, lock state. Read-only. */
export async function deviceStatus(target: Target): Promise<DeviceStatus> {
  const started = Date.now();
  if (target.kind === "physical") {
    const [d, disp, lock] = await Promise.all([dctl.details(target.id), dctl.displays(target.id), dctl.lockState(target.id)]);
    // A phone is named by its label from the config: never its own name or identifier.
    return {
      id: target.label ?? "phone",
      name: target.label ?? "phone",
      kind: "physical",
      productType: d.productType,
      os: d.osVersion,
      osBuild: d.osBuild,
      state: d.tunnelState ?? "unknown",
      connection: {
        transport: d.transportType,
        tunnel: d.tunnelState,
        paired: d.pairingState ? d.pairingState === "paired" : null,
        developerMode: d.developerMode,
        ddiServices: d.ddiServicesAvailable,
      },
      lock: lock ? { locked: lock.passcodeRequired, unlockedSinceBoot: lock.unlockedSinceBoot } : null,
      panels: panelsWithRoles(disp),
      posture: postureOf(disp, target.foldable),
      readMs: Date.now() - started,
    };
  }
  const disp = target.state === "Booted" ? await dctl.displays(target.id) : null;
  return {
    id: target.id,
    name: target.name,
    kind: "simulator",
    productType: target.productType,
    os: target.osVersion,
    osBuild: null,
    state: target.state,
    connection: null,
    lock: null,
    panels: disp ? panelsWithRoles(disp) : [],
    posture: disp
      ? postureOf(disp, target.foldable)
      : { posture: null, activePanel: null, deviceOrientation: null, heldOrientation: null, upright: null, screenOn: null },
    readMs: Date.now() - started,
  };
}
