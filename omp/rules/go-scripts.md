---
name: go-scripts
description: "Standardize on compiled Go binaries over Python for scripts and scheduled automations"
alwaysApply: true
---

# Scripts: Default to Go

Standardize on Go over Python for new standalone, ad-hoc, scheduled, networked, file/process automation, or reusable scripts.

- **Stdlib first**: Prefer Go's standard library (`net/http`, `net/http/cookiejar`, `encoding/json`, `os/exec`, `flag`, `time`, `regexp`) so scripts compile to a self-contained static binary with no venv or PATH drift.
- **Layout & build**: Keep standalone scripts in a Go module at `~/scripts` (`cmd/<name>/main.go`) and build binaries into `~/.local/bin/<name>` (`go build -o ~/.local/bin/ ./cmd/...`).
- **Scheduled jobs**: Cron entries, systemd timers, and LaunchAgents must invoke the compiled binary by **full path** (`$HOME/.local/bin/<name>`), never `go run` and never a bare command name. Redirect output to a log file (`>> <log> 2>&1`).
- **Pre-flight test**: Test scheduled binaries under a stripped environment (`env -i /full/path/to/binary ...`) and run a test ahead of time rather than waiting for the scheduled trigger.
- **Timed browser automation**: Do everything possible over plain HTTP (`net/http` + `cookiejar`) first; if browser clicks are needed, hand session cookies to a scripted browser (`go-rod/rod` or `chromedp`) rather than slow computer-use loops.
- **When Python is appropriate**: Data/ML work, notebooks, quick plots, Python-specific frameworks, or extending existing Python helpers. When Python runs unattended or via cron, never rely on bare `python3` in PATH — use full-path `uv run --script` with a PEP 723 `# /// script` inline dependency block, or an explicit venv interpreter path.
