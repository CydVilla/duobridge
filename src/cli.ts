#!/usr/bin/env node
import { cliMain } from "./cli-main.js";

// Exit at once, as before: a command's leftover timers or sockets must not keep the CLI alive.
process.exit(await cliMain(process.argv.slice(2)));
