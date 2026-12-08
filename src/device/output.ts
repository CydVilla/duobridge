import type { OpResult } from "./ops.js";
import { scrubOutput } from "./relay.js";

/**
 * The one way a step leaves the process, for the CLI and the MCP server alike: the result,
 * summary and data as JSON, then the snapshot or diff as text, all through the same scrubber
 * (no phone's name or identifier, no tunnel address).
 */
export function stepTexts(r: OpResult): { json: string; extra: string[] } {
  const { snapshot, diff, ...data } = r.data as Record<string, unknown>;
  const json = scrubOutput(JSON.stringify({ result: r.result, summary: r.summary, step: r.step, run: r.run, data }, null, 2));
  const extra = [diff, snapshot].filter((t): t is string => typeof t === "string").map(scrubOutput);
  return { json, extra };
}

/** The CLI's JSON for a step: `ok` first, as the command line has always printed it. */
export function stepJson(r: OpResult): string {
  return scrubOutput(JSON.stringify({ ok: r.result === "passed", ...r }, null, 2));
}
