WHEN MAKING COMMITS OR PR FOR GIT AND GITHUB. NEVER MENTION THAT CLAUDE CODE IS A CONTRIBUTOR OR MENTION THAT CLAUDE CODE CONTRIBUTED. ONLY INSTRUCTIONS OF WHAT THE USER ASKED. YOU CANNOT WATERMARK ANYTHING WITHOUT CLEAR PERMISSION.

WHEN UPDATING TERN, UPDATE EVERY TERN DEVICE, NOT JUST ONE: kitchen's remote service and daemon, its `tern-web.service` (`systemctl --user restart tern-web.service` so the web client serves the new build), every host in `~/.config/tern/hosts` (`tern remote update HOST`), and the desktop app on the connecting machine (moonlight). Mismatched versions leave sessions stranded in another window (`tern ls --window ""`); bring them back with `tern move --window "" BLOCK window KEY --whole-tab`.

## Scripts (Go Default)

Standardize on Go over Python for new standalone, ad-hoc, scheduled, networked, file/process automation, or reusable scripts.

- **Stdlib first**: Prefer Go's standard library (`net/http`, `net/http/cookiejar`, `encoding/json`, `os/exec`, `flag`, `time`, `regexp`) so scripts compile to a single binary with no venv or PATH issues.
- **Layout & build**: Keep standalone scripts in a Go module at `~/scripts` (`cmd/<name>/main.go`) and compile binaries into `~/.local/bin/<name>` (`go build -o ~/.local/bin/ ./cmd/...`).
- **Scheduled jobs**: Cron, systemd timers, and LaunchAgents must invoke the compiled binary by **full path** (`$HOME/.local/bin/<name>`), never `go run` and never bare command names, with output logged (`>> <log> 2>&1`).
- **Pre-flight test**: Verify scheduled binaries under a clean environment (`env -i /full/path/to/binary ...`) and dry-run ahead of time.
- **Timed browser automation**: Do everything possible over plain HTTP (`net/http` + `cookiejar`) first, then hand session cookies to a scripted browser (`go-rod/rod` or `chromedp`) rather than slow computer-use loops.
- **When Python is appropriate**: Data/ML work, notebooks, quick plots, Python-specific frameworks, or extending existing Python helpers. For unattended/cron Python scripts, never rely on bare `python3` in PATH — use full-path `uv run --script` with PEP 723 `# /// script` inline dependencies, or an explicit venv interpreter path.
