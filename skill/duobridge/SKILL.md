---
name: duobridge
description: Drive and test an iOS app on a simulator or a physical iPhone (the iPhone Duo included) with DuoBridge, the local CLI and MCP server. Use it to fold, unfold or turn a Duo, read the screen, tap and type, take screenshots, ask a person for physical steps on a real phone, and run a project's own XCUITest suite on a simulator or a phone with a report.
---

# DuoBridge

DuoBridge drives iOS apps on simulators and on physical iPhones from this Mac, and folds, unfolds
and turns the iPhone Duo. Use its MCP tools when they are connected (`devices`, `status`,
`posture`, `session`, `snapshot`, `act`, `wait`, `alert`, `screenshot`, `app`, `info`, `logs`,
`crashes`, `await_human`, `test_run`, `report`, `capabilities`); otherwise the CLI
(`node <duobridge>/dist/cli.js <command> … -d <device>`), whose commands have the same names.

Every answer has a `result`: **passed** (done and read back), **failed** (tried, and the reading
shows it didn't work), **blocked** (couldn't be tried: something is in the way, such as a locked
phone, a physical step nobody did, a missing device, a sheet or alert in front of the app, or
Notification Center or Control Center over it; the summary says what and how it clears),
**not-run**, or **inconclusive** (ran, but nothing confirms it). Never report anything as passed that the
result doesn't say passed.

## 1. Find the device and choose

- `devices` lists simulators and the phones the owner listed in DuoBridge's config
  (`~/Library/Application Support/duobridge/config.json`), by their label (`-d duo`); other paired
  phones are only counted. Never try to get around that, and never name a device by its own name.
- Always name the device (`-d <udid or identifier>`). Never rely on "the booted simulator":
  on a shared Mac it may be someone else's. Use only simulators you created, and shut yours down
  when you're done.
- Prefer a simulator for anything a simulator can show. Use the phone when the task is about
  real hardware, and say which one each result came from: "simulator, iOS 27.1" or "the
  physical Duo, iOS <version>". A simulator pass is never a hardware pass.

## 2. Posture (fold, unfold, half-open, turn)

`posture` with `fold`, `unfold`, `half-open`, `hinge` (an angle), `rotate` (an orientation),
`upright` (the inner display upright) or `turn-back`.

- On a simulator DuoBridge moves the device and returns only after reading the angle, the active
  panel and the orientation back.
- Where a phone's hinge can't be read, an unfold is only confirmed as opened: `inconclusive`, and
  say so ("opened; flatness not checked").
