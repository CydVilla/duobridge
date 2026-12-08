# Moving from a host-side bridge to the XCTest helper

Before the XCTest helper, a UI test could only fold the iPhone Duo by asking a script on the Mac:
the test wrote a command (`fold`, `unfold`, `hinge 100`, `rotate landscape-left`, `screenshot
name`) into a shared folder, a script beside `xcodebuild` ran DuoBridge's CLI, and the test waited
for an answer file. That needs a second process, a folder both can reach (so no real devices) and,
on some runtimes, a "lenient" mode because the CLI couldn't verify in-between angles there.

The helper does the same from inside the test runner: one Swift file, no second process.

## 1. Add the file

Copy `xctest/DuoBridgeXCTest.swift` into the UI test target. Nothing else: no bridging header, no
package, no build setting. With Xcode 27.1 and later it compiles in a Swift 5 target and in the
usual Swift 6 UI test target (nonisolated default isolation, test classes marked `@MainActor`).
A target whose default isolation is MainActor can't hold an `XCTestCase` subclass at all (its
inherited initialisers become main-actor), so that setting doesn't arise for UI tests. Call the
helper on the main thread: synchronous tests run there; mark an async test `@MainActor`. The
private simulator code is compiled only for simulator builds.

## 2. Replace each request

| Request written to the folder | Helper call |
|---|---|
| `fold` | `try Duo.fold(app)` |
| `unfold` | `try Duo.unfold(app)` |
| `hinge 100` | `try Duo.setHinge(100, app)` |
| `rotate landscape-left` | `try Duo.rotate(.upright, app)` (or `.landscapeLeft`) |
| `rotate portrait` | `try Duo.rotate(.portrait, app)` |
| `rotate landscape-right` | `try Duo.rotate(.landscapeRight, app)` |
| `screenshot name` | `try Duo.screenshot(app)`, kept as an attachment named `name` (below) |

