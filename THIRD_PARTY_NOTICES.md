# Third-party notices

## artemnovichkov/hinge

`native/hinge-helper.m` is adapted from `skills/hinge/scripts/hinge_helper.m` in
<https://github.com/artemnovichkov/hinge> (commit `afb8f0b`): the HID event layout, the
private-symbol declarations and the CoreMotion read-back. The simulator part of
`xctest/DuoBridgeXCTest.swift` (`SimulatorHID`) is a Swift port of `native/hinge-helper.m`, so the
same notice covers it.

```
MIT License

Copyright (c) 2026 Artem Novichkov

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Studied, no code copied

These informed the design. No code from them is included.

- **skarol/duoctl** (MIT, Copyright (c) 2026 Karolina Samorek): the same HID event, and the idea of
  checking the active display with `devicectl device info displays`.
- **EvanBacon/serve-sim** (Apache-2.0, Copyright 2026 Evan Bacon): notes that a fixed angle
  threshold doesn't reliably predict the active panel; `primary` / `primary-1` display names.
- **appium/appium-xcuitest-driver** and **WebDriverAgent** (Apache-2.0 / BSD, Copyright (c)
  2015-present Facebook, Inc.): the same event and CoreMotion read-back, used through
  WebDriverAgent. WebDriverAgent's `XCUIDevice+FBHinge.m` (appium/appium-ios PR #152) also gave the
  idea of waiting for the angle to settle and then resending the target nudged by 0.001°, because
  the same value again is ignored; DuoBridge's version (in both helpers) is written from scratch.
- **artemnovichkov/hinge** PR #2 (MIT): on newer iOS versions it compares CoreMotion's
  `mechanicalAngleDegrees`. DuoBridge measured that value and chose not to use it (see
  `docs/research.md`).
- **callstack/agent-device** (MIT), ADR 0025 "foldable Apple panels": closed and open as end stops,
  anything else half-open, and naming the lit panel on every capture.

## Device runner (`runner/`, `src/device/`): studied, no code copied

The runner and the device backend are our own code. These projects shaped the design:

- **ChrisThoma/ios-device-mcp** (MIT): a never-ending XCUITest serving HTTP on `NWListener`, commands
  run one at a time on the main thread, `record(_:)` overridden so failures become replies, and
  tapping system-alert buttons through the alert element (SpringBoard's coordinate space).
- **callstack/agent-device** (MIT, Copyright 2026 Callstack): a per-session token for the runner,
  `test-without-building` with test timeouts off and diagnostics collection off, the CoreDevice tunnel
  address as the transport, compact snapshots with refs and diffs after actions, and device leases.
- **mgcrea/mcp-ios-device** (MIT): where Xcode 27's devicectl JSON keeps the tunnel address, and
  console capture with `OS_ACTIVITY_DT_MODE`.
- **mobile-next/devicekit-ios** (FSL-1.1-ALv2; read for ideas only, nothing copied): binding the
  runner to the tunnel address rather than every interface.
- **appium/WebDriverAgent** (BSD-3-Clause) and **appium-xcuitest-driver** (Apache-2.0): the
  runner-as-a-test pattern and the iPhone Duo findings in their docs.

## npm dependencies

`@modelcontextprotocol/sdk` (MIT) and `zod` (MIT), installed by `npm install` with their own
licence files in `node_modules/`.
