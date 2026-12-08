import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, type ChildProcess } from "node:child_process";

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export class CommandError extends Error {
  constructor(
    message: string,
    readonly result: ExecResult,
  ) {
    super(message);
  }
}

/** The children one command (one `withDeadline` call) started, and whether it ran out of time. */
interface Scope {
  children: Set<ChildProcess>;
  cancelled: boolean;
}

const scopes = new AsyncLocalStorage<Scope>();

/**
 * Runs a program without a shell. Never throws on a non-zero exit; callers decide. Inside a
 * command that has run out of time it starts nothing and answers with exit code 1.
 */
export function run(
  file: string,
  args: string[],
  opts: { timeoutMs?: number; maxBuffer?: number } = {},
): Promise<ExecResult> {
  const scope = scopes.getStore();
  if (scope?.cancelled) {
    return Promise.resolve({ stdout: "", stderr: "not started: the command ran out of time", code: 1 });
  }
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { timeout: opts.timeoutMs ?? 60_000, maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        scope?.children.delete(child);
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ stdout: String(stdout), stderr: String(stderr), code });
      },
    );
    scope?.children.add(child);
  });
}

/** Like run, but throws CommandError when the exit code is non-zero. */
export async function runOk(
  file: string,
  args: string[],
  opts?: { timeoutMs?: number },
): Promise<ExecResult> {
  const result = await run(file, args, opts);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-5).join("\n");
    throw new CommandError(`${file} ${args.join(" ")} exited ${result.code}: ${detail}`, result);
  }
  return result;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Seconds a whole command may take before it is abandoned (`--timeout`, `DUOBRIDGE_TIMEOUT`). */
export const DEFAULT_COMMAND_TIMEOUT_S = 180;

/**
 * Runs `work`, and if it hasn't settled within `ms`, stops every child process it started and
 * then rejects with `onTimeout()`. The work itself can't be interrupted, but from then on it can
 * start no new process (see `run`), so it ends at its next one. Stopping is SIGTERM, then SIGKILL
 * after 2 s: `simctl spawn` passes SIGTERM on to the program it started in the simulator, so the
 * in-guest helper stops sending hinge events too (measured 2026-11-17).
 */
export function withDeadline<T>(work: () => Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  const scope: Scope = { children: new Set(), cancelled: false };
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      scope.cancelled = true;
      void stopChildren([...scope.children]).then(() => reject(onTimeout()));
    }, ms);
    scopes.run(scope, work).then(
      (value) => {
        clearTimeout(timer);
        if (!scope.cancelled) resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        if (!scope.cancelled) reject(err);
      },
    );
  });
}

async function stopChildren(children: ChildProcess[]): Promise<void> {
  const running = children.filter((child) => child.exitCode === null && child.signalCode === null);
  const exited = Promise.all(running.map((child) => new Promise((done) => child.once("exit", done))));
  for (const child of running) child.kill("SIGTERM");
  const grace = sleep(2000).then(() => {
    for (const child of running) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  await Promise.race([exited, grace]);
  await exited;
}
