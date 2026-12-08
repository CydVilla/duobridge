#!/usr/bin/env node
// The XCTest helper's decisions, replayed with readings measured on the real iPhone Duo
// (docs/research.md, 2026-11-17), on the Mac: the region between BEGIN and END DUO DECISIONS in
// xctest/DuoBridgeXCTest.swift is compiled for macOS with the cases below and run. It covers
// what a simulator can't show (the app staying on the cover at 83° while the phone reads
// landscape-right; XCUIDevice.orientation reading back what was set while the app didn't turn),
// and pins tonight's two faults: each "old" case is what the helper used to decide.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "xctest", "DuoBridgeXCTest.swift"), "utf8");
const region = source.match(/\/\/ BEGIN DUO DECISIONS\n([\s\S]*?)\/\/ END DUO DECISIONS/)?.[1];
if (!region) {
  console.error("not found: the DUO DECISIONS region in xctest/DuoBridgeXCTest.swift");
  process.exit(1);
}

// Readings, as measured: window sizes in points, orientations as the helper reads them.
const cases = String.raw`
var failed = 0
var count = 0
@MainActor func check(_ name: String, _ ok: Bool) {
    count += 1
    if ok { print("ok \(count) \(name)") } else { failed += 1; print("not ok \(count) \(name)") }
}
let cover = CGRect(x: 0, y: 0, width: 466, height: 678)      // folded, held portrait (snapshots, the app's label)
let innerBook = CGRect(x: 0, y: 0, width: 951, height: 669)  // open flat, the usual hold (snapshots, label, recordings)
let innerUpright = CGRect(x: 0, y: 0, width: 669, height: 951) // the inner display upright (simulators; not yet seen on the phone)

check("folded: the cover's window is on the outer panel", DuoDecisions.Panel(window: cover) == .outer)
check("open flat: the window is on the inner panel", DuoDecisions.Panel(window: innerBook) == .inner)
check("a fold, under the phone's logic: a steady window on the cover is enough",
      DuoDecisions.windowAccepted(cover, panel: .outer, turnedFor: nil))

// Try 4: part open at 82.9°, read landscape-right; the app stayed on the cover in portrait.
check("82.9°, phone: the cover's portrait window is accepted (any panel, no turn required)",
      DuoDecisions.windowAccepted(cover, panel: nil, turnedFor: nil))
check("82.9°, old: requiring the window to turn for landscape-right rejected it (tonight's fault)",
      !DuoDecisions.windowAccepted(cover, panel: nil, turnedFor: "landscape-right"))

// Try 3: the turn upright (landscape-left) from the usual open hold.
check("turn upright: not done while the window is the open book's, so a person is asked",
      !DuoDecisions.turned(to: "landscape-left", window: innerBook, appPassed: true, deviceOrientation: "landscape-left", phoneLogic: true))
check("turn upright, phone: no window read (a panel swap) and the device reading landscape-left is not done",
      !DuoDecisions.turned(to: "landscape-left", window: nil, appPassed: true, deviceOrientation: "landscape-left", phoneLogic: true))
check("turn upright, old: that same reading counted as done (tonight's fault: done in 1.4 s, nobody asked)",
      DuoDecisions.turned(to: "landscape-left", window: nil, appPassed: true, deviceOrientation: "landscape-left", phoneLogic: false))
check("turn upright: done once the window is upright on the inner panel",
      DuoDecisions.turned(to: "landscape-left", window: innerUpright, appPassed: true, deviceOrientation: "landscape-right", phoneLogic: true))
check("turn back: done when the window is the open book's again",
      DuoDecisions.turned(to: "portrait", window: innerBook, appPassed: true, deviceOrientation: nil, phoneLogic: true))
check("turn back: not done while the window is still upright",
      !DuoDecisions.turned(to: "portrait", window: innerUpright, appPassed: true, deviceOrientation: "portrait", phoneLogic: true))

// S7: every test began with "turn to portrait" while the phone, folded, already was.
check("folded in portrait: a turn to portrait is already done, nobody is asked",
      DuoDecisions.turned(to: "portrait", window: cover, appPassed: true, deviceOrientation: nil, phoneLogic: true))
check("a window still animating (shorter side under 400 pt) is on no panel", DuoDecisions.Panel(window: CGRect(x: 0, y: 0, width: 300, height: 500)) == nil)

// A turn's words as shipped, the same literals device-selftest.mjs pins on the host's side: what
// stays true first, "rotate the whole phone", and "don't bend it" where the Duo is open.
check("the open Duo turned upright, in words",
      DuoDecisions.turnWords(to: "landscape-left", folded: false) == "Please keep the Duo fully open, flat like a tablet. Rotate the whole phone a quarter turn, from wide to tall. Don't bend it"
      && DuoDecisions.turnWords(to: "landscape-right", folded: false) == DuoDecisions.turnWords(to: "landscape-left", folded: false))
check("the open Duo turned back, in words",
      DuoDecisions.turnWords(to: "portrait", folded: false) == "Please keep the Duo fully open, flat like a tablet. Rotate the whole phone a quarter turn back, from tall to wide. Don't bend it")
check("the closed Duo turned sideways, in words",
      DuoDecisions.turnWords(to: "landscape-left", folded: true) == "Please keep the Duo closed. Rotate the whole phone a quarter turn, from tall to wide")
check("the closed Duo turned back, in words",
      DuoDecisions.turnWords(to: "portrait", folded: true) == "Please keep the Duo closed. Rotate the whole phone a quarter turn back, from wide to tall")

// A turn keeps the posture it started from: open at 150° or more, the host's tolerance too (the
// review's case: turned upright while it sagged to 120°).
check("turned upright while the hinge sagged to 120°: a mismatch said in words, never done",
      DuoDecisions.turnPostureLost(keep: "flat", angle: 120, posture: "half-open")?.words == "Turned, but the Duo is at 120°, not flat. Please open it fully again, flat like a tablet, and don't bend it")
// The phone, 2026-11-18: turned and bent to 84° like a small laptop, the app on the cover.
check("the phone's try: turned and bent to 84°: told in the request's own words (flat like a tablet, don't bend it)",
      DuoDecisions.turnPostureLost(keep: "flat", angle: 84.1, posture: "half-open")?.words == "Turned, but the Duo is at 84°, not flat. Please open it fully again, flat like a tablet, and don't bend it")
check("162° while turning is kept open (150° or more), though not flat by a fold's 10°",
      DuoDecisions.turnPostureLost(keep: "flat", angle: 162, posture: "half-open") == nil)
check("150° exactly is kept open; 149° isn't",
      DuoDecisions.turnPostureLost(keep: "flat", angle: 150, posture: "half-open") == nil && DuoDecisions.turnPostureLost(keep: "flat", angle: 149, posture: "half-open") != nil)
check("turned, but closed instead of kept open: said as closed",
      DuoDecisions.turnPostureLost(keep: "flat", angle: 0, posture: "folded")?.words.hasPrefix("Turned, but the Duo is closed, not flat") == true)
check("no hinge reading (older iOS): the inner panel counts as kept open",
      DuoDecisions.turnPostureLost(keep: "flat", angle: nil, posture: "flat") == nil)
check("a closed turn opened part way: said as open at the angle, not closed",
      DuoDecisions.turnPostureLost(keep: "folded", angle: 35, posture: "half-open")?.words.hasPrefix("Turned, but the Duo is open at 35°, not closed") == true)

// The phone banner: one current text, posted when the kind changes, as the 30 s reminder, never
// twice in 10 s; a changed angle alone never posts. Passes every 0.5 s, the request posted at 0.
@MainActor func posts(_ kindAt: (Double) -> String, from: Double = 0.5, to: Double) -> [(at: Double, kind: String, said: Bool)] {
    var state = DuoDecisions.BannerState()
    _ = DuoDecisions.bannerAction(&state, now: 0, kind: "request")
    var out: [(at: Double, kind: String, said: Bool)] = []
    var t = from
    while t <= to {
        let kind = kindAt(t)
        let step = DuoDecisions.bannerAction(&state, now: t, kind: kind)
        if step != .none { out.append((t, kind, step == .postAndSay)) }
        t += 0.5
    }
    return out
}
// A sag from 5 s to 25 s drifting a degree a pass (149°, 148°, …): the kind stays part-open.
let sag = posts({ t in t >= 5 && t < 25 ? DuoDecisions.turnPostureLost(keep: "flat", angle: 149 - (t - 5) * 2, posture: "half-open")?.kind ?? "request" : "request" }, to: 24.5)
check("a sag drifting a degree a pass for 20 s: one post (and one MISMATCH line)", sag.count == 1 && sag[0].kind == "part-open" && sag[0].said && sag[0].at == 10)
// Hovering either side of 150° every pass for 30 s.
let hover = posts({ t in t >= 5 ? (DuoDecisions.turnPostureLost(keep: "flat", angle: Int(t * 2) % 2 == 0 ? 151 : 149, posture: "half-open")?.kind ?? "request") : "request" }, to: 35)
check("hovering either side of 150°: at most one post in any 10 s", zip(hover, hover.dropFirst()).allSatisfy { $1.at - $0.at >= 10 } && !hover.isEmpty)
// A mismatch from 12 s, the posture restored at 15 s.
let restored = posts({ t in t >= 12 && t < 15 ? "part-open" : "request" }, to: 40)
check("a restored posture: one post of the request's words, when the 10 s window ends",
      restored.map(\.kind) == ["part-open", "request"] && restored[1].at == 22 && !restored[1].said)
// A mismatch from 12 s to 50 s.
let held = posts({ t in t >= 12 ? "part-open" : "request" }, to: 50)
check("a reminder during a mismatch: one post of the mismatch's words, no second MISMATCH line",
      held.count == 2 && held[1].at == 42 && held[1].kind == "part-open" && !held[1].said)

// The wait's own pass: what the banner says (bannerText), then whether it posts (bannerAction).
@MainActor func passes(_ progressAt: (Double) -> DuoDecisions.Progress, to: Double) -> [(at: Double, kind: String)] {
    var state = DuoDecisions.BannerState()
    _ = DuoDecisions.bannerAction(&state, now: 0, kind: "request")
    var out: [(at: Double, kind: String)] = []
    var t = 0.5
    while t <= to {
        if let shown = DuoDecisions.bannerText(progressAt(t), request: "Please open it flat"),
           DuoDecisions.bannerAction(&state, now: t, kind: shown.kind) != .none { out.append((t, shown.kind)) }
        t += 0.5
    }
    return out
}
check("a pass that ends the request (done, or can't be done) says nothing on the phone; one not done yet says the request",
      DuoDecisions.bannerText(.done, request: "Please open it flat") == nil
      && DuoDecisions.bannerText(.cannot("the app doesn't turn"), request: "Please open it flat") == nil
      && DuoDecisions.bannerText(.notYet, request: "Please open it flat")?.text == "Please open it flat")
// A mismatch from 12 s, then done from 25 s (the request ends after the 1 s hold).
let rightAfterMismatch = passes({ t in t < 12 ? .notYet : t < 25 ? .mismatch(kind: "part-open", words: "Turned, but…") : .done }, to: 26)
check("done after a mismatch: no last post of the request's words on the way out",
      rightAfterMismatch.map(\.kind) == ["part-open"])
check("done after a mismatch, old: the first done pass posted the request's words again, a last post on the way out",
      posts({ t in t >= 12 && t < 25 ? "part-open" : "request" }, to: 26).map(\.at) == [12, 25])
// The 30 s reminder falling due on a done pass, or on the pass that can't be done.
check("a reminder due on a done pass: not posted",
      passes({ t in t < 29.5 ? .notYet : .done }, to: 30.5).isEmpty)
check("a reminder due on the pass that can't be done: not posted",
      passes({ t in t < 30 ? .notYet : .cannot("the app doesn't turn") }, to: 30).isEmpty)

// A Focus hiding the banner (the phone, 2026-11-18: Sleep Focus on, posted twice, seen 0 times):
// said once per run, 15 s after the first post, only while the request waits, only when allowed.
check("posted with the permission granted, not seen 15 s after the first post, still waiting: said",
      DuoDecisions.focusHint(permission: "authorized", sinceFirstPost: 15, seen: false, waiting: true, said: false))
check("not yet 15 s after the first post: not said", !DuoDecisions.focusHint(permission: "authorized", sinceFirstPost: 14.5, seen: false, waiting: true, said: false))
check("seen on screen once: never said", !DuoDecisions.focusHint(permission: "authorized", sinceFirstPost: 60, seen: true, waiting: true, said: false))
check("said already in this run: not again", !DuoDecisions.focusHint(permission: "authorized", sinceFirstPost: 60, seen: false, waiting: true, said: true))
check("the request done (or ended) at 15 s: not said", !DuoDecisions.focusHint(permission: "authorized", sinceFirstPost: 15, seen: false, waiting: false, said: false))
check("no permission, or one that couldn't be read, or provisional (never a banner): not said (those have their own words)",
      ["denied", "not-determined", "unknown", "provisional", nil].allSatisfy { !DuoDecisions.focusHint(permission: $0, sinceFirstPost: 60, seen: false, waiting: true, said: false) })
check("nothing posted yet (a simulator never posts): not said", !DuoDecisions.focusHint(permission: "authorized", sinceFirstPost: nil, seen: false, waiting: true, said: false))
check("the words: posted, not showing, a Focus may hide it, and what to do",
      DuoDecisions.focusHintWords == "The request was posted on the phone but isn't showing on its screen. A Focus may be hiding it: allow DuoBridge's test apps in that Focus, or turn it off.")

// The app's own size is the final word: try 3's readings (the frame turned, the app's label didn't).
check("try 3: the window upright but the app's own size still the book's: the app didn't turn",
      DuoDecisions.appTurned(size: "951x669", to: "landscape-left", window: innerUpright) == false)
check("the app's own size upright too: turned",
      DuoDecisions.appTurned(size: "669x951", to: "landscape-left", window: innerUpright) == true)
check("no size to read: can't tell", DuoDecisions.appTurned(size: nil, to: "landscape-left", window: innerUpright) == nil)

// The phone's own orientation: any change among its four upright values counts as a sign the Duo
// turned, in either direction, whatever frame it is read in (nobody knows yet what it reads upright).
check("from the book hold (read landscape-right) to portrait: a sign", DuoDecisions.deviceTurned(from: "landscape-right", to: "portrait"))
check("landscape-right to landscape-left: a sign too (the frame isn't known)", DuoDecisions.deviceTurned(from: "landscape-right", to: "landscape-left"))
check("to portrait upside down: a sign", DuoDecisions.deviceTurned(from: "landscape-right", to: "portrait-upside-down"))
check("unchanged: no sign", !DuoDecisions.deviceTurned(from: "portrait", to: "portrait"))
check("an unknown start (face up on a desk) never counts", !DuoDecisions.deviceTurned(from: nil, to: "portrait"))

print("\(count - failed) passed\(failed > 0 ? ", \(failed) failed" : "")")
if failed > 0 { exit(1) }
`;

const dir = mkdtempSync(join(tmpdir(), "duobridge-decisions-"));
try {
  writeFileSync(join(dir, "Decisions.swift"), region);
  writeFileSync(join(dir, "main.swift"), `import Foundation\n${cases}`);
  const build = spawnSync("xcrun", ["--sdk", "macosx", "swiftc", "-swift-version", "6", "-o", join(dir, "decisions"), join(dir, "Decisions.swift"), join(dir, "main.swift")], { encoding: "utf8" });
  if (build.status !== 0) {
    console.error(build.stderr || build.stdout);
    process.exit(1);
  }
  const run = spawnSync(join(dir, "decisions"), [], { encoding: "utf8" });
  process.stdout.write(run.stdout);
  process.exit(run.status ?? 1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
