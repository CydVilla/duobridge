# Working with a person at the phone

Some steps only a person can do: fold or unfold an iPhone Duo, turn it, lock or unlock it, allow a
prompt. DuoBridge asks for them, waits, and confirms each one by reading the device. It never takes
a person's word for something it can check.

## Once, on the phone

1. **Settings › Privacy & Security › Developer Mode** on (needs a restart the first time).
2. **Settings › Developer › Enable UI Automation** on.
3. When DuoBridge first shows a request on the phone, iOS asks whether **DuoBridgeRunner** may send
   notifications: tap **Allow**. (DuoBridge asks for this itself with `allow-notifications`.)
4. If you use a **Focus** (Work, Do Not Disturb, Sleep…), add DuoBridge's test apps to that Focus's
   allowed apps (Settings › Focus › your Focus › Apps): **DuoBridgeRunner**, and the UI test
   runner of the tests you run with a person. Otherwise their banners go only to Notification
   Center.
5. **Recommended for a session:** a Focus that allows notifications only from DuoBridge's test
   apps. It keeps other apps' banners off the screen; DuoBridge's own check for them depends on
   system identifiers that can change.
6. **Auto-Lock:** a locked phone stops every step until it's unlocked (the step is `blocked`, never
   failed). For a long session, Settings › Display & Brightness › Auto-Lock › Never is easier;
   turn it back afterwards.

## Before a session

- **Focus:** if a Focus is on (Sleep, Work or another), allow DuoBridge's test apps in it or turn
  it off. DuoBridge says so before the first request of a test run on a phone and of the phone
  session (an `INFO` line and the Mac). In a test run it
  says once more if a request's banner, posted with the permission granted, isn't seen on the
  phone's screen 15 s after it went up: "The request was posted on the phone but isn't showing on
  its screen. A Focus may be hiding it: allow DuoBridge's test apps in that Focus, or turn it off."
  Words only, never a failure.
- **Portrait Orientation Lock** off, for turns (below).
- **Turns:** rotate the whole phone, and keep it as it is. The open Duo stays fully open, flat
  like a tablet: don't bend it.

On the Mac, list the phone in DuoBridge's config
(`~/Library/Application Support/duobridge/config.json`, `physicalDevices`); see
[devices.md](devices.md).

## How a request goes out

Each request (`duobridge await-human ACTION`, `duobridge posture … -d <phone>`, the
`await_human` and `posture` MCP tools, a `test run --person`, or the hardware check) goes out on
every channel at once:

| Channel | What it is |
|---|---|
| Printed line | `duobridge: waiting up to 180 s for a person: Please …` on stderr |
| Relay file | one `ASK|n|…` line, then `DONE|n|…` or `BLOCKED|n|…` (below) |
| Mac notification | a local notification with a sound (`osascript`) |
| Phone banner | a notification from the runner on the phone itself, shown again every 30 s while the request waits (`phoneReminderSeconds`), cleared when it's done; on by default for phones (`notifyOnPhone`) |
| Request window | once built (`npm run window:build`), a small window on the Mac that comes forward with the request's words, the device, its state and a drawing of the step ([request-window.md](request-window.md)); off with `"requestWindow": false` |

The MCP tool returns the same: `request` (exactly what was asked), `reading` (what confirmed it),
`seconds` waited, `status` and each `checks` line, and `phoneBanner`: `posted` only when the runner
answered every post of the banner as posted; `unconfirmed` when the system didn't answer one (the
request still went out on the other channels, a check line says so, and the banner isn't counted
as shown); `not-allowed`, `failed`, or `off` when the phone wasn't asked to show it. In a test run
each request says `seen` (the helper saw its banner on screen), `unconfirmed` (posted, never seen)
or `off`.

### From a test run

