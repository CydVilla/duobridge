# The request window

A small window on the Mac that comes forward by itself when DuoBridge asks a person for a physical
step, and shows what was asked, for which device, where the request stands, and a small drawing of
the step. It is one more channel beside the printed line, the relay file, the Mac notification and
the banner on the phone ([human-steps.md](human-steps.md)); it replaces none of them. It is for
real phones: a request to a simulator never reaches it.

**Not yet run beside a real phone** (2026-12-01): checked on this Mac with replayed requests only
(below); a real `posture` request on the Duo hasn't fed it yet.

## What it shows

- **Each open request:** its number and words (with the latest clarification, "Turned, but the
  Duo is at 120°…", beside an orange mark), the device (a phone by its config label, `duo`, never
  its own name) and whether it is an iPhone Duo or another iPhone, how long it
  has waited and its limit, whether the banner went up on the phone, and the Mac notification.
- **Its state,** from DuoBridge's own events: *Asked*, *On the phone* (the runner or the test's
  helper said the banner was posted or seen), *Done*, *Partly confirmed* (an unfold seen only as
  opened; the person's word alone), *Blocked*, *Timed out*. Two states are the window's own:
  *Ended without an answer* when the process that asked has gone, and *Timed out* a minute past a
  request's own limit with no word from DuoBridge.
- **A drawing of the step,** shapes only, looping: fold, unfold, half-open to the angle asked
  (with the angle seen from the side), the open Duo turned tall or wide, the closed Duo turned,
  an iPhone turned, lock (the side button), unlock, a system prompt's Allow, plugging and
  unplugging the cable, and a hand on the screen for anything else. With **Reduce Motion** on it
  is a still: where the device is, an arrow, where it should end up. Every drawing has its
  words under it ("Keep it flat, turn it tall"). Light and dark follow the system.
- **Two phones at once:** one card per open request, oldest first. The requests and history
  scroll, so the panel never grows past the screen.
- **History:** the session's requests that ended, newest first (up to 50 kept, the last 5 shown), with
  their outcome. *Clear* empties it.

There is nothing to click to answer a request: DuoBridge confirms each step by reading the device.
When nothing is open the window says "Nothing asked right now" and hides itself 15 s later; the
hand in the menu bar shows it again.

## How it starts and stops

- **Build it once** (per checkout; Swift package, no third-party packages):
  `npm run window:build` → `window/build/DuoBridge Requests.app`. Unbuilt, DuoBridge works exactly
  as before.
- **It opens itself:** when DuoBridge asks a person (`await-human`, `posture` on a phone, the MCP
  tools, `test run --person`, the hardware check), it runs `open -g` on that app if it isn't
  running. To open it by hand: `open "window/build/DuoBridge Requests.app"`.
- **Where it sits:** top-right, floating above other windows on every Space (full-screen apps
  included), so it shows in screenshots or recordings of the Mac's screen and covers what is
  under it there. It never takes the keyboard, even when clicked. For a run that captures the
  Mac's screen, run the commands with `DUOBRIDGE_REQUEST_WINDOW=0`, or Quit it from the menu bar
  first (DuoBridge's own screenshots of a phone or simulator don't include it).
- **It quits itself** after 30 minutes with nothing open, or from the menu bar (Quit). No launch
  agent, no login item.
- **Turn it off:** `"requestWindow": false` in `~/Library/Application Support/duobridge/config.json`,
  or `DUOBRIDGE_REQUEST_WINDOW=0` for one command. `--quiet` requests are shown if the window is
  open, but don't open it or bring it forward. While `DUOBRIDGE_HOME` is set (tests) it is off
  unless `DUOBRIDGE_REQUEST_WINDOW=1`.

## It costs no tokens

The window is fed by a file DuoBridge writes from the same calls that write the relay lines
(`src/device/request-window.ts`): `~/Library/Caches/duobridge/request-window/events.jsonl`, one JSON
line per event. Nothing an agent runs or reads changes: the same commands, the same printed lines
and MCP answers, the relay file byte for byte. `npm run test:window-feed` runs a phone's person
requests (as `test run --person` and the MCP `test_run` tool relay them) with the feed off, on and
unwritable, the window's `open` stubbed, and finds the printed lines, the requests returned and
the relay file identical; `await-human` and `posture` use the same relay calls (that part by
reading). No model, no network, no tool call. The words a request carries are the relay's own (already without
device names or identifiers). The step's kind and the angle come from DuoBridge's code where it
knows what it asked (`await-human`, `posture`, `test run --person`); a request that comes without
one (the hardware check's own free-text requests) gets the plain "do this on the phone" picture,
never a guess from its words.

The feed is written only while the window is built and on, and only for phones. The window
deletes it when it quits (Quit, idle, or a plain `kill`). One it couldn't delete (a crash, a
`kill -9`, a Mac restart) is taken aside, read and deleted the next time the window starts,
keeping only the last half hour's requests in view; DuoBridge also starts it again past 1 MB. So
at most one feed from a window that ended badly waits for the next start; with the window
turned off for good, delete `~/Library/Caches/duobridge/request-window/` by hand. A write that
fails is ignored: the window can never block or slow a request.

### The feed's lines

```
{"v":1,"t":"ask","id","n","at","pid","text","kind","angle"?,"device"?:{"label","foldable","simulator"},"timeoutS"?,"quiet"?}
{"v":1,"t":"reask","id","n","at","pid","text"}
{"v":1,"t":"banner","id","n","at","pid","state"}        posted | seen | unconfirmed | failed | not-allowed
{"v":1,"t":"done","id","n","at","pid","text","state"}   done | opened-only | inconclusive | confirmed-by-person
{"v":1,"t":"blocked","id","n","at","pid","text","timedOut"}
{"v":1,"t":"info","at","pid","text"}
```

`kind` is one of `fold`, `unfold`, `half-open`, `rotate-upright`, `rotate-back`,
`rotate-closed-wide`, `rotate-closed-tall`, `lock`, `unlock`, `allow-notifications`, `plug-in`,
`unplug`, `other`; without it (or an unknown one) the window shows `other`. `angle` is a
half-open's target (posture's `hinge N`); without it, about 90°. `id` is unique per request (`pid-time-n`), since requests without a relay file are numbered
from 1 in each process. Fields may be added; the window ignores what it doesn't know, and lines
read twice or out of order change nothing (the first ending wins).

## Checks

```
npm run test:window          # the window's pure parts (swift test): lines, states, steps, the loop
npm run test:window-feed     # the feed (part of npm test)
npm run window:replay -- --out DIR [--appearance dark] [--reduce-motion] [--only 01-fold-asked,…]
npm run window:replay -- --launch-only   # DuoBridge opens the window itself on a request
```

The replay sends every kind of step and state through DuoBridge's own relay calls into a window
of its own (`DUOBRIDGE_HOME` in a temporary folder), which saves a PNG of itself after each step.
No device, simulator or network.

## Layout

`window/Package.swift`; `Sources/RequestWindowCore/` (the feed's lines and reader, the board of
requests and its states, the step's picture and caption, the loop's clock), tested in
`Tests/RequestWindowCoreTests/`; `Sources/DuoBridgeRequests/` (the app: `main.swift` the panel,
the menu bar item and the feed's poll; `Views.swift`; `Figures.swift` the drawings);
`window/build.sh` makes the app bundle.
