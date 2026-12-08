import { execFile } from "node:child_process";

export interface ProcResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
  ms: number;
}

/** Runs a program without a shell; never throws on a non-zero exit. */
export function proc(
  file: string,
  args: string[],
  opts: { timeoutMs?: number; env?: Record<string, string | undefined>; cwd?: string } = {},
): Promise<ProcResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: 256 * 1024 * 1024,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        cwd: opts.cwd,
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        const code = e ? (typeof e.code === "number" ? e.code : 1) : 0;
        resolve({ stdout: String(stdout), stderr: String(stderr), code, timedOut: Boolean(e?.killed), ms: Date.now() - started });
      },
    );
  });
}

/** Environment for a command that must use a particular Xcode. */
export const xcodeEnv = (developerDir?: string) => (developerDir ? { DEVELOPER_DIR: developerDir } : {});

/** True while a process with this pid exists (EPERM still means it exists). */
export function pidAlive(pid: number | undefined | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The command line of a live process, or null. */
export async function commandLine(pid: number): Promise<string | null> {
  const r = await proc("ps", ["-o", "command=", "-p", String(pid)], { timeoutMs: 10_000 });
  return r.code === 0 ? r.stdout.trim() || null : null;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A process's start time as ps prints it (lstart), or null: with the pid, it names one process. */
export async function startTime(pid: number): Promise<string | null> {
  const r = await proc("ps", ["-o", "lstart=", "-p", String(pid)], { timeoutMs: 10_000 });
  return r.code === 0 ? r.stdout.trim() || null : null;
}
