import { run } from "./exec.js";

export interface HostCapabilities {
  xcodeVersion: string | null;
  xcodeBuild: string | null;
  developerDir: string | null;
  /** `simctl io screenshot --display=` exists (needed to pick inner vs outer). */
  simctlDisplaySelection: boolean;
  /** `devicectl device info displays` exists (reports which panel is active). */
  devicectlDisplays: boolean;
  /** The iOS Simulator SDK is installed, so the in-guest hinge helper can be compiled. */
  iphonesimulatorSdk: string | null;
  /** Device types the installed Xcode can create that have a hinge. */
  foldableDeviceTypes: string[];
  problems: string[];
}

/** Device type identifiers known to have a simulated hinge. */
export const FOLDABLE_DEVICE_TYPES = ["com.apple.CoreSimulator.SimDeviceType.iPhone-Duo"];

let cached: Promise<HostCapabilities> | undefined;

/** Probes the installed Xcode once per process. Nothing here changes system state. */
export function hostCapabilities(): Promise<HostCapabilities> {
  cached ??= probe();
  return cached;
}

async function probe(): Promise<HostCapabilities> {
  const problems: string[] = [];
  const [xcb, devDir, ioHelp, dctl, sdk, types] = await Promise.all([
    run("xcodebuild", ["-version"]),
    run("xcode-select", ["-p"]),
    run("xcrun", ["simctl", "help", "io"]),
    run("xcrun", ["devicectl", "help", "device", "info", "displays"]),
    run("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-version"]),
    run("xcrun", ["simctl", "list", "devicetypes", "--json"]),
  ]);

  const xcodeVersion = xcb.code === 0 ? (xcb.stdout.match(/Xcode (\S+)/)?.[1] ?? null) : null;
  const xcodeBuild = xcb.code === 0 ? (xcb.stdout.match(/Build version (\S+)/)?.[1] ?? null) : null;
  if (!xcodeVersion) problems.push("xcodebuild not found: install Xcode and run xcode-select.");

  const simctlDisplaySelection = ioHelp.code === 0 && /--display/.test(ioHelp.stdout + ioHelp.stderr);
  if (!simctlDisplaySelection) problems.push("simctl io has no --display option: per-display screenshots unavailable.");

  const devicectlDisplays = dctl.code === 0;
  if (!devicectlDisplays) problems.push("devicectl has no 'device info displays': active-panel checks unavailable.");

  const iphonesimulatorSdk = sdk.code === 0 ? sdk.stdout.trim() : null;
  if (!iphonesimulatorSdk) problems.push("iOS Simulator SDK missing: the hinge helper cannot be built.");

  let foldableDeviceTypes: string[] = [];
  if (types.code === 0) {
    const json = JSON.parse(types.stdout) as { devicetypes: Array<{ identifier: string }> };
    foldableDeviceTypes = json.devicetypes
      .map((t) => t.identifier)
      .filter((id) => FOLDABLE_DEVICE_TYPES.includes(id));
  }

  return {
    xcodeVersion,
    xcodeBuild,
    developerDir: devDir.code === 0 ? devDir.stdout.trim() : null,
    simctlDisplaySelection,
    devicectlDisplays,
    iphonesimulatorSdk,
    foldableDeviceTypes,
    problems,
  };
}
