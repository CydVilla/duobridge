import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { LocalConfig } from "./config.js";
import { proc } from "./proc.js";

export interface XcodeInstall {
  /** The DEVELOPER_DIR value: <Xcode.app>/Contents/Developer. */
  developerDir: string;
  version: string;
  build: string;
  selected: boolean;
}

let cache: Promise<XcodeInstall[]> | undefined;

/** Every Xcode in /Applications plus the one xcode-select points at. */
export function xcodes(): Promise<XcodeInstall[]> {
  cache ??= discover();
  return cache;
}

async function discover(): Promise<XcodeInstall[]> {
  const selected = (await proc("xcode-select", ["-p"])).stdout.trim();
  const dirs = new Set<string>();
  if (selected) dirs.add(selected);
  for (const name of readdirSync("/Applications")) {
    if (/^Xcode.*\.app$/.test(name)) {
      const dir = join("/Applications", name, "Contents", "Developer");
      if (existsSync(dir)) dirs.add(dir);
    }
  }
  const out: XcodeInstall[] = [];
  for (const developerDir of dirs) {
    const r = await proc("xcodebuild", ["-version"], { env: { DEVELOPER_DIR: developerDir }, timeoutMs: 60_000 });
    const version = r.stdout.match(/Xcode (\S+)/)?.[1];
    const build = r.stdout.match(/Build version (\S+)/)?.[1];
    if (version && build) out.push({ developerDir, version, build, selected: developerDir === selected });
  }
  return out;
}

/** Compares dotted versions numerically: -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

const majorMinor = (v: string) => v.split(".").slice(0, 2).join(".");

/**
 * The Xcode to build and run the runner for a device on `osVersion`: the config's choice for that
 * OS if any; else the selected Xcode when its SDK is at least that OS; else the oldest Xcode that
 * is (a phone on a newer iOS needs a newer Xcode's device support).
 */
export async function xcodeFor(osVersion: string | null, config: LocalConfig): Promise<XcodeInstall> {
  const all = await xcodes();
  if (all.length === 0) throw new Error("No Xcode found. Install Xcode and run xcode-select.");
  if (osVersion && config.xcode) {
    for (const [prefix, app] of Object.entries(config.xcode)) {
      if (osVersion === prefix || osVersion.startsWith(`${prefix}.`)) {
        const dir = app.endsWith("/Contents/Developer") ? app : join(app, "Contents", "Developer");
        const match = all.find((x) => x.developerDir === dir);
        if (!match) throw new Error(`config.json names ${app} for iOS ${prefix}, but no Xcode is there.`);
        return match;
      }
    }
  }
  const selected = all.find((x) => x.selected) ?? all[0];
  if (!osVersion) return selected;
  const want = majorMinor(osVersion);
  if (compareVersions(majorMinor(selected.version), want) >= 0) return selected;
  const newer = all
    .filter((x) => compareVersions(majorMinor(x.version), want) >= 0)
    .sort((a, b) => compareVersions(a.version, b.version));
  return newer[0] ?? selected;
}

/** The Xcode at a DEVELOPER_DIR the caller chose. */
export async function xcodeAt(developerDir: string): Promise<XcodeInstall> {
  const known = (await xcodes()).find((x) => x.developerDir === developerDir);
  if (known) return known;
  const r = await proc("xcodebuild", ["-version"], { env: { DEVELOPER_DIR: developerDir }, timeoutMs: 60_000 });
  const version = r.stdout.match(/Xcode (\S+)/)?.[1];
  const build = r.stdout.match(/Build version (\S+)/)?.[1];
  if (!version || !build) throw new Error(`No Xcode at ${developerDir}.`);
  return { developerDir, version, build, selected: false };
}
