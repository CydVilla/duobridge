# Contributing to DuoBridge

DuoBridge is a macOS CLI and local MCP server that lets agents drive and test iOS apps on
simulators and iPhones, including folding the iPhone Duo.

## Set up

- macOS on Apple Silicon, Node 20 or later, Xcode 27.1 or later.
- `npm install && npm run build`
- `node dist/cli.js doctor` shows what your Mac's Xcode and simulators support.
- Or `npm run setup`: builds, runs `doctor`, and prints the MCP registration for each client.
- Agents: [AGENTS.md](AGENTS.md).

## Checks before a pull request

- `npm run typecheck`
- `npm test` (no device needed).
- Optional for most changes; they need one of your own simulators or a phone:
  - `npm run e2e -- <udid>`, `npm run e2e:device -- <udid>`, `npm run e2e:faults -- <udid>`,
    `DUOBRIDGE_HOME=<dir> npm run e2e:share -- <udid>`: a simulator you created.
  - `npm run e2e:xctest`: creates and deletes its own simulators.
  - `npm run check:hardware -- -d <phone>`: a physical phone and a person holding it.
- Say in the pull request what you ran, where (simulator or phone, iOS and Xcode), and what you didn't.

## Ground rules

- Every action is read back before it counts. A zero exit code alone is not success.
- Results are `passed`, `failed`, `blocked`, `not-run` or `inconclusive`. Never `passed` unchecked.
- On phones: touch only apps allowed by exact bundle id in the local config.
- On phones: never act inside a password, account or payment sheet; only dismiss it.
- Never name a phone, or print its identifier, in output, reports or logs.
- Public Apple APIs first; private APIs only in simulator-only code, listed in
  [docs/undocumented-apis.md](docs/undocumented-apis.md).
- No new dependency a few lines of code would cover.

## Code layout

See the layout map in [CLAUDE.md](CLAUDE.md). Docs are in [docs/](docs/).

## Proposing a change

- Something large: open an issue first.
- A small fix: open a pull request straight away.
- Describe released iOS and Xcode versions only. Don't report behaviour of unreleased Apple betas.
- Third-party code must have a compatible licence and be credited in
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Contributions are under the [MIT licence](LICENSE).
