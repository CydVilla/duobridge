import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The DuoBridge checkout (two levels up from dist/device/ or src/device/). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const RUNNER_PROJECT = join(REPO_ROOT, "runner", "DuoBridgeRunner.xcodeproj");
export const RUNNER_SOURCES = join(REPO_ROOT, "runner");

/**
 * Where DuoBridge keeps things, per user and never in the folder it was started from (an MCP
 * server started in another project must not write tokens or runs into that project):
 *
 *   config     ~/Library/Application Support/duobridge/config.json
 *   cache      ~/Library/Caches/duobridge/           sessions, builds, install records
 *   runs       ~/Library/Caches/duobridge/runs/      unless the config's runsDir says otherwise
 *   leases     ~/Library/Caches/duobridge/leases/    always: one session per device on this Mac
 *
 * DUOBRIDGE_HOME (tests) puts config.json, the cache and runs under one folder instead; leases
 * stay machine-wide, so a second "home" still can't take a device from the first. Folders are
 * created 0700 and the files that matter 0600.
 */
export function stateHome(): string | null {
  return process.env.DUOBRIDGE_HOME ? resolve(process.env.DUOBRIDGE_HOME) : null;
}

const ensure = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};

export function configFile(): string {
  const home = stateHome();
  return home ? join(home, "config.json") : join(homedir(), "Library", "Application Support", "duobridge", "config.json");
}

/** Sessions, builds and install records. */
export function cacheDir(): string {
  const home = stateHome();
  return ensure(home ? join(home, "cache") : join(homedir(), "Library", "Caches", "duobridge"));
}

/** Run folders: steps, snapshots, screenshots, logs, reports. */
export function runsDir(): string {
  const home = stateHome();
  if (home) return ensure(join(home, "runs"));
  const configured = loadConfig().runsDir;
  return ensure(configured ? resolve(configured.replace(/^~(?=\/|$)/, homedir())) : join(homedir(), "Library", "Caches", "duobridge", "runs"));
}

/** Machine-wide, whatever DUOBRIDGE_HOME says: two sessions from anywhere never drive one device. */
export const LEASE_DIR = join(homedir(), "Library", "Caches", "duobridge", "leases");

/** The config file's fields. See docs/devices.md and docs/config.example.json. Never committed. */
export interface LocalConfig {
  /** Device used when a command names none: a simulator UDID or a physical device's identifier. */
  defaultDevice?: string;
  /**
   * Physical devices DuoBridge may use at all: an identifier, or {id, label} to name it in output
   * ("duo"; `-d duo` then works too). Any other phone is refused, and never named or identified in
   * output, logs or reports.
   */
  physicalDevices?: Array<string | { id: string; label?: string }>;
  /** Apple developer team id for signing the runner for a phone. */
  developmentTeam?: string;
  /** Bundle-id prefix for the runner and demo app (default dev.duobridge). */
  bundlePrefix?: string;
  /**
   * Apps a session may automate besides DuoBridge's demo app (exact bundle ids, no wildcard). A
   * session's allowlist can only be a subset of this plus the demo app. An Apple app counts only
   * when listed by its exact id (com.apple.mobilesafari for Safari), and never one on
   * NEVER_AUTOMATED (Settings, Passwords, Wallet, SpringBoard).
   */
  allow?: string[];
  /**
   * Processes besides the allowed apps whose screen the runner may read, by exact bundle id. Only
   * `com.apple.SharingUIService` (the system's share sheet, read while an allowed app shows one
   * whose contents its own tree doesn't hold) means anything; any other id is ignored. Off by
   * default (owner, 2026-11-28): list it for a run that needs the share sheet, remove it after.
   * Simulators get it; a phone only when `readThroughPhones` names it.
   */
  readThrough?: string[];
  /**
   * The phones `readThrough` applies to (the owner's Duo), by identifier or by the label their
   * `physicalDevices` entry gives them (not a positional `phone-2`). Only an iPhone Duo counts,
   * and none while DUOBRIDGE_HOME is set. Any other phone gets none: its share sheet would show
   * its owner's contacts.
   */
  readThroughPhones?: string[];
  /** Xcode to use per OS version prefix, e.g. {"27.2": "/Applications/Xcode-27.2.app"}. */
  xcode?: Record<string, string>;
  /** The runner stops itself after this many seconds without a command (default 1800). */
  idleSeconds?: number;
  /**
   * Let Xcode create or update provisioning (register app ids or devices) while building for a
   * phone. Off by default: the build must sign with profiles already on this Mac.
   */
  allowProvisioningUpdates?: boolean;
  /**
   * Also show await-human requests on the phone itself, as a notification banner from the runner
   * (default true for physical devices). Needs a session and the person's permission once; a
   * Focus hides the banner unless the runner app (DuoBridgeRunner) is allowed in it.
   */
  notifyOnPhone?: boolean;
  /** Seconds between showing a waiting request on the phone again (default 30; a banner lasts ~6 s). */
  phoneReminderSeconds?: number;
  /** Append relay lines (ASK|n|…, DONE|n|…, …) to this file; `--relay FILE` overrides it. */
  relayFile?: string;
  /**
   * The request window on this Mac (docs/request-window.md): opened when a person is asked, once
   * it is built (`npm run window:build`). Default on when built; false turns it off.
   */
  requestWindow?: boolean;
  /**
   * Projects (.xcodeproj or .xcworkspace, absolute paths) whose UI tests `test run` may build and
   * run on a phone. Once a suite runs, its tests can drive anything XCUITest can reach, so list
   * only suites you trust. Simulators don't need this.
   */
  testProjects?: string[];
  /** Where run folders go (default ~/Library/Caches/duobridge/runs). */
  runsDir?: string;
  /** Don't keep text typed into ordinary fields in run files (its length is kept). Secure fields never are. */
  withholdTypedText?: boolean;
}

