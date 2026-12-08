# How existing tools fold the iPhone Duo, and which backend to use

Researched 2026-10-26 against Xcode 27.1. "Read" means I read the source; "ran" means I ran it here.

## How each tool sets the hinge

All of them send the **same vendor-defined HID event** that Device Hub's hidden hinge slider
sends: usage page `0xFF61`, usage `0x5B`, carrying a serialised
`{provider, source: "hinge-slider-control", type: "range", value: degrees}` dictionary. None
use `simctl`, Device Hub's UI or accessibility. Only the place the event is injected from differs.

| Tool | Where the event comes from | Read-back | Weight | Licence |
|---|---|---|---|---|
| [skarol/duoctl](https://github.com/skarol/duoctl) (read) | ObjC helper inside the guest via `simctl spawn`, `IOHIDEventSystemClientDispatchEvent` | `devicectl device motion hinge-angle` (missing from devicectl 651 here) and `devicectl … info displays` | Python script + 1 `.m` file | MIT |
| [artemnovichkov/hinge](https://github.com/artemnovichkov/hinge) (read; helper compiled and run here) | Same, in-guest helper | private `CMAngleManager` in the guest, `devicectl … info displays` | Bash script + 1 `.m` file | MIT |
| [EvanBacon/serve-sim](https://github.com/EvanBacon/serve-sim) (read) | Long-lived in-guest process; registers a `HIDVirtualEventService` and dispatches through it | devicectl hinge-angle stream; SpringBoard `DisplayContentMode` log for the active panel | npm package with prebuilt arm64 binaries, ~400 files | Apache-2.0 |
| [Appium XCUITest driver](https://appium.github.io/appium-xcuitest-driver/12.19/guides/duo/) (read) | `mobile: setSimulatedHingeAngle` proxies to WebDriverAgent, which dispatches the same event in the guest | `mobile: getSimulatedHingeAngle` via `CMAngleManager` in WDA | Appium server + driver (~53 MB) + an `xcodebuild` of WebDriverAgent | Apache-2.0 / BSD |
| `@appium/coresim` 1.14 (read) | **Host side**: `SimDevice lookup:"com.apple.coredevice.feature.remote.hid.vendordefined"` → private sim2host XPC → `IndigoVendorDefinedEvent` | none | native Node addon, ~1.6 MB | Apache-2.0 |
| `simctl` (ran) | — no hinge, fold or posture command | `io enumerate` lists both panels | built in | — |
| `devicectl` 651.13.5 (ran) | — no hinge command; `orientation get/set/rotate` exists | `device info displays` works on simulators: `active`, `primary`, `backlightState` | built in | — |

So the hinge is set through a **private IOKit HID event schema**, injected either inside the
guest (every tool except coresim) or from the host through private CoreSimulator XPC
(coresim). There is no public API.

## Recommendation: a direct adapter, not Appium

**Use the lightweight direct adapter** (what DuoBridge's `duo-direct` backend does), with Appium
as an optional future backend behind the same `SimulatorBackend` interface if a project already
runs Appium. (2026-11: no longer planned. A UI test folds the Duo itself with the XCTest helper,
so there is nothing left for an Appium backend to add; see the 2026-11 section below.)

- **Install weight.** Direct: one ~150-line ObjC file compiled on first use with the Xcode you
  already have, plus Node. Appium: a server, a ~53 MB driver, and a WebDriverAgent build that
  takes minutes and has to be rebuilt when Xcode changes.
- **Reliability.** Both inject the identical event, so Appium adds a layer without changing the
  mechanism. It also reports success as soon as the event is sent; its own docs say the angle
  may still be mid-fold. The direct adapter waits until CoreMotion reports the angle and
  devicectl shows the right panel. It also handles two failure modes found here: the
  wedged transition after jumping to 180°, and dropped events (see `undocumented-apis.md`).
- **Xcode 27.1 support.** Both need 27.1 or later (the Duo runtime starts there). The direct
  adapter was run here 12 of 12 times on 27.1. Appium's Duo support (driver 12.17+, WDA
  16.14.2+) wasn't run here.
- **Exposure to private APIs.** Equal: both depend on the same private event schema and
  `CMAngleManager`. The direct adapter keeps them in one file, documented in
  `undocumented-apis.md`.

The host-side coresim route avoids `simctl spawn` but uses more private surface (CoreSimulator
XPC internals) and can't read the angle back. Worth revisiting only if spawning the helper
becomes a bottleneck.

## Interface for other devices

`src/backend.ts` defines `SimulatorBackend` (`handles`, `state`, `screenshot`, optional
`setHingeAngle`). `src/backends/index.ts` picks the most specific backend:
`DuoBackend` (iPhone Duo device type) → `SimctlBackend` (every other iPhone and iPad: display
state from devicectl, screenshots from `simctl io`). Tools that don't apply say so:
`fold` (or the `posture` tool) on an iPhone 17e returns "has no hinge".

## Rotating the Duo (2026-11-05)

Tried on a new iPhone Duo simulator (Xcode 27.1, iOS 27.1), each with the inner display active:

| Route | Result |
|---|---|
| `XCUIDevice.shared.orientation = .landscapeLeft` (and the other three) in an XCUITest | Doesn't turn either panel. The getter returns what was set; the app's window stays 951×669 pt. `testmanagerd` calls `BKSHIDServicesSetDeviceOrientationForAutomation`, which the Duo's device state overrides |
| Device Hub, Device → Rotate Left/Right | Not clicked (Device Hub was showing other simulators). Its menu items go through CoreDevice's orientation control, the same route as `devicectl device orientation set`. The Duo's own plugin (`CoreDevicePopDeviceKitExtension`) has a separate rotate control and the `orientation-picker-control` source string |
| `simctl` | No orientation or rotate command (`simctl ui` only has appearance and content size) |
| `devicectl device orientation set/rotate` | Reports success, changes nothing (see undocumented-apis.md, item 8) |
| The hinge's own postures | The hinge angle alone never turns the UI. Rotation works at any hinge angle (tried 90° and 180°), and Device Hub's plugin has a `v68_HalfOpen_Landscape` pose that combines both |
| **The `orientation-picker-control` HID event, in the guest** | **Works**: both panels turn, CoreMotion and SpringBoard read it back, and captures swap width and height. This is `rotate` |

## 2026-11: Apple's XCUIHinge and folding from inside the test runner

Measured 2026-11-17 on new iPhone Duo simulators, Xcode 27.1 (27A9275) with iOS 27.1 (24A94425),
Apple Silicon, while the Mac was under very heavy load from other work (load average 150–1000 on
10 cores). There is no iOS 27.2 runtime here, so 27.2 is untested.

### Apple's API

Newer Xcode releases add `XCUIDevice.hinge`, an `XCUIHinge` whose `angle` (radians) can be read
and set ([XCUIHinge](https://developer.apple.com/documentation/xcuiautomation/xcuihinge)). Its
header warns that on physical devices "programmatically opening the hinge while the device is
closed is not supported and results in a test failure". With Xcode 27.1 it isn't in the SDK, and
`XCUIDevice.orientation = …` reads back while the Duo's panels don't turn.

So the XCTest helper uses `XCUIHinge` and `XCUIDevice.orientation` only on runtimes where they
work (it checks the runtime's version and looks the API up by name), and the HID event on older
simulators. UIKit's public `UIHinge` / `UIHingeInteraction` (iOS 27.1+) is read-only and for the
app itself; its `angle` doesn't match CoreMotion's in between (27.1: 30° → 33.3, 100° → 99.4,
150° → 146.7, 170° → 165.6), which matches the angles SpringBoard logs. Its `status` is "closed"
up to at least 60°, "partially open" from 90° to 175°, "fully open" at 180°.

### Who folds from inside the test runner

- **Appium WebDriverAgent** (`XCUIDevice+FBHinge.m` in
  [appium/appium-ios](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent))
  posts the HID event from the runner and reads `CMAngleManager`. Its PR #152 waits for the angle
  to settle and resends the target nudged by 0.001° (at most twice) because the same value again is
  ignored; [issue #153](https://github.com/appium/appium-ios/issues/153) tried `XCUIHinge`, found
  the same undershoot, and kept the HID route with the correction. Angles above about 170° snap
  to 180°.
- **artemnovichkov/hinge** [PR #2](https://github.com/artemnovichkov/hinge/pull/2) confirms
  against `mechanicalAngleDegrees`. Measured here on 27.1, that property is always the value last
  sent, so it can't show an angle that stopped short. DuoBridge checks `angleDegrees`.
- **callstack/agent-device**
  [ADR 0025](https://github.com/callstack/agent-device/blob/main/docs/adr/0025-foldable-apple-panels.md)
  folds from a host-side helper and treats closed and open as end stops and anything else as
  half-open (two readings a second apart within 0.5°). It covers iOS 27.1 only.
- **DuoBridge** now does it too: `xctest/DuoBridgeXCTest.swift`.

### Angles that stop short

Some runtimes stop the first event of a move short of the target, and ignore the same value sent
again (Appium's PR #152 and issue #153 above). Sending the target nudged 0.001° inward lands it.
iOS 27.1 has none of this: every angle reads back exactly after one event, and 175° stays 175°.

**Rule chosen** (CLI, MCP and XCTest helper alike): 0° and 180° must read back exactly (±0.01°).
In between, wait for the angle to settle (two readings 0.2 s apart within 0.01°), resend nudged if
it is off, and require ±0.05°. A target that snaps throws, saying so.

### Staging at 170° and dropped events

SpringBoard animates the panel swap as `continuousSnapshot` when an app is in front and as
`continuousLive` at the home screen. On iOS 27.1 a `continuousLive` swap straight to 180° can
start and never finish, after which every fold is ignored until a reboot
(docs/undocumented-apis.md, item 1).

| Opening straight from 0° to 180°, iOS 27.1 | Wedged |
|---|---|
| app in front, from the test runner | 0 of 20 |
| home screen, from the host (`simctl spawn`) | **3 of 6** (and once by accident before that) |
| home screen, from the test runner | 0 of 6 |
| home screen, from the host, via 170° | 0 of 10 |

The runner's 0 of 6 at the home screen on 27.1 isn't explained (the swaps were `continuousLive`
too), so it may only be luck or timing. Staging costs about 0.1 s on 27.1, so DuoBridge (CLI and
XCTest helper) opens to 170° first on older runtimes. Dropped events: the in-guest helper needed a
resend twice in about 70 host-side moves on 27.1 (the old measurement was about 1 in 15); in the
test runner none of about 150 events was dropped. Both helpers still resend, since it costs
nothing when the first event lands.

### Captures from the test runner

With Xcode 27.1, `XCUIScreen.main` is always the outer panel (`displayID` 1) and the inner one is
the other entry in `XCUIScreen.screens` (`displayID` 3); capturing the dark panel returns a black
image on iOS 27.1. `Duo.screenshot` picks the screen of the panel that shows the UI, and never
captures the dark panel.

## 2026-11: Physical iPhones through an on-device runner

Built on `device-2026-11` and measured on Duo simulators (iOS 27.1 with Xcode 27.1). Projects
whose ideas shaped it are in THIRD_PARTY_NOTICES.md; the runner is our own code on public XCUITest
API, reached over the CoreDevice tunnel (a phone) or loopback (a simulator), with `devicectl` on
the host.

### On the Duo simulators, as the rehearsal for the phone

What the Duo simulator showed during a session (iOS 27.1 with Xcode 27.1), as the rehearsal for
the phone:

| Posture | devicectl | App window (XCUITest) | App's own size | Size class | Runner screenshot |
|---|---|---|---|---|---|
| Folded | cover active, rot0, held portrait | 466×678 | 466×678 | compact/regular | cover, 1398×2034 |
| Unfolded (book) | inner active, rot90, held landscape-right | 669×951 (panel space) | 951×669 | regular/regular | inner, 2852×2006 |
| Unfolded, upright | inner active, rot0, held portrait | 669×951 | 669×951 | regular/regular | inner, 2006×2852 |

- `XCUIScreen.screens` has 2 entries in every posture. The runner picks the screen the size of the
  app's window, so screenshots follow the app; its inner-panel image is 1 px short of devicectl's
  (2852×2006 vs 2853×2007).
- `XCUIDevice.orientation` reads unknown on the Duo; use devicectl's.
- `XCUIDevice.hinge`, where the Xcode has it, is read only. Never set by DuoBridge.
- The runner process's own `UIScreen.main` is 386×678 pt on the cover: the app's 466 pt window less
  the side column where the system puts the status bar and the back button.

On a physical phone a person holds it (`npm run check:hardware`): signing uses the team's
existing development profile, the runner answers over the CoreDevice tunnel (Wi-Fi or USB), a
Focus (Work, Do Not Disturb, …) holds the request banner back unless DuoBridgeRunner is allowed in
it, and on the folded cover the system draws Back beside the app rather than in its tree.

## 2026-11-17: Joining the three branches

- **One demo app.** The XCTest helper's sample app and the runner's demo app became one
  (`runner/DemoApp`, with the sample's two labels added), and the helper's UI tests now run against
  it from the runner project. So a phone needs only DuoBridge's own apps for both, signed the same
  way.
- **Back on the folded Duo.** The hardware pass found no Back in the app's tree on the cover and
  the left-edge swipe scrolling a list instead. The consuming project's UI tests find the system's
  Back as a button labelled "Back" (or `BackButton`) among the app's buttons on the folded Duo
  simulator; `press back` now looks there and in SpringBoard's tree, and never swipes.
- **Overlays, measured** on the iPhone Duo simulator (iOS 27.1): see the table in
  undocumented-apis.md. The app in front always sits in SpringBoard's switcher window as a
  full-screen card, and `SBCoverSheetWindow` stays in the tree after Notification Center closes,
  so presence alone means nothing; `combined-list-view` and `cc-root-folder-view` exist only while
  Notification Center and Control Center show. Activating the allowed app closed both.
- **The token was in the runner's result bundle** (the test run's environment is recorded in
  it), so result bundles and the runner's log now stay in the private cache and go at session end.

### Not yet seen on hardware (the next session with the phone)

In this order, about 20 minutes of a person's time (the rest runs hands-free):

1. Hands-free: `build -d <phone>` (signing read back) and installs: the runner, the demo app and,
   new, the demo app's UI-test runner (`dev.duobridge.demo.uitests.xctrunner`).
2. Session (about 6 minutes hands-on): fold on request; on the cover, open the demo's list and
   `press back` (expect the system's Back, found as an element); `press back` with nothing to go
   back to (failed, saying what was searched); `press home` (failed: no effect on the Duo);
   `background` and `app activate`; pull down Notification Center, then Control Center, while a
   tap waits (failed, the app brought back, nothing captured); a host screenshot of the panel the
   app isn't on (refused).
3. `test run --person` with `DuoHelperUITests/testAPersonAnswers` (about 12 minutes): the request
   lines reach the Mac as the helper prints them (compare the relay's times with the person's
   actions); iOS asks once whether the UI test runner may send notifications (Allow); the banner
   shows each request, again every 30 s when one is left waiting a minute, and goes when it's
   done; each `DONE` carries the angle.
4. Hands-free: the same suite without `--person` (every Duo test `blocked` at once), and
   `session stop`.

### The runner's two hangs on the iOS 27.1 Duo simulator (2026-11-17)

From the runner's logs (XCTest logs each query it starts, not when one returns) and the runs'
steps:

- **F4, first pass (observed):** the last lines are the five an `info` always logs (the same five
  as in a healthy `info` of another run), then nothing; the host's calls were reset from then on.
  The next command `await-human` sends after that `info` is `notify post`, whose first part makes
  no XCTest query, only calls into the notification service.
- **F6 (observed):** `notify status` answered "unknown" after 5 s (the permission read got no
  answer). The screenshot after it passed in 0.6 s, and its last banner query, the last line in
  the log, had returned, since the reply comes after it. The next command, `notify clear`, makes
  no XCTest query either; it never answered, and nor did a `guard` queued behind it.
- **Inferred:** both times a call into the notification service blocked the runner's main
  thread while the service didn't answer (in F6 most likely `removeDeliveredNotifications`, which
  has no completion handler to wait on with a limit). Not proven: neither hang was made to happen
  on purpose.
- **What changed:** the runner calls the notification service from a queue of its own and waits
  at most 5 s (a notice that doesn't answer is "couldn't tell"), and every SpringBoard query runs
  under a 15 s watch that answers for it and restarts the runner (devices.md, "When the runner
  stops answering"). Fault set F8 checks both with test-only stalls.

### What confirms a turn on the phone

A turn is confirmed by the app's window (and the demo's own size label), never by a device
orientation reading: on the Duo, `XCUIDevice.orientation` and devicectl's
`currentDeviceOrientation` name the same holds differently (devicectl's is relative to the
active panel), and an open Duo held flat in the hands can read "unknown". A reading is used only
for its change: any other of its four upright values than at the start, held 3 s, or the window
reading turned, that the app doesn't follow within 10 s, ends the request blocked (Portrait
Orientation Lock?). The turn requests ask the person to keep the Duo flat and rotate the whole
phone, "don't bend it": an older wording ("so the inner screen stands upright") was read as
standing one half up.

### The simulators' notification service (probe, 2026-11-18)

- **iOS 27.1 (observed):** after a fresh boot the runner's permission read went unanswered every
  10 s from 47 s to 147 s after boot (11 reads, each the runner's full 5 s), and was answered from
  155 s on (22 reads, 54 to 135 ms each; load 128 to 236). The simulator's own log shows why: the
  notification server runs inside SpringBoard, and it loaded its notification data store only at
  151 s after boot, then every app's section, and only then answered any client; the runner's
  requests were logged as sent and waited until then. Across both nights 27.1 answered 12 of 23
  earlier reads; in the sessions whose boot time is logged, every answer came 3.9 minutes or more
  after boot and no read before 3 minutes answered (two at 3.9 and 5 minutes didn't either, at a
  load of 235 to 249).
- **So** F6, F8b and `e2e:device` read the permission every 10 s until it answers, up to 6 minutes
  after the boot (scripts/lib/notices-wait.mjs), and say how long they waited; on a runtime where
  it never answers the banner checks are skipped as a known limit, and run on 27.1 and on the
  phone.
- **The search for another app's banner, by its container's identifier.** What each system has
  shown:
  - *A physical iPhone Duo (session 2, 2026-11-17, S8):* the query found our banner by its
    markers (`shortlook`, `bannerview` or `notification`, outside `SBCoverSheetWindow`).
  - *iOS 27.1 simulator, 2026-11-17 20:18, about 12 minutes after boot:* the earlier full-tree
    walk (the same identifiers, skipping `SBCoverSheetWindow` and `combined-list-view`) found one
    (F6, 6 of 6).
  - *iOS 27.1 simulator, 2026-11-18, 2.5 to 4 minutes after boot (the probe and F6):* the query
    found none in the 6 to 10 s after the post that it looked. Our banner was found only after
    that: in the probe by its text, during the clear's wait (10.8 s); in F6 by the screenshot's
    wait for banners, which looks by both and waited 7.3 s.
  - *iOS 27.1 simulator, 2026-11-18, about 4 minutes after boot (the first read of SpringBoard's
    structure, approved for our own simulator; type, identifier and frame only, labels only for
    our banner):* four dumps, 1.4 to 5.6 s after the post. They were all taken before our
    banner's text entered the tree, so they don't show a banner's structure: 40 windows, only one
    with an identifier (`SBSwitcherWindow:Main`), no `SBCoverSheetWindow`, and the query counted 0.
  - *iOS 27.1 simulator, 2026-11-18, 3 minutes after a fresh boot (the second read, timed on the
    banner: the label search every 0.3 s, a dump at the first hit and 1 s later; load 100 to
    150):* our banner reached the tree 10.3 s after the post. Both dumps showed the same chain,
    from SpringBoard down:
    - a window with no identifier (0, 0, 466×678: the whole cover; one of 41 windows, still only
      `SBSwitcherWindow:Main` with an identifier, and no `SBCoverSheetWindow`);
    - an element with no identifier, the whole screen, with 3 children; then an element of type
      raw value 83 and two plain ones, none identified, each at the banner's frame
      (24, 24, 351×66);
    - type 83 `NotificationShortLookView`, then `ShortLook.Platter`, `ShortLook.Platter.Content`, a
      button `ShortLook.Platter.Content.Seamless` and `ShortLook.Platter.Content.Seamless.CrossFade`;
    - `NotificationBody.TopAligned.originalMessage`, then a text `TextContent.Primary` with our
      request's text.

    The query counted 5 (the `ShortLook` chain) and reported a banner. The label search found ours
    as well.
  - **So** 27.1 marks a banner with the identifiers DuoBridge already searches for. The misses
    came from looking before the banner was in the tree: there it arrives about 10 s after the
    post, under load. F6 now looks for up to 20 s, by the markers and by our own text. Found by
    text but not by the markers is `failed`; found by neither is `inconclusive` (no banner reached
    the tree). F6 on 27.1 after the change (a fresh boot, load 25 to 128): passed 6 of 6, the banner
    noticed by its markers 10.55 s after the post.

## 2026-11-28: The share sheet's frames, and Apple's apps by the config

**What happened on a phone** (an iPhone on iOS 27.2.1, another project's check): an agent
opened the iOS share sheet from another app and tapped an app in its app row by ref; the tap
landed on a suggested contact in the people row above it (a send screen opened; nothing was
sent). An earlier swipe aimed at the app row moved the people row instead.

**Reproduced on a simulator** (iPhone 17 Pro, iOS 26.5, Xcode 27.2, the demo's new "Share a link"
on its details screen, a `ShareLink`): the sheet showed as a popover at (9,498 384×367), with
`ShareSheet.RemoteContainerView` at the same frame, then a child at **(0,0 384×367)**, and every
element under it in that view's own coordinates: the "Reminders" cell at (18,104 82×122), its
icon at (25,120), where the screenshot shows the icon at (34,618), exactly 9 and 498 further. A
tap by label on "Reminders" went to (59,166), above the sheet: the popover's dismiss region took
it, the sheet closed, and DuoBridge reported `passed` (the screen had changed). On the phone the
sheet starts nearer the top, so the same shift lands one row up: the people row. Safari's own
share sheet on the same simulator: the same shape, (9,477 384×388), its rows 477 lower than read.

**Fixed:** a read moves such a subtree to screen coordinates (a child at (0,0) the same size as
its parent while the parent isn't at (0,0) starts a new space; `Reader.remoteOrigin`). After it,
the cells read (27,602 82×122) and the like, matching the screenshot; a tap by label on "More"
opened the sheet's Apps list, a tap by ref on "Copy" put the link on the simulator's pasteboard
(`public.url`, where "before" had been), in the demo and in Safari. A navigation bar's cover no
longer reaches the screen's edge from inside a popover or sheet (the share sheet's header covered
every row below it until that changed).

**The check before every touch by ref or label:** the runner reads again until the element holds
still, then refuses (`wrong-element`, `blocked`, nothing touched) when the point is outside a
window, popover, sheet, alert or other process's view that holds the element, or when another
control is on top there. With the old frames (a test-only `rawFrames` switch) the tap on
"Reminders" is refused: "is outside @e75 [other] #ShareSheet.RemoteContainerView (9,498 384×367),
which holds it, …; what is there is @e59 [other] "dismiss popup" #PopoverDismissRegion". Not yet
seen on a phone: whether iOS 27.2's sheet on a real iPhone has the same shape (if it doesn't, the
check refuses rather than mis-taps), and whether the rows were also still moving there.

## 2026-11-28: Found in another project's phone tests (open)

Seen by agents driving DuoBridge (the main checkout's build, `ee00665`) on real phones while
checking another project's app. Written down, not fixed; none reproduced here yet.

- **`launch --arg=…` didn't start the app on the physical Duo.** `xcrun devicectl device process
  launch … <bundle id> -- <args>` started it with the arguments. Likely cause: the app's
  arguments went to devicectl without `--`, so one starting with a dash was read as devicectl's
  own option. `launch` now puts them after `--` (`src/device/devicectl.ts`); not yet re-run on a
  phone, and not yet checked whether the app then sees a literal `--` among its arguments.
- **Taps right of x≈466 failed on the unfolded physical Duo in the morning** and worked in the
  afternoon. 466×678 is the outer panel's size: the runner seems to have kept the folded panel's
  frame after the phone was opened. To look at: whether the window frame used for coordinates is
  re-read after a fold or unfold, and whether a session started folded is the trigger.
- **A session start on one phone timed out twice** ("Timed out while enabling automation mode")
  while another DuoBridge session was running on a second phone, and worked once that one stopped.
  Possibly the Mac's testmanagerd or CoreDevice serving one automation-mode request at a time.
  To look at: say so in the error ("another session is running on <label>; stop it or wait"), or
  queue the start.
- **DuoBridge can't press Home on the physical Duo** (`press home`: "no effect on this device", as
  on the Duo simulator; docs/devices.md says so). `background` is the way to send the app away.
- **Run folders keep text snapshots of every screen read**
  (`~/Library/Caches/duobridge/runs/<run>/snapshots/`): on someone else's phone that is their
  private text left on this Mac. Proposed, not built: `session start --keep-nothing` (no snapshot,
  diff or screenshot files, only the steps' results and summaries, and the run folder removed at
  `session stop` unless `--keep` is passed), and `runs purge [--older-than DAYS]` to delete run
  folders.

## 2026-11-29: The share sheet through its own process (route 1), landed alone

**Why.** On a physical Duo the app's tree held `ShareSheet.RemoteContainerView`
empty, so nothing in the share sheet could be tapped (2026-11-28, above). The branch
`share-sheet-apps-row` built two ways round it: route 1 reads the sheet through its own process,
`com.apple.SharingUIService`; route 2 finds an app's label by on-device text recognition. A review
of that branch (2026-11-28) asked for fixes first. To avoid over-engineering, only route 1
landed, with the review's fixes. Route 2 (`ShareSheetTap.swift`,
`ShareSheetText.swift`, `test:share`, the text half of the e2e) stays on its branch, unlanded: it
is worth building further only if the phone shows the process empty too.

**The limits** (2026-11-28) on reading that one process, for this purpose, held by the code
where it was cheap and by the docs always (CLAUDE.md, "Real devices"):
- `readThrough` in the config (exact bundle ids; only `com.apple.SharingUIService` counts, any other
  id is ignored with a note), off by default, fixed for a session's life: a session started before
  the config changed isn't reused, and nothing a request passes widens it. The runner gets it at
  launch (`DUOBRIDGE_READ_THROUGH`) and asks nothing of the process without it, not even its state.
- Simulators get it; a phone only when `readThroughPhones` names it by label or identifier (your
  own Duo). Any other phone gets none, whatever `readThrough` says.
- A session that had it on has its run folder deleted at `session stop`, once the report is
  written (the stop's result carries the totals and says `runDeleted`), and when the MCP server
  stops a session it started. One that ended any other way leaves its folder for the caller to
  delete (changed the same day, below). The people the sheet suggests go into no report, brief,
  fixture, commit or message.

**The review's fixes.**
- M3: a process window is used only when its frame is the container's in screen coordinates, or
  at (0,0) with the container's size (then moved by the container's origin, as any view another
  process draws). Anything else leaves the sheet unread, with the frames in the header's note.
  The worry: on the unfolded Duo the sheet is a popover near the top, and a full-screen window
  with its contents in the sheet's own coordinates would put every point a row off and still
  inside the sheet, on the people row. The simulators' windows (below) sit exactly on the sheet,
  so the rule keeps route 1 there; it isn't limited to phones.
- S5: several matches with one read through the process are `ambiguous`, never settled by what
  is visible (an app scrolled out of the apps row, a person of the same name in view). An element
  read through the process that is off screen, or asked `via element`, is refused (`off-screen`):
  an XCUITest query would search the app under test, not the sheet's process.
- S6: a touch by ref or label whose point is inside the sheet must be aimed at something in it:
  an element under the container, or the sheet's own chrome under the popover or sheet that holds
  it (its Close button). The container itself, what holds it, and the app's elements behind it
  are `blocked` (`wrong-element`), saying when the sheet's contents weren't read. A bare `x,y`
  and a `via element` tap aren't checked this way.
- The decisions on frames and flags are pure Swift (`ShareSheetRules.swift`), compiled for the Mac
  by `npm run test:sheet`; their wiring on a real tree is `e2e:share`'s.

**What the simulators showed** (one at a time, by UDID): on a Duo with iOS 27.1 (Xcode 27.1),
folded, the container sat at (17,286 356×358) and the process's one window had the same frame;
the sheet was read and More tapped through it. `npm run e2e:share` passed 20 of 20 there: the
container itself refused, a session not reused once `readThrough` changed, the run folder gone
after `session stop`; with `readThrough` off, the header's note, a tap by label `not-found` and
the sheet as it was. No demo element sat behind the sheet, so the refusal of an app element
behind it was checked on the Mac only (`test:sheet`).

**Not known without the phone:** whether a phone lets XCUITest read the process at all, in which
coordinate space it reports its windows, and what the people row's cells carry. So the first
phone run is folded and read-only: light mode, a person holding the Duo, a `snapshot` and a
`screenshot`, one app cell's frame compared with the picture, before any tap; unfolded only after
that matched folded, and then the same read-only frame check unfolded before any unfolded tap.

### 2026-11-29: the second review's fixes (route 1)

A review of `share-sheet-route1` at `673da4f` found three things to fix before a merge and seven
to fix in the same pass. What changed:
- **The run folder (M1, S1).** A session with `readThrough` on keeps every step in its own run
  folder, made again if it is gone, whatever `DUOBRIDGE_RUN_DIR` says; before, a caller's
  `DUOBRIDGE_RUN_DIR` got the steps and `session stop` deleted only the nearly empty session
  folder, or, with that folder gone, the caller's. `session stop` now deletes only the session's
  own folder, and only one holding `run.json` directly in the runs folder, never a symlink. A
  dead session found by the next `session start` (the runner stopped itself after its idle time,
  the common case) loses its folder there, and the start's summary says so. A failed stop says
  the folder may hold the sheet's people. What is still left: a session ended by a Mac restart
  with no later session on that device.
- **Names in messages (M2).** Refusals named the element under the point, a stale ref's old and
  new element, a cover's title and buttons, and a passed tap's summary fell back to the diff's
  lines. Outside the snapshot and the diff themselves, an element read through the process is
  now named by its ref and type only (`@e15 [cell] (in the share sheet)`, frames kept), the
  cover's words leave its labels out, a wait doesn't return a label it read there, and no summary
  carries the diff's lines.
- **Where the contents are (M3).** The frame rule placed the process's windows, not what is in
  them. A model of the unfolded Duo's popover showed taps sent to the wrong cell, a person's
  included, in three drawn trees: a window on the sheet's frame with its contents in the sheet's
  own coordinates; the container moved by its host view, its window moved again by inheriting
  that move; a window at (0,0) with its contents in screen coordinates. The process's windows now
  start with no shift of their own (one at (0,0) is still moved by the container's origin), and
  once the visible middle of any labelled element read through the process lies outside the
  sheet (1 pt slack), the sheet is misplaced: the header says so and nothing read through it is
  touched. A real sheet's contents sit inside it; a consistent offset pushes some out.
- **The sheet's own chrome (S2).** Its Close button counts as part of the sheet only under a
  popover or sheet whose frame is the container's, and only when its own frame lies inside it.
  So an app's own popover around the container, and a full-screen dismiss region under the
  sheet's popover (its middle, the screen's centre, inside the sheet), are refused.
- **The device limit (S3).** On a phone, `readThroughPhones` counts only for an iPhone Duo, and
  only by identifier or a label the config gives the phone (a positional `phone-2` moved to the
  other phone when the list was reordered); no phone gets it while `DUOBRIDGE_HOME` is set.
- **Honest results (S4, S5, S6).** A tap through the process passes only with `expect`; without
  it the step is `inconclusive` (a tap on a person changes the sheet too). Two placed windows
  with something in them leave the sheet unread, and an `index` across the process is refused.
  A container counts only when it is on screen.
- The test hooks are compiled for simulators only; `Object.hasOwn` decides which ids
  `readThrough` may name (`constructor` and the like are no process).
- On the Mac: `npm test` 80, 24, 49, 53 passed (71, 24, 49, 37 before), with the review's drawn
  cases in `test:sheet` (M3's three, S2's three, S5's two windows) and M1's two scenarios, S1,
  the reordered phone list and the prototype ids in `test:device`.
- What the phone does is still not known.