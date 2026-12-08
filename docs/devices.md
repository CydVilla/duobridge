# Sessions, phones and test runs

The commands below (and the MCP tools of the same names) drive an app on a **physical iPhone**,
the iPhone Duo included, or on a simulator, the same way. This page is the reference for agents
and developers; the README has the short version, [cli.md](cli.md) the command line as a whole.

## Pieces

| Piece | Where | What it does |
|---|---|---|
| Runner | `runner/Runner/` | An XCUITest bundle with one test that doesn't end on its own. It serves HTTP, runs commands one at a time on the main thread, and uses only public XCUITest API. |
| Runner host app | `runner/Host/` | The runner's target app. Shows nothing; `background` brings it forward. |
| Demo app | `runner/DemoApp/` | A counter, a text field, a secure field, an app alert, a location prompt (a system alert), a delayed label, a 60-row list, a pushed screen with look-alike Remove buttons, its window size, and the hinge as UIKit gives it. |
| The helper's UI tests | `runner/DemoUITests/` | The XCTest helper's suite, run against the demo app (scheme `DuoBridgeDemo`). |
| Host side | `src/device/` | devicectl and simctl, sessions and leases, posture, `await-human`, test runs, runs and reports. |

The runner project is hand-written (`DuoBridgeRunner.xcodeproj`, file-system-synchronized groups,
no packages) and builds with Xcode 27.1 and later.

## Where things live

| What | Where |
|---|---|
| Config (yours, never committed) | `~/Library/Application Support/duobridge/config.json` ([template](config.example.json)) |
| Sessions (token inside), builds, install records | `~/Library/Caches/duobridge/` (folders 0700, session files 0600) |
| Runs: steps, snapshots, screenshots, logs, reports | `~/Library/Caches/duobridge/runs/`, or the config's `runsDir` |
| Leases (one session or test run per device, machine-wide) | `~/Library/Caches/duobridge/leases/` |

Nothing goes into the folder DuoBridge was started from. `DUOBRIDGE_HOME=<dir>` (for tests) puts
the config, the cache and the runs under one folder instead; leases stay machine-wide.

## Setup

Simulators need nothing. For a phone:

1. On the phone: Developer Mode on (Settings › Privacy & Security), **Settings › Developer › Enable
   UI Automation** on, paired with this Mac in Xcode.
