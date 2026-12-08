# The command line

`node dist/cli.js <command> … [-d DEVICE]` (or `npm link` for `duobridge`). Every command answers
with JSON on standard output. Exit code **0** means the outcome was read back and verified, **1**
means it wasn't (the JSON says why), **2** is a usage error.

## The simulator commands (unchanged)

```
doctor                         Report Xcode and simulator capabilities
list                           List iOS simulators and their backend
state      [-d DEVICE]         Device, displays, and (on a Duo) the hinge angle and orientation read back
unfold     [-d DEVICE]         Open the Duo flat (180°) and verify
fold       [-d DEVICE]         Close the Duo (0°) and verify
hinge ANGLE [-d DEVICE]        Set the hinge to 0–180° and verify
rotate ORIENTATION [-d DEVICE] Turn the Duo to portrait, landscape-left or landscape-right and verify
screenshot [-d DEVICE] [--display active|inner|outer|main] [-o FILE]
```

These answer `{"ok": true, "result": {…}}` or `{"ok": false, "error": "…", "details": {…}}`,
exactly as they did before phones and sessions were added: the same arguments (`-d` anywhere on
the line), the same exit codes, the same fields; new fields may appear, none go or change type.
An unknown option on one of them is still exit 1 with a JSON error. `DEVICE` is a UDID or exact
name; without `-d` they use the only booted simulator (a phone is never picked that way).
`--timeout SECONDS` caps the whole command (default 180, or `DUOBRIDGE_TIMEOUT`); a command that
runs out of time stops its child processes, then exits 1. `screenshot` without `-o` saves to
`~/Library/Caches/duobridge/screenshots/`.

`npm run test:compat` checks this against master's recorded answers (`test/fixtures/cli-compat/`;
recorded from the build then on `master`, now `main`, at `12ff127`)
for the forms other projects' scripts send: `fold`, `unfold`, `hinge N`, `rotate O`, `state` and
`screenshot -o FILE`, each with `-d UDID`, the error and usage cases, and the fields a request
answerer reads (`ok`, `result.verified`, `error`). `npm run test:compat -- --live <udid>` runs the
same forms on one of your Duo simulators.

Given a phone with `-d`, `state` answers like `status`, `fold`/`unfold`/`hinge`/`rotate` like
`posture` (a request to the person), and `screenshot` like `screenshot --source`; those answers
are steps (below). So is `screenshot --source runner|host` on a simulator.

```console
$ node dist/cli.js hinge 100 -d <duo-udid>
{
  "ok": true,
  "result": {
    "targetAngle": 100,
    "angle": 100,
    "check": { "rule": "tolerance", "toleranceDegrees": 0.05 },
    "events": 2,
    "posture": "partial",
    "activeDisplay": "outer",
    "verified": [
      "CoreMotion reported 100° after sending 100° (2 events: nudged)",
      "devicectl: outer display (LCD) active, backlight activeOn",
      "re-read hinge angle: 100° (within 0.05°)"
    ]
  }
}
```

That was opening from closed: the first event stopped short and a second, nudged one
landed. `fold` and `unfold` check `"rule": "exact"`.

### Rotating, and the inner display held upright

`rotate` takes the orientations Device Hub's Duo control offers (there is no upside-down):

| Device orientation | Inner display (unfolded) | Outer display (folded) |
|---|---|---|
| `portrait` | landscape UI, 2853×2007, fold down the middle (`rot90`) | portrait, 1398×2034 (`rot0`) |
| `landscape-left` | **upright**: portrait UI, 2007×2853, fold across (`rot0`) | landscape, 2034×1398 (`rot270`) |
| `landscape-right` | upright but upside-down portrait UI (`rot180`) | landscape, 2034×1398 (`rot90`) |

So to check upright layouts, unfold and `rotate landscape-left`. The orientation stays through
folds; `rotate portrait` puts it back. The device orientation must read back or `rotate` fails;
whether the UI turns is up to the app in front (`"uiFollowed": false` and a warning when it
doesn't).

### How the simulator commands work

- **Fold:** a small Objective-C helper (`native/hinge-helper.m`) runs inside the simulator via
  `xcrun simctl spawn`, posts the vendor HID event Device Hub's hinge slider sends, and waits until
  CoreMotion reports the angle; off-target in-between angles are resent nudged 0.001° inward.
- **Verify:** 0° and 180° exactly, other angles within 0.05°; `devicectl device info displays`
  must show the expected panel active (outer at ≤30°, inner at ≥120°); the angle is read again in
  a fresh process. On older runtimes (iOS 27.1 among them) an open to flat goes through 170° (a wedge otherwise).
- **Rotate:** the same helper posts the orientation control's event and waits for CoreMotion,
  devicectl's panel rotation, SpringBoard's interface orientation and a capture's shape to agree.
- **Screenshot:** `simctl io screenshot --display=<panel>`, then size and brightness checks.

The private pieces and how a break shows: [undocumented-apis.md](undocumented-apis.md).

## Phones and simulators alike

`devices`, `status`, `posture`, `session`, `snapshot`, `tap`, `type`, `press`, `background`,
`wait`, `alert`, `app`, `info`, `screenshot --source`, `logs`, `crashes`, `await-human`,
`test run`, `report`: the reference is [devices.md](devices.md); `node dist/cli.js help` lists
them with their options. They answer with a step:

```json
{ "ok": true, "result": "passed", "summary": "tap @e24 read back: 1 changed", "data": { … }, "run": "…", "step": 7 }
```

`result` is one of `passed`, `failed`, `blocked`, `inconclusive`, `not-run`; exit 0 only for
`passed`. Each step is recorded in the run folder (`~/Library/Caches/duobridge/runs/` by default).
These never pick a device on their own: `-d`, or the config's `defaultDevice`.
