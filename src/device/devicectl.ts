import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { openSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proc, xcodeEnv } from "./proc.js";

/**
 * Apple's `xcrun devicectl … --json-output`, for physical devices and (Xcode 27+) simulators.
 * Every call goes through `json()`, which checks the outcome rather than the exit code alone.
 */

export class DevicectlError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly stderr: string,
  ) {
    super(message);
  }
}

interface Envelope<T> {
  info: { outcome: string; jsonVersion?: number; version?: string };
  result?: T;
  error?: { code?: number; domain?: string; userInfo?: Record<string, { string?: string }> };
}

/** Runs devicectl with its JSON written to a temporary file (stdout carries progress text). */
export async function json<T>(args: string[], opts: { timeoutMs?: number; developerDir?: string } = {}): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "duobridge-dctl-"));
  const out = join(dir, "out.json");
  try {
    const timeoutS = Math.ceil((opts.timeoutMs ?? 60_000) / 1000);
    const r = await proc("xcrun", ["devicectl", ...args, "--quiet", "--timeout", String(timeoutS), "--json-output", out], {
      timeoutMs: (opts.timeoutMs ?? 60_000) + 15_000,
      env: xcodeEnv(opts.developerDir),
    });
    let envelope: Envelope<T> | undefined;
    try {
      envelope = JSON.parse(await readFile(out, "utf8")) as Envelope<T>;
    } catch {
      envelope = undefined;
    }
    if (!envelope || envelope.info.outcome !== "success" || envelope.result === undefined) {
      const reason =
        envelope?.error?.userInfo?.NSLocalizedDescription?.string ??
        (r.stderr || r.stdout).trim().split("\n").filter(Boolean).slice(-3).join(" ") ??
        "no output";
      throw new DevicectlError(`devicectl ${args.slice(0, 3).join(" ")} failed: ${reason}`, args, r.stderr);
    }
    return envelope.result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// MARK: - Devices

/** One device as devicectl describes it, reduced to what DuoBridge uses. */
export interface CoreDevice {
  /** devicectl's identifier; for a simulator, its UDID. */
  identifier: string;
  name: string;
  /** The hardware UDID xcodebuild's `-destination id=` wants (physical devices). */
  udid: string | null;
  reality: "physical" | "simulated" | string;
  platform: string;
  productType: string;
  marketingName: string | null;
  osVersion: string | null;
  osBuild: string | null;
  bootState: string | null;
  pairingState: string | null;
  tunnelState: string | null;
  transportType: string | null;
  tunnelAddress: string | null;
  developerMode: string | null;
  ddiServicesAvailable: boolean | null;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- devicectl's JSON is untyped; every field is read defensively */
export function parseDevice(d: any): CoreDevice {
  const dp = d.deviceProperties ?? {};
  const hp = d.hardwareProperties ?? {};
  const cp = d.connectionProperties ?? {};
  const pc = d.properties?.connection ?? {};
  const devMode = dp.developerModeStatus ?? (d.properties?.state?.developerModeStatus?.enabled ? "enabled" : null);
  return {
    identifier: String(d.identifier),
    name: String(dp.name ?? d.properties?.state?.name ?? ""),
    udid: hp.udid ?? null,
    reality: hp.reality ?? "unknown",
    platform: hp.platform ?? "unknown",
    productType: hp.productType ?? "unknown",
    marketingName: hp.marketingName ?? null,
    osVersion: dp.osVersionNumber ?? d.properties?.software?.osVersionNumber?.stringValue ?? null,
    osBuild: dp.osBuildUpdate ?? d.properties?.software?.osBuildVersions?.buildVersion?.name ?? null,
    bootState: dp.bootState ?? d.properties?.state?.bootState ?? null,
    pairingState: cp.pairingState ?? pc.pairingState ?? null,
    tunnelState: cp.tunnelState ?? pc.state ?? null,
    transportType: cp.transportType ?? pc.transportType ?? null,
    // Xcode 27's JSON moved the address; read the new key first, then the deprecated one.
    tunnelAddress: pc.tunnelIPAddressString ?? cp.tunnelIPAddress ?? null,
    developerMode: typeof devMode === "string" ? devMode : null,
    ddiServicesAvailable: dp.ddiServicesAvailable ?? d.properties?.state?.areDeveloperDiskImageServicesAvailable ?? null,
  };
}

/** Reads devicectl's cached list; it never wakes a device. */
export async function listDevices(): Promise<CoreDevice[]> {
  const result = await json<{ devices: any[] }>(["list", "devices"], { timeoutMs: 30_000 });
  return result.devices.map(parseDevice);
}

/** Fresh details for one device. Any `device info` call also brings an idle tunnel up. */
export async function details(id: string): Promise<CoreDevice> {
  return parseDevice(await json<any>(["device", "info", "details", "-d", id], { timeoutMs: 60_000 }));
}

// MARK: - Displays, posture and orientation

export interface PanelInfo {
  name: string;
  displayId: number | null;
  uniqueId: string;
  primary: boolean;
  active: boolean | null;
  backlight: string | null;
  /** The panel's current rotation (rot0, rot90, rot180, rot270): follows the UI. */
  rotation: string | null;
  /** `bounds` size in pixels. */
  bounds: [number, number] | null;
  /** `nativeSize` in pixels. On the physical Duo's inner panel this differs from `bounds`. */
  nativeSize: [number, number] | null;
  pointScale: number | null;
}

export interface DisplaysInfo {
  panels: PanelInfo[];
  /** The whole device's backlight (e.g. off when the screen is asleep). */
  backlight: string | null;
  /** Physical orientation from the motion sensors, not the UI's. */
  deviceOrientation: string | null;
  /** The last orientation that wasn't face-up or face-down. */
  nonFlatOrientation: string | null;
  orientationLocked: boolean | null;
}

const size = (v: any): [number, number] | null =>
  Array.isArray(v) && v.length === 2 && v.every((n: unknown) => typeof n === "number") ? [v[0], v[1]] : null;

export function parseDisplays(result: any): DisplaysInfo {
  const panels: PanelInfo[] = (result.displays ?? [])
    .filter((d: any) => d.type && "integrated" in d.type)
    .map((d: any) => ({
      name: String(d.name),
      displayId: typeof d.displayId === "number" ? d.displayId : null,
      uniqueId: String(d.uniqueId),
      primary: Boolean(d.primary),
      active: typeof d.active === "boolean" ? d.active : null,
      backlight: d.backlightState ?? null,
      rotation: d.currentOrientation ?? null,
      bounds: Array.isArray(d.bounds) && d.bounds.length === 2 ? size(d.bounds[1]) : null,
      nativeSize: size(d.nativeSize),
      pointScale: typeof d.pointScale === "number" ? d.pointScale : null,
    }));
  const o = result.orientation ?? {};
  return {
    panels,
    backlight: result.backlightState ?? null,
    deviceOrientation: o.currentDeviceOrientation ?? null,
    nonFlatOrientation: o.currentDeviceNonFlatOrientation ?? null,
    orientationLocked: typeof o.currentDeviceOrientationLocked === "boolean" ? o.currentDeviceOrientationLocked : null,
  };
}

export async function displays(id: string): Promise<DisplaysInfo> {
  return parseDisplays(await json<any>(["device", "info", "displays", "-d", id], { timeoutMs: 60_000 }));
}

export interface LockState {
  /** True while the phone is locked (a passcode is needed to use it). */
  passcodeRequired: boolean;
  unlockedSinceBoot: boolean;
}

/** Null where the device has no lock (simulators). */
export async function lockState(id: string): Promise<LockState | null> {
  try {
    const r = await json<any>(["device", "info", "lockState", "-d", id], { timeoutMs: 30_000 });
    return { passcodeRequired: Boolean(r.passcodeRequired), unlockedSinceBoot: Boolean(r.unlockedSinceBoot) };
  } catch (err) {
    if (err instanceof DevicectlError && /not supported/i.test(err.message)) return null;
    throw err;
  }
}

// MARK: - Apps and processes

export interface InstalledApp {
  bundleIdentifier: string;
  name: string;
  version: string | null;
  url: string | null;
}

export async function installedApps(id: string, bundleId?: string): Promise<InstalledApp[]> {
  const args = ["device", "info", "apps", "-d", id];
  if (bundleId) args.push("--bundle-id", bundleId);
  const r = await json<{ apps: any[] }>(args, { timeoutMs: 60_000 });
  return (r.apps ?? []).map((a) => ({
    bundleIdentifier: String(a.bundleIdentifier),
    name: String(a.name ?? ""),
    version: a.version ?? null,
    url: a.url ?? null,
  }));
}

export async function installApp(id: string, appPath: string, developerDir?: string): Promise<{ bundleId: string | null }> {
  const r = await json<{ installedApplications?: any[] }>(["device", "install", "app", "-d", id, appPath], {
    timeoutMs: 300_000,
    developerDir,
  });
  return { bundleId: r.installedApplications?.[0]?.bundleID ?? r.installedApplications?.[0]?.bundleIdentifier ?? null };
}

export interface RunningProcess {
  pid: number;
  executable: string;
}

export async function processes(id: string): Promise<RunningProcess[]> {
  const r = await json<{ runningProcesses: any[] }>(["device", "info", "processes", "-d", id], { timeoutMs: 60_000 });
  return (r.runningProcesses ?? []).map((p) => ({
    pid: Number(p.processIdentifier),
    executable: String(p.executable ?? ""),
  }));
}

export async function terminate(id: string, pid: number): Promise<void> {
  await json(["device", "process", "terminate", "-d", id, "--pid", String(pid), "--wait-timeout", "10"], { timeoutMs: 30_000 });
}

/**
 * Launches an app. With `consoleLog`, devicectl stays attached and streams the app's stdout and
 * stderr (and, with OS_ACTIVITY_DT_MODE, its os_log) into that file until the app exits; the
 * devicectl child is detached so it outlives this process.
 */
export async function launch(
  id: string,
  bundleId: string,
  opts: { args?: string[]; env?: Record<string, string>; consoleLog?: string; terminateExisting?: boolean; developerDir?: string },
): Promise<{ pid: number | null; consolePid: number | null }> {
  const env = { OS_ACTIVITY_DT_MODE: "YES", NSUnbufferedIO: "YES", ...(opts.env ?? {}) };
  // The app's own arguments after `--`, so devicectl doesn't read one that starts with a dash
  // (`-SomeFlag YES`) as its own option (2026-11-28: `launch --arg=…` didn't start the app on the
  // physical Duo; `devicectl … launch … -- <args>` did). Not yet re-run on a phone.
  const appArgs = opts.args?.length ? ["--", ...opts.args] : [];
  const base = ["devicectl", "device", "process", "launch", "-d", id, "-e", JSON.stringify(env)];
  if (opts.terminateExisting !== false) base.push("--terminate-existing");
  if (!opts.consoleLog) {
    const r = await json<{ process?: { processIdentifier?: number } }>(
      [...base.slice(1), bundleId, ...appArgs],
      { timeoutMs: 120_000, developerDir: opts.developerDir },
    );
    return { pid: r.process?.processIdentifier ?? null, consolePid: null };
  }
  const fd = openSync(opts.consoleLog, "a");
  try {
    const child = spawn("xcrun", [...base, "--console", bundleId, ...appArgs], {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, ...(opts.developerDir ? { DEVELOPER_DIR: opts.developerDir } : {}) },
    });
    child.unref();
    return { pid: null, consolePid: child.pid ?? null };
  } finally {
    closeSync(fd);
  }
}

// MARK: - Screenshots and crash reports

export async function screenshot(id: string, displayUniqueId: string | null, destination: string): Promise<void> {
  const args = ["device", "capture", "screenshot", "-d", id, "--destination", destination];
  if (displayUniqueId) args.push("--display-unique-id", displayUniqueId);
  await json(args, { timeoutMs: 60_000 });
}

export interface DeviceFile {
  path: string;
  size: number | null;
  modified: string | null;
}

/** Lists the system crash-log folder (mostly analytics; callers filter by app and time). */
export async function crashLogs(id: string): Promise<DeviceFile[]> {
  const r = await json<{ files?: any[] }>(["device", "info", "files", "-d", id, "--domain-type", "systemCrashLogs"], {
    timeoutMs: 120_000,
  });
  return (r.files ?? []).map((f) => ({
    path: String(f.relativePath ?? f.path ?? f.name ?? ""),
    size: typeof f.fileSize === "number" ? f.fileSize : typeof f.size === "number" ? f.size : null,
    modified: f.lastModificationDate ?? f.modificationDate ?? null,
  }));
}

export async function copyCrashLog(id: string, source: string, destination: string): Promise<void> {
  await json(
    ["device", "copy", "from", "-d", id, "--domain-type", "systemCrashLogs", "--source", source, "--destination", destination],
    { timeoutMs: 120_000 },
  );
}
/* eslint-enable @typescript-eslint/no-explicit-any */
