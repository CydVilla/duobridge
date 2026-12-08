// Ctrl-C and SIGTERM for the scripts that drive DuoBridge's CLI while a person holds the phone
// (hardware-check.mjs, hardware-session2.mjs). A signal is remembered, never left to end the
// script mid-step: a command ended by a signal (or exiting 130, as DuoBridge's own commands do
// when stopped) counts as an interruption too, waits end early, `check()` throws `Interrupted`,
// and the script's own `finally` stops its session and says what is still held.
import { spawn, spawnSync } from "node:child_process";

export class Interrupted extends Error {}

export function interruptions() {
  let signal = null;
  let cleaningUp = false;
  /** The command running now (async), so a signal sent to the script alone reaches it too. */
  let current = null;
  const wakers = new Set();
  const note = (code, sig) => {
    if (sig || code === 130) signal ??= sig ?? "SIGINT";
  };
  for (const s of ["SIGINT", "SIGTERM"]) {
    process.on(s, () => {
      signal = s;
      for (const wake of wakers) wake();
      // Ctrl-C reaches the command too (same process group); otherwise pass the signal on.
      const child = current;
      if (child && s === "SIGTERM") child.kill("SIGTERM");
      if (child && s === "SIGINT") setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill("SIGINT"), 2000);
    });
  }
  const check = () => {
    if (signal && !cleaningUp) throw new Interrupted(`stopped by ${signal}`);
  };
  return {
    get signal() {
      return signal;
    },
    check,
    /** From here on (the cleanup) nothing throws for the signal already seen. */
    cleanUp() {
      cleaningUp = true;
    },
    /** A command whose standard output is collected; the script notices a signal meanwhile. */
    async run(cmd, args, opts = {}) {
      const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "inherit"] });
      current = child;
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
      const end = await new Promise((done) => child.on("close", (status, sig) => done({ status, signal: sig })));
      current = null;
      note(end.status, end.signal);
      return { stdout, ...end };
    },
    /**
     * The same, blocking (for scripts written around synchronous calls): a signal from Ctrl-C ends
     * the command too and is noticed when it returns; one sent to the script alone waits for it.
     */
    runSync(cmd, args, opts = {}) {
      const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts, stdio: ["ignore", "pipe", "inherit"] });
      note(r.status, r.signal);
      return r;
    },
    /** Waits, but no longer than until a signal arrives; then `check()` throws. */
    async sleep(ms) {
      await new Promise((done) => {
        const wake = () => {
          clearTimeout(timer);
          wakers.delete(wake);
          done();
        };
        const timer = setTimeout(wake, ms);
        wakers.add(wake);
      });
      check();
    },
  };
}
