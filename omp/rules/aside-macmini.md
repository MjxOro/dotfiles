---
name: aside-macmini
description: "Aside (aside.com computer use) is set up only for OMP on macmini; read before any Aside work"
---

Aside is scoped to OMP on macmini (`ssh macmini`, user `americano`, `~/.omp-gateway`) and nowhere else. Hermes on macmini has been retired and migrated to OMP (`com.omp.gateway`).

- Do not install, configure, or suggest Aside on kitchen (this Linux server) or on any other machine.
- On macmini, Aside runs as the `aside_computer` MCP server in `~/.omp/agent/mcp.json` (`/Users/americano/.local/bin/aside mcp --computer-use`), used by OMP sessions and the `com.omp.gateway` Telegram/cron daemon as the desktop computer-use backend.
- Browser automation on macmini uses OMP's native `browser` (`browser.relay: true`) and the legacy `browser_exec` relay (`com.omp.real-chrome-relay`, `~/.omp-gateway/scripts/real_chrome.py`), with Aside AX as fallback for OS-level controls.
- Aside needs the user's Aside account: `aside login --email …` with approval under Aside Settings › Account › Devices. Never create an account or approve a device for them.
