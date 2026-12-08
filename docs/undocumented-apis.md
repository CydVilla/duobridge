# Undocumented APIs and behaviour DuoBridge relies on

Apple documents none of the hinge or orientation plumbing below. Each item says where it's used,
how DuoBridge notices if it breaks, and what was verified on **Xcode 27.1 (27A9275), iOS 27.1
runtime (24A94425), Apple Silicon**, 2026-10-26 (hinge) and 2026-11-05 (orientation).

**Where Xcode and the runtime offer Apple's public hinge API, it replaces the private pieces
inside a UI test:** `XCUIDevice.hinge` (`XCUIHinge`, `angle` in radians, settable) and
`XCUIDevice.orientation`. The XCTest helper uses them there (it checks the runtime's version and
looks the API up by name) and keeps the private route for older simulators. The CLI
and MCP server still run outside any test, so they keep the in-guest helper on every runtime.

## Inside a UI test (`xctest/DuoBridgeXCTest.swift`, older simulators)

The helper's `SimulatorHID` posts the same vendor HID event as the in-guest helper below, from the
XCTest runner process, and reads it back the same way. It reaches the private IOKit functions with
`dlopen`/`dlsym` (no bridging header) and the CoreMotion classes by name, and it is compiled only
for the simulator (`#if targetEnvironment(simulator)`), so a device build contains none of it.
On a real Duo nothing can move the hinge: the helper asks a person instead and reads the hinge
with `XCUIHinge` where it is available or, otherwise, from the app's window.

## Inside the simulator (`native/hinge-helper.m`)

The helper is compiled for the iOS Simulator SDK and run inside the booted device with
`xcrun simctl spawn`. It runs as an ordinary guest process with no special entitlements.