2. The config:
   - `physicalDevices`: the phones DuoBridge may use, each an identifier (Xcode › Devices and
     Simulators, or `xcrun devicectl list devices`) or `{"id": "…", "label": "duo"}`. Output names
     a configured phone only by its label (default `phone`), and `-d duo` addresses it. Any other
     phone is refused, and never named or identified anywhere: `devices` only counts them.
   - `defaultDevice`: used when a command has no `-d`. Nothing else is ever picked implicitly.
   - `developmentTeam`: signs the runner and the demo app (or `DEVELOPMENT_TEAM` in
     `runner/Config/Local.xcconfig`, from `Local.xcconfig.example`).
   - `bundlePrefix` (default `dev.duobridge`): change it if your team can't use those ids.
   - `allow`: the apps a session may automate, by exact bundle id (no wildcard). A session's
     allowlist can only be a subset of this plus the demo app. An Apple app counts once it is
     listed exactly: `"com.apple.mobilesafari"` for Safari. Settings, Passwords, Wallet and
     SpringBoard never count, even listed (`NEVER_AUTOMATED` in `src/device/config.ts`).
   - `readThrough` (off by default): other processes the runner may read, by exact bundle id. Only
     `"com.apple.SharingUIService"` counts: the share sheet's own process (below, "The share
     sheet on a phone"); any other id is ignored. Turn it on for a run that needs the share
     sheet, and off after. Simulators get it; a phone only when `readThroughPhones` names it.
   - `readThroughPhones`: the phones `readThrough` applies to, by identifier or by the label
     their `physicalDevices` entry gives them (never a positional `phone-2`, which moves with the
     list's order). Name the Duo by the label its entry already has (`["<its label>"]`) or by
     its identifier; no relabel is needed. Only the owner's Duo: a phone that isn't an iPhone
     Duo never gets it, nor another person's phone, whose share sheet would show their
     contacts. Ignored while
     `DUOBRIDGE_HOME` is set (a whole other config; tests use simulators).
   - `testProjects`: absolute paths of the projects whose UI tests `test run` may run on a phone
     (only suites you trust: once they run, they can drive anything XCUITest reaches).
   - `xcode`: which Xcode per iOS version, e.g. `{"27.2": "/Applications/Xcode-27.2.app"}`.
     Without it, the selected Xcode when its SDK covers the device, else the oldest that does.
   - `idleSeconds` (default 1800), `allowProvisioningUpdates` (default false: sign only with
     profiles already on the Mac), `notifyOnPhone` (default true), `phoneReminderSeconds`
     (default 30), `relayFile`, `runsDir`, `withholdTypedText` (default false), `requestWindow`
     (default true once built; false keeps the request window shut: [request-window.md](request-window.md)).

## A session

```console
$ node dist/cli.js session start -d <device>      # builds once, installs the demo, starts the runner
$ node dist/cli.js snapshot -d <device> --text
$ node dist/cli.js tap '#addButton' --expect '#countLabel label~Count: 1' -d <device>
$ node dist/cli.js session stop -d <device>        # clean shutdown, report written
```

`session start`:

1. Resolves the device (phones only from the config's list).
2. Narrows the allowlist (`--allow`) to the config's; anything else is refused (`blocked`). A
   running session is reused only with the same allowlist and the same `readThrough`; a
   different one needs `session stop`. `readThrough` comes only from the config: nothing a
   session or a request passes can widen it. When the config lists it but it doesn't apply here
   (the phone isn't named or isn't a Duo, `DUOBRIDGE_HOME` is set, an unknown id), the result
   says why, in its summary and as `readThroughNote`.
3. Takes the device's **lease** (machine-wide, so a session or test run from anywhere else is
   refused rather than fought). A lease whose process is gone is stale and taken over, atomically.
4. Refuses if another `xcodebuild test` is running against the device (Xcode, Appium, a test run).
5. Phone: reads details, lock state and Developer Mode; a locked phone is `blocked`.
6. Picks the Xcode, boots a simulator if needed, builds the runner (`build-for-testing`, once per
   Xcode, platform and source version), installs the demo app if it's allowed and missing.
7. Starts `xcodebuild test-without-building -only-testing:DuoBridgeRunner/RunnerTests/testServe`
   detached, with a fresh 256-bit token, a port, the address to bind, the allowlist and an idle
   limit. Its result bundle (which records that environment, token included) stays in the
   private cache and is deleted when the session ends.
8. Waits for the runner's `health`, failing fast with the phone's reason when the log names one
   (locked, UI Automation off, untrusted developer, …).
9. Unless `--no-activate`, brings the first allowed app to the front and returns its snapshot.

### When the runner stops answering

An XCUITest call can't be cancelled from inside, so a runner stuck in one is found, answered for
and replaced:

- **A SpringBoard query** (the checks for a system alert, an overlay or a notification banner,
  the search for the system's Back, reading or tapping a system alert) that hasn't returned after
  **15 s**: the runner answers the command itself with `runner-stuck` (what it was checking, and
  whether the command had begun to act), stops its main thread there and exits (code 71). The host
  restarts it at once. Then a read is asked once more on the new runner (stuck twice:
  `inconclusive`); an action stuck before it began is `inconclusive`, "couldn't tell whether
  something was over the app before the tap; nothing was sent to the app"; one stuck after it began
  is `inconclusive`, "it may or may not have happened"; a screenshot is never taken: `inconclusive`,
  "couldn't tell whether something was over the app; nothing was captured".
- **The notification service** (posting or clearing a request on the phone, reading the runner's
  permission) is called off the main thread and waited for at most 5 s (2 s at shutdown). One that
  doesn't answer makes that notice `inconclusive` (the permission or the post can't be told), and
  the runner keeps answering. Such a banner is never counted as shown: a person request records it
  as `unconfirmed` (human-steps.md) and still goes out on every other channel. On the iOS 27.1 Duo simulator both of the evening's hangs came just
  after the service stopped answering a permission read (research.md).
- **A call with no answer in its time** (120 s; 20 s while a person is asked; 300 s for `app` and
  `scroll`; a wait's own timeout plus 60 s) gets a health check at once (the runner answers it from
  its network queue even while a command runs). Each call carries an id and its own limit, and
  health names the command running with the id and limit it came with. Still running this call's
  own command, or another caller's past its own limit: stuck, restarted at once. Running another
  caller's command within its limit (an agent's `app launch` beside a person's wait): this call
  waits behind it; nothing is restarted or asked again, and the step is `inconclusive`, saying it
  is still queued and may run when that one ends (nothing cancels it: wait, then take a snapshot;
  still happen when that one ends). Not busy: the reply was lost; a read is asked again, an action
  is `inconclusive`. No answer to three health checks (5, 10, 15 s; one 2 s check when the
  connection is refused, since then nothing listens): restarted at once.
- **A restart** gets a new token and port (on a phone, the tunnel address re-read) and brings the
  allowed app back to the front. At most 3 in 10 minutes, failed ones included; one at a time per
  device within a process (a second caller gets the same new runner), and the session is read
  again first (one already restarted elsewhere is used, one stopped isn't restarted). The old
  xcodebuild is stopped first (SIGTERM, then SIGKILL, up to 20 s), and only one whose command line
  and start time are the session's. The new runner has a first start's limit (10 minutes on a
  simulator, 15 on a phone), and bringing the app back 120 s; while a person is asked, 120 s and
  30 s.

So a runner stuck in a SpringBoard query has answered within 16 s (15 s and the watch's 1 s tick),
and one that went silent is noticed at its call's limit; either is running again within about
20 s plus its start (6 to 40 s on the simulators so far). A restart that doesn't come up makes the
step `failed` with what the new runner said; past the limit of 3 it is `blocked`.
The runner also ends itself after 15 minutes on one command (code 70) and after 30 minutes without
a command (`--idle`). An MCP server stops the sessions it started (not ones it reused) when it
exits, also on SIGINT and SIGHUP, clearing any request it left on the phone.

**While a person is asked** (`await-human`, `posture` on a phone) the same holds, with 20 s per
call and 120 s per restart, and at most **one restart per request**. A restart doesn't cancel the
request: it stays asked, its notice goes up again on the new runner at once, the wait goes on to
the request's own timeout, and the result lists the restart and why. At the end the notice is
cleared (by the new runner after a restart: it is the same app, so it removes the old one's
notice). The request ends `blocked` at once, with the last reading, when the runner can't be
brought back (a restart that fails, or the limit of 3): "the runner stopped answering and
couldn't be restarted (…)"; or when it stops again after the request's one restart: "the runner
stopped answering again after it was restarted during this request (…)". Its notice can then stay
in Notification Center until the next runner starts (it removes it) or someone swipes it away.

The bounds, as the code holds them:
- **The request's end** (its `DONE` or `BLOCKED` line) comes by its own timeout (180 s by
  default): every read inside it (a runner call, a restart, a devicectl reading) is raced against
  that deadline, polled each second. A read the deadline overtakes ends the request then,
  `blocked`, saying what it ran out on ("the time ran out while posting the request on the phone
  and the runner was being restarted; last reading: …"), never silently.
- **A runner that stops answering** is found within 16 s (stuck in a SpringBoard query) or the
  call's 20 s plus at most 30 s of health checks (2 s when nothing listens).
- **Its one restart** takes at most 20 s to stop the old runner, 120 s for the new one and 30 s to
  bring the app back; a second stall ends the request within the same 16 s or 20 s to 50 s.
- **The command returns** after its line once a read the deadline overtook has finished (at most
  that one restart and the read repeated on the new runner, 20 s) and the notice is cleared (one
  call, 20 s, and up to 11 s for its banner to leave). So nothing is left half-started.

The hinge read before the request goes out isn't raced (nobody has been asked yet); a restart
there is the request's one restart.

## Security and privacy

- The runner binds only the address it's given: `127.0.0.1` on a simulator, the device's CoreDevice
  tunnel address on a phone; never all interfaces. Peers that aren't loopback or on the tunnel's
  /64 are dropped. Every request needs `Authorization: Bearer <token>`, compared in constant time;
  without a token the runner doesn't listen at all.
- **Scope:** the runner acts only on bundle ids in its allowlist, and never on Settings,
  Passwords, Wallet or SpringBoard, even if it was handed one. Requests can't widen it. An Apple
  app is in it only when the owner's config lists its exact id (2026-11-28). SpringBoard is read only to notice what is in front of an allowed app: system
  alerts (tapped only with `system: true`), the system's own Back control (`press back`), our own
  request banner, and the overlays below.
- **No edge gestures.** No swipe or scroll starts within **40 pt** of a screen edge, where the
  system's gestures begin (Notification Center, Control Center, the app switcher, the home
  indicator, Back); such a request is `failed` (`edge-gesture`). There is no generic edge-gesture
  command, and `press back` taps a Back control it found, never an edge swipe.
- **Overlays.** Before each action and screenshot, and after each action, the runner checks that
  an allowed app is in front and that Notification Center, Control Center, the app switcher or
  Spotlight isn't showing. If one is, nothing is done or captured, the step is `blocked` (it names
  the overlay and how it clears), and the runner brings the allowed app back to the front (which
  closed Notification Center and Control Center on the simulator). If SpringBoard doesn't answer
  one of these checks within 15 s, nothing is done or captured either (below, "When the runner
  stops answering"). How each is noticed: [undocumented-apis.md](undocumented-apis.md).
- **A sheet or alert in front of the app** (the app's own, or one the system puts in the app's
  window, such as the system's "Save Password?" after a screen with a filled password field is
  left): an action whose target isn't part of it is `blocked`, naming it and its buttons; it is
  read and tapped with `alert`. An action after which one came up says so first in its summary.
- **Passwords, accounts and money on a phone.** In a sheet or alert that would change the
  person's passwords, account or money, only its dismissing button (Not Now, Cancel, Close,
  Don't Allow, No Thanks, Later; not Never or Never for This Website, which on "Save Password?"
  add the site to the person's never-save list) may be tapped, by `alert tap` or by a tap on
  its own buttons; anything else is `blocked` and says why. What is recognised: English words in
  its title, texts or buttons: password, passkey, keychain (passwords); buy, purchase, subscribe,
  subscription, pay, Apple Pay, "Confirm with Side Button", "Double-Click to Pay" (money); Apple
  Account, Apple ID, iCloud, sign in (account). What isn't: the same sheets in another language,
  and any wording not listed. Nothing structural tells them apart: the "Save Password?" sheet as read
  on a simulator has no identifier on itself or its buttons, and its layout is an
  ordinary sheet's. An app's own sheet using these words is held to the same rule. On simulators
  the rule is off, except under the end-to-end check's test hooks. The demo's sign-in form that
  raises "Save Password?" exists in simulator builds only.
- **Screenshots** need an allowed app in front and nothing of the system over it, and no
  notification banner, ours or another app's: one on screen is waited out (up to 8 s), else the
  capture is refused (`blocked: a notification is on screen`). Ours is found by its text, another
  app's only by SpringBoard's banner identifiers (undocumented-apis.md): if a future iOS renames
  them, a banner is missed and a phone screenshot could include one, so F6 (a simulator) or S8 (the
  phone) runs on each new iOS before screenshots are trusted there. On a phone, the
  devicectl capture takes only the panel the app is on; the front app, the overlays and the panel
  are checked right before and right after, and a capture is deleted if anything changed. A
  runner capture that matches no screen (it could be the dark panel) is refused, not passed.
- **Launch environments** can't carry `DYLD_*`, `LD_*` or similar loader variables.
- **Output and run files.** Everything DuoBridge prints or returns (JSON, MCP results, errors,
  progress lines) passes one scrubber: no phone's name or identifier (any paired phone's), no
  tunnel address, no device names from xcodebuild's lists. Run files (steps, reports, logs kept in
  the run) also lose simulator names, every UUID and the home folder's path: they say "the phone"
  or "the simulator", the kind and the OS. Session files are named by the session, not the device. Text typed into a secure field is never kept (its length is); other typed text is
  kept unless `--withhold` (or `withholdTypedText`). The runner's own log stays in the private
  cache.
