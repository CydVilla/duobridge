import { run, runOk } from "./exec.js";

export interface SimDevice {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  deviceTypeIdentifier: string;
  isAvailable: boolean;
}

export interface SimScreen {
  screenId: number;
  name: string;
  uniqueId: string;
  deviceName: string;
  screenType: string;
  width: number;
  height: number;
  orientation: string;
  seed: number;
}

export async function listDevices(): Promise<SimDevice[]> {
  const { stdout } = await runOk("xcrun", ["simctl", "list", "devices", "--json"]);
  const json = JSON.parse(stdout) as {
    devices: Record<string, Array<Omit<SimDevice, "runtime">>>;
  };
  const out: SimDevice[] = [];
  for (const [runtime, devices] of Object.entries(json.devices)) {
    for (const d of devices) {
      out.push({
        udid: d.udid,
        name: d.name,
        state: d.state,
        runtime: runtime.replace("com.apple.CoreSimulator.SimRuntime.", ""),
        deviceTypeIdentifier: d.deviceTypeIdentifier,
        isAvailable: d.isAvailable,
      });
    }
  }
  return out;
}

export async function findDevice(idOrName: string): Promise<SimDevice> {
  const devices = await listDevices();
  if (idOrName === "booted") {
    const booted = devices.filter((d) => d.state === "Booted");
    if (booted.length !== 1) {
      throw new Error(
        `"booted" is ambiguous: ${booted.length} devices are booted. Pass a UDID instead.`,
      );
    }
    return booted[0];
  }
  const byId = devices.find((d) => d.udid.toLowerCase() === idOrName.toLowerCase());
  if (byId) return byId;
  const byName = devices.filter((d) => d.name === idOrName && d.isAvailable);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new Error(`${byName.length} devices are named "${idOrName}". Pass a UDID instead.`);
  }
  throw new Error(`No simulator matches "${idOrName}".`);
}

/**
 * Parses the "Connected Screens" section of `simctl io <udid> enumerate`.
 * The text format is undocumented, so missing fields degrade to defaults rather than failing.
 */
export function parseScreens(text: string): SimScreen[] {
  const screens: SimScreen[] = [];
  const blocks = text.split(/\n\s*\(\d+\) [^\n]*:\n/).slice(1);
  for (const block of blocks) {
    const field = (key: string) =>
      block.match(new RegExp(`^\\s*${key}: (.*)$`, "m"))?.[1]?.trim() ?? "";
    const id = Number(field("Screen ID"));
    if (!Number.isFinite(id) || field("Unique ID") === "") continue;
    const size = field("Pixel Size").match(/\{(\d+),\s*(\d+)\}/);
    screens.push({
      screenId: id,
      name: field("Name"),
      uniqueId: field("Unique ID"),
      deviceName: field("Device Name"),
      screenType: field("Screen Type"),
      width: size ? Number(size[1]) : 0,
      height: size ? Number(size[2]) : 0,
      orientation: field("UI Orientation"),
      seed: Number(field("Seed")) || 0,
    });
  }
  return screens;
}

export async function listScreens(udid: string): Promise<SimScreen[]> {
  const { stdout } = await runOk("xcrun", ["simctl", "io", udid, "enumerate"]);
  return parseScreens(stdout);
}

/** Built-in panels only (not TV-out, CarPlay or the resizable scene). */
export async function integratedScreens(udid: string): Promise<SimScreen[]> {
  return (await listScreens(udid)).filter((s) => s.screenType === "Integrated");
}

/** Always passes --display: simctl's default panel differs between Xcode versions. */
export async function screenshot(udid: string, displayUniqueId: string, file: string): Promise<void> {
  await runOk("xcrun", ["simctl", "io", udid, "screenshot", `--display=${displayUniqueId}`, file], {
    timeoutMs: 30_000,
  });
}

export async function simctlHelp(subcommand: string): Promise<string> {
  const r = await run("xcrun", ["simctl", "help", subcommand]);
  return r.stdout + r.stderr;
}
