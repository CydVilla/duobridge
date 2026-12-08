#!/usr/bin/env node
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DEVICE_ORIENTATIONS } from "./backend.js";
import { hostCapabilities } from "./capabilities.js";
import { HUMAN_ACTIONS } from "./device/human.js";
import * as ops from "./device/ops.js";
import type { OpResult } from "./device/ops.js";
import { posture, POSTURE_ACTIONS } from "./device/posture.js";
import { stepTexts } from "./device/output.js";
import { proc } from "./device/proc.js";
import { clearPhoneRequest, leaveSignalsToCaller, stopRequests, waitingOn } from "./device/human.js";
import { readSession, stopSession } from "./device/session.js";
import { resolveTarget } from "./device/targets.js";
import { testRun } from "./device/testrun.js";

/**
 * One tool set for simulators and phones. Every tool answers with a step: `result` (passed,
 * failed, blocked, inconclusive or not-run), a one-line `summary`, and `data`. A tool that can't
 * apply to the device says so in its result (no hinge, no session, a phone not in the config).
 */
const server = new McpServer({ name: "duobridge", version: "0.2.0" });

const device = z
  .string()
  .optional()
  .describe("A simulator's UDID or exact name, or a configured phone's identifier or label. Omit only when the config (~/Library/Application Support/duobridge/config.json) names a defaultDevice; nothing is picked otherwise.");

const target = z
  .object({
    ref: z.string().optional().describe("A ref from the latest snapshot, like @e5 (or @e5~s3 to insist it hasn't moved since s3)."),
    id: z.string().optional().describe("Accessibility identifier."),
    label: z.string().optional().describe("Exact accessibility label."),
    labelPattern: z.string().optional().describe("Regular expression the label must contain a match for."),
    type: z.string().optional().describe("Element type: button, text, text-field, cell, switch, …"),
    index: z.number().int().optional().describe("Which match, when several elements match."),
    x: z.number().optional().describe("Screen point x (points, as in snapshot frames). Prefer a ref or id."),
    y: z.number().optional(),
  })
  .describe("What to act on: a ref, a selector (id, then label/type), or x and y.");

const condition = target.extend({
  state: z.enum(["exists", "gone", "visible", "label", "value", "enabled", "disabled"]).default("exists"),
  pattern: z.string().optional().describe("Regular expression for state label or value."),
  timeout: z.number().optional().describe("Seconds (default 3 after an action, 5 for wait)."),
});

/** One text block for the result and data, one for the snapshot or diff, an image for screenshots. */
async function respond(result: OpResult | Promise<OpResult>): Promise<CallToolResult> {
  const r = await result;
  const { json, extra } = stepTexts(r);
  const content: CallToolResult["content"] = [{ type: "text", text: json }, ...extra.map((text) => ({ type: "text" as const, text }))];
  const data = r.data as Record<string, unknown>;
  if (typeof data.path === "string" && /\.(png|jpe?g)$/.test(data.path)) {
    const preview = await jpegPreview(data.path).catch(() => null);
    if (preview) content.push({ type: "image", data: preview, mimeType: "image/jpeg" });
  }
  return { content, isError: r.result === "failed" || r.result === "blocked" };
}