- DuoBridge never sets the hinge, the orientation or any setting on a phone; a person does those.
- **The share sheet's own process** (owner, 2026-11-28) is the one other process read, only with
  `readThrough` on (below). The people a share sheet suggests can then be in snapshots, in the
  agent's context and in the run's files, so:
  - Every step of a session that had `readThrough` on goes to that session's own run folder (made
    again if it is gone), whatever `DUOBRIDGE_RUN_DIR` says.
  - `session stop` deletes that folder, and only that one (a folder holding `run.json` directly
    in the runs folder, never a symlink), right after its report is written. The stop's result
    says `runDeleted` and carries the totals; every step's summary was already returned. A stop
    that fails says the folder may hold the sheet's people: delete it once the session has ended
    (`run` in the result names it).
  - A session that ended another way (the runner stopped itself after its idle time, say) loses
    its folder at the next `session start` on that device, which says so.
  - What can still be left: a session ended by a Mac restart, or any other way, with no later
    session on that device. Delete its folder yourself.
  - A `screenshot -o FILE` is saved outside the run folder and isn't deleted at stop. In such a
    session its result warns so (`warning` in its data); take screenshots without `-o`, or delete
    the file yourself when done.
  - The MCP server deletes the folder when it stops a session it started. There, sessions can
    share the server's one run, so the folder deleted can hold other devices' steps too.
  - Messages, summaries and notes name an element read through the process by its ref and type
    only (`@e15 [cell] (in the share sheet)`); a step's summary never carries the diff's lines.
    Only the snapshot and the diff themselves show what the sheet shows.
  - Nobody copies those names into a report, a brief, a fixture, a commit or a message.