`duobridge test run --person` runs a project's UI tests with `TEST_RUNNER_DUOBRIDGE_HUMAN=1`, so
DuoBridge's XCTest helper asks a person whenever a test folds or turns a real Duo. The helper
prints `DUOBRIDGE-HUMAN-REQUEST {json}` and waits for the hinge (or the app's window) to show it;
`test run` reads xcodebuild's output as it is printed and passes each request on in the words
above: the printed line, `ASK|n|…` in the relay and a Mac notification. The helper's
`DUOBRIDGE-HUMAN-DONE` becomes `DONE|n|<reading>, seen after N s`; its timeout (or the run ending
first) becomes `BLOCKED|n|…`, and that test is `blocked`. The banner on the phone comes from the
helper itself, since DuoBridge's runner isn't running during a test run: a notification from the
project's UI test runner, shown again every 30 s while waiting and removed when done. iOS asks once
whether that test runner may send notifications (tap Allow); declined, only the Mac side shows it.
Each test's result is relayed as it ends: `RESULT|Class/test|passed|…`.

## If you're an agent relaying requests

- The person acts on DuoBridge's own channels: the banner on the phone and the notification on the
  Mac. Your chat relay is commentary, and it can arrive late while you are busy (a request can
  reach you only with the next line, minutes later). So before the first request, tell the person
  to follow the banner on the phone, and never say "wait for my message".
- During the request phase keep your own replies short and few.
- Say each request in the chat as it comes: **"Request 3: Please keep the Duo fully open, flat like
  a tablet. Rotate the whole phone a quarter turn back, from tall to wide. Don't bend it."** Use
  the relay's words; don't paraphrase what must stay true.
- If you can notify the person's phone (a push from your chat app), do it for requests only.
- Relay each result in one line as it lands ("Done: open flat at 180°, after 6 s").
- When it's over, close with a table of what ran and how it ended, and say **"The phone is free to
  use again."**

## The relay format

Set it with `--relay FILE` (CLI and hardware check), `DUOBRIDGE_RELAY`, or `relayFile` in the
config. One line per event, `|`-separated, plain words, append-only:

```
ASK|n|<request>                        a person is asked to do something; n counts up per file
DONE|n|<reading>, seen after <s> s     confirmed by reading the device
BLOCKED|n|<why, last reading>          not confirmed before the timeout
RESULT|<name>|<status>|<summary>       a step or experiment ended: passed, failed, blocked, inconclusive or not-run
INFO|<words>                           for the person, neither a request nor a result (ready, a setting
                                       the next requests need); nothing counts it as a check
FATAL|<what stopped everything>
```

A request may get a second `ASK|n|…` with the same number when it needs clarifying: the phone was
closed when a turn was asked for, or it was turned but is no longer flat ("Turned, but the Duo is
at 120°, not flat. Please open it fully again, flat like a tablet, and don't bend it"); the
request isn't done while that lasts. Lines never carry device names, identifiers or addresses: the
phone is "the phone" or "the Duo".

Numbering: with a relay file, a request gets one more than the highest `ASK` number in the file
(a new or emptied file starts at 1). Without one, requests still count 1, 2, 3 within one command
(`test run --person`, or one MCP server), but each new command (each `await-human` from the CLI)
starts again at 1. To number requests across commands, set a relay file.

## Turns need Portrait Orientation Lock off

A turn is confirmed by the app turning, so with **Portrait Orientation Lock** on (Control Center)
it can't be done. Before the first request DuoBridge says, as information (an `INFO` line, the
Mac, the phone): "If Portrait Orientation Lock is on, turn it off in Control Center now.
DuoBridge can't check it." It never reads or changes the setting. In a test run, a sign that the
Duo turned (the phone's own orientation changed and held 3 s, or the app's window reads turned)
that the app doesn't follow within 10 s ends the request at once. The phone's own orientation
reads "unknown" while the Duo is held flat, in the hands as on a desk, so a turn the
app can't follow usually gives no such sign and waits its full 90 s:
`BLOCKED|n|The Duo was turned but the app didn't turn. Portrait Orientation Lock may be on, or the
app doesn't support this orientation. Readings: …` with every reading. The phone session's turns
wait at most 90 s each.

## Hands on the screen

While a person folds or turns the phone, their fingers touch the screen, so the app in front may
receive taps. Keep destructive or state-changing controls away from what is on screen during a
person request (the demo's UI tests wait on a screen with nothing to tap), and expect stray touches.

## Timeouts and `blocked`

Each request waits 180 s by default (`--timeout`). Not seeing the change in time makes the step
`blocked` (couldn't be done: something is in the way; here, a person didn't get to it), which is
neither a pass nor a failure. A runbook moves on to
what doesn't depend on it and tries it once more at the end.

## If DuoBridge stops answering while you wait

The person never waits on something that has stopped:

- **`await-human` or `posture`:** if the runner on the phone stops answering, DuoBridge restarts
  it once (found within 16 to 50 s) and keeps the request: the banner shows again, what you already
  did still counts, and the result says the runner was restarted. If it can't be restarted, or
  stops again, the request ends at once: `BLOCKED|n|the runner stopped answering and couldn't be
  restarted (…)` or `… stopped answering again after it was restarted …`. Either way the request
  ends by its own timeout, saying what it was waiting on. Its banner may then stay in Notification
  Center until DuoBridge's runner next starts; swipe it away.
- **`test run --person`:** if the UI test stops answering while it waits for you (20 s with no
  sign of it), the request ends: `BLOCKED|n|the test stopped answering while …`, and its banner is
  removed. A request is also closed when its test ends, and 30 s after its own wait with no word
  from the test. A banner being posted at the moment the test stopped answering can stay on the
  phone until the run ends; swipe it away.
- While a turn reads right but the Duo isn't open or closed as asked, the banner shows that in
  place of the request, changing only when the kind of problem changes (never more than once in
  10 s), and the request's own words come back once it is right again.

How each bound is reached: [devices.md](devices.md), "When the runner stops answering".

## What counts as done

Every request is checked against all of what was asked, from `devicectl` on the Mac and, where it
can, the runner's hinge angle:

| Request | Done when |
|---|---|
| fold | the cover panel is active **and** the hinge reads ≤ 20° |
| unfold (flat) | the inner panel is active **and** the hinge reads ≥ 150° (the inner panel is already active at ~90°) |
| half-open | the hinge reads between 30° and 150° |
| turn upright | unfolded, **and** held portrait (devicectl, relative to the inner panel) or the inner panel turned to rot0/rot180, **and**, where the hinge reads, still flat (≥ 150°); turned but no longer flat is said to you and isn't done |
| turn back | unfolded, **and** held landscape or the inner panel at rot90/rot270, **and**, where the hinge reads, still flat (≥ 150°) |
| a turn in a test run (`test run --person`) | the app's window turned on its panel **and** the posture it started from still held (closed, or open at 150° or more, as above), and, where the app shows its size (the demo), the app's own size turned too; turned but no longer open is said to you (on the Mac and on the phone) and isn't done |
| lock / unlock | `lockState` says a passcode is / isn't needed |
| allow notifications | the runner's notification permission reads authorized |
| free text (`other`) | the person clicks Done in a dialog on the Mac: `inconclusive`, since nothing was observed |

Where the hinge can't be read (a runner built with an Xcode that has no public hinge API, or an OS that doesn't
report it), a fold is confirmed by the cover panel, and an unfold only as **opened** (the inner
screen active): the DONE line says "opened (inner screen active); whether it is flat can't be read
on this OS" and the step is `inconclusive`, never passed. A reading that fails for a moment (a
tunnel blip) never confirms anything. A different change is never done: closing the phone when a turn
was asked for gets a clarifying `ASK|n|…` and the wait goes on.

