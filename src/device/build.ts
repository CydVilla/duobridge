import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, openSync, closeSync, unlinkSync, mkdirSync } from "node:fs";
import { join, relative } from "node:path";
import { cacheDir, RUNNER_PROJECT, RUNNER_SOURCES, type LocalConfig } from "./config.js";
import { pidAlive, proc } from "./proc.js";
import type { XcodeInstall } from "./xcode.js";

export interface Signing {
  app: string;
  /** The embedded provisioning profile's name, e.g. "iOS Team Provisioning Profile: *". */
  profile: string | null;
  team: string | null;
  /** `codesign --verify` passed. */
  valid: boolean;
}

export interface RunnerBuild {
  dir: string;
  /** Device builds only: how each app is signed, read back from the products. */
  signing?: Signing[];
  platform: "simulator" | "device";
  xcode: XcodeInstall;
  xctestrun: string;
  demoApp: string;
  runnerApp: string;
  bundleIds: { demo: string; runner: string; xctrunner: string };
  /** True when this call built it; false when an earlier build was reused. */
  built: boolean;
  buildMs: number;
}

/** Everything that changes the build: the runner's sources and project, and local signing. */
function sourceHash(extra: string): string {
  const hash = createHash("sha256").update(extra);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      // The demo app's UI tests (the XCTest helper's suite) aren't part of the runner's build.
      if (name === "xcuserdata" || name === "DemoUITests" || name.startsWith(".")) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(swift|pbxproj|xcscheme|xcconfig)$/.test(name)) hash.update(relative(RUNNER_SOURCES, path)).update(readFileSync(path));
    }
  };
  walk(RUNNER_SOURCES);
  return hash.digest("hex").slice(0, 12);
}

async function plistValue(plist: string, key: string): Promise<string> {
  const r = await proc("plutil", ["-extract", key, "raw", "-o", "-", plist]);
  if (r.code !== 0) throw new Error(`Could not read ${key} from ${plist}`);
  return r.stdout.trim();
}

/**
 * Builds the runner, its host app and the demo app with `build-for-testing`, once per Xcode,
 * platform and source version, under .duobridge/build/. Device builds sign with the team from
 * the local config (or runner/Config/Local.xcconfig).
 */
export async function ensureRunnerBuild(
  xcode: XcodeInstall,
  platform: "simulator" | "device",
  config: LocalConfig,
  log: (line: string) => void = () => {},
): Promise<RunnerBuild> {
  const signingKey = platform === "device" ? `${config.developmentTeam ?? ""}|${config.bundlePrefix ?? ""}` : "";
  const key = sourceHash(`${xcode.build}|${xcode.developerDir}|${platform}|${signingKey}`);
  const dir = join(cacheDir(), "build", `${platform}-${xcode.version}-${key}`);
  const stamp = join(dir, "built.json");
  const started = Date.now();
  let built = false;
  if (!existsSync(stamp)) {
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, "building.lock");
    try {
      const fd = openSync(lock, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
    } catch {
      const holder = Number(readFileSync(lock, "utf8"));
      if (pidAlive(holder)) throw new Error(`Another DuoBridge process (pid ${holder}) is building the runner in ${dir}; try again when it ends.`);
      unlinkSync(lock);
      return ensureRunnerBuild(xcode, platform, config, log);
    }
    try {
      const args = [
        "build-for-testing",
        "-project", RUNNER_PROJECT,
        "-scheme", "DuoBridgeRunner",
        "-configuration", "Debug",
        "-destination", platform === "simulator" ? "generic/platform=iOS Simulator" : "generic/platform=iOS",
        "-derivedDataPath", dir,
        "-quiet",
      ];
      if (platform === "device") {
        if (!config.developmentTeam && !existsSync(join(RUNNER_SOURCES, "Config", "Local.xcconfig"))) {
          throw new Error(
            "Building the runner for a phone needs your development team: set developmentTeam in .duobridge/config.json " +
              "(or DEVELOPMENT_TEAM in runner/Config/Local.xcconfig).",
          );
        }
        // Only profiles already on this Mac, unless the config explicitly allows Xcode to register things.
        if (config.allowProvisioningUpdates) args.push("-allowProvisioningUpdates");
        if (config.developmentTeam) args.push(`DEVELOPMENT_TEAM=${config.developmentTeam}`);
      }
      if (config.bundlePrefix) args.push(`DUOBRIDGE_BUNDLE_PREFIX=${config.bundlePrefix}`);
      log(`building the runner with Xcode ${xcode.version} for ${platform}s (one-time; a few minutes on a busy Mac)`);
      const r = await proc("xcodebuild", args, { env: { DEVELOPER_DIR: xcode.developerDir }, timeoutMs: 45 * 60_000 });
      writeFileSync(join(dir, "build.log"), r.stdout + r.stderr);
      if (r.code !== 0) {
        const errors = (r.stdout + r.stderr).split("\n").filter((l) => /error:/.test(l)).slice(0, 8).join("\n");
        throw new Error(`Building the runner failed (exit ${r.code}); see ${join(dir, "build.log")}\n${errors}`);
      }
      writeFileSync(stamp, JSON.stringify({ at: new Date().toISOString(), xcode: xcode.version, platform, ms: r.ms }));
      built = true;
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        /* already gone */
      }
    }
  }
  const products = join(dir, "Build", "Products");
  const xctestrun = readdirSync(products).find((n) => n.endsWith(".xctestrun"));
  if (!xctestrun) throw new Error(`No .xctestrun in ${products}; delete ${dir} and try again.`);
  const sub = join(products, platform === "simulator" ? "Debug-iphonesimulator" : "Debug-iphoneos");
  const demoApp = join(sub, "DuoBridgeDemo.app");
  const runnerApp = join(sub, "DuoBridgeRunner-Runner.app");
  const hostApp = join(sub, "DuoBridgeRunnerHost.app");
  let signing: Signing[] | undefined;
  if (platform === "device") {
    signing = [];
    for (const app of [demoApp, runnerApp, hostApp]) {
      const profilePath = join(app, "embedded.mobileprovision");
      let profile: string | null = null;
      let team: string | null = null;
      if (existsSync(profilePath)) {
        const cms = await proc("security", ["cms", "-D", "-i", profilePath]);
        profile = cms.stdout.match(/<key>Name<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? null;
        team = cms.stdout.match(/<key>TeamIdentifier<\/key>\s*<array>\s*<string>([^<]*)<\/string>/)?.[1] ?? null;
      }
      const verify = await proc("codesign", ["--verify", "--deep", "--strict", app]);
      signing.push({ app: app.split("/").pop() ?? app, profile, team, valid: verify.code === 0 });
    }
  }
  return {
    dir,
    signing,
    platform,
    xcode,
    xctestrun: join(products, xctestrun),
    demoApp,
    runnerApp,
    bundleIds: {
      demo: await plistValue(join(demoApp, "Info.plist"), "CFBundleIdentifier"),
      runner: await plistValue(join(hostApp, "Info.plist"), "CFBundleIdentifier"),
      xctrunner: await plistValue(join(runnerApp, "Info.plist"), "CFBundleIdentifier"),
    },
    built,
    buildMs: Date.now() - started,
  };
}