Passing `app` is optional but worth it: the call then also waits for the app's window to settle on
the right panel, turned the right way, and fails if it doesn't. The app must be in front when you
pass it (a call with an app that isn't running fails at once). The old bridge only answered "ok";
tests usually waited a few seconds afterwards and checked the window themselves. Those waits can go.

`Duo.screenshot` captures the panel that shows the UI. With Xcode 27.1, `XCUIScreen.main` is
always the outer display, which is dark while the Duo is open; that's why tests asked the host
for inner-display captures.

### Named screenshots

The bridge saved `screenshot name` as `<folder>/name.png`. With the helper, captures go into the
test result as attachments:

```swift
let screenshot = try Duo.screenshot(app)
let shot = XCTAttachment(screenshot: screenshot)
shot.name = "report-duo-folded-menu"
shot.lifetime = .keepAlways
add(shot)
```

Get them out with `xcrun xcresulttool export attachments --path <run>.xcresult --output-path <folder>`.
If a review step expects a folder, a simulator test can also write the PNG itself, since the test
runner sees the Mac's files (not on a real device):

```swift
if let folder = ProcessInfo.processInfo.environment["SCREENSHOT_DIR"] {   // TEST_RUNNER_SCREENSHOT_DIR
    try screenshot.pngRepresentation.write(to: URL(filePath: folder).appending(path: "report-duo-folded-menu.png"))
}
```

## 3. Replace the guards

- "Is the bridge beside the run?" (`DUO_BRIDGE_DIR` set, else `XCTSkip`) becomes
  `try XCTSkipUnless(Duo.isAvailable, "not an iPhone Duo")`.
- Checks of the posture by window width (for example `frame.width >= 600` for unfolded) can read
  `Duo.posture` (`.folded`, `.halfOpen`, `.flat`) or `Duo.hingeAngle` instead, and
  `Duo.orientation` for the device orientation.
- Cleanup in `defer` (`rotate portrait`, `unfold`) maps one-to-one: `defer { try? Duo.rotate(.portrait); try? Duo.unfold() }`.

## 4. Drop the side script

Stop starting the script, drop `TEST_RUNNER_DUO_BRIDGE_DIR` from the `xcodebuild` command and any
`--lenient` flag. A run is now just `xcodebuild … test`, so it can run unattended and, later, on CI.

Or run the suite through DuoBridge, which also reads the result bundle into a report (each test
passed, failed, blocked, not-run or inconclusive) and, on a phone, relays the helper's requests to
the person:

```bash
node <duobridge>/dist/cli.js test run --project App.xcodeproj --scheme AppUITests -d <device> \
  [--only-testing AppUITests/SomeTests/testThing] [--person]
```

## Errors and skips

- Anything that doesn't read back throws `Duo.Failure` with the reason, for example
  `the app's window is 466×678, not on the inner panel`.
- On runtimes that snap the hinge near its end stops, a target there (for example
  `setHinge(175)`) throws.

## On a real iPhone Duo

The side script never worked on a phone (the test couldn't reach a folder on the Mac). The helper
runs there, but nothing can move a real hinge, so:

- By default every hinge or rotation call throws `XCTSkip("blocked: needs a person to …")` at once,
  so an unattended run doesn't wait.
- With `TEST_RUNNER_DUOBRIDGE_HUMAN=1` on the `xcodebuild` command line, the helper asks: it prints
  `DUOBRIDGE-HUMAN-REQUEST {…}` and waits until the hinge (or the device orientation) reads what was
  asked, within 10° of closed or flat for a fold or unfold. Nobody in time means the same `XCTSkip`,
  never a pass or a failure. `TEST_RUNNER_DUOBRIDGE_HUMAN_TIMEOUT=<seconds>` changes the wait
  (default 120).
- Reading the hinge on the phone needs an Xcode and iOS with Apple's public hinge API
  (`XCUIHinge`). Without it the helper goes by the app's window (outer or inner panel), so pass the app, and a half-open
  `setHinge` skips at once because it can't be confirmed.
- On a phone nothing sets the hinge or the orientation, ever: every posture and turn is asked of
  the person and confirmed only by readings. A simulator run can take the same path with
  `TEST_RUNNER_DUOBRIDGE_PHONE_LOGIC=1` (a test hook, `scripts/e2e-xctest.sh --person --phone-logic`).
- The request also shows on the phone as a notification from the UI test runner (iOS asks once
  whether it may; tap Allow), shown again every 30 s and removed when done.
- `duobridge test run --person` sets those variables and relays each request as it's printed
  (printed line, relay file, Mac notification), in the same words as DuoBridge's `await-human`.
- Screenshots stay attachments: the phone can't write to the Mac.
- A turn asked of a person is done only while the Duo stays as it started (closed, or open at 150°
  or more) and the app turned; with `Duo.appSize` (the app's own size, if it shows one) that too.
  Turned but no longer open is said to the person and isn't done. If the phone turned and the app
  didn't follow within 10 s, the request ends blocked, naming Portrait Orientation Lock.
- If the test stops answering while a person is asked (20 s with no sign of its wait), the helper
  ends the request itself (`TIMEOUT` with a reason, relayed as `BLOCKED`) and removes its banner.
- The turn requests ask the person to keep the Duo flat and rotate the whole phone: an older
  wording ("so the inner screen stands upright") was once read as bending the open Duo. A Focus
  hides the banner; DuoBridge says so. Not yet shown on a phone: the early `blocked` when the app
  doesn't follow a turn, the request's watchdog, and a restart of the runner while a person waits.

## The MCP tools were renamed

There is one tool set for simulators and phones now, and the old names are gone (no aliases):

| Old (`master`) | New |
|---|---|
| `simulator_capabilities` | `capabilities` |
| `simulator_list` | `devices` (simulators by UDID and name; phones only as the config lists them) |
| `simulator_state` | `status` (on a Duo simulator it includes the hinge angle and orientation read in the guest) |
| `simulator_fold` (`state` or `angle`) | `posture` with `action` `fold`, `unfold`, `half-open` or `hinge` (with `angle`) |
| `simulator_rotate` | `posture` with `action` `rotate` (with `orientation`), `upright` or `turn-back` |
| `simulator_screenshot` | `screenshot` (`path` as before) |

Every tool now answers with a step: `result` (passed, failed, blocked, inconclusive or not-run),
`summary` and `data`, and a device is never picked implicitly (name it, or set `defaultDevice`).

## What the command line keeps, and what changed on purpose

`fold`, `unfold`, `hinge`, `rotate`, `state`, `screenshot`, `list` and `doctor` take the same
arguments and give the same exit codes and fields (`npm run test:compat`; and `npm run test:golden`,
which compares this build's answers with master's own on a simulator). What those checks can't pin,
and which changed on purpose:

- **A whole command is capped at 180 s** (`--timeout`, `DUOBRIDGE_TIMEOUT`); one that runs out of
  time stops its child processes and exits 1. `master` had no limit.
- **Angles are checked tighter:** 0° and 180° must read back exactly, other angles within 0.05°
  (`master`: within 0.5°). This build nudges an in-between angle that stops short, so `hinge 100`
  passes where `master` could fail; on runtimes that snap the hinge near its end stops, angles
  below 5° or above 170° are refused.
- **A panel switch may take up to 20 s** to read back (10 s on `master`), and devicectl is asked up
  to three times, for a loaded Mac.
- **`screenshot` without `-o`** saves to `~/Library/Caches/duobridge/screenshots/`, not the working
  folder's `.duobridge/`.
- **A configured phone named with `-d`** gets the phone answer (a step). Any other device name,
  an unknown or deleted UDID included, answers as before.


## Running UI tests on a shared Mac

- **A Duo simulator is heavy on its own.** Measured 2026-11-17 on an Apple Silicon Mac with ten
  cores: one iPhone Duo simulator running a UI test suite, with nothing else building, keeps the
  1-minute load average at about 100 to 120. A high load during a Duo run is therefore not by
  itself a sign of another session, and not by itself the cause of a failure; log the load beside
  each result and look at the failure's own evidence (a launch or connect timeout) first.
- **Two devices, one server, one account collide.** UI tests on two simulators (or a simulator and
  a phone) at once, talking to the same development server as the same account, change each
  other's data mid-test. Give each device its own server and data, or run those test classes on
  one device after the other.
- **A script leaves its scene state behind.** An app that a script drove (folded, turned, a page
  opened, a column hidden) restores that state on its next launch, so a test class run straight
  after it doesn't start where it expects. Start it from a clean install:
  `xcrun simctl uninstall <udid> <bundle id>` first, then install and run the tests.
