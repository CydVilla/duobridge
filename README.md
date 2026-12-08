# DuoBridge

A macOS command-line tool and local MCP server that let coding agents drive and test iOS apps on
simulators and physical iPhones, including what nothing else scripts: **folding, unfolding and
turning the iPhone Duo**. Every action is read back before it counts: the hinge angle, the active
panel, the element that should now exist. Plus a one-file **XCTest helper** so a UI test folds the
Duo by itself, and `test run` to run a project's UI tests on a simulator or a phone with a report.

| Unfolded, inner display | Unfolded, held upright (`rotate landscape-left`) | Folded, outer display |
|---|---|---|
| ![](docs/proof/unfolded-inner.jpg) | ![](docs/proof/upright-inner.jpg) | ![](docs/proof/folded-outer.jpg) |

## Requirements

- macOS on Apple Silicon, Node 20 or later
- Xcode 27.1 or later with an iOS 27.1+ simulator runtime; for a newer iOS, the Xcode that matches
  the device's iOS (DuoBridge picks it per device)
- For folding: an **iPhone Duo** simulator, or a physical iPhone Duo and a person to hold it

```bash
npm install && npm run build
node dist/cli.js doctor
```

## Set up with an agent

Paste this to any coding agent:

```text
Set up DuoBridge for yourself: clone https://github.com/CydVilla/duobridge, run
`npm install && npm run setup` in it, register the MCP server it prints with yourself,
install the skill it names, then call the `devices` tool to confirm.
```

`npm run setup` builds, runs `doctor`, and prints each client's registration with this checkout's
path filled in. It only prints; it changes no config. By hand (use your absolute path):

- **Claude Code:** `claude mcp add --transport stdio --scope user duobridge -- node /absolute/path/to/duobridge/dist/mcp.js`,
  or the JSON below in a project's `.mcp.json`.
- **Claude Desktop:** the JSON below in `~/Library/Application Support/Claude/claude_desktop_config.json`; then quit and reopen it.
- **Cursor:** the JSON below in `~/.cursor/mcp.json`, or `.cursor/mcp.json` in one project.
- **Codex CLI:** `codex mcp add duobridge -- node /absolute/path/to/duobridge/dist/mcp.js`
  (or `[mcp_servers.duobridge]` with `command` and `args` in `~/.codex/config.toml`).
- **VS Code (Copilot):** `code --add-mcp '{"name":"duobridge","type":"stdio","command":"node","args":["/absolute/path/to/duobridge/dist/mcp.js"]}'`

```json
{
  "mcpServers": {
    "duobridge": { "type": "stdio", "command": "node", "args": ["/absolute/path/to/duobridge/dist/mcp.js"] }
  }
}
```

- **The skill** ([skill/duobridge/SKILL.md](skill/duobridge/SKILL.md)) tells an agent how to use the tools:
  `npm run skill:install` links it for Claude Code; `npm run skill:install -- --dir DIR` for another agent's skills folder.
