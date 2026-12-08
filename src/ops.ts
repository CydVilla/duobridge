import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DeviceOrientation, DisplaySelector } from "./backend.js";
import { VerificationError } from "./backend.js";
import { backendFor } from "./backends/index.js";
import { cacheDir } from "./device/config.js";
import { findDevice, listDevices, type SimDevice } from "./simctl.js";

/** Shared by the CLI and the MCP server so both behave identically. */

export async function list() {
  const devices = (await listDevices()).filter((d) => d.isAvailable && /^(iOS|iPadOS)/.test(d.runtime));
  return devices.map((d) => {
    const backend = backendFor(d);
    return { ...d, backend: backend.id, foldable: typeof backend.setHingeAngle === "function" };
  });
}

/** A UDID, an exact name, or omitted for "the only booted simulator". */
export async function resolveDevice(device?: string): Promise<SimDevice> {
  if (device) return findDevice(device);
  const booted = (await listDevices()).filter((d) => d.state === "Booted");
  if (booted.length === 1) return booted[0];
  throw new VerificationError(
    booted.length === 0
      ? "No simulator is booted."
      : `${booted.length} simulators are booted; pass a device: ${booted.map((d) => `${d.name} (${d.udid})`).join(", ")}`,
  );
}

export async function state(device?: string) {
  const d = await resolveDevice(device);
  return backendFor(d).state(d);
}

export async function fold(device: string | undefined, opts: { folded?: boolean; angle?: number }) {
  const d = await resolveDevice(device);
  const backend = backendFor(d);
  if (!backend.setHingeAngle) {
    throw new VerificationError(`${d.name} has no hinge (backend ${backend.id}).`);
  }
  const angle = opts.angle ?? (opts.folded ? 0 : 180);
  return backend.setHingeAngle(d, angle);
}

export async function rotate(device: string | undefined, orientation: DeviceOrientation) {
  const d = await resolveDevice(device);
  const backend = backendFor(d);
  if (!backend.setOrientation) {
    throw new VerificationError(`DuoBridge can only rotate the iPhone Duo so far; ${d.name} uses backend ${backend.id}.`);
  }
  return backend.setOrientation(d, orientation);
}

/** Where a screenshot without -o goes: DuoBridge's own cache, never the folder it was started in. */
const screenshotDir = () => join(cacheDir(), "screenshots");

export async function screenshot(device: string | undefined, display: DisplaySelector, out?: string) {
  const d = await resolveDevice(device);
  let path = out ? resolve(out) : undefined;
  if (!path) {
    await mkdir(screenshotDir(), { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    path = join(screenshotDir(), `${d.name.replace(/\W+/g, "-")}-${display}-${stamp}.png`);
  }
  return backendFor(d).screenshot(d, display, path);
}
