#!/usr/bin/env node
// The share sheet's rules, decided on the Mac: the region between BEGIN and END SHARE SHEET RULES
// in runner/Runner/ShareSheetRules.swift is compiled for macOS with the cases below and run. It
// covers what the runner decides on frames and flags alone (review of 2026-11-28): the sheet's
// own process read only when readThrough lists it (M2), a process window used only when it sits
// on the sheet (M3), no tie broken by what is visible and nothing off screen tapped across the
// two processes (S5), a point inside the sheet aimed only at something in it (S6), and a container
// holding only empty wrappers counted as empty (the physical Duo, 2026-11-29; its tree's shapes
// are test/fixtures/share-sheet-phone-wrappers.json). How the
// runner applies them on a real tree is the e2e's (scripts/e2e-share-sheet.mjs, simulators).
// Frames: the iPhone 17 Pro simulator's sheet as measured (docs/devices.md); the others drawn.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "runner", "Runner", "ShareSheetRules.swift"), "utf8");
const region = source.match(/\/\/ BEGIN SHARE SHEET RULES\n([\s\S]*?)\/\/ END SHARE SHEET RULES/)?.[1];
if (!region) {
  console.error("not found: the SHARE SHEET RULES region in runner/Runner/ShareSheetRules.swift");
  process.exit(1);
}
// How Reader.read applies them, by its text (the walk itself needs XCUITest): the process's
// windows start with no shift of their own, the shift rule is the one checked here, the container
// counts only on screen, and the misplaced guard runs on what was read through the process.
const snapshot = readFileSync(join(root, "runner", "Runner", "Snapshot.swift"), "utf8");
const wiring = [
  [/shift: processWindows \? \.zero : shift/, "the process's windows are pushed with no shift of their own (M3)"],
  [/ShareSheetRules\.remoteOrigin\(child: child, parent: parent\)/, "Reader.remoteOrigin is the rule checked here"],
  [/!frame\.intersection\(item\.clip\)\.isEmpty/, "the container counts only when it is on screen (S6)"],
  [/shareSheet\?\.misplaced = ShareSheetRules\.misplaced\(sheet: sheet\.frame, middles: middles\)/, "the misplaced guard runs after the walk (M3)"],
  [/let inside = heldElements\(under: children, parent: frame, shift: shift\)\n\s*switch ShareSheetRules\.containerRead\(held: inside, screen: item\.clip, readThrough: ShareSheetProcess\.readThrough\)/,
    "the container is judged by containerRead on what is under it (empty wrappers, 2026-11-29)"],
  [/case \.unread\(let note\):\n(\s*\/\/.*\n)*\s*children = \[\]\n\s*shareSheet = ShareSheetRead\(container: index, frame: frame, source: "none", note: note\)/,
    "an unread container drops its wrappers and carries the note"],
];
// One list of touchable types (review N1): Driver.touchable is made from ShareSheetRules.touchable,
// and every name in it is one ElementTypes knows (Targets.swift's table), so none is dropped.
const targets = readFileSync(join(root, "runner", "Runner", "Targets.swift"), "utf8");
const known = new Map([...targets.matchAll(/\(\.(\w+), "([^"]+)"\)/g)].map((m) => [m[2], m[1]]));
const rules = readFileSync(join(root, "runner", "Runner", "ShareSheetRules.swift"), "utf8");
const touchable = [...(rules.match(/static let touchable: Set<String> = \[([\s\S]*?)\]/)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const types = touchable.map((n) => known.get(n));
const was = ["button", "cell", "link", "textField", "secureTextField", "searchField", "textView", "switch", "toggle", "slider", "stepper", "segmentedControl", "tab", "menuItem", "checkBox", "radioButton", "popUpButton", "menuButton", "toolbarButton", "key", "pickerWheel", "datePicker", "incrementArrow", "decrementArrow"];
if (types.includes(undefined) || [...types].sort().join() !== [...was].sort().join()) {
  console.error(`the touchable list: names ElementTypes doesn't know, or not the types Driver used (${touchable.join(", ")})`);
  process.exit(1);
}
if (!/static let touchable: Set<XCUIElement\.ElementType> = Set\(ShareSheetRules\.touchable\.compactMap\(ElementTypes\.parse\)\)/.test(readFileSync(join(root, "runner", "Runner", "Driver.swift"), "utf8"))) {
  console.error("Driver.touchable isn't made from ShareSheetRules.touchable");
  process.exit(1);
}
if (/if !children\.isEmpty \{\n\s*shareSheet = ShareSheetRead\(container: index, frame: frame, source: "app"/.test(snapshot)) {
  console.error("found in the runner: the old rule (any child at all means the app's tree holds the sheet)");
  process.exit(1);
}
// The physical Duo's tree under the container (shapes only), as Swift literals for the cases.
const phone = JSON.parse(readFileSync(join(root, "test", "fixtures", "share-sheet-phone-wrappers.json"), "utf8"));
const rectLit = ([x, y, w, h]) => `CGRect(x: ${x}, y: ${y}, width: ${w}, height: ${h})`;
const flatten = (nodes) => nodes.flatMap((n) => [n, ...flatten(n.children ?? [])]);
const heldLit = (nodes) => "[" + flatten(nodes).map((n) => `ShareSheetRules.Held(type: ${JSON.stringify(n.type)}, hasText: ${n.text}, frame: ${rectLit(n.frame)})`).join(", ") + "]";
const phoneShapes = phone.shapes.map((s) => `(name: ${JSON.stringify(s.name)}, oldRuleSaysApp: ${s.children.length > 0}, held: ${heldLit(s.children)} as [ShareSheetRules.Held])`).join(",\n    ");
const phoneCases = `
let phoneScreen = ${rectLit(phone.screen)}
let phoneShapes = [
    ${phoneShapes},
]
`;
const driver = readFileSync(join(root, "runner", "Runner", "Driver.swift"), "utf8");
wiring.push(
  [/frames: elements\.map\(\\\.frame\)\)\)/, "hitProblem passes the frames to inSheet (S2)", driver],
  [/ShareSheetRules\.indexRefused\(fromProcess: matches\.map\(\\\.fromProcess\)\)/, "find refuses an index across the process (S5)", driver],
);
for (const [re, what, text = snapshot] of wiring) {
  if (!re.test(text)) {
    console.error(`not found in the runner: ${what} (${re})`);
    process.exit(1);
  }
}

const cases = String.raw`
var failed = 0
var count = 0
@MainActor func check(_ name: String, _ ok: Bool, _ detail: @autoclosure () -> String = "") {
    count += 1
    if ok { print("ok \(count) \(name)") } else { failed += 1; print("not ok \(count) \(name) \(detail())") }
}
let id = ShareSheetRules.processId
func r(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> CGRect { CGRect(x: x, y: y, width: w, height: h) }

// M2: the switch.
check("readThrough empty (the default): the process isn't read", !ShareSheetRules.readable(id, readThrough: []))
check("readThrough listing it exactly: read", ShareSheetRules.readable(id, readThrough: ["dev.duobridge.demo", id]))
check("another case, a wildcard or another process: not read",
      !ShareSheetRules.readable(id, readThrough: ["com.apple.sharinguiservice"])
      && !ShareSheetRules.readable(id, readThrough: ["com.apple.*"])
      && !ShareSheetRules.readable(id, readThrough: ["com.apple.mobilesafari"]))
check("off: the note says why and how to switch it on",
      ShareSheetRules.notAllowedNote(id) == "reading com.apple.SharingUIService isn't allowed (add it to readThrough in config.json; on a phone, also name the phone in readThroughPhones)")

// M3: where the process's windows sit. The iPhone 17 Pro simulator's sheet (iOS 26.5, measured).
let iphone = r(9, 498, 384, 367)
// The unfolded Duo's popover near the top (drawn: the review's case).
let popover = r(280, 64, 400, 520)
check("a window whose frame is the sheet's: same", ShareSheetRules.placement(window: iphone, sheet: iphone) == .same)
check("within 1 pt of it: same", ShareSheetRules.placement(window: r(9.6, 497.4, 384.8, 366.5), sheet: iphone) == .same)
check("at (0,0) with the sheet's size: atOrigin (moved by the sheet's origin)", ShareSheetRules.placement(window: r(0, 0, 384, 367), sheet: iphone) == .atOrigin)
check("full-screen (the folded Duo's 466x678): elsewhere", ShareSheetRules.placement(window: r(0, 0, 466, 678), sheet: r(9, 274, 448, 404)) == .elsewhere)
check("the unfolded Duo, a full-screen window over a popover: elsewhere (every point would be one row off, still inside the sheet)",
      ShareSheetRules.placement(window: r(0, 0, 951, 669), sheet: popover) == .elsewhere)
check("the sheet's size, offset by tens of points: elsewhere", ShareSheetRules.placement(window: r(250, 30, 400, 520), sheet: popover) == .elsewhere)
check("the sheet's origin, another size: elsewhere", ShareSheetRules.placement(window: r(280, 64, 400, 600), sheet: popover) == .elsewhere)
check("an empty sheet frame places nothing", ShareSheetRules.placement(window: .zero, sheet: .zero) == .elsewhere)

let one = ShareSheetRules.accept(windows: [iphone], labelled: [true], sheet: iphone)
check("accept: the window on the sheet, labelled: used, no note", one.accepted == [0] && one.note == nil)
let moved = ShareSheetRules.accept(windows: [r(0, 0, 384, 367)], labelled: [true], sheet: iphone)
check("accept: at (0,0) with its size: used", moved.accepted == [0] && moved.note == nil)
let full = ShareSheetRules.accept(windows: [r(0, 0, 951, 669)], labelled: [true], sheet: popover)
check("accept: a full-screen window: unread, with a note giving both frames and nothing the sheet shows",
      full.accepted.isEmpty && full.note == "com.apple.SharingUIService's window (0,0 951×669) isn't the sheet's frame (280,64 400×520) or at (0,0) with its size, so its contents can't be placed on the screen; the sheet is left unread",
      full.note ?? "nil")
let mixed = ShareSheetRules.accept(windows: [r(0, 0, 951, 669), popover], labelled: [true, true], sheet: popover)
check("accept: of a full-screen window and one on the sheet, only the one on the sheet", mixed.accepted == [1] && mixed.note == nil)
let blank = ShareSheetRules.accept(windows: [iphone], labelled: [false], sheet: iphone)
check("accept: on the sheet but nothing labelled: unread, said", blank.accepted.isEmpty && (blank.note ?? "").contains("shows nothing with a label or identifier"))
let none = ShareSheetRules.accept(windows: [], labelled: [], sheet: iphone)
check("accept: no window at all: unread, said", none.accepted.isEmpty && (none.note ?? "").contains("(none)"), none.note ?? "nil")
let many = ShareSheetRules.accept(windows: Array(repeating: r(0, 0, 10, 10), count: 6), labelled: Array(repeating: true, count: 6), sheet: iphone)
check("accept: many windows elsewhere: the first four frames and an ellipsis", (many.note ?? "").contains("(0,0 10×10), …") && many.accepted.isEmpty, many.note ?? "nil")

// S5: no tie broken by what is visible across the two processes; nothing off screen.
check("app matches only, one visible: that one (as before)", ShareSheetRules.tieBreak(visible: [false, true], fromProcess: [false, false]) == 1)
check("app matches only, both visible: ambiguous", ShareSheetRules.tieBreak(visible: [true, true], fromProcess: [false, false]) == nil)
check("the apps row's Notes scrolled away, a person named Notes in view (both from the process): ambiguous, never the person",
      ShareSheetRules.tieBreak(visible: [false, true], fromProcess: [true, true]) == nil)
check("one from the app's tree, one from the process, one visible: ambiguous", ShareSheetRules.tieBreak(visible: [true, false], fromProcess: [false, true]) == nil)
check("off screen, from the process: refused", ShareSheetRules.offScreenRefused(fromProcess: true, visible: false, viaElement: false))
check("on screen, from the process, but via element (an XCUITest query in the app): refused", ShareSheetRules.offScreenRefused(fromProcess: true, visible: true, viaElement: true))
check("on screen, from the process, by its point: allowed", !ShareSheetRules.offScreenRefused(fromProcess: true, visible: true, viaElement: false))
check("off screen in the app's own tree: the old rule decides (not this one)", !ShareSheetRules.offScreenRefused(fromProcess: false, visible: false, viaElement: false))

// S6: a point inside the sheet must be aimed at something in it.
check("an app element behind the sheet, its middle inside the sheet: refused",
      ShareSheetRules.outsideSheet(point: CGPoint(x: 200, y: 600), sheet: iphone, targetInSheet: false))
check("an element in the sheet: allowed", !ShareSheetRules.outsideSheet(point: CGPoint(x: 200, y: 600), sheet: iphone, targetInSheet: true))
check("an app element outside the sheet: allowed (the other checks decide)", !ShareSheetRules.outsideSheet(point: CGPoint(x: 200, y: 300), sheet: iphone, targetInSheet: false))
check("on the sheet's edge (within half a point): inside", ShareSheetRules.outsideSheet(point: CGPoint(x: 8.6, y: 498), sheet: iphone, targetInSheet: false))
check("no sheet: allowed", !ShareSheetRules.outsideSheet(point: CGPoint(x: 200, y: 600), sheet: nil, targetInSheet: false))

// What is part of the sheet. A drawn tree on the unfolded Duo (the simulator's popover, measured
// 2026-11-29): 0 app, 1 window, 2 the demo's button (behind the sheet), 3 the sheet's popover, 4
// its own Close button, 5 an element holding the container, 6 the container, 7 a cell in it
// (from the app's tree or the process), 8 a label in the cell.
let pop = r(288, 277, 375, 362)
let screen = r(0, 0, 951, 669)
let parents: [Int?] = [nil, 0, 1, 1, 3, 3, 5, 6, 7]
let wraps = [false, false, false, true, false, false, false, false, false]
let frames = [screen, screen, r(460, 430, 60, 40), pop, r(610, 285, 44, 44), pop, pop, r(300, 300, 70, 80), r(305, 360, 60, 16)]
func part(_ i: Int, _ p: [Int?] = parents, _ w: [Bool] = wraps, _ f: [CGRect] = frames, container: Int = 6) -> Bool {
    ShareSheetRules.inSheet(target: i, container: container, parent: p, wraps: w, frames: f)
}
check("in the sheet: a cell under the container, and what is inside it", part(7) && part(8))
check("in the sheet: the popover's own Close button, beside the container (the popover's frame is the container's)", part(4))
check("not in the sheet: the container itself, what holds it, the popover itself", !part(6) && !part(5) && !part(3))
check("not in the sheet: the app's button behind it, the window, the app", !part(2) && !part(1) && !part(0))
check("no popover or sheet around the container (the phone's tree is unknown): only what is under the container",
      !part(4, parents, Array(repeating: false, count: 9)) && part(7, parents, Array(repeating: false, count: 9)))

// S2 (review of 2026-11-29): the sheet's own chrome counts only under a wrapper that is the
// sheet's own (its frame the container's) and only inside it.
// 6: the app's own popover holds an app button and the container; the sheet has no popover of its own in the tree.
let six = (parents: [nil, 0, 1, 2, 2] as [Int?], wraps: [false, false, true, false, false],
           frames: [screen, screen, r(200, 200, 560, 460), r(450, 420, 80, 40), pop])
check("case 6: an app button in the app's own popover that holds the container: not part of the sheet, and refused at its middle inside the sheet",
      !part(3, six.parents, six.wraps, six.frames, container: 4)
      && ShareSheetRules.outsideSheet(point: CGPoint(x: 490, y: 440), sheet: pop, targetInSheet: part(3, six.parents, six.wraps, six.frames, container: 4)))
// 6b: the sheet's own popover inside the app's.
let sixB = (parents: [nil, 0, 1, 2, 2, 4, 4] as [Int?], wraps: [false, false, true, false, true, false, false],
            frames: [screen, screen, r(200, 200, 560, 460), r(450, 420, 80, 40), pop, r(610, 285, 44, 44), pop])
check("case 6b: the sheet's own popover inside the app's: the app button isn't part of the sheet, the Close button is",
      !part(3, sixB.parents, sixB.wraps, sixB.frames, container: 6) && part(5, sixB.parents, sixB.wraps, sixB.frames, container: 6))
// 6c: a full-screen dismiss region under the sheet's popover, its middle (the screen's centre) inside the sheet.
let sixC = (parents: [nil, 0, 1, 2, 2] as [Int?], wraps: [false, false, true, false, false],
            frames: [screen, screen, pop, screen, pop])
check("case 6c: a full-screen dismiss region under the sheet's popover: not part of the sheet (its frame isn't inside the popover), refused at the screen's centre",
      !part(3, sixC.parents, sixC.wraps, sixC.frames, container: 4)
      && ShareSheetRules.outsideSheet(point: CGPoint(x: 475, y: 334), sheet: pop, targetInSheet: part(3, sixC.parents, sixC.wraps, sixC.frames, container: 4)))
check("a wrapper a few points bigger than the container (not the sheet's own): its button isn't part of the sheet",
      !part(4, parents, wraps, [screen, screen, r(460, 430, 60, 40), r(286, 270, 380, 372), r(610, 285, 44, 44), pop, pop, r(300, 300, 70, 80), r(305, 360, 60, 16)]))

// M3 (review of 2026-11-29): the process's part of Reader.read. An accepted window starts with no
// shift of its own (start: .zero, as Snapshot.swift pushes it; checked by the script above) and
// is moved only by remoteOrigin against the container (at (0,0) with its size); what is directly
// under it moves with it, unless remoteOrigin moves it again. Then the visible middles of its
// labelled elements must lie inside the sheet (ShareSheetRules.misplaced).
func placed(container: CGRect, start: CGPoint = .zero, window: CGRect, contents: [CGRect]) -> (window: CGRect, contents: [CGRect]) {
    let shift = ShareSheetRules.remoteOrigin(child: window, parent: container) ?? start
    let w = window.offsetBy(dx: shift.x, dy: shift.y)
    return (w, contents.map { c in
        let s = ShareSheetRules.remoteOrigin(child: c, parent: w) ?? shift
        return c.offsetBy(dx: s.x, dy: s.y)
    })
}
func middles(_ cs: [CGRect], on area: CGRect = screen) -> [CGPoint] { cs.map { let v = $0.intersection(area); return CGPoint(x: v.midX, y: v.midY) } }
// The unfolded Duo's popover with a people row on top and the apps row under it (drawn): where
// each cell really is on screen, and the same in the sheet's own coordinates.
let truth = [r(300, 300, 70, 80), r(380, 300, 70, 80), r(300, 400, 70, 80), r(380, 400, 70, 80), r(300, 560, 350, 44), r(588, 590, 70, 40)]
let local = truth.map { $0.offsetBy(dx: -288, dy: -277) }
let c1 = placed(container: pop, window: pop, contents: truth)
check("case 1: window on the sheet, contents in screen coordinates (the simulators): placed where they are, not misplaced",
      c1.contents == truth && !ShareSheetRules.misplaced(sheet: pop, middles: middles(c1.contents)))
let c2 = placed(container: pop, window: r(0, 0, 375, 362), contents: local)
check("case 2: window at (0,0) with the sheet's size, contents in the sheet's coordinates: moved by the sheet's origin, not misplaced",
      c2.window == pop && c2.contents == truth && !ShareSheetRules.misplaced(sheet: pop, middles: middles(c2.contents)))
let c3 = placed(container: pop, window: pop, contents: local)
check("case 3: window on the sheet's frame, contents in the sheet's own coordinates: misplaced (nothing read through it is touched)",
      ShareSheetRules.accept(windows: [pop], labelled: [true], sheet: pop).accepted == [0] && c3.contents == local
      && ShareSheetRules.misplaced(sheet: pop, middles: middles(c3.contents)))
// 4: the container reported at (0,0) under a host view, so it was moved by (288,277); before the
// fix the window inherited that move.
let c4 = placed(container: pop, window: pop, contents: truth)
let c4Before = placed(container: pop, start: CGPoint(x: 288, y: 277), window: pop, contents: truth)
check("case 4: the container moved to the screen by its host view, window and contents in screen coordinates: no second move (the window starts with no shift), not misplaced; with the container's move inherited, as before, misplaced",
      c4.window == pop && c4.contents == truth && !ShareSheetRules.misplaced(sheet: pop, middles: middles(c4.contents))
      && ShareSheetRules.misplaced(sheet: pop, middles: middles(c4Before.contents)))
let c5 = placed(container: pop, window: r(0, 0, 375, 362), contents: truth)
check("case 5: window at (0,0) with the sheet's size, contents in screen coordinates: moved twice, misplaced",
      ShareSheetRules.accept(windows: [r(0, 0, 375, 362)], labelled: [true], sheet: pop).accepted == [0]
      && c5.contents[0] == truth[0].offsetBy(dx: 288, dy: 277) && ShareSheetRules.misplaced(sheet: pop, middles: middles(c5.contents)))
let folded = r(17, 274, 415, 370)
let foldedLocal = [r(12, 20, 70, 80), r(92, 20, 70, 80), r(12, 110, 70, 80), r(300, 300, 80, 40)]
let c6 = placed(container: folded, window: folded, contents: foldedLocal)
check("folded Duo: window on the sheet, contents in the sheet's own coordinates: misplaced",
      ShareSheetRules.misplaced(sheet: folded, middles: middles(c6.contents, on: r(0, 0, 466, 678))))
check("misplaced: within 1 pt of the sheet's edge still inside; nothing labelled, nothing misplaced",
      !ShareSheetRules.misplaced(sheet: pop, middles: [CGPoint(x: 287.4, y: 638.6)]) && ShareSheetRules.misplaced(sheet: pop, middles: [CGPoint(x: 286.5, y: 400)])
      && !ShareSheetRules.misplaced(sheet: pop, middles: []))
check("misplaced: the refusal names the element as given and the sheet by its frame",
      ShareSheetRules.misplacedRefusal("@e15 [cell] (in the share sheet) (300,300 70×80)", sheet: pop)
        == "Not touched: @e15 [cell] (in the share sheet) (300,300 70×80) is in the share sheet, read through its own process, but what that process shows lies outside the sheet's frame (288,277 375×362), so its frames can't be trusted; nothing read through it is touched.")
check("remoteOrigin: a child at (0,0) with its parent's size, the parent not at (0,0): the parent's origin; otherwise none",
      ShareSheetRules.remoteOrigin(child: r(0, 0, 375, 362), parent: pop) == CGPoint(x: 288, y: 277)
      && ShareSheetRules.remoteOrigin(child: pop, parent: pop) == nil
      && ShareSheetRules.remoteOrigin(child: r(0, 0, 951, 669), parent: screen) == nil)

// S5 (review of 2026-11-29): two windows on the sheet; an index across the two processes.
let two = ShareSheetRules.accept(windows: [pop, pop], labelled: [true, true], sheet: pop)
check("two windows of the process on the sheet's frame, both with something in them: unread, said by frames only",
      two.accepted.isEmpty && two.note == "com.apple.SharingUIService has 2 windows on the sheet's frame (288,277 375×362) with something in them, and which one is in front isn't known; the sheet is left unread",
      two.note ?? "nil")
check("two windows on the sheet's frame, only one with something in it: that one",
      ShareSheetRules.accept(windows: [pop, pop], labelled: [false, true], sheet: pop).accepted == [1])
check("an index with any match from the process: refused; with none, the caller's pick as before",
      ShareSheetRules.indexRefused(fromProcess: [false, true]) && !ShareSheetRules.indexRefused(fromProcess: [false, false]))

// The physical Duo, 2026-11-29: the container held only empty wrappers (test/fixtures/
// share-sheet-phone-wrappers.json). The old rule (any child at all) read that as the app's own
// tree: source "app", no note, the process never read. Now it is read through the process when
// readThrough lists it, and unread with the note when it doesn't.
for shape in phoneShapes {
    check("the phone's \(shape.name): the old rule took it for the app's tree (source app, no note)", shape.oldRuleSaysApp)
    check("the phone's \(shape.name): the app's tree doesn't hold the sheet", !ShareSheetRules.appHolds(shape.held, screen: phoneScreen))
    check("the phone's \(shape.name), readThrough listing the process: read through it (route 1)",
          ShareSheetRules.containerRead(held: shape.held, screen: phoneScreen, readThrough: [id]) == .process)
    check("the phone's \(shape.name), readThrough off: unread, with the note saying why and what switch reads it",
          ShareSheetRules.containerRead(held: shape.held, screen: phoneScreen, readThrough: []) == .unread(ShareSheetRules.notAllowedNote(id))
          && ShareSheetRules.containerRead(held: shape.held, screen: phoneScreen, readThrough: ["com.apple.mobilesafari"]) == .unread(ShareSheetRules.notAllowedNote(id)))
}
check("an empty container (the phone, 2026-11-28): read through the process when listed, unread otherwise",
      ShareSheetRules.containerRead(held: [], screen: phoneScreen, readThrough: [id]) == .process
      && ShareSheetRules.containerRead(held: [], screen: phoneScreen, readThrough: []) == .unread(ShareSheetRules.notAllowedNote(id)))
// What the simulators' app tree holds under the container (drawn after the folded Duo's, measured 2026-11-29).
let simSheet = r(17, 274, 415, 370)
let wrap = ShareSheetRules.Held(type: "other", hasText: false, frame: simSheet)
check("the simulators: wrappers, then labelled cells: the app's tree holds it, the process isn't asked even with readThrough on",
      ShareSheetRules.containerRead(held: [wrap, ShareSheetRules.Held(type: "cell", hasText: true, frame: r(29, 380, 70, 80))], screen: r(0, 0, 466, 678), readThrough: [id]) == .app)
check("an unlabelled button on screen counts (it takes a touch); an unlabelled image doesn't",
      ShareSheetRules.appHolds([wrap, ShareSheetRules.Held(type: "button", hasText: false, frame: r(380, 280, 44, 44))], screen: phoneScreen)
      && !ShareSheetRules.appHolds([wrap, ShareSheetRules.Held(type: "image", hasText: false, frame: r(29, 380, 60, 60))], screen: phoneScreen))
check("an element with a value but no label counts",
      ShareSheetRules.appHolds([ShareSheetRules.Held(type: "other", hasText: true, frame: r(29, 380, 60, 20))], screen: phoneScreen))
check("labelled, but 0x0 or off screen: doesn't count",
      !ShareSheetRules.appHolds([ShareSheetRules.Held(type: "cell", hasText: true, frame: r(0, 0, 0, 0)),
                                 ShareSheetRules.Held(type: "button", hasText: true, frame: r(0, 700, 60, 40)),
                                 ShareSheetRules.Held(type: "text", hasText: true, frame: r(-80, 300, 60, 20))], screen: phoneScreen))

print("\(count - failed) passed\(failed > 0 ? ", \(failed) failed" : "")")
if failed > 0 { exit(1) }
`;

const dir = mkdtempSync(join(tmpdir(), "duobridge-share-rules-"));
let status = 1;
try {
  writeFileSync(join(dir, "Rules.swift"), `import CoreGraphics\nimport Foundation\n${region}`);
  writeFileSync(join(dir, "main.swift"), `import CoreGraphics\nimport Foundation\n${phoneCases}\n${cases}`);
  const build = spawnSync("xcrun", ["--sdk", "macosx", "swiftc", "-swift-version", "6", "-o", join(dir, "rules"), join(dir, "Rules.swift"), join(dir, "main.swift")], { encoding: "utf8" });
  if (build.status !== 0) {
    console.error(build.stderr || build.stdout);
  } else {
    const run = spawnSync(join(dir, "rules"), [], { encoding: "utf8" });
    process.stdout.write(run.stdout);
    status = run.status ?? 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