## Snapshots

```
s4 dev.duobridge.demo · window 0,0 466×678 · size class compact/regular · 19 shown, 40 total · read 46 ms
@e8 [nav-bar] #DuoBridge Demo (0,24 466×58)
  @e9 [text] "DuoBridge Demo" (20,31 222×34)
@e14 [scroll-view] (0,0 466×678)
  @e20 [text] "Count: 2" #countLabel (16,132 65×20)
  @e21 [button] "Add one" #addButton (16,167 63×20)
  @e22 [text-field] #nameField ="Ana" (16,201 350×34)
[off-screen] 48: "Row 13", "Row 14", …
[covered by keyboard] 4: "Show in 2 s", "Open list", …
```

- One `snapshot()` per read, walked in memory. Default: interactive and text-bearing elements;
  `--full` shows every element, indented by depth.
- A ref names one element. An element's identity is its type plus identifier, else label; look-alikes
  (two "Delete" buttons) are told apart by the nearest ancestor with a label of its own (their row).
  A unique element keeps its ref wherever it moves. Look-alikes that still can't be told apart keep
  their refs only while none of them moves, appears or goes; otherwise they all get new ones. So
  a ref number is never given to another element: it still means what it meant, or it is refused
  (`stale-ref`, with the current snapshot). `wait … gone` on a ref the latest read no longer has
  (or one read while another app was in front) reads the app again and decides by the element's
  identity, never its place: if it was unique when its ref was read, or is unique in the fresh
  read, gone means nothing with that identity on screen, wherever it is; for look-alikes (several
  then and now), gone means fewer of them than in the read that gave the ref. The summary says
  which rule decided and the counts ("2 like it, was 3"). So after removing the middle one of
  three look-alike rows the wait comes true; if only one look-alike is left, it counts as the one
  waited for, and the wait times out.
- `@e5~s3` also refuses if the element moved since generation s3; the generation goes up whenever
  the screen changes.

## Actions and evidence

Every action: check the app is in front with nothing over it → read → act → check again → read
until two reads agree (up to 2 s) → return the **diff** (or the whole snapshot when most of the
screen changed). With `--expect "TARGET STATE[~PATTERN]"` it then waits (3 s) for that condition,
and the step passes only if it holds; without it, passed means the screen changed. An action
after which the app is no longer in front is `failed` ("is no longer running", with `crashes` to
look for the report, or "left the foreground"). `crashes` keeps only reports whose bundle id is
the app's: on a simulator, found by the executable name from the installed app's Info.plist; on a
phone, by looking at every report since the session started (staged in the private cache, others
discarded). If that can't be settled (no executable name, undated reports), it is `inconclusive`,
never "no crash reports".

- Targets: `@e5`, `#identifier`, an exact label, `x,y`; with `--type`, `--index`, `--label-matches`.
  Prefer refs and identifiers; coordinates are for what nothing names. `--index N` means the Nth
  match as the snapshot lists it (outermost matches only), for a tap and a wait alike, and a wait
  re-reads the screen rather than asking XCUITest, so it can't land on a look-alike.
- Visible targets are tapped at the middle of their visible part, as an offset from the app's
  window (on the unfolded Duo the application element's frame is in the panel's portrait space,
  and touches built from it miss). An off-screen target is found by XCUITest only when its
  identifier or label is unique among its type; one with look-alikes is refused (scroll first).