- **Working on DuoBridge itself:** [AGENTS.md](AGENTS.md) (agents other than Claude Code), [CLAUDE.md](CLAUDE.md).
- A phone also needs the config file from [Phone quick start](#phone-quick-start).

## Simulator quick start

```bash
xcrun simctl create "My Duo" com.apple.CoreSimulator.SimDeviceType.iPhone-Duo com.apple.CoreSimulator.SimRuntime.iOS-27-1
node dist/cli.js unfold -d <udid>
node dist/cli.js rotate landscape-left -d <udid>     # the inner display upright
node dist/cli.js screenshot -d <udid> -o upright.png
node dist/cli.js fold -d <udid>
```

Output is JSON; exit 0 means verified, 1 not verified, 2 a usage error. `state`, `hinge ANGLE`,
`rotate portrait|landscape-left|landscape-right` and `list` work the same way. These commands
answer exactly as before (details: [docs/cli.md](docs/cli.md)).

To read the screen and tap, start a session (a small XCUITest runner on the device):

```bash
node dist/cli.js session start -d <udid>
node dist/cli.js snapshot -d <udid> --text
node dist/cli.js tap '#addButton' --expect '#countLabel label~Count: 1' -d <udid>
node dist/cli.js session stop -d <udid>
```

## Phone quick start

1. On the phone: Developer Mode, **Settings › Developer › Enable UI Automation**, paired with this Mac.
2. List it in `~/Library/Application Support/duobridge/config.json` (template:
   [docs/config.example.json](docs/config.example.json)): its identifier with a label (`duo`), your
   development team, and the apps a session may touch, by exact bundle id. Apple's apps work once
   listed exactly (`"com.apple.mobilesafari"` for Safari); Settings, Passwords, Wallet and
   SpringBoard never do. Any other phone is refused and never named in output.
   - The share sheet: when a phone's app tree holds it empty, `readThrough` lets DuoBridge read
     it through its own process (`"com.apple.SharingUIService"`), on the phones
     `readThroughPhones` names only. Off by default; on for a run that needs it, off after.
3. The same commands with `-d <phone>`. Folding and turning a phone is the person's job:
   `posture unfold -d <phone>` asks them (a printed line, a relay file, a Mac notification, a banner
   on the phone) and passes only once the device shows it.
4. Optional: `npm run window:build` once, and a small window on the Mac comes forward with each
   request: its words, the device, where it stands, and a drawing of the step. It costs agents
   nothing; `"requestWindow": false` in the config turns it off. [docs/request-window.md](docs/request-window.md).

Setup and every command: [docs/devices.md](docs/devices.md). Working with the person holding the
phone: [docs/human-steps.md](docs/human-steps.md).

## The XCTest helper

Copy `xctest/DuoBridgeXCTest.swift` into your UI test target (Swift 5 or 6, Xcode 27.1+):

```swift
try Duo.unfold(app)              // flat: the inner display
try Duo.rotate(.upright, app)    // the inner display held upright
try Duo.fold(app)                // closed: the outer display
```

Each call returns only once the hinge reads back and the app's window has moved. On a real Duo it
skips as `blocked`, or asks a person with `TEST_RUNNER_DUOBRIDGE_HUMAN=1`. Run your suite through
DuoBridge to get a report, with those requests relayed as they come (on a phone, only projects
listed in the config's `testProjects`: once a suite runs, its tests can drive anything XCUITest
reaches):

```bash
node dist/cli.js test run --project App.xcodeproj --scheme App -d <device> [--person]
```

Moving from a script beside the test run: [docs/migrating-from-a-side-script.md](docs/migrating-from-a-side-script.md).

## MCP server

Registering it with a client: [Set up with an agent](#set-up-with-an-agent). It talks over stdio only.

One tool set for simulators and phones: `devices`, `status`, `posture`, `session`, `snapshot`,
`act`, `wait`, `alert`, `screenshot`, `app`, `info`, `logs`, `crashes`, `await_human`, `test_run`,
`report`, `capabilities`. The old `simulator_*` tools are gone; their new names:
[docs/migrating-from-a-side-script.md](docs/migrating-from-a-side-script.md#the-mcp-tools-were-renamed).

One demo app (`runner/DemoApp`) serves both the runner's checks and the helper's UI tests
(`runner/DemoUITests`), so a phone needs only DuoBridge's own apps installed.

## Proving it

| Check | What it covers |
|---|---|
| `npm test` | Parsing and rules without a device, and the CLI answering as before ([docs/cli.md](docs/cli.md)) |
| `npm run test:window` | The request window's pure parts (Swift): the feed's lines, the states, the steps' pictures |
| `npm run window:replay -- --out DIR` | Every kind of request replayed into the request window, a PNG of it after each step |
| `npm run e2e -- <udid>` | Unfold, rotate, half-open, fold and capture on one of your Duo simulators |
| `npm run e2e:xctest` | The helper's UI tests on new Duo simulators and an iPhone without a hinge |
| `npm run e2e:device -- <udid>` | A whole runner session on one of your simulators: taps, typing, alerts, refusals, recovery, postures |
| `npm run e2e:faults -- <udid>` | Faults on purpose: a hung or stuck runner, failed restarts, an MCP server stopped mid-request, overlays and banners |
| `DUOBRIDGE_HOME=<dir> npm run e2e:share -- <udid>` | The share sheet read through its own process, with `readThrough` on and off (simulators only) |

Runs so far, each on a simulator of its own, one at a time (the load averages came mostly from
other work on the Mac):

- **iOS 27.1 simulators (Xcode 27.1), 2026-11-17 and 18:** `npm test`; `e2e` 2 of 2; `e2e:device`
  89 of 89 (after fixes for a wait on a ref not yet read and an unfold with no hinge angle); the
  fault sets F2 5 of 5, F4 13 of 13 (the server stops within 15 s of SIGINT while the runner keeps
  answering), F6 6 of 6 once it waits 20 s for a banner, F8 60 of 61 (one inconclusive: no
  notification permission to post with); `e2e:xctest` 9 passed, 3 skipped; the helper's person
  path through the phone's logic answered 11 of 11 requests, each relayed within 10 ms of the
  helper's line. The legacy CLI's answers were recorded from master's own build and match.
  Twice the runner stopped answering just after the system's notification service stopped
  answering; the notification service is the likely cause, not proven.
- **2026-11-28, the share sheet's frames** (Xcode 27.2): on an iPhone 17 Pro (iOS 26.5) the share
  sheet's elements read in the sheet's own coordinates (a tap by label went above the sheet and
  still read `passed`); after the fix, taps by label and by ref landed in the demo's sheet and
  Safari's, and with the old frames the new check refused (`wrong-element`). The same on a Duo
  (iOS 27.1) folded and unfolded. `e2e:device` 96 of 96 on the Duo.
- **2026-11-29, the share sheet through its own process** (behind `readThrough`): `e2e:share` 20
  of 20 on a Duo with iOS 27.1; with `readThrough` off the sheet was left unread with a note and
  nothing was touched.
- **On a physical iPhone Duo** (a person holding it): the phone paths (the suite blocked without
  `--person`, folds and turns asked of the person and confirmed by readings, the share sheet read
  through its own process) have been run; the turn requests were reworded after a person read
  "so the inner screen stands upright" as standing one half up.
- **2026-12-01, the request window** (`docs/request-window.md`; this Mac only, no device or
  simulator; Xcode 27.2's Swift 6.4, macOS 27.2): `npm run window:replay` sent 20 steps (every
  kind of step and state, a clarification, two phones at once while a simulator's request stayed
  out, lines out of order and twice, a request whose process had ended, a 600-character request
  that scrolls) into the window, which saved a PNG of itself after each, in light, dark and with
  Reduce Motion: all 60 saved. A window killed with `kill -9` left its feed; the next start
  cleaned it. Light-mode contrast measured on those pictures: text 13 to 21:1, small grey text
  5.7 to 6.7:1, the orange and ochre marks 3.8 to 4.5:1. `swift test` 21 passed; `npm test`
  passed with the feed off, on and unwritable. Not yet run beside a real request on a phone.
- **Not yet shown on a phone:** the early `blocked` when the app doesn't follow a turn, the
  request's watchdog, a runner restart while a person waits, the rule for password and payment
  sheets, Ctrl-C clean-up of the phone scripts, and the attachment names and request numbers
  fixed after the joint run.

What was run before, where, and what was found: [docs/research.md](docs/research.md). Private
APIs used on simulators only: [docs/undocumented-apis.md](docs/undocumented-apis.md).

## Contributing

Issues and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT ([LICENSE](LICENSE)). Third-party notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
