import { existsSync, statSync } from "node:fs";
import {
  VerificationError,
  uiSize,
  type DeviceState,
  type DisplayInfo,
  type DisplaySelector,
  type ScreenshotResult,
  type SimulatorBackend,
} from "../backend.js";
import { hostCapabilities } from "../capabilities.js";
import { devicectlDisplays } from "../devicectl.js";
import { sleep } from "../exec.js";
import { imageStats, looksLit } from "../image.js";
import { integratedScreens, screenshot, type SimDevice } from "../simctl.js";

/**
 * Works for any iOS simulator using only Xcode's command-line tools
 * (`simctl io` for screenshots, `devicectl` for display state).
 */
export class SimctlBackend implements SimulatorBackend {
  readonly id: string = "simctl";

  handles(_device: SimDevice): boolean {
    return true;
  }

  async state(device: SimDevice): Promise<DeviceState> {
    const displays = device.state === "Booted" ? await this.displays(device) : [];
    return {
      udid: device.udid,
      name: device.name,
      state: device.state,
      runtime: device.runtime,
      deviceType: device.deviceTypeIdentifier,
      backend: this.id,
      foldable: false,
      hinge: null,
      orientation: null,
      displays,
      activeDisplay: displays.find((d) => d.active)?.role ?? null,
    };
  }

  /** Built-in displays with roles. devicectl knows which one is active; simctl alone doesn't. */
  async displays(device: SimDevice): Promise<DisplayInfo[]> {
    const caps = await hostCapabilities();
    if (caps.devicectlDisplays) {
      const ds = await devicectlDisplays(device.udid);
      return ds.map((d) => ({
        role: ds.length === 1 ? "main" : d.primary ? "outer" : "inner",
        name: d.name,
        uniqueId: d.uniqueId,
        width: d.nativeSize[0],
        height: d.nativeSize[1],
        // devicectl omits `active` when there is only one display.
        active: d.active ?? (ds.length === 1 ? true : null),
        backlight: d.backlightState,
        orientation: d.currentOrientation,
      }));
    }
    const screens = await integratedScreens(device.udid);
    return screens.map((s) => ({
      role: screens.length === 1 ? "main" : s.deviceName === "primary" ? "outer" : "inner",
      name: s.name,
      uniqueId: s.uniqueId,
      width: s.width,
      height: s.height,
      active: null,
      backlight: null,
      orientation: s.orientation,
    }));
  }

  protected requireBooted(device: SimDevice) {
    if (device.state !== "Booted") {
      throw new VerificationError(`${device.name} (${device.udid}) is ${device.state}; boot it first.`);
    }
  }

  async screenshot(device: SimDevice, selector: DisplaySelector, outPath: string): Promise<ScreenshotResult> {
    this.requireBooted(device);
    const caps = await hostCapabilities();
    const warnings: string[] = [];
    const verified: string[] = [];

    const displays = await this.displays(device);
    let display = pick(displays, selector);
    if (displays.length > 1 && !caps.simctlDisplaySelection) {
      throw new VerificationError("This Xcode's simctl cannot choose a display, so the capture could be the wrong panel.");
    }

    // An active panel's capture is in UI orientation, so at rot90/rot270 its width and height
    // are the panel's swapped. An inactive (black) panel's capture doesn't follow its reported
    // rotation, so there, and when the rotation is unknown, either way round is accepted.
    const expectedSize = (d: DisplayInfo) => (d.active ? uiSize(d) : null);
    const sizeMatches = (s: { width: number; height: number }, d: DisplayInfo) => {
      const ui = expectedSize(d);
      if (ui) return s.width === ui.width && s.height === ui.height;
      return (s.width === d.width && s.height === d.height) || (s.width === d.height && s.height === d.width);
    };

    // An active panel can take a moment to light up after a fold, or to finish turning after a
    // rotation; retry (re-reading its rotation) before calling it black or the wrong size.
    const deadline = Date.now() + (display.active ? 4000 : 0);
    let stats;
    for (;;) {
      await screenshot(device.udid, display.uniqueId, outPath);
      if (!existsSync(outPath) || statSync(outPath).size === 0) {
        throw new VerificationError(`simctl reported success but wrote no image at ${outPath}.`);
      }
      stats = await imageStats(outPath);
      const sized = sizeMatches(stats, display);
      if ((looksLit(stats) && sized) || Date.now() >= deadline) break;
      await sleep(500);
      if (!sized) display = pick(await this.displays(device), selector);
    }
    verified.push(`PNG written (${statSync(outPath).size} bytes)`);

    if (!sizeMatches(stats, display)) {
      const ui = expectedSize(display);
      throw new VerificationError(
        `Captured ${stats.width}x${stats.height}, but the ${display.role} display is ${display.width}x${display.height}` +
          (ui ? ` at ${display.orientation}, so the UI is ${ui.width}x${ui.height}.` : "."),
        { display, stats },
      );
    }
    verified.push(
      `size ${stats.width}x${stats.height} matches the ${display.role} display (${display.name})` +
        (expectedSize(display) ? ` at ${display.orientation}` : ""),
    );

    const lit = looksLit(stats);
    if (display.active && !lit) {
      throw new VerificationError(`The ${display.role} display is active but the capture is black.`, { display, stats });
    }
    if (lit) verified.push(`image has content (${Math.round(stats.litFraction * 100)}% non-black)`);
    else warnings.push(`The ${display.role} display is not active, so the image is black.`);

    return { path: outPath, display, width: stats.width, height: stats.height, lit, verified, warnings };
  }
}

function pick(displays: DisplayInfo[], selector: DisplaySelector): DisplayInfo {
  if (displays.length === 0) throw new VerificationError("The simulator reports no built-in display.");
  if (selector === "active") {
    const active = displays.filter((d) => d.active);
    if (active.length === 1) return active[0];
    if (displays.length === 1) return displays[0];
    throw new VerificationError(
      `Can't tell which display is active (${active.length} report active); pass inner or outer.`,
      { displays },
    );
  }
  if (selector === "main" && displays.length === 1) return displays[0];
  const match = displays.find((d) => d.role === selector);
  if (!match) {
    throw new VerificationError(
      `No ${selector} display; this device has ${displays.map((d) => d.role).join(", ")}.`,
    );
  }
  return match;
}
