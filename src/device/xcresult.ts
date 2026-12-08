import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { cacheDir } from "./config.js";
import { proc } from "./proc.js";
import { redact } from "./relay.js";
import type { Run, StepResult } from "./runs.js";

/** One test as the report states it. */
export interface TestOutcome {
  /** Target/Class/test, as -only-testing names it. */
  id: string;
  result: StepResult;
  /** The failure text, the skip message, or why it is inconclusive or not run. */
  summary: string;
  seconds: number | null;
  /** Attachment files (relative to the run folder) for this test. */
  attachments: string[];
}

/** xcresulttool's test node (`get test-results tests`, schema 0.4). */
interface TestNode {
  name: string;
  nodeType: string;
  nodeIdentifier?: string;
  result?: string;
  nodeIdentifierURL?: string;
  durationInSeconds?: number;
  children?: TestNode[];
}

const SKIP_PREFIX = /^Test skipped - /;

/**
 * What a test's xcresult entry means. Passed (and an expected failure) are passed; Failed is
 * failed with its failure messages; a skip whose message starts "blocked:" is blocked (the XCTest
 * helper's "needs a person" skips); any other skip is not-run; anything else is inconclusive.
 */
export function outcomeOf(node: TestNode): Pick<TestOutcome, "result" | "summary"> {
  const children = node.children ?? [];
  const messages = (type: string) => children.filter((c) => c.nodeType === type).map((c) => c.name);
  switch (node.result) {
    case "Passed":
      return { result: "passed", summary: "passed" };
    case "Expected Failure":
      return { result: "passed", summary: `an expected failure: ${messages("Failure Message").join("; ") || "as expected"}` };
    case "Failed":
      return { result: "failed", summary: messages("Failure Message").join("; ") || "failed (no failure message recorded)" };
    case "Skipped": {
      const message = messages("Skip Message").map((m) => m.replace(SKIP_PREFIX, "")).join("; ");
      return /^blocked:/.test(message) ? { result: "blocked", summary: message } : { result: "not-run", summary: `skipped: ${message || "no message"}` };
    }
    default:
      return { result: "inconclusive", summary: `xcresult says ${node.result ?? "nothing"}` };
  }
}

/** Every Test Case node under the tree, with its bundle (target) name. */
export function testCases(nodes: TestNode[], bundle = ""): Array<{ node: TestNode; bundle: string }> {
  const out: Array<{ node: TestNode; bundle: string }> = [];
  for (const n of nodes) {
    if (n.nodeType === "Test Case") out.push({ node: n, bundle });
    else out.push(...testCases(n.children ?? [], /test bundle/i.test(n.nodeType) ? n.name : bundle));
  }
  return out;
}

/** `Class/test()` and the bundle → `Bundle/Class/test`, the -only-testing form. */
export const testId = (bundle: string, identifier: string) => `${bundle ? `${bundle}/` : ""}${identifier.replace(/\(\)$/, "")}`;

export interface XcresultReading {
  readable: boolean;
  error?: string;
  tests: TestOutcome[];
}

/** Reads the result bundle's tests and saves their attachments into the run's `attachments` folder. */
export async function readXcresult(path: string, developerDir: string, run: Pick<Run, "save">): Promise<XcresultReading> {
  if (!existsSync(path)) return { readable: false, error: "no result bundle was written", tests: [] };
  const env = { DEVELOPER_DIR: developerDir };
  const r = await proc("xcrun", ["xcresulttool", "get", "test-results", "tests", "--path", path], { env, timeoutMs: 300_000 });
  if (r.code !== 0) return { readable: false, error: (r.stderr || r.stdout).trim().slice(-300) || `xcresulttool exited ${r.code}`, tests: [] };
  let tree: { testNodes: TestNode[] };
  try {
    tree = JSON.parse(r.stdout) as { testNodes: TestNode[] };
  } catch {
    return { readable: false, error: "xcresulttool's output isn't JSON", tests: [] };
  }
  const attachments = await exportAttachments(path, env, run);
  const tests = testCases(tree.testNodes ?? []).map(({ node, bundle }) => {
    const id = testId(bundle, node.nodeIdentifier ?? node.name);
    return { id, ...outcomeOf(node), seconds: node.durationInSeconds ?? null, attachments: attachmentsOf(node, attachments) };
  });
  return { readable: true, tests };
}

/**
 * A test's saved attachments: by its URL when both sides give one (the URL names the bundle, so a
 * test without attachments never takes a same-named test's from another bundle); by `Class/test`
 * only when the manifest gave no URLs.
 */
