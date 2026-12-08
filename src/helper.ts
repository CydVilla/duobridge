import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostCapabilities } from "./capabilities.js";
import { run, runOk } from "./exec.js";

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), "..", "native", "hinge-helper.m");
// The helper also handles device orientation; the file keeps its first name.

/**
 * The only thing DuoBridge writes outside this repo: the compiled helper, cached under
 * ~/Library/Caches/duobridge/<hash>/. The hash covers the source, the Xcode build and the
 * simulator SDK, so an Xcode update rebuilds it. Delete the folder at any time.
 */
export const CACHE_ROOT = join(homedir(), "Library", "Caches", "duobridge");

let built: Promise<string> | undefined;

export function helperPath(): Promise<string> {
  built ??= build().catch((e) => {
    built = undefined;
    throw e;
  });
  return built;
}

async function build(): Promise<string> {
  const caps = await hostCapabilities();
  if (!caps.iphonesimulatorSdk) throw new Error("The iOS Simulator SDK is missing; cannot build the Duo helper.");
  const source = await readFile(SOURCE);
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const key = createHash("sha256")
    .update(source)
    .update(`${caps.xcodeBuild}|${caps.developerDir}|${caps.iphonesimulatorSdk}|${arch}`)
    .digest("hex")
    .slice(0, 16);
  const dir = join(CACHE_ROOT, key);
  const out = join(dir, "duobridge-hinge");
  if (existsSync(out)) return out;

  await mkdir(dir, { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  await runOk(
    "xcrun",
    [
      "-sdk", "iphonesimulator", "clang", "-fobjc-arc", "-O2", "-arch", arch,
      "-mios-simulator-version-min=17.0",
      "-framework", "Foundation", "-framework", "IOKit", "-framework", "CoreMotion",
      SOURCE, "-o", tmp,
    ],
    { timeoutMs: 120_000 },
  );
  // Ad hoc signature only; simctl spawn refuses unsigned arm64 binaries.
  await runOk("codesign", ["-f", "-s", "-", tmp]);
  await rename(tmp, out);
  return out;
}

export interface HelperReply {
  ok: boolean;
  angle?: number | null;
  /** Degrees for `set`, an orientation name for `rotate`. */
  target?: number | string;
  /** Device orientation from CoreMotion (`orientation`, `rotate`). */
  orientation?: string | null;
  /** Interface orientation SpringBoard applied on the active panel (`orientation`, `rotate`). */
  interface?: string;
  /** Hinge events sent by `set`: more than one means a resend or a nudge. */
  events?: number;
  error?: string;
}

/** Runs the helper inside the booted simulator and parses its one-line JSON reply. */
export async function runHelper(udid: string, args: string[]): Promise<HelperReply> {
  const bin = await helperPath();
  const r = await run("xcrun", ["simctl", "spawn", udid, bin, ...args], { timeoutMs: 30_000 });
  const line = r.stdout.trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(line) as HelperReply;
  } catch {
    return { ok: false, error: `helper exited ${r.code} with no JSON: ${(r.stderr || r.stdout).trim()}` };
  }
}
