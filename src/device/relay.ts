import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { loadConfig } from "./config.js";
import * as requestWindow from "./request-window.js";

/**
 * The relay: one plain line per event for whoever passes requests on to the person holding the
 * phone (an agent in a chat, a script, someone watching CI). Format, one line each:
 *
 *   ASK|n|<request>             a person is asked to do something (n counts up per file)
 *   DONE|n|<what was read>      the request was confirmed by reading the device
 *   BLOCKED|n|<why>             not confirmed before the timeout
 *   RESULT|<name>|<status>|<summary>   a step or experiment ended (passed, failed, blocked, inconclusive, not-run)
 *   INFO|<words>                for the person, neither a request nor a result ("ready: up to 13
 *                               requests", "Portrait Orientation Lock must be off"); never a check
 *   FATAL|<what stopped everything>
 *
 * Lines never carry identifiers: device names, identifiers and tunnel addresses are removed.
 * The file comes from `--relay FILE`, else DUOBRIDGE_RELAY, else `relayFile` in the config.
 *
 * Each request event also goes to the request window's feed (request-window.ts), with or without a
 * relay file; the optional `meta` arguments only feed that window and change no line here.
 */

let override: string | null = null;
/** Phone names and identifiers: never in anything DuoBridge prints, returns or writes. */
const phoneWords = new Map<string, string>();
/** Simulator names: shown to callers, kept out of run files and relay lines. */
const simulatorNames = new Map<string, string>();

export function setRelayFile(path: string | null) {
  override = path ? resolve(path) : null;
}

/** A device name to keep out of output ("the phone") or, for a simulator, out of run files. */
export function hideName(name: string | null | undefined, as = "the phone") {
  if (!name) return;
  // Apple's own default names ("iPhone", "iPhone Duo") say nothing about anyone, and hiding them
  // would garble model names in output.
  if (as === "the phone" && /^(iPhone|iPad|iPod)\b[^’'‘]*$/i.test(name)) return;
  (as === "the simulator" ? simulatorNames : phoneWords).set(name, as);
}

/** A phone's identifier (devicectl's, or its UDID) to keep out of everything. */
export function hidePhoneId(id: string | null | undefined) {
  if (id && id.length >= 8) phoneWords.set(id, "the phone");
}

const replaceAll = (text: string, words: Map<string, string>) => {
  let out = text;
  // Each name in its composed and decomposed forms (an accent as one character or as a letter
  // plus a combining mark), so either spelling is found; the text itself is never normalised.
  const forms = [...words].flatMap(([word, as]) => [...new Set([word, word.normalize("NFC"), word.normalize("NFD")])].map((w) => [w, as] as const));
  // Longest first, so a name that contains another is replaced whole.
  for (const [word, as] of forms.sort((a, b) => b[0].length - a[0].length)) {
    out = out.split(word).join(as);
    if (/[A-Z]/i.test(word)) out = out.split(word.toLowerCase()).join(as).split(word.toUpperCase()).join(as);
  }
  return out;
};

/**
 * For everything that leaves the process (printed JSON, MCP results, error text, progress lines):
 * phones' names and identifiers, tunnel addresses, and the device names xcodebuild lists. Paths and
 * simulator UDIDs stay, since callers need them.
 */
export function scrubOutput(text: string): string {
  return replaceAll(text, phoneWords)
    .replace(/https?:\/\/\[[0-9a-f:]+\](:\d+)?/gi, "the phone's tunnel")
    .replace(/\bf[cd][0-9a-f]{2}(:[0-9a-f]{0,4}){2,7}\b/gi, "an address")
    // xcodebuild's destination lists name every device it knows, other people's phones included.
    .replace(/(\{[^{}\n]*?\bname:)[^,}\n]+/g, "$1a device")
    .replace(/[\p{L}\p{N}._-]+[’'‘]s (iPhone|iPad|Mac|MacBook|Apple Watch|Duo)\b[^,}\n]*/gu, "a device");
}

export function relayFile(): string | null {
  if (override) return override;
  const fromEnv = process.env.DUOBRIDGE_RELAY ?? process.env.DUOBRIDGE_HUMAN_LOG;
  if (fromEnv) return resolve(fromEnv);
  const fromConfig = loadConfig().relayFile;
  return fromConfig ? resolve(fromConfig) : null;
}

/**
 * Removes device names, identifiers, tunnel addresses and the home folder's path from text: for
 * relay lines and for every file in a run folder. Line breaks are kept.
 */
export function redact(text: string): string {
  let out = replaceAll(scrubOutput(text), simulatorNames);
  const home = homedir();
  if (home.length > 1) out = out.split(home).join("~");
  return out
    .replace(/\b[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\b/gi, "a device")
    .replace(/\b[0-9A-F]{8}-[0-9A-F]{16}\b/gi, "a device")
    .replace(/\b[0-9a-f]{40}\b/gi, "a device");
}

/** Removes names, identifiers and addresses from text meant for people, on one line. */
export function scrub(text: string): string {
  return redact(text)
    .replace(/\|/g, "/")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

function append(line: string) {
  const file = relayFile();
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${line}\n`, { mode: 0o600 });
}

/** Requests asked without a relay file in this process. */
let askedWithoutFile = 0;

/**
 * Writes an ASK line and returns its number. With a relay file, the file alone decides: one more
 * than its highest ASK (a file deleted and made again starts at 1). Without one, the numbers count
 * up within this process only; a new command starts again at 1.
 */
export function ask(text: string, meta?: requestWindow.AskMeta): number {
  const file = relayFile();
  let n: number;
  if (file) {
    const used = existsSync(file) ? readFileSync(file, "utf8").split("\n").map((l) => l.match(/^ASK\|(\d+)\|/)?.[1]).filter(Boolean).map(Number) : [];
    n = Math.max(0, ...used) + 1;
  } else {
    n = ++askedWithoutFile;
  }
  append(`ASK|${n}|${scrub(text)}`);
  requestWindow.asked(n, scrub(text), meta);
  return n;
}

/** Repeats or clarifies request n (same number): e.g. the phone was closed when a turn was asked. */
export function reask(n: number, text: string) {
  append(`ASK|${n}|${scrub(text)}`);
  requestWindow.reasked(n, scrub(text));
}

/** `state` (the window's only): done, opened-only, inconclusive or confirmed-by-person. */
export function done(n: number, text: string, state?: string) {
  append(`DONE|${n}|${scrub(text)}`);
  requestWindow.done(n, scrub(text), state);
}

/** `timedOut` (the window's only): nobody acted before the request's own time ran out. */
export function blocked(n: number, text: string, timedOut?: boolean) {
  append(`BLOCKED|${n}|${scrub(text)}`);
  requestWindow.blocked(n, scrub(text), timedOut);
}

export function result(name: string, status: string, text: string) {
  append(`RESULT|${scrub(name)}|${status}|${scrub(text)}`);
}

/** For the person, neither a request nor a result: nothing counts an INFO line as a check. */
export function info(text: string) {
  append(`INFO|${scrub(text)}`);
  requestWindow.info(scrub(text));
}

export function fatal(text: string) {
  append(`FATAL|${scrub(text)}`);
}