export function attachmentsOf(node: Pick<TestNode, "name" | "nodeIdentifier" | "nodeIdentifierURL">, saved: { byId: Map<string, string[]>; byUrl: Map<string, string[]> }): string[] {
  if (node.nodeIdentifierURL && saved.byUrl.size) return saved.byUrl.get(node.nodeIdentifierURL) ?? [];
  return saved.byId.get((node.nodeIdentifier ?? node.name).replace(/\(\)$/, "")) ?? [];
}

/** One test's entry in xcresulttool's attachment manifest (schema 0.4). */
export interface AttachmentEntry {
  testIdentifier: string;
  testIdentifierURL?: string;
  attachments: Array<{ exportedFileName: string; suggestedHumanReadableName?: string }>;
}

/** Letters and digits of any script (composed, so an accent keeps its letter), `_`, `.` and `-`; at most `bytes` UTF-8 bytes. */
function safeName(s: string, bytes: number): string {
  let out = s.normalize("NFC").replace(/[^\p{L}\p{N}_.-]+/gu, "-").replace(/^[-.]+|-+$/g, "");
  while (Buffer.byteLength(out) > bytes) out = [...out].slice(0, -1).join("");
  return out.replace(/-+$/, "");
}

/**
 * The attachment's own name ("unfolded", from `unfolded_0_<UUID>.png`): the extension removed
 * only when it is the exported file's ("…at 22.46.33" keeps ".33"), and xcresulttool's
 * `_<n>_<UUID>` removed wherever it is followed by a dot or the end ("…dev.duobridge_0_<UUID>.demo").
 */
export function ownName(suggested: string | undefined, exportedFileName: string): string {
  if (!suggested) return "";
  const ext = extname(exportedFileName);
  const name = ext && suggested.toLowerCase().endsWith(ext.toLowerCase()) ? suggested.slice(0, -ext.length) : suggested;
  return name.replace(/_\d+_[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}(?=\.|$)/gi, "");
}

/**
 * The run's name for each exported attachment. xcresulttool names them by UUID, which run files'
 * redaction rewrites ("a device"), so each gets `<Class>-<test>-<k>[-<name>].<ext>` instead
 * (`<name>` is the attachment's own, when it has one). Each part is redacted first (a phone's name
 * or a home path would no longer be recognised once cleaned), then cleaned: letters, digits,
 * `_.-` only, the test part at most 100 bytes and the name 60; the whole is checked again against
 * `redact`. `k` counts per test name, ignoring
 * case (the disk does), and no two names in the run are the same, ignoring case.
 */
export function attachmentFiles(entries: AttachmentEntry[]): Array<{ from: string; to: string; test: string; url?: string }> {
  const counts = new Map<string, number>();
  const used = new Set<string>();
  const out: Array<{ from: string; to: string; test: string; url?: string }> = [];
  for (const e of entries) {
    const test = e.testIdentifier.replace(/\(\)$/, "");
    for (const a of e.attachments ?? []) {
      const ext = extname(a.exportedFileName).slice(1).replace(/[^A-Za-z0-9]+/g, "").toLowerCase().slice(0, 10);
      // Composed first, so a hidden name that arrives decomposed (a letter plus a combining accent) is still found.
      const own = safeName(redact(ownName(a.suggestedHumanReadableName, a.exportedFileName).normalize("NFC")), 60);
      const testPart = safeName(redact(test.normalize("NFC")), 100);
      // The first of these that redaction leaves alone: the test and its own name, the test alone, "attachment".
      const choices: Array<[string, string]> = [[testPart, own], [testPart, ""], ["attachment", ""]];
      const compose = (base: string, name: string, k: number) => `${base}-${k}${name ? `-${name}` : ""}${ext ? `.${ext}` : ""}`;
      const [base, name] = choices.find(([b, n]) => b && redact(compose(b, n, 1)) === compose(b, n, 1)) ?? ["attachment", ""];
      // The disk ignores case and Unicode normalisation, so the counts and the check do too.
      const key = (t: string) => t.normalize("NFC").toLowerCase();
      let k = counts.get(key(base)) ?? 0;
      let to: string;
      do to = compose(base, name, ++k);
      while ((used.has(key(to)) || redact(to) !== to) && k < 100_000);
      counts.set(key(base), k);
      used.add(key(to));
      out.push({ from: basename(a.exportedFileName), to, test, ...(e.testIdentifierURL ? { url: e.testIdentifierURL } : {}) });
    }
  }
  return out;
}

/**
 * An attachment as the run keeps it. Text is redacted and written back in its own encoding: UTF-8
 * (valid, no NUL, its BOM kept if it had one) or UTF-16 with a BOM. Anything else is copied byte
 * for byte: images, video, binary plists (XCUITest's own snapshots) and PDFs (whose offsets a
 * rewrite would break).
 */
