# DuoBridge

A macOS command-line tool and local MCP server that let coding agents drive and test iOS apps on
simulators and physical iPhones, the iPhone Duo first. Its users are agents working in other
projects' sessions. What it does and how to use it: [README.md](README.md); the command line:
[docs/cli.md](docs/cli.md); sessions, phones and test runs: [docs/devices.md](docs/devices.md).
Why it works the way it does: [docs/research.md](docs/research.md). The private APIs it leans on:
[docs/undocumented-apis.md](docs/undocumented-apis.md). The skill agents load:
[skill/duobridge/SKILL.md](skill/duobridge/SKILL.md).

**State.** `main` holds one tool for simulators and phones:

- The simulator commands (`fold`, `unfold`, `hinge`, `rotate`, `state`, `screenshot`, `list`,
  `doctor`) answer exactly as the earlier `master` build did (`npm run test:compat`), with tighter
  verification for newer iOS versions. "Master's answers" in the checks and their fixtures mean
  the build then on `master` (now `main`) at `12ff127`.
- One tool set for simulators and phones: sessions with an on-device XCUITest runner, `posture`
  (moves a simulator; asks the person holding a phone), `await-human`, back, home, background,
  screenshots, logs, crashes, reports.
- The XCTest helper `xctest/DuoBridgeXCTest.swift`, and `test run`, which runs a project's
  XCUITest suite on a simulator or a phone, relays the helper's person requests and reads the
  `.xcresult` into a report.
- Not yet shown on a phone: the early `blocked` when the app doesn't follow a turn (Portrait
  Orientation Lock), the request's watchdog, a restart while a person waits, the rule for
  password and payment sheets, Ctrl-C clean-up of the phone scripts.

## Rules

The maintainer's decisions, with dates where they have one.

### What counts as done

- **Never report success unread.** Every action reads its result back (the hinge angle, the active
  panel, the element that should now exist) within a bounded time. A zero exit code alone is not
  success.
- Results are one of: `passed` (verified), `failed` (with evidence), `blocked` (could not be
  tried: something is in the way, whatever clears it: a person (a locked phone, a physical step
  nobody did), a device that isn't there, a sheet or alert in front of the app, a system overlay
  over it; the summary names it and how it clears), `not-run`, `inconclusive`. Nothing else, and
  never `passed` for a step nobody checked.
- Say where a thing was checked: which Xcode and iOS runtime, simulator or real hardware, how many
  consecutive runs, and the Mac's load at the time. A simulator pass is never reported as a
  hardware pass.
- A flake gets a cause, not a retry.

### Apple's interfaces first

- Use the public API where one exists (`devicectl`, XCUITest, `XCUIHinge` in newer Xcode releases).
  Private APIs only in simulator-only code, each one listed in `docs/undocumented-apis.md` with how
  we notice when it breaks. Nothing private runs on a physical device, and nothing gets around the
  platform's security.
- Our own small code (2026-11-17): no Appium, idb, third-party tunnels or other automation
  stacks, and no dependency a few lines would cover. Nothing paid. Local only: nothing listens
  beyond localhost on the Mac, and the on-phone runner refuses requests without its per-session
  token.
- Ideas and small pieces from MIT or Apache projects may be adapted, with a notice in
  `THIRD_PARTY_NOTICES.md`. Copy nothing from a project whose licence forbids it.
- No AI-generated images, in the repo, the docs or anything shipped with it.

### Real devices

- Act only on the device named in the local config
  (`~/Library/Application Support/duobridge/config.json`, never committed). Never address any other
  physical device, even to read its state.