/** A small JPEG so the image fits in a tool result; the full image stays on disk. */
async function jpegPreview(path: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "duobridge-"));
  try {
    const out = join(dir, "preview.jpg");
    await proc("sips", ["-Z", "1024", "-s", "format", "jpeg", "-s", "formatOptions", "70", path, "--out", out]);
    return (await readFile(out)).toString("base64");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const strip = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

server.registerTool(
  "capabilities",
  { description: "The installed Xcode and which simulator features this Mac supports (devicectl displays, the Duo device type).", annotations: { readOnlyHint: true } },
  async () => {
    const caps = await hostCapabilities();
    return respond({ result: caps.problems.length ? "inconclusive" : "passed", summary: caps.problems.join("; ") || `Xcode ${caps.xcodeVersion}`, data: { ...caps } });
  },
);

server.registerTool(
  "devices",
  { description: "Physical iPhones (usable only when listed in the local config) and iOS simulators, with which have a session.", annotations: { readOnlyHint: true } },
  () => respond(ops.devices()),
);

server.registerTool(
  "status",
  {
    description:
      "Read a device fresh: connection, lock state, OS, each panel (active, backlight, rotation), posture (folded/unfolded on an iPhone Duo), " +
      "how it is held, and the session's health and the runner's view. On a booted iPhone Duo simulator also the hinge angle and orientation read in the guest.",
    inputSchema: { device, runner: z.boolean().optional().describe("Include the runner's info (default true when a session runs).") },
    annotations: { readOnlyHint: true },
  },
  ({ device, runner }) => respond(ops.status(device, { runner })),
);

server.registerTool(
  "posture",
  {
    description:
      "Fold, unfold, half-open, set the hinge or turn an iPhone Duo. On a simulator DuoBridge moves it and returns only after reading the angle, " +
      "the active display and the orientation back (0° and 180° exactly, other angles within 0.05°; some runtimes snap below 5° and above 170°). " +
      "On a phone it asks the person holding it (printed line, relay file, Mac notification, phone banner) and confirms by reading the device: " +
      "passed when observed, blocked when nobody did it in time. Never sets a phone's hinge. upright = landscape-left (the inner display upright), turn-back = portrait.",
    inputSchema: {
      device,
      action: z.enum(POSTURE_ACTIONS),
      angle: z.number().min(0).max(180).optional().describe("hinge: required; half-open: default 90."),
      orientation: z.enum(DEVICE_ORIENTATIONS).optional().describe("rotate: required."),
      timeoutSeconds: z.number().optional().describe("Simulator: the move's limit (default 180). Phone: how long to wait for the person (default 180)."),
      message: z.string().optional().describe("Phone: words added to the request."),
    },
  },
  ({ device, action, angle, orientation, timeoutSeconds, message }) =>
    respond(posture(device, action, { angle, orientation, timeoutS: timeoutSeconds, message })),
);

server.registerTool(
  "session",
  {
    description:
      "start: build the runner if needed, start it on the device (one session per device; the device is leased), bring the first allowed app " +
      "to the front and return its snapshot. stop: end it cleanly and write the run report. status: is it answering. " +
      "The allowlist can only narrow the config's allow list (plus DuoBridge's demo app).",
    inputSchema: {
      device,
      action: z.enum(["start", "stop", "status"]),
      allow: z.array(z.string()).optional().describe("Bundle ids the runner may touch: a subset of the config's allow list and the demo app."),
      activate: z.boolean().optional().describe("Bring the first allowed app to the front after starting (default true)."),
      idleSeconds: z.number().optional().describe("The runner stops itself after this long without commands (default 1800)."),
    },
  },
  async ({ device, action, allow, activate, idleSeconds }) => {
    if (action === "start") {
      const r = await ops.sessionStart(device, { allow, activate, idleSeconds });
      // Tracked even when bringing the app forward failed: the runner is running either way.
      if (r.data.reused === false) {
        const id = await resolveTarget(device).then((t) => t.id, () => null);
        if (id) started.add(id);
      }
      return respond(r);
    }
    if (action === "stop") {
      const id = await resolveTarget(device).then((t) => t.id, () => null);
      const r = await ops.sessionStop(device);
      if (id) started.delete(id);
      return respond(r);
    }
    return respond(ops.sessionStatus(device));
  },
);

server.registerTool(
  "app",
  {
    description:
      "Apps on the device. install (default: the demo app) and launch/terminate run on the host (launch captures the console to the run's logs); " +
      "activate, state and background go through the runner (background brings DuoBridge's own app forward and confirms the app left the front); " +
      "open opens an http(s) url in that app (Safari, say: com.apple.mobilesafari, when the config lists it) and confirms it came to the front. " +
      "Only allowlisted bundle ids.",
    inputSchema: {
      device,
      action: z.enum(["install", "launch", "activate", "terminate", "state", "background", "open"]),
      bundleId: z.string().optional(),
      path: z.string().optional().describe("For install: an .app built for this device."),
      arguments: z.array(z.string()).optional(),
      environment: z.record(z.string()).optional(),
      url: z.string().optional().describe("For open: an http or https link."),
    },
  },
  ({ device, action, bundleId, path, arguments: args, environment, url }) => {
    if (action === "install") return respond(ops.install(device, path));
    if (!bundleId && (action === "launch" || action === "terminate")) return respond({ result: "failed", summary: "bundleId is required", data: {} });
    if (action === "launch") return respond(ops.launch(device, bundleId!, { args, env: environment }));
    if (action === "terminate") return respond(ops.terminate(device, bundleId!));
    if (action === "open" && !url) return respond({ result: "failed", summary: "url is required for open", data: {} });
    return respond(ops.runner(device, "app", strip({ action, bundleId, url })));
  },
);

server.registerTool(
  "snapshot",
  {
    description:
      "Read the frontmost allowed app's accessibility tree: one line per interactive or text element, `@eN [type] \"label\" #id =\"value\" (x,y w×h)`. " +
      "Read before acting; act by ref or id rather than coordinates. A ref that's gone is refused. Needs a session.",
    inputSchema: {
      device,
      bundleId: z.string().optional(),
      full: z.boolean().optional().describe("Every element, indented by depth."),
      frames: z.boolean().optional().describe("Include frames (default true)."),
      maxLines: z.number().optional(),
    },
    annotations: { readOnlyHint: true },
  },
  ({ device, ...rest }) => respond(ops.runner(device, "snapshot", strip(rest))),
);

server.registerTool(
  "act",
  {
    description:
      "Do one thing in the app and get evidence back: what changed (a diff of the screen) or the new snapshot. " +
      "tap/double-tap/long-press need a target; swipe takes a direction (the finger's) or from/to points; scroll takes a direction " +
      "(down shows what's further down) and optional until; type takes text (and a target to focus first, replace, submit); press takes a key " +
      "(back: the app's or the system's Back control, found as an element, never a blind tap). Pass expect to check a specific outcome; result is passed " +
      "only when the read-back confirms it (or, without expect, when the screen changed). Needs a session.",
    inputSchema: {
      device,
      action: z.enum(["tap", "double-tap", "long-press", "swipe", "scroll", "type", "press"]),
      target: target.optional(),
      text: z.string().optional(),
      replace: z.boolean().optional(),
      submit: z.boolean().optional(),
      withhold: z.boolean().optional().describe("type: keep only the text's length in the run's files (text typed into a secure field is never kept)."),
      key: z.enum(["back", "home", "return", "delete", "tab", "space", "escape", "volume-up", "volume-down"]).optional(),
      direction: z.enum(["up", "down", "left", "right"]).optional(),
      distance: z.number().optional().describe("Fraction of the area to swipe across (0.1–1)."),
      duration: z.number().optional().describe("Seconds: long-press hold or swipe length."),
      from: z.object({ x: z.number(), y: z.number() }).optional(),
      to: z.object({ x: z.number(), y: z.number() }).optional(),
      until: target.optional().describe("For scroll: keep scrolling until this is on screen."),
      max: z.number().optional().describe("For scroll with until: most drags (default 10)."),
      expect: condition.optional(),
      evidence: z.enum(["auto", "diff", "snapshot", "both"]).optional(),
      bundleId: z.string().optional(),
    },
  },
  ({ device, action, target, ...rest }) => respond(ops.runner(device, action, strip({ ...(target ?? {}), ...rest }))),
);

server.registerTool(
  "wait",
  {
    description: "Wait (up to timeout seconds, no fixed sleeps) for an element to exist, be gone, be visible or enabled, or for its label/value to match a pattern. Needs a session.",
    inputSchema: { device, ...condition.shape, bundleId: z.string().optional() },
  },
  ({ device, ...rest }) => respond(ops.runner(device, "wait", strip(rest))),
);

server.registerTool(
  "alert",
  {
    description: "List the alerts in front of the app (its own; with system: true also system alerts like permission prompts) or tap one of their buttons by label.",
    inputSchema: { device, action: z.enum(["list", "tap"]).default("list"), button: z.string().optional(), system: z.boolean().optional() },
  },
  ({ device, ...rest }) => respond(ops.runner(device, "alert", strip(rest))),
);

server.registerTool(
  "screenshot",
  {
    description:
      "Capture the screen as a PNG (path returned, preview attached). On a simulator without source, the panel showing the UI (display active, or inner/outer/main) " +
      "through simctl, checked for size and that it isn't dark. source runner: the runner's capture (needs a session). On a phone: only while an allowlisted app " +
      "is in front, and only the panel it is on.",
    inputSchema: {
      device,
      source: z.enum(["runner", "host"]).optional(),
      display: z.enum(["active", "inner", "outer", "main"]).optional(),
      format: z.enum(["png", "jpeg"]).optional(),
      path: z.string().optional().describe("Where to save the image. Default: the run folder."),
    },
  },
  ({ device, path, ...rest }) => respond(ops.screenshot(device, { ...rest, out: path })),
);

server.registerTool(
  "info",
  {
    description: "The runner's view of the device: screens, device orientation, hinge angle (a runner built with an Xcode that has XCUIHinge, on a Duo), each allowed app's state, window and size classes.",
    inputSchema: { device },
    annotations: { readOnlyHint: true },
  },
  ({ device }) => respond(ops.runner(device, "info", {})),
);

server.registerTool(
  "logs",
  {
    description: "Tail the app console captured by app launch (stdout, stderr, os_log), or the runner's xcodebuild log.",
    inputSchema: { device, source: z.enum(["app", "runner"]).optional(), bundleId: z.string().optional(), lines: z.number().optional(), grep: z.string().optional() },
    annotations: { readOnlyHint: true },
  },
  ({ device, ...rest }) => respond(ops.logs(device, rest)),
);

server.registerTool(
  "crashes",
  {
    description: "Copy crash reports for an allowlisted app (since the session started, by default) into the run folder.",
    inputSchema: { device, bundleId: z.string().optional(), since: z.string().optional().describe("ISO time.") },
  },
  ({ device, ...rest }) => respond(ops.crashes(device, rest)),
);

server.registerTool(
  "await_human",
  {
    description:
      "Ask a person for a physical step (fold, unfold, half-open, turn, lock, unlock, allow notifications, plug in, unplug, or free text) and confirm it by reading the device. " +
      "passed = done and observed; blocked = not observed before the timeout; inconclusive = only the person's word (other). For postures prefer the posture tool. " +
      "Say each request in the chat as it goes out (\"Request 3: …\") and each result in one line.",
    inputSchema: { device, action: z.enum(HUMAN_ACTIONS), message: z.string().optional(), timeoutSeconds: z.number().optional().describe("Default 180.") },
  },
  ({ device, action, message, timeoutSeconds }) => respond(ops.humanStep(device, action, { message, timeoutS: timeoutSeconds })),
);

server.registerTool(
  "test_run",
  {
    description:
      "Run a project's own XCUITest suite on a simulator or a phone (xcodebuild test, or test-without-building), with per-test time limits and a whole-run backstop, " +
      "and read the .xcresult into a report: each test passed, failed (with its failure text and attachments), blocked (an XCTSkip whose message starts \"blocked:\"), " +
      "not-run or inconclusive. person: true lets the DuoBridge XCTest helper ask a person (TEST_RUNNER_DUOBRIDGE_HUMAN=1) and relays its requests as they are printed. " +
      "Takes the device's lease, so it refuses while a runner session is active. On a phone only projects listed in the config's testProjects run, and only if " +
      "every app the built tests would install is in the config's allow list (a suite's tests can drive anything XCUITest reaches once they run).",
    inputSchema: {
      device,
      project: z.string().optional().describe("Path to the .xcodeproj (or pass workspace)."),
      workspace: z.string().optional(),
      scheme: z.string(),
      configuration: z.string().optional(),
      onlyTesting: z.array(z.string()).optional().describe("Target/Class/test identifiers, as -only-testing takes them."),
      skipTesting: z.array(z.string()).optional(),
      withoutBuilding: z.boolean().optional(),
      person: z.boolean().optional(),
      personTimeoutSeconds: z.number().optional().describe("How long the helper waits for each person step (default 180)."),
      testTimeoutSeconds: z.number().optional().describe("Per-test allowance (default 300; 1800 with person)."),
      backstopSeconds: z.number().optional().describe("The whole run's limit (default 3600; 7200 with person)."),
    },
  },
  ({ device, project, workspace, scheme, configuration, onlyTesting, skipTesting, withoutBuilding, person, personTimeoutSeconds, testTimeoutSeconds, backstopSeconds }) =>
    respond(
      testRun(device, {
        project,
        workspace,
        scheme,
        configuration,
        onlyTesting,
        skipTesting,
        withoutBuilding,
        person,
        personTimeoutS: personTimeoutSeconds,
        testTimeoutS: testTimeoutSeconds,
        backstopS: backstopSeconds,
      }),
    ),
);

server.registerTool(
  "report",
  {
    description: "Write report.md and report.json for a run folder (default: the latest) and return the totals and a preview.",
    inputSchema: { runDir: z.string().optional() },
  },
  ({ runDir }) => respond(ops.report(runDir)),
);

// Sessions this server started (not ones it only reused) end with it, so no runner outlives the
// conversation; a request left on a phone is cleared.
const started = new Set<string>();
leaveSignalsToCaller();
// One cleanup, whatever starts it: every trigger (the client closing, any signal, any number of
// times) waits for that same cleanup before the process exits. Worst case about 52 s: 5 s to
// clear the requests, then the sessions stop together on the quick budgets (47 s).
let cleaning: Promise<void> | null = null;
const cleanUp = (why: string): Promise<void> =>
  (cleaning ??= (async () => {
    const t0 = Date.now();
    const note = (line: string) => process.stderr.write(`duobridge: ${line} (${Math.round((Date.now() - t0) / 100) / 10} s after ${why})\n`);
    // First, nothing more goes to the phone: a wait in progress stops showing its reminder.
    stopRequests();
    await Promise.all(
      [...waitingOn].map(async (id) => {
        await clearPhoneRequest(id, 5_000).catch(() => undefined);
        note("cleared the request on the device");
      }),
    );
    await Promise.all(
      [...started].filter((id) => readSession(id)).map(async (id) => {
        const reads = (readSession(id)?.readThrough ?? []).length > 0;
        const r = await stopSession(id, "quick").catch((e: Error) => ({ how: `failed: ${e.message}`, stopped: false, runDir: null, readThrough: [] as string[] }));
        note(`stopped the session it started (${r.how})`);
        // One that could read the share sheet's own process leaves no run folder (owner, 2026-11-28).
        // In this server that folder can be its one run, other devices' steps included (docs/devices.md).
        if (r.stopped && r.runDir && r.readThrough?.length) note(ops.forgetRun(r.runDir) ? "deleted its run folder (it could read the share sheet's process)" : "couldn't delete its run folder: delete it by hand");
        else if (!r.stopped && reads) note("its run folder may hold the people the share sheet suggests: delete it once the session has ended");
      }),
    );
  })());
const shutDown = (why: string) => {
  if (cleaning) process.stderr.write(`duobridge: ${why} during cleanup; still waiting for it\n`);
  void cleanUp(why).finally(() => process.exit(0));
};
process.stdin.on("close", () => shutDown("the client closed"));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => shutDown(signal));

await server.connect(new StdioServerTransport());
