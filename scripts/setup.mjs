#!/usr/bin/env node
// Builds DuoBridge, runs `doctor` (read-only probes of Xcode; it boots and creates nothing), and
// prints ready-to-paste MCP registration for each supported client with this checkout's path.
// It only prints: it edits no config file and installs no skill. --json prints the same as JSON.
//
// Usage: npm run setup [-- --json]
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const json = process.argv.includes("--json");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mcp = join(root, "dist", "mcp.js");
const say = json ? () => {} : (line = "") => console.log(line);

say("Building…");
const build = spawnSync("npm", ["run", "build"], { cwd: root, stdio: ["ignore", json ? 2 : "inherit", 2] });
if (build.status !== 0) {
  console.error("The build failed; fix that first (Node 20 or later, then npm install).");
  process.exit(1);
}

const run = spawnSync(process.execPath, [join(root, "dist", "cli.js"), "doctor"], { cwd: root, encoding: "utf8" });
let doctor;
try {
  doctor = JSON.parse(run.stdout).result;
} catch {
  doctor = null;
}
const problems = doctor ? doctor.problems : [`doctor gave no answer: ${(run.stderr || run.stdout).trim()}`];

const server = { type: "stdio", command: "node", args: [mcp] };
const q = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
const block = (o) => JSON.stringify({ mcpServers: { duobridge: o } }, null, 2);
const clients = [
  {
    name: "Claude Code",
    where: "every project (--scope project instead writes that project's .mcp.json)",
    text: `claude mcp add --transport stdio --scope user duobridge -- node ${q(mcp)}`,
  },
  {
    name: "Claude Desktop",
    where: "~/Library/Application Support/Claude/claude_desktop_config.json, then quit and reopen it",
    text: block({ command: "node", args: [mcp] }),
  },
  {
    name: "Codex CLI",
    where: "a command, or the table below in ~/.codex/config.toml",
    text: `codex mcp add duobridge -- node ${q(mcp)}\n\n[mcp_servers.duobridge]\ncommand = "node"\nargs = [${JSON.stringify(mcp)}]`,
  },
  {
    name: "Cursor",
    where: "~/.cursor/mcp.json for every project, or .cursor/mcp.json in one",
    text: block(server),
  },
  {
    name: "VS Code (Copilot)",
    where: "adds it to your VS Code profile",
    text: `code --add-mcp ${q(JSON.stringify({ name: "duobridge", ...server }))}`,
  },
];
const skill = {
  file: join(root, "skill", "duobridge", "SKILL.md"),
  claude: "npm run skill:install",
  other: "npm run skill:install -- --dir DIR",
};

if (json) {
  console.log(JSON.stringify({ mcp, doctor, problems, server, clients, skill }, null, 2));
  process.exit(problems.length ? 1 : 0);
}

say();
if (doctor) say(`Doctor: Xcode ${doctor.xcodeVersion ?? "missing"}, iOS Simulator SDK ${doctor.iphonesimulatorSdk ?? "missing"}, iPhone Duo simulators ${doctor.foldableDeviceTypes.length ? "available" : "not available"}.`);
if (problems.length) {
  say("Fix these first; the registration below works once they're gone:");
  for (const p of problems) say(`  - ${p}`);
} else {
  say("Doctor: no problems.");
}
say();
say(`MCP server: node ${mcp}`);
for (const c of clients) {
  say();
  say(`## ${c.name}: ${c.where}`);
  say(c.text);
}
say();
say(`Skill: ${skill.file}. For Claude Code: ${skill.claude}. For another agent's skills folder: ${skill.other}.`);
say("A phone also needs the config file from the README's Phone quick start.");
say("Then restart the client and call the devices tool to confirm.");
process.exit(problems.length ? 1 : 0);