- Touch only apps on the allowlist (a session can only narrow the config's `allow`), plus system
  alerts in front of them. Never open, read or screenshot another app or the system's overlays.
  No gesture from a screen edge. No purchases, messages or account changes.
- **One exception: the share sheet's own process** (2026-11-28). On a physical
  Duo the app's tree holds the system's share sheet empty, so DuoBridge may read
  `com.apple.SharingUIService`, only to find and tap an app in that sheet, within these limits:
  - Only when the config's `readThrough` lists it (exact bundle ids, like `allow`; off by
    default; a session can't widen it). Switch it on for a run that needs the share sheet and
    off after (`session stop`, then remove it).
  - Only on simulators and your own Duo (`readThroughPhones` names it by its identifier or the
    label its `physicalDevices` entry gives it; only an iPhone Duo counts, and no phone while
    `DUOBRIDGE_HOME` is set). Never on any other physical phone: someone else's iPhone may be
    attached, and its sheet would show their contacts.
  - Only while an allowed app in front shows a share sheet its own tree holds empty, and only a
    window that sits exactly on that sheet; nothing in it is touched when what it shows lies
    outside the sheet.
  - The people a share sheet suggests (names, any value their cells carry) never go into a
    report, a brief, a fixture, a commit or a message; results name what was read through the
    process by ref and type only. A session that had `readThrough` on keeps every step in its own
    run folder, deleted at `session stop` once its result is written; one that ended another way
    loses it at the next `session start` on that device. Only one with no later session (a Mac
    restart) leaves it for the caller to delete.
  - The yes covers this one process for this purpose. Any other process, or another use of this
    one, needs the maintainer's yes again.
- **An Apple app may be driven when the config lists its exact bundle id** (2026-11-28; until
  then the rule was never `com.apple.*`). No wildcard, nothing implied: `com.apple.mobilesafari` in `allow` allows
  Safari and nothing else. Unlisted, it is refused with the line to add. Never, whatever the
  config says: Settings, Passwords, Wallet and SpringBoard (one stray tap there changes the
  phone's security or moves money). That list lives in
  `NEVER_AUTOMATED` (`src/device/config.ts`), mirrored in `runner/Runner/Config.swift`; `npm test`
  checks they match.
- What may be installed: DuoBridge's runner and demo app, and an allowlisted app under test.
  Anything else needs the yes of the person whose phone it is.
- Passcodes, trust dialogs, Developer settings and anything physical (fold, unfold, rotate,
  unlock) are the person's. Ask through `await-human`, confirm by observation, and mark the step
  `blocked` if nobody does it in time.
- Never set the hinge or the orientation on a physical device (2026-11-17): a person does
  both, and only readings confirm them. In the XCTest helper the only two places that set them
  (`move`, `setOrientation`) throw under the phone's logic, which a device build always has; the
  runner only reads `XCUIDevice.hinge`. `npm run test:helper` replays the phone's readings,
  including the fault of setting the orientation there (it moved XCUITest's frames, not the app);
  `scripts/e2e-xctest.sh --person --phone-logic` runs the phone's path on simulators, where a test
  that would set either fails.

### Asking a person (2026-11-17)

How a session with a real device talks to the person holding it. The full description, with the
relay format and the set-up a person does once, is `docs/human-steps.md`.

- One physical action per request, numbered, in plain words that also say what must stay true:
  "Please keep the Duo fully open, flat like a tablet. Rotate the whole phone a quarter turn back,
  from tall to wide. Don't bend it." Never word a request so it can be read as a different action
  (2026-11-18: "so the inner screen stands upright" was read as bending the open Duo).
- A request is done only when observation agrees with all of it: the hinge angle where it can be
  read, the active panel, the orientation. Say the reading: "unfolded at 180°, seen after 24 s".
  A state that contradicts the request is a mismatch to report, never done (a closed phone is not
  "turned back"; 90° is not "flat").
- Nobody acts in time: the step is `blocked`. Move on to what doesn't depend on it and ask once
  more at the end.
- A request goes out on every channel there is: the printed line and the relay file
  (`ASK|n|…`, then `DONE|n|…` or `BLOCKED|n|…`; `RESULT|name|status|…` per check; `INFO|…` for
  what is neither, never counted as a check; `FATAL|…`), a
  notification on the Mac, and a banner on the phone from the runner app (a Focus hides it unless
  that app is allowed). The agent driving the session also says it in the chat ("Request 3: …")
  and sends a push for requests only, never for results.
- Relay each result as it lands, in one line, and say a failure or an inconclusive as plainly as a
  pass. Close with a table of where every check stands and "the phone is free to use again".
- The person's hands-on time is the scarce thing: say how long it will take before starting, say
  when they can stop, and shorten or skip waits they don't need to attend.

### Simulators and the shared Mac

Other sessions may run their own builds and tests on the same Mac at the same time.

- Use only simulators you created, named for your work (`duobridge-<task> …`). Every `simctl`,
  `xcodebuild` and DuoBridge call takes an explicit UDID: never `booted`, never a lookup by name.
  Shut a simulator down when its run ends and delete yours when the work ends. Never boot, erase
  or delete one you didn't create.
- One `xcodebuild` at a time, and at most one of your simulators booted.
- Long runs: start the command itself as the one background task, so its exit is the
  notification. No polling loops and no `pgrep -f` waits. Finite test runs get
  `-parallel-testing-enabled NO -test-timeouts-enabled YES` with allowances; only the runner's
  never-ending session runs without them, under the session manager.
- Before hours of test runs, look for other sessions and agree turns with them. Another project's
  release check goes first. Subagents stop on `HOLD` (end the run in flight, shut down their
  simulators, start nothing) and continue on `RESUME`.
- Don't run repeat loops past the count the task asks for. If runs fail from load alone, say so.

### Working in this repo

- **A checkout's `dist/` may be live:** other projects' test runs may call `node dist/cli.js`
  there. Work in a git worktree (`git worktree add .claude/worktrees/<name> -b <branch>`; that
  folder is in `.git/info/exclude`), then `npm install` and `npm run build` inside it. Rebuild the
  main checkout's `dist/` only after a merge, and tell the sessions that use it first.
- Merging into `main`, pushing and publishing are the maintainer's call. Small commits, each ending with a `Co-Authored-By:` trailer naming the model.
- **This repo is open source (MIT).** No person's name, email, device identifier, team id,
  bundle-id prefix or private project name in a tracked file, a commit message or a committed log.
  Machine-specific values live in the local config outside the repo, with a checked-in example
  (`docs/config.example.json`). Neutral ids only (`dev.duobridge.…`).
- **State never goes into the working folder:** config in `~/Library/Application Support/duobridge/`,
  sessions, builds, leases and runs in `~/Library/Caches/duobridge/` (folders 0700, secrets 0600);
  `DUOBRIDGE_HOME` for tests. Run files carry no device names, identifiers, tunnel addresses or
  home paths, and never text typed into a secure field.
- Text for people (the README) stays short and plain: what a thing does and how to use it. Detail
  goes in `docs/`.
- With each change, update the README section it touches, `docs/undocumented-apis.md` if a private
  API came or went, and the README's "Proving it" with what was run.

### How work is run here (2026-11-17)

- An agent that plans and reviews may hand coding to subagents. Questions that belong to a person
  (installs on the phone, physical steps, merges) go to that person.
- A brief stands on its own: the goal, what is already measured, the settled design, the rules
  above, the validation counts wanted and the report format. A subagent started from another
  project's folder doesn't load this file, so tell it to read it first.
- Make and validate here first. A project adopts a change only after it is validated and merged.

## Commands

```
npm install && npm run build     # in your worktree, never the main checkout
npm run setup                    # build, doctor, and print each MCP client's registration (prints only)
npm run typecheck
npm test                         # no device: device rules and parsing, and the CLI compatibility test
node dist/cli.js doctor          # what this Mac's Xcode and simulators support
npm run e2e -- <udid> [out-dir]  # the simulator commands on one of your Duo simulators
npm run test:compat -- --live <udid>   # the same commands checked against master's recorded answers
npm run test:golden -- --udid <udid>   # this build's answers against goldens recorded from master's own build (test/cli-golden.mjs)
npm run e2e:device -- <udid> [--runs N] [--out DIR]   # a runner session on one of your simulators
npm run e2e:faults -- <udid> [--only F8]   # fault injection on one of yours: watchdog, hung or stuck runner, restart limit, MCP signals, overlays, banners, a person asked through a hang (F8)
npm run e2e:xctest               # the XCTest helper's suite on Duo simulators it creates and deletes
SIM_PREFIX="duobridge-<task> xctest" scripts/e2e-xctest.sh --person --phone-logic   # also the person tests through test run --person, the phone's logic, the 2 s relay check
npm run test:helper              # the helper's decisions replayed with the phone's readings (part of npm test)
npm run test:sheet               # the share sheet's rules compiled for the Mac (part of npm test)
DUOBRIDGE_HOME=<dir> npm run e2e:share -- <udid>   # the share sheet through its own process, readThrough on and off, on one of your simulators
node dist/cli.js test run --project runner/DuoBridgeRunner.xcodeproj --scheme DuoBridgeDemo -d <udid> [--person]
npm run check:hardware -- -d <phone>   # the phone experiments (a person at the phone, with their say-so)
npm run skill:install            # links skill/duobridge into ~/.claude/skills (only when asked)
```

Each script's header says what it covers. Xcode 27.1 is the selected Xcode; simulators and phones
on a newer iOS need the Xcode that matches it (`DEVELOPER_DIR`, or the config's `xcode` map; `test run` and
sessions pick it per device). Set `DUOBRIDGE_HOME` to a folder of your own for test runs, so your
real config and runs aren't touched.

## Layout map

- `src/cli.ts` → `src/cli-main.ts`: the command line (the simulator commands as before, the rest
  from `src/device/cli.ts`). `src/mcp.ts`: the one MCP tool set. Both call the same operations.
- Simulators: `src/ops.ts`, `src/backend.ts`, `src/backends/` (a Duo backend and a generic one),
  `src/simctl.ts`, `src/devicectl.ts`, `src/exec.ts` (deadlines), `src/helper.ts` and
  `native/hinge-helper.m` (the in-simulator helper, compiled on first use and cached by content),
  `src/image.ts`, `src/capabilities.ts` (`doctor`).
- Phones and sessions, `src/device/`: `targets.ts` (devices, never picked implicitly), `config.ts`
  (where things live, the allowlist), `session.ts` and `lease.ts`, `transport.ts`, `ops.ts` (every
  step and how it's judged), `posture.ts`, `human.ts` and `relay.ts` (asking a person),
  `testrun.ts` and `xcresult.ts` (`test run`), `runs.ts` (run folders and reports, redacted),
  `build.ts`, `xcode.ts`, `devicectl.ts`, `proc.ts`.
- `runner/`: the on-device runner (`Runner/`: `Driver.swift` the commands, `HTTPServer.swift`,
  `Watch.swift` the watch on SpringBoard queries, `Notify.swift` the phone's notices off the main
  thread, `Guarded.swift` the rule for passwords and money, `ShareSheetRules.swift` what decides
  the share sheet's process read and the taps across it), its host app (`Host/`), the one demo app
  (`DemoApp/`) and the XCTest helper's UI tests against it (`DemoUITests/`, scheme
  `DuoBridgeDemo`); `Config/` (shared settings; `Local.xcconfig` is untracked).
- `window/` + `src/device/request-window.ts`: the request window on the Mac ([docs/request-window.md](docs/request-window.md)).
- `xctest/DuoBridgeXCTest.swift`: the drop-in helper. `scripts/compile-check/`: callers that
  type-check it in each Swift mode.
- `skill/duobridge/SKILL.md`: the agent skill. `scripts/install-skill.mjs`. `scripts/setup.mjs`
  (`npm run setup`). `AGENTS.md`: the short guide for agents that don't read this file.
- Checks: `test/cli-compat.mjs` and `test/fixtures/cli-compat/` (master's answers),
  `test/cli-golden.mjs`, `scripts/device-selftest.mjs` and `test/fixtures/` (devicectl output from
  a real Duo, ids replaced; the helper's lines), `scripts/helper-decisions-test.mjs`,
  `scripts/share-sheet-rules-test.mjs`, `scripts/e2e-share-sheet.mjs`,
  `scripts/e2e.sh`, `scripts/e2e-xctest.sh` with `scripts/answer-requests.mjs` and
  `scripts/lib/person-run.mjs`, `scripts/e2e-device.mjs`, `scripts/e2e-faults.mjs`, the phone's
  `scripts/hardware-check.mjs` and `scripts/hardware-session2.mjs` (with `scripts/lib/interruption.mjs`).
  `docs/proof/`: one run's evidence.
