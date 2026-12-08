#!/usr/bin/env node
// Plays the person for the XCTest helper on a simulator: watches an xcodebuild log for the
// helper's DUOBRIDGE-HUMAN-REQUEST lines and does each with DuoBridge's CLI, so the real-hardware
// path (print a request, wait for the hinge to read back) can be tried without hardware.
// Used by scripts/e2e-xctest.sh --person, and to answer a `duobridge test run --person` on a
// simulator: give it the runs folder and it follows the newest run's xcodebuild.log. Build the
// CLI first (npm run build).
//
// Usage: node scripts/answer-requests.mjs <simulator-udid> <xcodebuild-log | runs-folder> [developer-dir]
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [udid, target, developerDir] = process.argv.slice(2);
if (!udid || !target) {
  console.error("usage: answer-requests.mjs <simulator-udid> <xcodebuild-log> [developer-dir]");
  process.exit(2);
}
const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
// A runs folder: the newest run started after this script, once its xcodebuild.log appears.
const started = Date.now();
const watchingFolder = existsSync(target) && statSync(target).isDirectory();
let log = watchingFolder ? null : target;
function findLog() {
  if (log) return log;
  const runs = readdirSync(target)
    .map((name) => join(target, name, "xcodebuild.log"))
    // Created after this script started: an earlier run's log, still being flushed, isn't it.
    .filter((path) => existsSync(path) && statSync(path).birthtimeMs >= started)
    .sort((a, b) => statSync(b).birthtimeMs - statSync(a).birthtimeMs);
  log = runs[0] ?? null;
  if (log) console.log(`following ${log}`);
  return log;
}
const env = developerDir ? { ...process.env, DEVELOPER_DIR: developerDir } : process.env;

/** The CLI command for each request the helper can make. */
function command(request) {
  switch (request.action) {
    case "fold":
    case "unfold":
      return [request.action];
    case "hinge":
      return ["hinge", String(request.degrees)];
    case "rotate":
      return ["rotate", request.orientation];
    default:
      return null;
  }
}

const seen = new Set();
const queue = [];
let offset = 0;
let partial = "";
let busy = false;

function readNewLines() {
  if (!findLog() || !existsSync(log)) return;
  const fd = openSync(log, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, offset);
      if (n <= 0) break;
      offset += n;
      partial += chunk.subarray(0, n).toString("utf8");
    }
  } finally {
    closeSync(fd);
  }
  const lines = partial.split("\n");
  partial = lines.pop() ?? "";
  for (const line of lines) {
    const match = line.match(/DUOBRIDGE-HUMAN-REQUEST (\{.*\})/);
    if (!match) continue;
    const request = JSON.parse(match[1]);
    if (seen.has(request.id)) continue;
    seen.add(request.id);
    // A request that gives a person only a few seconds is a test that nobody answers (the helper's
    // testAskingAPersonWhoDoesntAnswerSkips waits 3 s): playing the person there would fail it.
    if (typeof request.timeoutSeconds === "number" && request.timeoutSeconds <= 5) {
      console.log(`left alone ${request.id}: ${request.timeoutSeconds} s is a test that nobody answers`);
      continue;
    }
    queue.push(request);
  }
}

function answerNext() {
  if (busy || queue.length === 0) return;
  const request = queue.shift();
  const args = command(request);
  if (!args) {
    console.log(`skipped ${request.id}: unknown action ${request.action}`);
    return;
  }
  busy = true;
  const started = Date.now();
  execFile("node", [cli, ...args, "-d", udid], { env, timeout: 170_000 }, (error, stdout) => {
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    let detail = "";
    try {
      const reply = JSON.parse(stdout);
      detail = reply.ok ? JSON.stringify(reply.result?.verified ?? []) : reply.error;
    } catch {
      detail = String(error ?? stdout).slice(0, 300);
    }
    console.log(`answered ${request.id} (${args.join(" ")}): ${error ? "failed" : "ok"} in ${seconds} s ${detail}`);
    busy = false;
    answerNext();
  });
}

console.log(`watching ${target} for DUOBRIDGE-HUMAN-REQUEST lines (simulator ${udid})`);
const parent = process.ppid;
setInterval(() => {
  // Its starter (scripts/e2e-xctest.sh) stops it; if that has gone, stop too.
  if (process.ppid !== parent) process.exit(0);
  readNewLines();
  answerNext();
}, 250);
process.on("SIGTERM", () => process.exit(0));