- Views another process draws inside the app (the system's share sheet,
  `ShareSheet.RemoteContainerView`) give their elements' frames in the view's own coordinates;
  snapshots move them to screen coordinates (a child at (0,0) with its parent's size while the
  parent isn't at (0,0) starts a new coordinate space). Before that fix a tap by ref on the
  share sheet's app row landed above it.
- **Before any touch by ref or label** (tap, double-tap, long-press, and `type --into`), the
  runner reads again until the element holds still (its frame the same in two reads in a row; a
  target still moving after 2 s is `blocked`, `moving`), then checks the point reaches it: inside
  every window, popover, sheet, alert or other process's view that holds it, and the topmost
  control there is it, a part of it, or what holds it. Otherwise nothing is touched and the step
  is `blocked`, saying what is there instead: `Not touched: (59,166), the middle of @e137 [cell]
  "Reminders" …, is outside @e75 [other] #ShareSheet.RemoteContainerView (9,498 384×367), which
  holds it, …; what is there is @e59 [other] "dismiss popup" #PopoverDismissRegion`. A tap at
  `x,y` is sent as given.
- **The share sheet on a phone.** On a physical Duo the app's tree can hold
  `ShareSheet.RemoteContainerView` with nothing in it, or only a chain of unlabelled wrappers,
  while the sheet shows fully, so nothing in the sheet can be tapped by ref or label. **The rule:** the app's tree
  holds the sheet only when something under the container carries a label, identifier, value
  or placeholder, or is of a type that takes a touch (button, cell, link, field, switch, …),
  with a frame of at least 1×1 on screen; otherwise the container counts as empty, and its
  wrappers are dropped from the read. When a read finds it empty and the session's `readThrough` lists
  `com.apple.SharingUIService`, the runner reads that process (public XCUITest: an
  `XCUIApplication` for that bundle id) and puts its windows under the container. On the
  simulators snapshots, refs, taps by label and the check above then work as with the app's own
  tree. The snapshot's header says
  `share sheet read through com.apple.SharingUIService`; a tap's `action.route` is
  `share-sheet-process` (else `elements`), and its summary says so. Nothing of the process is
  read unless an allowed app in front shows a share sheet whose contents its own tree doesn't
  hold, and only while the sheet's container is on screen. Its rules:
  - Only a window whose frame is the container's, or at (0,0) with the container's size (then
    moved by the container's origin), is used, and only when exactly one such window holds
    anything. Any other (full-screen, offset, another size) can't be placed on the screen: on the
    unfolded Duo, where the sheet is a popover near the top, a full-screen window would put every
    point a row off and still inside the sheet. Two such windows: which is in front isn't known.
  - **Where these checks can't help: the folded Duo.** Folded, the sheet's container is the
    whole screen, (0,0 466×678), and so is the process's one window: it is placed whatever space
    its contents came in, and no middle can lie outside a sheet that is the screen. A process
    whose contents came one row up would pass both checks, and so would the check before the
    touch. There the guard for the people row is the read-only comparison below. Unfolded the
    sheet is a popover, and these checks do real work.
  - A window is placed by its frame only, so its contents are checked too: if the visible middle
    of any labelled element read through the process lies outside the sheet's frame, the sheet is
    misplaced (its contents came in another space). The header then says `share sheet read
    through com.apple.SharingUIService, but what it shows lies outside the sheet's frame …`, and
    every touch on an element read through it is `blocked` (`wrong-element`, "its frames can't be
    trusted").
  - Unread (`readThrough` off, the process not running, or no window on the sheet): the header
    says `share sheet's contents not readable here (<why>)`, for example `(reading
    com.apple.SharingUIService isn't allowed (add it to readThrough in config.json; on a phone, also name the phone in readThroughPhones))` or the
    windows' frames against the sheet's. A tap by label is then `failed`, `not-found`, saying the
    sheet wasn't read; nothing is touched.
  - Across the two processes nothing is picked for the caller: several matches with one read
    through the process are `ambiguous` (an app scrolled out of the apps row and a person of the
    same name in view), and an `index` is refused there too. Pass a ref after reading. An element
    read through the process that is off screen, or asked `via element`, is refused
    (`off-screen`): XCUITest would look for it in the app, not the sheet.
  - A touch by ref or label whose point is inside the sheet must be aimed at something in it:
    under the container, or the sheet's own chrome (its Close button): under the popover or sheet
    that holds the container, when that one's frame is the container's and the target lies inside
    it. An element of the app behind the sheet, an app's own popover around it, a full-screen
    dismiss region, the container itself or what holds it is `blocked` (`wrong-element`), saying
    the sheet's contents weren't read when they weren't. A bare `x,y` and a `via element` tap
    aren't checked this way.
  - A tap through the process passes only with `expect`: a tap on a person's cell changes the
    sheet too. Without it the step is `inconclusive`, asking for `expect`.
  - **The read-only comparison**, before any tap: a `snapshot` and a `screenshot` (without
    `-o`) with the sheet up, in whatever mode the phone is in; your app's cell's frame against its
    icon in the picture, the apps row's separators against the snapshot's footer views, and the
    people cells above the apps row. Do it
    again after an iOS update and once in each posture before relying on taps there. Look only
    at the apps row: crop the picture below the people row before viewing it, and delete the
    crop.
  - **The screenshot's space.** Folded it is the UI's (466×678 points at ×3). Unfolded it comes
    in the panel's portrait space, 2006×2852 pixels for a 951×669 UI: turn it a quarter turn
    first, `sips -r 90 shot.png --out turned.png`, then point (x, y) is pixel (3x, 3y) and
    `sips -c <3h> <3w> --cropOffset <3y> <3x> turned.png --out crop.png` crops a rect (height and
    y first; a viewer may still show the crop sideways, but its region is right). Crop a band you
    know holds no people (the sheet's header) first, to check the turn.
  - **Confirming the tap.** On the phone a share extension's view isn't in the host app's tree:
    after the tap Safari's tree holds only empty wrappers, so `expect` can't name an element of
    the extension (a right tap with `--expect "#yourShareView exists"` reads `failed`). And
    `--expect "#ActivityListView gone"` shows only that the sheet gave way, which a tap on a
    person (a compose view) does too. So pass that `expect` to get `passed`, then confirm on a
    `screenshot` that it is your extension (its own title and words), or on what your app shows
    afterwards. A screenshot showing anything
    else: press Home, stop.
  - If Close by ref is refused on the phone (the popover's frame may not be the container's),
    don't tap by coordinates: ask the person holding the phone to close the sheet by hand.
- `press back`: only a control that is positively the navigation Back, identified `BackButton`:
  in the app's navigation bar, then anywhere in the app (on the folded Duo the system draws Back
  beside the app), then in SpringBoard's tree outside the status bar (whose return-to-app control
  would switch apps). Found as an element and tapped; never a Cancel or Close, a blind tap or an
  edge swipe. None found: `failed: no back control found (searched …)`.
- `press home`: checked by reading that the app left the front. It has no effect on the Duo
  (simulator and phone): `failed: home had no effect on this device`.
- `press return` (or `enter`) and `type --submit`: Return goes to the element that has the
  keyboard's focus, and to the app only when none has (`press`'s `into` and `type`'s
  `returnInto` say which). On the iOS 27.1
  Duo simulator a Return typed into the app took the field's focus away and left the keyboard
  drawn with no field, its keys doing nothing (2026-11-29).
- After every action, a keyboard left on screen that no element has the focus of (XCUITest's
  keyboard focus, asked twice half a second apart) is said first in the summary, and without an
  `expect` such a step is `inconclusive`, not `passed`. Tap a field to give it the keyboard again.
  The second look also needs the keyboard on screen, not only in the tree. Focus inside another
  process's view (a share extension, a compose view, a picker's search) isn't in the app's tree,
  so it reads as no field: give steps there an `expect`.