| What | Kind | Used for |
|---|---|---|
| `IOHIDEventSystemClientCreateWithType(NULL, 4, NULL)` | private IOKit symbol | HID client in the guest |
| `IOHIDEventCreateVendorDefinedEvent(…, 0xFF61, 0x5B, 0, data, len, 0)` | private IOKit symbol | the hinge event |
| `IOHIDEventSystemClientDispatchEvent` | private IOKit symbol | sends it |
| `IOCFSerialize(dict, 1)` | IOKit (exported, not in the iOS SDK headers) | binary-serialises the payload |
| Payload `{provider: "com.apple.Virtualization.VirtualMachines", source: "hinge-slider-control", type: "range", value: <double 0–180>}` | undocumented event schema | what Device Hub's hidden (Option-key) hinge slider sends |
| `CMAngleManager` (`+isAvailable`, `-startAngleUpdatesToQueue:handler:`, `-stopAngleUpdates`), `CMAngle -angleDegrees` | private CoreMotion classes | reads the hinge angle back (UIKit's `UIHinge` uses the same source) |
| Payload `{provider: "com.apple.Virtualization.VirtualMachines", source: "orientation-picker-control", type: "enum", value: "portrait" \| "landscape-left" \| "landscape-right"}`, same page and usage | undocumented event schema | the orientation event of Device Hub's Duo controls. Found in the guest's `locationd` (`CMDeviceStateRelayManager -_processAVPDictionary:`), which also accepts `faceup` and `facedown` and ignores anything else (no upside-down) |
| `CMDeviceStateManager` (`-startUpdatesToQueue:withHandler:`), `CMDeviceStateEvent -propertyA` | private CoreMotion classes | reads the device orientation back. `propertyA` is numbered like `UIDeviceOrientation` (portrait 1, landscape-left 3, landscape-right 4, faceup 5 observed) |
| `+[FBSOrientationObserver activeInterfaceOrientation]` | private FrontBoardServices class | the interface orientation SpringBoard applied on the active panel (`UIInterfaceOrientation` numbering) |

**If it breaks:** the helper prints `{"ok":false,…}` and exits non-zero. `CMAngleManager`
missing → "no hinge". Event not taken → "angle did not reach target" (or "orientation did not
reach target"). DuoBridge never reports a fold or rotation it couldn't read back.

## On the host

| What | Kind | Used for |
|---|---|---|
| `xcrun devicectl device info displays -d <sim-udid> --json-output -` | public tool; simulator support isn't documented | `active`, `primary`, `backlightState`, `nativeSize` per panel, and `currentOrientation` (the panel's rotation, checked after `rotate`) |
| `xcrun simctl io <udid> enumerate` text format | public tool, unstable text output | fallback display list (`primary` = cover, `primary-1` = inner) |
| `xcrun simctl io <udid> screenshot --display=<uniqueId>` | public, documented | per-panel capture |

## Observed behaviour (not documented anywhere)

1. **Opening straight to 180° can wedge SpringBoard (iOS 27.1).** A jump to exactly 180° at the
   home screen starts a `continuousLive` display transition (`STARTING: .cover:pri→aux
   .inner:off→pri … openFlat`) that may never log `COMPLETED`. After that, SpringBoard ignores
   every new hinge angle (no more `DCMPose` lines, inner panel stuck active at 0°) until the
   simulator reboots. Opening to 170° first completes the transition in under a second, and the
   step from 170° to 180° needs no panel swap. Measured 2026-11-17 from the host: 3 of 6 straight
   opens wedged, 0 of 10 via 170°. With an app in front the swap is `continuousSnapshot` and
   didn't wedge (0 of 20, from the test runner); from the test runner at the home screen 0 of 6
   wedged, which isn't explained. `DuoBackend` and the XCTest helper stage at 170° on older
   runtimes only (the cut-off is in `needsStaging`).
   Diagnose with:
   `xcrun simctl spawn <udid> log show --last 5m --predicate 'process == "SpringBoard" AND category == "DisplayContentMode"'`
2. **Hinge events sent from the host are sometimes dropped.** Before resending, 2 of 15 runs
   failed because CoreMotion still reported the old angle 5 s later; on 2026-11-17 it was 2 in
   about 70 moves. None of about 150 events posted from the XCTest runner was dropped. The
   in-guest helper resends once the angle has moved and settled off target (0.3 s without a
   change, at least 0.4 s after the event), or when it hasn't moved at all a second after it.
3. **The panel switches some time after the angle changes**, typically under a second
   (the backlight goes `off` → `activeOn`). `DuoBackend` polls devicectl for up to 20 s (10 s
   until 2026-11-17, when, at a load average near 900, devicectl once kept reporting the inner
   panel active for all 10 s after SpringBoard had logged the swap to the cover as completed; it
   didn't happen again in about 45 folds). A failed panel check now includes SpringBoard's last swaps from the guest log.
4. **Between about 30° and 120°, SpringBoard picks the panel** (`foldAvoidance`, with
   hysteresis), so DuoBackend checks only the angle there, not which panel is active.
5. **devicectl 651.13.5 has no `motion hinge-angle` command**, although duoctl and serve-sim
   use one. That's why the angle is read inside the guest instead.
6. **The inner panel's UI is landscape** (`currentOrientation: rot90`), so inner screenshots are
   2853×2007, not the native 2007×2853. The size check accepts either.
7. Without `--display`, `simctl io screenshot` picks the inner panel (`LCD-1`), which is black
   when folded. DuoBridge always passes `--display`.
8. **On the Duo, `devicectl device orientation set` and (on iOS 27.1) `XCUIDevice.shared.orientation`
   change nothing.** Both go through `BKSHIDServicesSetDeviceOrientationForAutomation` (devicectl via
   the guest's `dthidd`, XCTest via `testmanagerd`). devicectl answers "success" with the new
   orientation, and `XCUIDevice.orientation` reads back what was set, but the panels don't turn
   and `devicectl device orientation get` is back at portrait at once. `devicectl` itself reports
   `MotionCapabilities(spatialOrientation: false, hingeAngle: true, deviceMotionState: true)`
   for the Duo: its orientation comes from the device-state relay above, which overrides them.
   Tried with Settings, Safari and an app supporting all four orientations, folded and unfolded.
9. **BackBoard's device orientation trails the relay by one event.** After one
   `orientation-picker-control` event the panels turn at once, but `devicectl device orientation
   get` (and so `UIDevice.orientation`) still reports the previous orientation until the next
   event. The helper sends the target once more after CoreMotion reports it.
10. **The inner panel is mounted a quarter turn from the cover.** Device portrait shows the inner
    UI at `rot90` (landscape, the fold down the middle); landscape-left at `rot0` (portrait, the
    fold across: upright); landscape-right at `rot180`. The cover follows the usual iPhone rule
    (`rot0`, `rot270`, `rot90`). Inactive panels keep their last rotation, but their black capture
    is always the native size, so screenshots check rotation only on the active panel.
11. **From iOS 27.2, the first move of a hinge gesture can stop short** (Appium reported it on
    27.2). 0° and 180° are exact. Sending the same value again is ignored (over HID always,
    through `XCUIHinge` about half the time); a value 0.001° away lands exactly. Both helpers wait
    for the angle to settle and then send the target nudged 0.001° inward.
    `mechanicalAngleDegrees` (a `CMAngle` property on 27.1) always equals the last value
    sent, so it can't show the undershoot; DuoBridge checks `angleDegrees`, which is what
    `XCUIHinge` reports.
12. **Some runtimes snap the hinge near its end stops** (iOS 27.1 doesn't). The helpers accept
    a reading of exactly 0° or 180° for such targets and say so.
13. **`XCUIDevice.hinge` can exist in an Xcode whose runtime can't read it**, failing the test.
    The XCTest helper therefore uses it only above a runtime version (the check is in the helper).
14. **With Xcode 27.1 `XCUIScreen.main` is always the outer panel** and the inner one is the
    other entry in `XCUIScreen.screens`; on iOS 27.1 the dark panel's capture is black.
    `Duo.screenshot` never captures the dark panel.
15. **UIKit's `UIHinge.angle` isn't CoreMotion's angle in between** (iOS 27.1: 100° reads 99.4°,
    150° reads 146.7°), and SpringBoard logs the same values. Apps see
    those; the helpers verify CoreMotion's (or `XCUIHinge`'s) angle and the app's window instead.
16. **The app's window passes through odd frames while the panels swap** (for example 155×226 or
    223×317 points, a scaled snapshot) before it settles at 466×678 (outer) or 951×669 (inner).
    The XCTest helper waits for the same full-panel frame twice in a row.

## Unpublished names the runner reads (public XCUITest API)

The on-device runner uses only public XCUITest API, on phones and simulators alike. It does read a
few accessibility identifiers Apple doesn't document; if they change, the checks named below fail
rather than the runner acting blindly.

| Name | Where | Used for | Seen | How a change shows |
|---|---|---|---|---|
| `combined-list-view` | SpringBoard's tree | Notification Center is showing over the app | iPhone Duo simulator, iOS 27.1 | e2e-device: "Notification Center opened … and noticed" fails |
| `cc-root-folder-view` | SpringBoard's tree | Control Center is showing | same | e2e-device: "Control Center opened … and noticed" fails |
| `card:<bundle id>:sceneID:…` | SpringBoard's `SBSwitcherWindow:Main` | the app switcher: the app in front always sits there as a full-screen card, and recently used apps keep theirs, so the front app's card shrunk means the switcher is open | same (only the full-screen card was seen so far) | e2e-faults F5 (opens it from the bottom edge with a test-only command) |
| `BackButton`, label `Back` | the app's tree, then SpringBoard's | `press back`: the Back the system draws beside the app on the folded Duo | a consuming project's UI tests on the folded Duo simulator | e2e-device: "navigate back" fails |
| `com.apple.Spotlight` running in front | XCUIApplication state | Spotlight's search is showing | seen once, opened by a second drag down inside Notification Center | e2e-faults F5 |
| an identifier containing `shortlook` or `bannerview`, or equal to `notification` | SpringBoard's tree | another app's notification banner is on screen: a screenshot waits for it or is refused | the physical iPhone Duo (S8); the iPhone Duo simulator, iOS 27.1 (2026-11-17, and 2026-11-18 once the banner was in the tree: `NotificationShortLookView` with the `ShortLook.Platter` chain, about 10 s after the post; research.md) | e2e-faults F6 on a simulator (looks for 20 s; failed when our banner is found by its text but not by its markers), S8 of the phone session on a phone: "the banner is noticed by its markers" fails |
| `ShareSheet.RemoteContainerView` | the app's tree | where the system's share sheet sits over the app; its elements come in its own coordinates (moved to the screen's), and on a physical Duo it can be empty | the iPhone 17 Pro (26.5) and Duo (27.1) simulators; physical phones (2026-11-28) | e2e:share and e2e-device fail to find the sheet (`#ShareSheet.RemoteContainerView exists` not met) |
| `com.apple.SharingUIService` (a bundle id) | an `XCUIApplication` for it, `snapshot()`, only with the config's `readThrough` | the share sheet's own process, read when the app's tree holds the sheet empty; only its windows on the sheet's frame (or at (0,0) with its size) are used | a hidden app in the iOS 26.5 and 27.1 simulator runtimes that declares the scene role `UISceneSessionRoleShareSheet`, running while the sheet is up (research.md, 2026-11-28 evening); its one window had the sheet's frame on the Duo simulator (27.1; 2026-11-29) | the snapshot's header says `share sheet's contents not readable here (com.apple.SharingUIService is not running …)` or names its windows' frames; e2e:share's "read through com.apple.SharingUIService" check fails on a simulator. Not yet tried on a phone |
| `SBCoverSheetWindow` | SpringBoard's tree | where Notification Center's list sits (also hidden): matches inside it aren't a banner | iOS 27.1 simulator (2026-11-17; absent on the 2026-11-18 fresh boots), the phone | the same checks: a banner counted while Notification Center holds one shows as a screenshot refused for no banner |

Notification Center and Control Center are opened in that check by a test-only command compiled
for simulators only (`e2e-overlay`, enabled by `DUOBRIDGE_E2E=1`); nothing a session can ask for
starts a gesture within 40 pt of a screen edge. On a simulator `SBCoverSheetWindow` and
`SBSwitcherWindow:Main` stay in SpringBoard's tree, "hittable", after they have been shown, so
their presence alone says nothing.

DuoBridge's code reads nothing from SpringBoard beyond its own markers and existence counts: it
asks only whether elements with these identifiers exist (and, of the front app's card, its
frame); banners are found the same way, by a banner container's identifier (`shortlook`,
`bannerview`, `notification`) outside `SBCoverSheetWindow`, and our own request banner by a
label holding our title and the request's text, counted. XCTest itself fetches SpringBoard's
tree to answer each query; none of it comes back to DuoBridge's code or is kept, and other
apps' notifications are never read.

## Footprint

- Sessions, runner builds, leases, runs and test results live in `~/Library/Caches/duobridge/`,
  the config in `~/Library/Application Support/duobridge/`.
- The compiled helper is cached at `~/Library/Caches/duobridge/<hash>/duobridge-hinge`,
  ad hoc signed (`codesign -s -`). The hash covers the source, Xcode build, SDK and
  architecture. You can delete it at any time.
- No system settings, daemons, kernel extensions, global npm packages or Device Hub changes.
  Nothing is installed into simulators: the helper runs from the host path via `simctl spawn`
  and exits.
