import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { runsDir } from "./config.js";
import { redact } from "./relay.js";

/**
 * Step results, and only these. `passed` needs a read-back that confirms the outcome; anything
 * that ran without one is `inconclusive`.
 */
export type StepResult = "passed" | "failed" | "blocked" | "not-run" | "inconclusive";
export const STEP_RESULTS: StepResult[] = ["passed", "failed", "blocked", "not-run", "inconclusive"];

export interface Step {
  seq: number;
  at: string;
  command: string;
  device?: string;
  /** What was asked, without the session token. Typed text is kept: runs stay on this Mac. */
  args?: Record<string, unknown>;
  result: StepResult;
  /** One line: what happened and how it was checked. */
  summary: string;
  ms: number;
  /** Paths relative to the run folder. */
  evidence?: { snapshot?: string; diff?: string; screenshot?: string; files?: string[] };
}

export interface RunMeta {
  label: string;
  /** Only the kind and OS: run files never hold a device's name or identifier. */
  device?: { kind: string; os: string | null; foldable?: boolean };
  startedAt: string;
  endedAt?: string;
  notes?: string[];
}

/** A folder label that doesn't carry a phone's own name (which often holds a person's name). */
export function runLabel(target: { kind: string; name: string; productType: string }): string {
  return target.kind === "physical" ? `phone-${target.productType}` : target.name;
}

/** Removes names, identifiers, tunnel addresses and home paths from values bound for run files. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)]));
  return value;
}

/** A folder of artifacts for one session or test run: steps.jsonl, snapshots, screenshots, logs, crashes, report. */
export class Run {
  constructor(readonly dir: string) {}

  static root() {
    return runsDir();
  }

  static create(label: string, device?: RunMeta["device"]): Run {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
    let dir = join(Run.root(), `${stamp}-${label.replace(/[^\w.-]+/g, "-").slice(0, 40)}`);
    for (let n = 2; existsSync(dir); n++) dir = `${dir.replace(/-\d+$/, "")}-${n}`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const run = new Run(dir);
    run.writeMeta({ label, device, startedAt: new Date().toISOString() });
    return run;
  }

  /** The run at `dir`, made again (empty, 0700) when it is gone, so its steps never go elsewhere. */
  static at(dir: string, device?: RunMeta["device"]): Run {
    const run = new Run(dir);
    if (!existsSync(join(dir, "run.json"))) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      run.writeMeta({ label: basename(dir), device, startedAt: new Date().toISOString(), notes: ["made again: the session's run folder was gone"] });
    }
    return run;
  }

  static latest(): Run | null {
    if (!existsSync(Run.root())) return null;
    const dirs = readdirSync(Run.root()).filter((d) => existsSync(join(Run.root(), d, "run.json"))).sort();
    return dirs.length ? new Run(join(Run.root(), dirs[dirs.length - 1])) : null;
  }

  meta(): RunMeta {
    return JSON.parse(readFileSync(join(this.dir, "run.json"), "utf8")) as RunMeta;
  }

  writeMeta(meta: RunMeta) {
    writeFileSync(join(this.dir, "run.json"), JSON.stringify(redactValue(meta), null, 2), { mode: 0o600 });
  }

  steps(): Step[] {
    const file = join(this.dir, "steps.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Step);
  }

  /** Saves an artifact and returns its path relative to the run folder. */
  save(sub: string, name: string, data: string | Buffer): string {
    const folder = join(this.dir, sub);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, name);
    writeFileSync(path, typeof data === "string" ? redact(data) : data, { mode: 0o600 });
    return relative(this.dir, path);
  }

  path(rel: string) {
    return join(this.dir, rel);
  }

  record(step: Omit<Step, "seq" | "at">): Step {
    const full = redactValue({ seq: this.steps().length + 1, at: new Date().toISOString(), ...step }) as Step;
    appendFileSync(join(this.dir, "steps.jsonl"), JSON.stringify(full) + "\n", { mode: 0o600 });
    return full;
  }

  /** Writes report.md and report.json; returns their paths and the totals. */
  writeReport(): { markdown: string; json: string; totals: Record<StepResult, number>; steps: number } {
    const meta = this.meta();
    const steps = this.steps();
    const totals = Object.fromEntries(STEP_RESULTS.map((r) => [r, steps.filter((s) => s.result === r).length])) as Record<StepResult, number>;
    const json = join(this.dir, "report.json");
    // Reports name the device by kind and OS only: no name, no identifier.
    const device = meta.device ? { kind: meta.device.kind, os: meta.device.os } : undefined;
    writeFileSync(json, JSON.stringify(redactValue({ run: basename(this.dir), ...meta, device, totals, steps }), null, 2), { mode: 0o600 });

    const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
    // A link's target is a URL (spaces, `|`, parentheses, `#` and `?` encoded); its label is cell text.
    const target = (p: string) => encodeURI(p).replace(/[()#?]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const label = (p: string) => cell(basename(p)).replace(/[[\]]/g, "\\$&");
    const lines = [
      `# DuoBridge run ${basename(this.dir)}`,
      "",
      meta.device ? `- Device: a ${meta.device.kind === "physical" ? "phone" : "simulator"}, iOS ${meta.device.os ?? "?"}` : "- Device: none",
      `- Started: ${meta.startedAt}${meta.endedAt ? `, ended ${meta.endedAt}` : ""}`,
      `- Results: ${STEP_RESULTS.map((r) => `${totals[r]} ${r}`).join(", ")}`,
      ...(meta.notes ?? []).map((n) => `- Note: ${n}`),
      "",
      "| # | Time | Command | Result | ms | What happened | Evidence |",
      "|---|---|---|---|---|---|---|",
      ...steps.map((s) => {
        const ev = s.evidence ?? {};
        const links = [ev.snapshot, ev.diff, ev.screenshot, ...(ev.files ?? [])]
          .filter((p): p is string => Boolean(p))
          .map((p) => `[${label(p)}](${target(p)})`)
          .join(" ");
        return `| ${s.seq} | ${s.at.slice(11, 19)} | ${cell(s.command)} | **${s.result}** | ${s.ms} | ${cell(s.summary)} | ${links} |`;
      }),
      "",
    ];
    const markdown = join(this.dir, "report.md");
    writeFileSync(markdown, redact(lines.join("\n")), { mode: 0o600 });
    return { markdown, json, totals, steps: steps.length };
  }
}

/**
 * Deletes a run folder, and says whether it is gone: only a folder holding run.json whose real
 * path is directly inside the runs folder, never a symlink (review M1, 2026-11-29). Used for a
 * session that could read the share sheet's own process, once its result is written.
 */
export function forgetRun(dir: string): boolean {
  if (!dir) return false;
  let real: string;
  try {
    if (lstatSync(dir).isSymbolicLink()) return false;
    real = realpathSync(dir);
  } catch {
    return !existsSync(dir);
  }
  if (dirname(real) !== realpathSync(runsDir()) || !existsSync(join(real, "run.json"))) return false;
  try {
    rmSync(real, { recursive: true, force: true });
  } catch {
    /* said below */
  }
  return !existsSync(real);
}
