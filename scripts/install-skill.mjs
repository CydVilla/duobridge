#!/usr/bin/env node
// Installs the agent skill (skill/duobridge/) for Claude Code: links it into
// ~/.claude/skills/duobridge, or copies it with --copy. Pass --dir DIR for another skills folder.
// It refuses to replace a folder that isn't a link to this checkout's skill unless --force.
//
// Usage: npm run skill:install [-- --copy] [-- --dir DIR] [-- --force]
import { cpSync, existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const source = resolve(dirname(fileURLToPath(import.meta.url)), "..", "skill", "duobridge");
const dir = args.includes("--dir") ? resolve(args[args.indexOf("--dir") + 1]) : join(homedir(), ".claude", "skills");
const target = join(dir, "duobridge");
const copy = args.includes("--copy");

if (existsSync(target) || lstatExists(target)) {
  const ours = lstatSync(target).isSymbolicLink() && resolve(dirname(target), readlinkSync(target)) === source;
  if (!ours && !args.includes("--force")) {
    console.error(`${target} already exists and isn't a link to ${source}; pass --force to replace it.`);
    process.exit(1);
  }
  rmSync(target, { recursive: true, force: true });
}
mkdirSync(dir, { recursive: true });
if (copy) cpSync(source, target, { recursive: true });
else symlinkSync(source, target);
console.log(`${copy ? "Copied" : "Linked"} ${source} → ${target}`);

function lstatExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