## The banner and the screen

A banner covers the top of the phone's screen for a few seconds (about 350×80 pt at the top-left
of the unfolded Duo). It never takes the app out of the front, and it isn't part of the app's
accessibility tree, so snapshots don't change. But a tap near the top could land on it, and a
screenshot could catch it. So while a request is on the phone the runner waits (up to 8 s) for the
banner to leave before each action and each screenshot, clearing a request waits for it too, and
a devicectl screenshot of a phone asks the runner to do the same first.

## A worked example

From a session with an iPhone Duo, relay file as written, unchanged:

```
ASK|14|Please open the Duo fully flat, like a tablet, and leave it there
DONE|14|unfolded at 180°, seen after 24 s
ASK|15|Please keep the Duo open and flat, and turn it a quarter turn so the inner screen stands upright, with the fold running across
DONE|15|turned upright, seen after 156 s
ASK|16|Please keep the Duo open. Turn it a quarter turn back so the fold runs down the middle
DONE|16|turned back, seen after 9 s
RESULT|E5B|passed|unfolded (book): tap passed, snapshot/info/screenshot agree (landscape); unfolded, upright: tap passed, snapshot/info/screenshot agree (portrait); unfolded, back: tap passed, snapshot/info/screenshot agree (landscape)
ASK|17|Please fold the Duo fully closed
DONE|17|folded at 0°, seen after 13 s
```

(Today the DONE lines also carry the panel and orientation readings, for example
`DONE|16|turned back: unfolded, held landscape-right, panel rot90, seen after 9 s`. And since
2026-11-18 the turns are worded "Please keep the Duo fully open, flat like a tablet. Rotate the
whole phone a quarter turn, from wide to tall. Don't bend it": "stands upright" was once taken
as bending the open Duo like a laptop.)

Earlier in that session the person was asked to turn the phone back and folded it instead; the
check then looked at the orientation only and took it as done. That is why "turn back" now
requires the phone to stay open, and the wording says so.