- On a phone it can't: the same call asks the person holding it and waits until the device shows
  it (the default wait is 180 s; a person who doesn't act in time makes it `blocked`).

## 3. Start a session, inspect, then act

1. `session start` (the device's lease is taken; one session per device). Only apps the
   owner's config allows can be automated. A session acts on the app it was started for: pass
   `--allow <bundle id>` to pick it (without it, DuoBridge's demo app comes first); `app activate
   <bundle id>` switches to another app the session allows.
   - Apple's own apps (Safari, say) work once the owner's config lists the exact bundle id
     (`"com.apple.mobilesafari"` in `allow`). Refused with "Not in the config's allow list…": ask
     the owner to add the line it names; never edit their config yourself. Settings, Passwords,
     Wallet and SpringBoard are never automated, whatever the config says.
   - `app open <bundle id> --url https://…` opens a link in that app (Safari, or your app's
     universal link) and reads it back in front.
2. `snapshot` before acting: one line per element, `@e5 [button] "Save" #saveButton (x,y w×h)`.
3. Act by **ref or identifier** (`@e5`, `#saveButton`), not coordinates; use coordinates only when
   nothing else names the element.
4. **Verify every action.** Pass `expect` (`#countLabel label~Count: 1`, `#doneLabel exists`) so
   the result is passed only when the reading confirms it; without it, passed means only "the
   screen changed". Read the diff that comes back.
   - **The system's share sheet:** tap an app in its apps row by its ref (after reading) or exact
     name, with `expect`. On a simulator, name an element only your share extension shows
     (`--expect "#yourShareView exists"`). On the phone the extension isn't in the host app's
     tree, so that reads `failed` on a right tap: pass `--expect "#ActivityListView gone"`, which
     shows only that the sheet gave way (a tap on a person does that too), then confirm on a
     `screenshot` that your extension is up (its own title and words), or on what your app shows
     after. Anything else: press Home and stop. Through the sheet's own process a tap without
     `expect` is `inconclusive`.
     On a phone whose app tree holds the sheet empty or only as empty wrappers, the snapshot's
     header says `share sheet's contents not readable here (…)`. DuoBridge can then read the sheet
     through its own process, `com.apple.SharingUIService`, but only when the owner's config has
     it in `readThrough`, and on a phone only one `readThroughPhones` names (the owner's Duo,
     never anyone else's phone). It is off by default. For one run that needs it: ask the owner
     to add `"readThrough": ["com.apple.SharingUIService"]` and, in `readThroughPhones`, the Duo by
     the label its `physicalDevices` entry already gives it, or its identifier (no relabel), then
     `session start`, do the run, `session stop`, and ask them to remove it again. Never edit
     their config yourself. If `session start`'s result has `readThroughNote`, it is off for that
     reason: tell the owner that, not "add it". With it on, the header says `share sheet read
     through com.apple.SharingUIService` and the tap's summary names that route.
   - The sheet suggests people. Their names may then show in snapshots and in your context:
     never copy them into a report, a brief, a fixture, a commit or a message, and never tap a
     person or a contact. Results name what was read through the process by ref and type only
     (the snapshot itself still shows it). `session stop`
     deletes the run's folder for such a session (its result says `runDeleted`). If the session
     ended another way, the next `session start` on that device deletes it; with no later
     session (a Mac restart), delete it yourself. A failed stop says so too. Take screenshots
     without `-o` in such a session: a file saved with `-o` isn't deleted at stop (its result
     warns); delete it yourself when done.
   - Refusals to take as they are: `ambiguous` (an app and a person may share a name, and an
     index is refused there: pick by ref after reading), `off-screen` (scroll the row first),
     `blocked` "inside the share sheet" (the target isn't in the sheet), `blocked` "its frames
     can't be trusted" (the header says what the process shows lies outside the sheet: nothing
     in it is touched). Never retry a refusal by coordinates.
   - **Read-only first, in each posture:** a `snapshot` and a `screenshot` with the sheet up, and
     your app's cell's frame compared with its icon in the picture (and the people cells above
     the apps row) before any tap; again after an iOS update. Folded, the sheet fills the screen,
     so DuoBridge's own placement checks can't catch a shift there: this comparison is the guard
     for the people row. Unfolded the screenshot is in the panel's portrait space: turn it first
     (devices.md, "The share sheet on a phone"). Crop to the apps row before viewing, delete the
     crop. If Close by ref is refused, don't tap by coordinates: ask the owner to close the sheet.
5. `press back` taps only a control identified as the navigation Back (`BackButton`), in the app
   or beside it; never Cancel or Close, never an edge swipe. If there is none the result says what
   was searched. `press home` does nothing on the Duo (it says so);
   use `app background` to send the app to the background.
6. `session stop` when done; it writes the run's report.

## 4. Recover

- **Lease held / blocked by another session:** someone else (or a test run) is using the device.
  Don't take it; use another simulator or wait.
- **The runner restarted:** a read is repeated automatically; an action that was interrupted
  comes back `inconclusive` ("may or may not have happened"). Take a snapshot and decide.
- **"Still queued behind another caller's …":** your command waited behind someone else's and may
  still run when that one ends (nothing cancels it). Wait, then take a snapshot before acting again.
- **"Couldn't tell whether something was over the app":** the system didn't answer DuoBridge's
  check in 15 s, so nothing was done or captured and the runner was restarted. `inconclusive`:
  try the step again; say so if it happens twice.
- **While a person is asked,** a restart doesn't cancel the request: keep waiting for its result.
  A request that ends `blocked` because the runner couldn't be restarted says so; tell the person
  in one line and stop asking until a session starts again.
- **Locked phone:** every step is `blocked` until it's unlocked. Ask the person (`await_human
  unlock`) and carry on.
- **A system alert, a sheet or an overlay over the app:** actions are `blocked`. Read it with
  `alert` (`system: true`) and tap a button only if the task calls for it. A sheet or alert in the
  app's own window (the system's "Save Password?" sheet, say) takes only its own buttons until it
  closes. On a real phone, dismiss a sheet that would change the person's passwords, account or
  money (Not Now, Cancel): never Save, Buy, Subscribe or Sign In. DuoBridge refuses those
  buttons where it recognises the sheet, and it only recognises English wording.

## 5. Ask a person for physical steps (real phones)

Passcodes, trust prompts, Developer settings, folding, turning and unlocking are the person's.

- Say how long their part will take before you start, and when they can stop.
- The person acts on DuoBridge's own channels (the banner on the phone, the Mac notification);
  your chat relay is commentary that can arrive late while you are busy. Before the first request
  tell them to follow the banner on the phone; never say "wait for my message". Keep your own
  replies short and few while requests are going.
- One physical action per request, in DuoBridge's words, which say what must stay true first. Say
  each request in the chat as it goes out: **"Request 3: Please keep the Duo fully open, flat like
  a tablet. Rotate the whole phone a quarter turn back, from tall to wide. Don't bend it."** Never
  reword a turn: "stands upright" was once taken as bending the open Duo like a laptop. If you can
  notify the person's phone, do it for requests only, never for results.
- A request is done only when the reading agrees with all of it; relay the reading: "Done: open
  flat at 180°, seen after 24 s". Something else is a mismatch, not done.
- Nobody acted in time: the step is `blocked`. Move on to what doesn't depend on it and ask once
  more at the end.
- Relay each result as it lands, in one line, failures and inconclusives as plainly as passes.
- Close with a table of where every check stands, and say **"The phone is free to use again."**
- A relay file (`--relay FILE`) gets one line per event: `ASK|n|…`, `DONE|n|…`, `BLOCKED|n|…`,
  `RESULT|name|status|…`, `INFO|…` (for the person, never a check), `FATAL|…`. A second `ASK|n|…`
  with the same number clarifies request n ("Turned, but the Duo is at 120°, not flat…"): relay it.
- Turns need Portrait Orientation Lock off: before the first turn request say "If Portrait
  Orientation Lock is on, turn it off in Control Center now. DuoBridge can't check it." (DuoBridge
  never reads or changes it.)
- Recommended for a session: a Focus that allows notifications only from DuoBridge's test apps. It
  keeps other apps' banners off the screen; DuoBridge's own check for them depends on system
  identifiers that can change.
- Any other Focus hides the requests on the phone. A test run on a phone says so before its first
  request (`INFO|If a Focus is on …`), and once more if a banner isn't seen on screen 15 s after it
  went up (`INFO|The request was posted on the phone but isn't showing …`): relay both. Before your
  own `await-human` or `posture` requests, say the first yourself.

## 6. Run a project's own UI tests

`test run` (MCP `test_run`) runs the project's XCUITest suite on one device and reads the
`.xcresult` into a report: each test passed, failed (with its failure text and attachments),
blocked (a skip whose message starts `blocked:`), not-run or inconclusive.

```
duobridge test run --project App.xcodeproj --scheme AppUITests -d <device> \
  [--only-testing AppUITests/SomeTests/testThing] [--without-building] [--person]
```

- It takes the device's lease, so stop any session on that device first.
- On a phone it runs only projects the owner listed in the config's `testProjects`, and only if
  every app the built tests would install is in the config's `allow` list. A project's own UI
  tests can drive anything XCUITest can reach once they run, so never ask to add a suite you
  don't trust.
- Each test has a time limit and the whole run a backstop; a test still running when the run is
  stopped is `inconclusive`, never passed.
- `--person` lets DuoBridge's XCTest helper (`xctest/DuoBridgeXCTest.swift`, added to the test
  target) ask a person to fold or turn a real Duo; its requests are relayed as they're printed,
  exactly as in section 5. Without it, those tests come back `blocked` on a phone.

## 7. Report

For each check: the result word, one line of evidence, and where it ran (simulator or hardware,
iOS version, Xcode version, how many consecutive runs). Point to the run's `report.md` for the
details. Don't paper over a `blocked` or an `inconclusive`.
