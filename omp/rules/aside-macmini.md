---
name: aside-macmini-hermes
description: "Aside (aside.com computer use) is set up only for Hermes on macmini; read before any Aside work"
---

Aside is scoped to the Hermes agent on macmini (`ssh macmini`, user `americano`, `~/.hermes`) and nowhere else.

- Do not install, configure, or suggest Aside on kitchen (this Linux server), for omp/Claude/Codex sessions, or on any other machine.
- Purpose: replace CUA (`cua-driver`, Hermes `computer_use` tool) as Hermes's desktop computer-use backend on macmini.
- Leave Hermes's browser tooling as is (Chrome DevTools MCP, Playwright MCP, agent-browser) unless the user says otherwise.
- Aside needs the user's Aside account: the `aside` CLI signs in with `aside login --email …`, and the user approves the device under Aside Settings › Account › Devices. Never create an account or approve the device for them.
- Status on 2026-11-09: not installed on macmini; Hermes still uses CUA. Check the live state on macmini before relying on this line.
- Blocker found 2026-11-09: Aside's own docs say Computer Use (desktop apps) is "available to Max subscribers and experimental accounts" (Max is $200/month; changelog v1.26.1023.5 and v1.26.1029.43). The user will not pay for Aside, so the migration is on hold and CUA stays. Re-check only if Aside opens Computer Use to the Free plan.
