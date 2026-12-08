import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LEASE_DIR } from "./config.js";
import { commandLine, pidAlive } from "./proc.js";

/**
 * One XCUITest session per device (a runner session or a test run), across every process on this
 * Mac. The lease names the process that keeps it alive (the runner's or the test run's
 * xcodebuild); when that process is gone, the lease is stale and the next one takes it over.
 */
export interface Lease {
  deviceId: string;
  /** Random per holder; only its holder may update or release the lease. */
  owner: string;
  /** The process keeping the device busy: the starter while starting, then xcodebuild. */
  pid: number;
  createdAt: string;
  updatedAt: string;
}

export class LeaseHeldError extends Error {
  constructor(readonly lease: Lease) {
    super(
      `The device is in use by another DuoBridge session or test run (pid ${lease.pid}, since ${lease.createdAt}). ` +
        "Stop that first; DuoBridge won't take a device from a live session.",
    );
  }
}

const file = (deviceId: string) => join(LEASE_DIR, `${deviceId.replace(/[^\w.-]/g, "_")}.json`);

export function readLease(deviceId: string): Lease | null {
  try {
    return JSON.parse(readFileSync(file(deviceId), "utf8")) as Lease;
  } catch {
    return null;
  }
}

/** Alive means the holder process exists and is still one of ours (not a reused pid). */
export async function leaseAlive(lease: Lease): Promise<boolean> {
  if (!pidAlive(lease.pid)) return false;
  const cmd = await commandLine(lease.pid);
  return cmd !== null && /xcodebuild|node|duobridge/.test(cmd);
}

/**
 * Takes the device's lease. Creating the file is atomic (O_EXCL). Taking over a stale lease is
 * atomic too: the stale file is renamed to a name only this taker knows, and only the process
 * whose rename succeeded (and which still finds the same stale lease in it) goes on to create a
 * new one; a second taker's rename fails and it starts over, then finds the new, live lease.
 */
export async function acquireLease(deviceId: string, owner: string): Promise<Lease> {
  mkdirSync(LEASE_DIR, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const lease: Lease = { deviceId, owner, pid: process.pid, createdAt: now, updatedAt: now };
  for (let attempt = 0; attempt < 5; attempt++) {
    const tmp = `${file(deviceId)}.${owner}.new`;
    writeFileSync(tmp, JSON.stringify(lease, null, 2), { mode: 0o600 });
    try {
      // link() fails if the lease exists: the create is atomic and the file is complete when seen.
      linkSync(tmp, file(deviceId));
      unlinkSync(tmp);
      return lease;
    } catch (err) {
      unlinkSync(tmp);
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const held = readLease(deviceId);
    if (!held) continue; // released between our attempt and the read
    if (held.owner === owner) return held;
    if (await leaseAlive(held)) throw new LeaseHeldError(held);
    const grave = `${file(deviceId)}.${owner}.stale`;
    try {
      renameSync(file(deviceId), grave);
    } catch {
      continue; // someone else moved it first
    }
    let moved: Lease | null = null;
    try {
      moved = JSON.parse(readFileSync(grave, "utf8")) as Lease;
    } catch {
      moved = null;
    }
    if (moved && moved.owner !== held.owner) {
      // Between our read and the rename, another taker replaced the stale lease with a live one: put it back.
      try {
        linkSync(grave, file(deviceId));
      } catch {
        /* a third one is there; the loop sorts it out */
      }
    }
    unlinkSync(grave);
  }
  const held = readLease(deviceId);
  if (held) throw new LeaseHeldError(held);
  throw new Error("Could not take the device's lease.");
}

export function updateLease(deviceId: string, owner: string, patch: Partial<Pick<Lease, "pid">>): void {
  const held = readLease(deviceId);
  if (!held || held.owner !== owner) throw new Error("Lost the device's lease.");
  const next = { ...held, ...patch, updatedAt: new Date().toISOString() };
  const tmp = `${file(deviceId)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(tmp, file(deviceId));
}

export function releaseLease(deviceId: string, owner: string): boolean {
  const held = readLease(deviceId);
  if (!held || held.owner !== owner) return false;
  try {
    unlinkSync(file(deviceId));
  } catch {
    /* already gone */
  }
  return true;
}

/** For tests: where a device's lease file lives. */
export const leaseFile = file;
