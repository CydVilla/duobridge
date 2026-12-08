# DuoBridge for agents

DuoBridge is a macOS CLI and local stdio MCP server that drives iOS simulators and iPhones,
including folding the iPhone Duo.

## Using DuoBridge from another project

- Set up: the README's [Set up with an agent](README.md#set-up-with-an-agent) (`npm install && npm run setup`).
- How to use the tools: [skill/duobridge/SKILL.md](skill/duobridge/SKILL.md).

## Working on DuoBridge itself

The full guide is [CLAUDE.md](CLAUDE.md). It applies to every agent, not only Claude. The essentials:

- Build: `npm install && npm run build`. Checks: `npm run typecheck` and `npm test` (no device needed).
- Don't run the `e2e*` or `check:hardware` scripts unless asked; they need a simulator you created or a phone.
- Never boot, erase, delete or drive a simulator or phone you didn't create. Name every device by UDID.
- Every action is read back before it counts; a zero exit code alone is not success.
- Results are `passed`, `failed`, `blocked`, `not-run` or `inconclusive`; never `passed` unchecked.
- On phones: only allowlisted apps; never act in a password, account or payment sheet; never name a phone.
- No personal data (names, emails, device identifiers, team ids) in tracked files or commits.
- Describe released iOS and Xcode versions only.