- `background` (or `app background`): brings DuoBridge's own host app forward and passes when
  the app reads back as in the background. `app activate` brings it back.
- `app open BUNDLE --url URL`: opens an http or https link in that allowlisted app itself
  (`XCUIApplication.open`, public), never in whatever app claims the link, and passes when the app
  reads back in front, with a snapshot. For Safari: `"com.apple.mobilesafari"` in the config's
  `allow`, then `session start --allow com.apple.mobilesafari,…` and `app open
  com.apple.mobilesafari --url https://…`. Other schemes are refused (they can call, message or pay).
- `type` reads the field back (up to 5 s). With an `expect`, the expect decides. Without one:
  `passed` only when the field reads exactly what it should (the text after a replace, else what
  it held plus the text; a placeholder counts as empty); `failed` when it holds fewer characters
  (keys were lost) or old text is left after a replace; `inconclusive` when it reads the same
  length or longer but differently (smart punctuation, autocorrect, a formatter), when it can't be
  read (a sheet came up over it), or when no field could be identified. A secure field shows a
  dot per character, so only lengths are compared ("secure field: length only"). The read-back
  says lengths only, never the text. The run keeps only the length of what was typed into a
  secure field; `--withhold` keeps only the length for any field, and masks this step's text in
  its diff, snapshot and any error's words too. It doesn't mask that text in later steps'
  snapshots, which show the field as it is.

## Posture and people

`posture fold|unfold|half-open|hinge ANGLE|rotate ORIENTATION|upright|turn-back -d DEVICE`: on a
simulator, DuoBridge moves it and reads it back (as `fold`, `hinge` and `rotate` do); on a phone it
becomes a request to the person (`await-human` underneath): within 10° of closed or flat is a fold
or an unfold, other angles are half-open ("aim for about N°"), landscape is upright, portrait is
turned back. Passed once the device shows it; `blocked` when nobody does it in time.

`status` reads devicectl's displays: on the Duo, `LCD` is the cover (primary) panel and `LCD-1` the
inner one; folded = cover active, unfolded = inner active. "Held" is the physical orientation,
relative to the active panel (unfolded in the usual book position reads landscape, upright reads
portrait). On a booted Duo simulator `status` adds the hinge angle and orientation read in the
guest.

`await-human ACTION` asks for any physical step (fold, unfold, half-open, turn, lock, unlock, allow
notifications, plug in, unplug, free text) and confirms it by reading the device. Whether the hinge
can be read is settled before asking; after that, a reading that fails (a tunnel blip) never
confirms a request, it only means "not yet". The channels, the relay format and what counts as
done: [human-steps.md](human-steps.md).

## Test runs

```console
$ node dist/cli.js test run --project App.xcodeproj --scheme AppUITests -d <device> \
    [--only-testing T/C/test]… [--skip-testing …] [--without-building] [--person] \
    [--test-timeout S] [--backstop S] [--person-timeout S] [--configuration C] [--test-plan P]
```

- Takes the device's lease, so it refuses while a runner session (or another test run) has it.
- **On a phone**, only a project listed (by absolute path) in the config's `testProjects` runs:
  once a suite runs, its UI tests can drive anything XCUITest can reach, so list only suites you
  trust. It is built with `build-for-testing` first, nothing installed; every app the built
  `.xctestrun` would install is then read from the products themselves (not from the command
  line) and must be in the config's `allow` list (a UI-test runner app is allowed with the app it
  tests); only then does `test-without-building -xctestrun` install and run it. Simulators run any
  project.
- `-parallel-testing-enabled NO -test-timeouts-enabled YES`, a per-test allowance (default 300 s,
  1800 s with `--person`) and a whole-run backstop (default 3600 s, 7200 s with `--person`), past
  which xcodebuild's process group is stopped. Derived data goes to the cache, per project, scheme,
  Xcode and platform.
- If the CLI or the MCP server that started it ends (SIGINT, SIGHUP, SIGTERM, exit), the run ends
  too: xcodebuild's group is stopped, open requests are closed as `BLOCKED`, the lease freed.