export function loadConfig(): LocalConfig {
  const file = configFile();
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as LocalConfig;
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A phone the config allows, with the label output uses for it. */
export interface ConfiguredPhone {
  id: string;
  label: string;
}

/**
 * The config's phones with their labels: the one it gives, else "phone" (or "phone-2", … when
 * there are several). Labels are lower-case words, so they can't carry a device's own name.
 */
export function configuredPhones(config: LocalConfig = loadConfig()): ConfiguredPhone[] {
  const entries = config.physicalDevices ?? [];
  return entries.map((e, i) => {
    const id = typeof e === "string" ? e : e.id;
    const label = givenLabel(e) ?? (entries.length === 1 ? "phone" : `phone-${i + 1}`);
    return { id, label };
  });
}

/** The label a `physicalDevices` entry gives itself, when it is a valid one (lower-case words). */
function givenLabel(e: string | { id: string; label?: string }): string | undefined {
  const given = typeof e === "string" ? undefined : e.label;
  return given && /^[a-z0-9][a-z0-9-]{0,30}$/.test(given) ? given : undefined;
}

/** The bundle id of DuoBridge's demo app under the configured prefix. */
export const demoBundleId = (config: LocalConfig = loadConfig()) => `${config.bundlePrefix ?? "dev.duobridge"}.demo`;

/** The config file as text for people: never the real home path (run files carry none). */
export const CONFIG_WORDS = "~/Library/Application Support/duobridge/config.json";

/**
 * Apps no config can allow, by exact bundle id: in these one stray tap changes the phone's
 * security or moves money (Settings, Passwords, Wallet), or leaves every app (SpringBoard, the
 * Home Screen itself; system alerts in front of an allowed app are reached through `alert`, as
 * before). Chosen 2026-11-28. Change it here only: the
 * runner keeps the same list in `runner/Runner/Config.swift` (`RunnerConfig.neverAutomated`),
 * and `npm test` fails when the two differ.
 */
export const NEVER_AUTOMATED: Readonly<Record<string, string>> = {
  "com.apple.Preferences": "Settings",
  "com.apple.Passwords": "Passwords",
  "com.apple.Passbook": "Wallet",
  "com.apple.springboard": "SpringBoard",
};

/** The app's name when it is on the never-list (compared ignoring case), else null. */
export function neverAutomated(bundleId: string): string | null {
  const id = bundleId.toLowerCase();
  const hit = Object.keys(NEVER_AUTOMATED).find((k) => k.toLowerCase() === id);
  return hit ? NEVER_AUTOMATED[hit] : null;
}

/** A bundle id as Apple allows them: letters, digits, hyphens, dots; no wildcard. */
export const isBundleId = (s: string) => /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(s);

/**
 * A session's allowlist: what the caller asked for, narrowed to the config's `allow` plus the demo
 * app; never widened. An Apple app is allowed exactly when the config lists its exact bundle id
 * (2026-11-28); no
 * wildcard, nothing implied, and never one on the never-list. Without a request: the demo app and
 * the config's list. `ignored`: config entries that are no bundle id (a wildcard, say) or on the
 * never-list, which count for nothing.
 */
export function sessionAllowlist(
  requested: string[] | undefined,
  config: LocalConfig = loadConfig(),
): { allow: string[]; refused: string[]; ignored: string[] } {
  const listed = [demoBundleId(config), ...(config.allow ?? [])];
  const ignored = listed.filter((id) => !isBundleId(id) || neverAutomated(id) !== null);
  const permitted = listed.filter((id) => !ignored.includes(id));
  if (!requested?.length) return { allow: [...new Set(permitted)], refused: [], ignored };
  const allow = [...new Set(requested.filter((id) => permitted.includes(id)))];
  const refused = requested.filter((id) => !permitted.includes(id));
  return { allow, refused, ignored };
}

/**
 * The processes `readThrough` may name, with what each is for. One, by the owner's yes of
 * 2026-11-28: the share sheet's own process, read only to find and tap an app in the sheet. Any
 * other needs the owner's yes again (and code in the runner to read it).
 */
export const READ_THROUGH_PROCESSES: Readonly<Record<string, string>> = {
  "com.apple.SharingUIService": "the share sheet",
};

/**
 * What a session on `target` may read besides its allowed apps: the config's `readThrough`, kept
 * to READ_THROUGH_PROCESSES, on a simulator, or on an iPhone Duo `readThroughPhones` names by its
 * identifier or by a label the config gives it in `physicalDevices` (never a positional
 * `phone-2`, which moves to another phone when the list is reordered). Never on any other phone,
 * and on no phone while DUOBRIDGE_HOME is set: that is a whole other config, which tests use with
 * simulators (review S3, 2026-11-29). `note`: why something listed doesn't apply here.
 */
export function sessionReadThrough(
  target: { kind: string; id: string; foldable?: boolean },
  config: LocalConfig = loadConfig(),
): { readThrough: string[]; note?: string } {
  const listed = [...new Set(config.readThrough ?? [])];
  const known = listed.filter((id) => Object.hasOwn(READ_THROUGH_PROCESSES, id));
  const unknown = listed.filter((id) => !known.includes(id));
  const notes = unknown.length ? [`ignored in readThrough (only ${Object.keys(READ_THROUGH_PROCESSES).join(", ")} is read): ${unknown.join(", ")}`] : [];
  if (!known.length) return { readThrough: [], note: notes[0] };
  if (target.kind !== "simulator") {
    const off = (why: string) => {
      notes.push(`readThrough is off on this phone: ${why}`);
      return { readThrough: [], note: notes.join("; ") };
    };
    if (stateHome()) return off("DUOBRIDGE_HOME is set, and readThroughPhones counts only in the owner's own config");
    if (!target.foldable) return off("it isn't an iPhone Duo");
    const phones = config.readThroughPhones ?? [];
    const entry = (config.physicalDevices ?? []).find((e) => (typeof e === "string" ? e : e.id) === target.id);
    const label = entry === undefined ? undefined : givenLabel(entry);
    if (!phones.includes(target.id) && !(label !== undefined && phones.includes(label))) {
      return off("it isn't in readThroughPhones by its identifier or a label its physicalDevices entry gives it");
    }
  }
  return { readThrough: known, note: notes.length ? notes.join("; ") : undefined };
}

/**
 * Why a session can't have these apps, in words that say how to clear it: the never-list's apps
 * first (nothing clears that), else the line to add to the config.
 */
export function refusalWords(refused: string[]): string {
  const never = refused.filter((id) => neverAutomated(id) !== null);
  if (never.length) {
    const names = never.map((id) => `${id} (${neverAutomated(id)})`).join(", ");
    return `Never automated: ${names}. One stray tap there changes the phone's security or moves money, or leaves the app; the config can't allow ${never.length > 1 ? "them" : "it"}.`;
  }
  const malformed = refused.filter((id) => !isBundleId(id));
  if (malformed.length) {
    return `Not a bundle id: ${malformed.join(", ")}. The allowlist takes exact bundle ids (com.apple.mobilesafari), no wildcard.`;
  }
  const quoted = refused.map((id) => `"${id}"`).join(", ");
  return `Not in the config's allow list: ${refused.join(", ")} (add ${quoted} to "allow" in ${CONFIG_WORDS}, then start the session again; a session's --allow only narrows that list).`;
}
