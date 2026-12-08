// The simulators' notification service, for the checks that need a banner (F6, F8b, e2e:device).
//
// On the iOS 27.1 Duo simulator the notification server runs in SpringBoard and serves nothing
// until a few minutes after boot: in the probe of 2026-11-18 the runner's permission read went
// unanswered from 47 s to 147 s after boot and was answered from 155 s on, as soon as SpringBoard
// loaded its notification data store (151 s); in other sessions the first answer came about 4
// minutes after boot. So these checks read the permission every 10 s until it answers, up to 6
// minutes after the boot, and say how long they waited. On a runtime where the read never answers,
// banners are checked on 27.1 and on the phone.
import { spawnSync } from "node:child_process";

/** The longest wait: 6 minutes after the simulator's boot. */
export const WAIT_AFTER_BOOT_MS = 6 * 60_000;

/** When the simulator booted: the start of its launchd_sim on this Mac; null if it isn't running. */
export function simulatorBootedAt(udid) {
  const line = spawnSync("ps", ["-axo", "lstart=,command="], { encoding: "utf8" }).stdout
    .split("\n").find((l) => /launchd_sim/.test(l) && l.includes(udid));
  const t = line ? Date.parse(line.trim().split(/\s+/).slice(0, 5).join(" ")) : NaN;
  return Number.isFinite(t) ? t : null;
}

/** The simulator's runtime (for example "27.1"), from simctl's list; null if not found. */
export function simulatorRuntime(udid) {
  const r = spawnSync("xcrun", ["simctl", "list", "devices", "-j"], { encoding: "utf8" });
  try {
    for (const [runtime, devices] of Object.entries(JSON.parse(r.stdout).devices)) {
      if (devices.some((d) => d.udid === udid)) return runtime.match(/iOS-(\d+)-(\d+)/)?.slice(1).join(".") ?? null;
    }
  } catch {
    /* unreadable */
  }
  return null;
}

/**
 * Reads the permission (`read()` returns "authorized", "denied", "not-determined", … or "unknown"
 * for no answer) every 10 s until it answers, up to 6 minutes after the boot (or from now when the
 * boot time can't be found). Returns the answer, the seconds waited, the seconds since boot, and
 * a line saying so.
 */
export async function permissionAfterWaiting(udid, read, sleep) {
  const boot = simulatorBootedAt(udid);
  const until = (boot ?? Date.now()) + WAIT_AFTER_BOOT_MS;
  const started = Date.now();
  let auth = read();
  while (auth === "unknown" && Date.now() < until) {
    await sleep(10_000);
    auth = read();
  }
  const waitedS = Math.round((Date.now() - started) / 1000);
  const sinceBootS = boot ? Math.round((Date.now() - boot) / 1000) : null;
  const when = `${waitedS} s${sinceBootS === null ? " (boot time unknown)" : `, ${sinceBootS} s after the simulator booted`}`;
  const line = auth === "unknown"
    ? `the simulator's notification service didn't answer in ${when}`
    : `the permission read answered "${auth}" after waiting ${when}`;
  return { auth, waitedS, sinceBootS, line };
}