export function keptAttachment(data: Buffer): Buffer {
  if (data.subarray(0, 5).toString("latin1") === "%PDF-") return data;
  const decode = (encoding: string, bytes: Buffer) => {
    try {
      return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return null;
    }
  };
  if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) {
    const bigEndian = data[0] === 0xfe;
    const text = decode(bigEndian ? "utf-16be" : "utf-16le", data);
    if (text === null) return data;
    const out = Buffer.from(redact(text), "utf16le");
    return bigEndian ? out.swap16() : out;
  }
  if (data.includes(0)) return data;
  const text = decode("utf-8", data);
  return text === null ? data : Buffer.from(redact(text), "utf8");
}

/**
 * Saves the exported attachments through the run (files 0600; text redacted like every run file)
 * and returns their paths, relative to the run folder, per test identifier and per test URL. A
 * file that can't be read or saved is left out on its own; the others are kept.
 */
export function saveAttachments(staging: string, entries: AttachmentEntry[], run: Pick<Run, "save">): { byId: Map<string, string[]>; byUrl: Map<string, string[]> } {
  const byId = new Map<string, string[]>();
  const byUrl = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, rel: string) => map.set(key, [...(map.get(key) ?? []), rel]);
  for (const f of attachmentFiles(entries)) {
    let rel: string;
    try {
      const data = readFileSync(join(staging, f.from));
      rel = run.save("attachments", f.to, keptAttachment(data));
    } catch {
      continue; // listed but not exported, or not writable under that name
    }
    add(byId, f.test, rel);
    if (f.url) add(byUrl, f.url, rel);
  }
  return { byId, byUrl };
}

/**
 * Exports the attachments into the private cache first; only the files are saved into the run
 * (the manifest names the device, so it isn't kept).
 */
async function exportAttachments(path: string, env: Record<string, string>, run: Pick<Run, "save">): Promise<{ byId: Map<string, string[]>; byUrl: Map<string, string[]> }> {
  const none = { byId: new Map<string, string[]>(), byUrl: new Map<string, string[]>() };
  const staging = mkdtempSync(join(cacheDir(), "attachments-"));
  try {
    const r = await proc("xcrun", ["xcresulttool", "export", "attachments", "--path", path, "--output-path", staging], { env, timeoutMs: 300_000 });
    const manifest = join(staging, "manifest.json");
    if (r.code !== 0 || !existsSync(manifest)) return none;
    return saveAttachments(staging, JSON.parse(readFileSync(manifest, "utf8")) as AttachmentEntry[], run);
  } catch {
    return none; /* no attachments listed */
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** What the live xcodebuild output said about each test, for when the result bundle can't say. */
export class LiveLog {
  /** Class/test → state seen in the log. */
  readonly seen = new Map<string, { state: "started" | "passed" | "failed" | "skipped"; message?: string }>();
  private current: string | null = null;

  /** Reads one line; returns a finished test's id and state when the line ends one. */
  line(text: string): { id: string; state: "passed" | "failed" | "skipped"; message?: string } | null {
    const started = text.match(/^Test Case '-\[(?:[\w.]+\.)?(\w+) (\w+)\]' started/);
    if (started) {
      this.current = `${started[1]}/${started[2]}`;
      this.seen.set(this.current, { state: "started" });
      return null;
    }
    const skip = text.match(/: Test skipped - (.*)$/);
    if (skip && this.current) {
      this.seen.set(this.current, { state: "started", message: skip[1] });
      return null;
    }
    const failure = text.match(/: error: -\[(?:[\w.]+\.)?(\w+) (\w+)\] : (.*)$/);
    if (failure) {
      const id = `${failure[1]}/${failure[2]}`;
      const prev = this.seen.get(id);
      this.seen.set(id, { state: "started", message: [prev?.message, failure[3]].filter(Boolean).join("; ") });
      return null;
    }
    const ended = text.match(/^Test Case '-\[(?:[\w.]+\.)?(\w+) (\w+)\]' (passed|failed|skipped) \(/);
    if (ended) {
      const id = `${ended[1]}/${ended[2]}`;
      const state = ended[3] as "passed" | "failed" | "skipped";
      const message = this.seen.get(id)?.message;
      this.seen.set(id, { state, message });
      if (this.current === id) this.current = null;
      return { id, state, message };
    }
    return null;
  }

  /** The test that started and never ended (the run was stopped or crashed in it). */
  get unfinished(): string | null {
    return this.current;
  }
}

/** A live log line's result in the five words. */
export function liveResult(state: "passed" | "failed" | "skipped", message?: string): StepResult {
  if (state === "passed") return "passed";
  if (state === "failed") return "failed";
  return message && /^blocked:/.test(message) ? "blocked" : "not-run";
}
