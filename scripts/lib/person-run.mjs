#!/usr/bin/env node
// Checks a `duobridge test run --person` that scripts/answer-requests.mjs answered on a simulator
// (scripts/e2e-xctest.sh --person):
//   - each request's ASK line went to the relay at most 2 s after the XCTest helper printed it
//     (the helper's own "at", the same clock as the Mac's on a simulator; the run's relayLagMs);
//   - each was answered and confirmed by a reading (an angle, or a turn read back), none blocked;
//   - the relay has an ASK (perhaps asked again, with the same number) and a DONE per request;
//   - the expected number of tests passed and none failed.
// Usage: node scripts/lib/person-run.mjs <test-run.json> <relay.log> [--passed N] [--max-lag-ms MS]
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** What a reading must show to count as confirmed: an angle, or a turn read back. */
const CONFIRMED = /\d°|turned (portrait|landscape|upright|back|with the cover|as asked)/;

/** The checks on one run: `{ ok, lines, problems }`; `run` is the test run's JSON answer. */
export function checkPersonRun(run, relayText, { maxLagMs = 2000, passed } = {}) {
  const problems = [];
  const lines = [];
  const requests = run?.data?.requests ?? [];
  const tests = run?.data?.tests ?? [];
  if (!requests.length) problems.push("no person requests were made");
  for (const r of requests) {
    const lag = r.relayLagMs;
    lines.push(`request ${r.n} ${r.action}: ${r.result}, ${r.reading}; asked ${lag === null || lag === undefined ? "?" : `${lag} ms`} after the helper printed it`);
    if (typeof lag !== "number") problems.push(`request ${r.n}: the helper's print time is missing, so the lag can't be checked`);
    else if (lag > maxLagMs) problems.push(`request ${r.n}: its ASK line was written ${lag} ms after the helper printed it (limit ${maxLagMs} ms)`);
    if (r.result !== "passed") problems.push(`request ${r.n} (${r.action}) is ${r.result}: ${r.reading}`);
    else if (!CONFIRMED.test(String(r.reading))) problems.push(`request ${r.n} (${r.action}) passed without a reading that confirms it: ${r.reading}`);
  }
  const relay = String(relayText ?? "").split("\n").filter(Boolean);
  // A request may be asked again with its own number (a clarification): counted once.
  const asks = [...new Set(relay.filter((l) => l.startsWith("ASK|")).map((l) => Number(l.split("|")[1])))];
  const dones = new Set(relay.filter((l) => l.startsWith("DONE|")).map((l) => Number(l.split("|")[1])));
  const blocked = relay.filter((l) => l.startsWith("BLOCKED|"));
  if (asks.length !== requests.length) problems.push(`the relay has ${asks.length} ASK lines for ${requests.length} requests`);
  for (const n of asks) if (!dones.has(n)) problems.push(`the relay has no DONE line for request ${n}`);
  for (const l of blocked) problems.push(`the relay says ${l}`);
  const count = (word) => tests.filter((t) => t.result === word).length;
  if (count("failed")) problems.push(`${count("failed")} test(s) failed: ${tests.filter((t) => t.result === "failed").map((t) => `${t.id}: ${t.summary}`).join("; ").slice(0, 400)}`);
  if (typeof passed === "number" && count("passed") !== passed) problems.push(`${count("passed")} test(s) passed, expected ${passed}`);
  lines.unshift(`${run?.result ?? "no result"}: ${run?.summary ?? ""}`);
  return { ok: problems.length === 0, lines, problems };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [jsonFile, relayFile, ...rest] = process.argv.slice(2);
  if (!jsonFile || !relayFile) {
    console.error("usage: person-run.mjs <test-run.json> <relay.log> [--passed N] [--max-lag-ms MS]");
    process.exit(2);
  }
  const opt = (name) => (rest.includes(name) ? Number(rest[rest.indexOf(name) + 1]) : undefined);
  let run = null;
  try {
    run = JSON.parse(readFileSync(jsonFile, "utf8"));
  } catch (err) {
    console.log(`FAIL: the test run's answer couldn't be read (${err.message})`);
    process.exit(1);
  }
  let relayText = "";
  try {
    relayText = readFileSync(relayFile, "utf8");
  } catch {
    /* no relay: counted as no ASK lines */
  }
  const r = checkPersonRun(run, relayText, { passed: opt("--passed"), maxLagMs: opt("--max-lag-ms") ?? 2000 });
  for (const line of r.lines) console.log(`  ${line}`);
  for (const p of r.problems) console.log(`  FAIL ${p}`);
  console.log(r.ok ? "PASS" : "FAIL");
  process.exit(r.ok ? 0 : 1);
}