- `--person` sets `TEST_RUNNER_DUOBRIDGE_HUMAN=1` (and `…_TIMEOUT`, default 180 s); only then are
  the helper's requests passed on to a person. Each `DUOBRIDGE-HUMAN-REQUEST` line the helper
  prints is passed on as it is printed, through the same channels and in the same words as
  `await-human` (printed line, relay `ASK|n|…`, Mac notification); its `DONE` becomes
  `DONE|n|<reading>, seen after N s` (an unfold the phone can't confirm as flat says "opened" and
  that request is `inconclusive`), its `TIMEOUT` (or the run ending first) `BLOCKED|n|…`. On a
  phone the helper also shows the request on the phone itself. Each test's result goes to the
  relay as it ends (`RESULT|Class/test|status|…`).
- **A Focus hides the banners.** On a phone, before the first
  request, the run says as an `INFO` line, printed and on the Mac: "If a Focus is on (Sleep, Work
  or another), allow DuoBridge's test apps in it or turn it off now. It hides these requests on the
  phone". A caller that has said it already sets `DUOBRIDGE_FOCUS_NOTE_SAID=1` (the phone session
  script does). The helper prints `DUOBRIDGE-HUMAN-INFO {"words": …}` once per run when a request's
  banner, posted with the permission granted, hasn't been seen on screen 15 s after its first post
  while the request waits; it is relayed the same way ("The request was posted on the phone but
  isn't showing on its screen. A Focus may be hiding it: …"). Not seen isn't proof of a Focus (a
  banner can miss its 4 s look), so it is only ever words, never a check. The run's `infos` lists
  what was said. `await-human` doesn't check that its banner is seen, so it says neither.
- **A turn a person makes** (the helper's `rotate` on a phone, or under the phone's logic) is done
  only while the posture it started from holds (closed, or open at 150° or more, the same as
  `await-human`'s) and the app turned: its window on that panel and, with `Duo.appSize` (the demo:
  its size label), its own size too. Its `DONE` says the angle ("turned upright, hinge 162°"). A
  turn that reads right in a posture that doesn't is said to the person, on the Mac and on the
  phone (`ASK|n|Turned, but the Duo is at 120°, not flat. Please open it fully again, flat like a
  tablet, and don't bend it`), and isn't done. A sign that the Duo turned (the device's own orientation,
  `XCUIDevice.orientation`, now a different one of its four upright values than at the start,
  held 3 s; or the window reading turned) that the app's own evidence doesn't follow within 10 s
  ends the request `blocked`, with every reading: "The Duo was turned but the app didn't turn.
  Portrait Orientation Lock may be on, or the app doesn't support this orientation. Readings: …".
  Only a change in the device's own orientation is used, never which way it says the phone faces
  (its frame for the open Duo differs from devicectl's; research.md). It reads "unknown" while the
  open Duo is held flat, in the hands as on a desk (often at the start of a turn
  request), so there is then no such sign and only the window can end the wait early.
- Each request keeps every reading while it waited, side by side (`readings`): the helper's each
  time one changes (the device orientation, the window XCTest reports and its panel, the hinge,
  the app's own size) and, on a phone, devicectl's every 3 s (the active panel, how it is held,
  the inner panel's rotation); and what the person was told when part of it was contradicted
  (`mismatches`).
- **A test that stops answering while a person is asked** never leaves them waiting. The helper's
  own watchdog ends a request whose wait hasn't come round for 20 s (its test stuck in a call):
  `TIMEOUT` with the reason, relayed as `BLOCKED|n|the test stopped answering while …`, its notice
  removed on a phone, and the call skips as blocked if the test comes back. The host also closes,
  `BLOCKED`, a request whose test ended, and one still open 30 s past its own wait with nothing
  from the test. DuoBridge's runner isn't running during a test run, so nothing is restarted: the
  test goes on, or ends at its allowance.
- Each request in the run's answer has `askedAt` (when the `ASK` line was written), `printedAt`
  (when the helper printed it, by the device's clock) and `relayLagMs` between them, and
  `phoneBanner`: `seen` once the helper saw its banner on screen, `unconfirmed` when it was posted
  but never seen (a post gets no answer, so only a sighting confirms it), `off` when none was
  posted.
- Afterwards the `.xcresult` (kept in `~/Library/Caches/duobridge/test-results/`, since it names
  the device) is read with `xcresulttool`: each test is `passed`, `failed` (failure text;
  attachments exported into the run), `blocked` (a skip whose message starts `blocked:`),
  `not-run` (a skip by the test's own choice) or `inconclusive` (started and never finished, or a
  named test with no result).
- **Attachments** are saved in the run's `attachments/` as `<Class>-<test>-<k>-<name>.<ext>`, not
  under xcresulttool's UUID names: run files' redaction rewrites a UUID to "a device", which left
  the report's links pointing at files that didn't exist (fixed 2026-11-18). `<name>` is the
  attachment's own name (`XCTAttachment.name`, without the `_<n>_<UUID>` xcresulttool adds, and
  without the extension only when it is the file's), left out when it has none. Both the test
  name and the attachment's name are redacted first (a phone's name becomes "the phone", a home
  path "~", a UUID "a device"), then cleaned to letters and digits of any script and `_.-`, so
  nothing redaction hides reaches a file name; the test part is capped at 100 bytes and the name
  at 60. The whole name is checked against redaction once more, and one it would still change
  becomes `attachment-<k>.<ext>`. `k` counts per test name, ignoring case as the disk does, so a
  test listed twice or the same test in two bundles get different numbers, and no two files in a
  run differ only by case. Each test gets only the files listed under its own URL (which names
  its bundle). A file that can't be saved is left out alone; the rest are kept.
- Attachments are saved like every run file, 0600. Text is redacted with the same rules and
  written back in its own encoding: UTF-8 (valid, no NUL byte, whatever the extension; a BOM
  kept) or UTF-16 with a BOM (as `.strings` files often are). Everything else is copied as it is,
  without redaction: images, video, binary plists such as XCUITest's own snapshots, PDFs (a
  rewrite would break their offsets, so a home path or name inside a PDF stays), and UTF-16 text
  without a BOM, which can't be told from binary data.
- The run's result: `failed` if any test failed; else `blocked` if any is blocked; else
  `inconclusive` if xcodebuild exited non-zero, the run was cut short, or a test has no result;
  else `passed` when every test that ran passed. Skips by choice don't change it, and the summary
  always gives the counts ("9 passed, 2 not-run"). A build or launch that fails before any test
  runs is `failed`.

## Results

| Result | Meaning |
|---|---|
| `passed` | Done and read back: the expected condition held, or (without `expect`) the screen changed. |
| `failed` | Done or attempted, and the read-back shows it didn't work (evidence attached). |
| `blocked` | Couldn't be tried: something is in the way, whatever clears it: a locked phone, a physical step nobody did, a device that isn't there, an app not in front, a system alert, a sheet or alert in front of the app, Notification Center or Control Center over it, another session, not allowed. The summary names it and how it clears. |
| `inconclusive` | Ran, but nothing confirms the outcome (nothing changed; runner restarted mid-action; the system didn't answer whether something was over the app, so nothing was done or captured). |
| `not-run` | Nothing to do (no session, no log, a test that was skipped or never ran). |

`session stop` (and `report`) writes `report.md` and `report.json` in the run folder, next to
`snapshots/`, `screenshots/`, `logs/`, `crashes/`, a redacted copy of the runner's log and, for
test runs, a redacted `xcodebuild.log` and `attachments/` (named `<Class>-<test>-<k>-<name>.<ext>`;
see "Test runs"). The report's evidence links are relative to the run folder, with spaces, `|`,
parentheses, `#` and `?` encoded, so each one opens its file.

An action refused because the session's app isn't in front is `blocked` and says which app the
session acts on (the first of its `--allow` list, or the last one `app activate` brought forward;
without `--allow`, DuoBridge's demo app) and how it clears: `app activate <bundle id>` for an app
the session allows, or `session stop`, then `session start --allow <bundle id>`; a system screen
in front (a call, Siri, the App Switcher) is the person's to close. On a locked phone the step
reads as locked instead, with nothing else advised.

## Checking it

- `npm test`: parsing and rules without a device (the allowlist, `readThrough` per device, run-file
  scrubbing, the lease, the hinge rule, crash matching, request wording, test results, the share
  sheet's rules compiled for the Mac: `npm run test:sheet`), and the CLI compatibility test.
- `DUOBRIDGE_HOME=<dir> npm run e2e:share -- <simulator-udid>`: the share sheet through its own
  process on a simulator of yours (any other id is refused): with `readThrough` on, by its
  elements and through the process (its windows listed by frame), the container and an app
  element behind it refused, a session not reused once the config changed, the run folder
  deleted at stop; with it off, unread with the note and nothing touched. It sets `readThrough`
  in that folder's config and puts it back.
- `npm run e2e:device -- <simulator-udid> [--runs N]`: a whole session on a simulator of yours,
  about 90 checks: taps, typing (a secure field's text never kept, `--withhold`), alerts, system
  alerts, navigation, scrolling, a removed look-alike's ref refused rather than moved,
  screenshots, refusals (token, allowlist, a widened session, a loader variable, stale ref, a
  second session), killing the runner and recovering, back with nothing to go back to, home,
  background, an edge swipe refused, Notification Center and Control Center noticed (opened by a
  test-only, simulator-only runner command), an app that crashes and its crash report, nothing
  of the token or the runner's bundles left after stop, and on a Duo the postures with
  `await-human` watching.
- `npm run e2e:faults -- <simulator-udid>`: fault injection, each ending passed or failed: a
  command holding the runner's main thread past a shortened deadline (a Debug-only, test-only
  command), a call whose time runs out on a busy runner (restarted at once), a runner that can't
  restart (three failures counted, the fourth refused as blocked), an MCP server ended by SIGINT
  (its session stopped, the request cleared) and by SIGHUP (a session it only reused left running),
  the app switcher and Spotlight's search over the app, banners before a screenshot, a test run
  stopped with its caller, and (F8) a runner stuck inside a SpringBoard query before a screenshot,
  and, while a person is asked, stuck in a stand-in for one, hung outside any, unable to restart,
  and with the notification service stalled. The hooks need `DUOBRIDGE_E2E=1` and a
  simulator; they are compiled into Debug simulator builds only, never a device build.
- **The simulators' notification service.** On the iOS 27.1 simulator SpringBoard's notification
  server answers nothing until a few minutes after boot (151 s in the probe; research.md), so the
  banner checks (F6, F8b, `e2e:device`) wait for the runner's permission read to answer, up to 6
  minutes after the boot, and say how long; no answer by then is `inconclusive`, "the simulator's
  notification service didn't answer in N s". On runtimes where it doesn't answer at all, the
  banner checks are skipped; banners are checked on 27.1 and on the phone. On 27.1 a banner reaches SpringBoard's
  tree about 10 s after it is posted, under load, so F6 looks for it for up to 20 s; it carries
  the container identifiers DuoBridge searches for (research.md).
- `npm run check:hardware -- [-d DEVICE]`: the phone experiments, ordered to keep a person's
  hands-on time short (about 25–35 minutes, then an hour hands-free).

What the simulators and the physical Duo showed: [research.md](research.md).
