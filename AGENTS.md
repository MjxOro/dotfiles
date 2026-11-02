# Agent Guidelines for Dotfiles Repository

## Build/Lint/Test Commands
- **Installation**: `./install.sh` - Main setup script for linking dotfiles and installing dependencies
- **Selective Installation**: `./install.sh -p nvim,zsh,tmux` - Install specific packages only
- **Neovim**: Uses LazyVim plugin manager; plugins auto-install on first Neovim launch
- **Link Only**: `./install.sh -l` - Only create symlinks without installing dependencies
- **Unlink**: `./install.sh -u` - Remove all managed dotfile symlinks

## Agent Skills
- Canonical store: `agents/skills/<name>/SKILL.md` (tracked, shared by Claude/Codex/Kimi/OMP)
- Install: `npx skills add <owner>/<repo> --skill <name> -g`, then `./agents/sync-skills.sh`
- Per-agent dirs (`~/.claude/skills`, `~/.omp/agent/skills`, …) hold generated symlinks only; never copy skill content there by hand

## Model Access: CLIProxyAPI Hub
Every machine set up from these dotfiles reaches models through the self-hosted CLIProxyAPI hub instead of logging each harness into provider subscriptions.

- Endpoint: `https://cliproxy.risktozero.sh` (Anthropic API at the root, OpenAI-compatible API at `/v1`). Source and deployment: `~/projects/CLIProxyAPI` on the home server (`deploy/hub/README.md`).
- Keys: one API key per harness per machine, named `<host>-<harness>` (for example `macmini-claude`, `kitchen-codex`, `buildbox-agent`), created at `https://cliproxy.risktozero.sh/hub.html` (Google sign-in, `mattheweoro@gmail.com` only). The dashboard then shows usage per harness, and revoking one harness's key leaves the others working. Never share a key between machines or harnesses.
- Subscriptions (Claude, ChatGPT/Codex, Kimi) are signed in only on the hub dashboard. Do not log a harness into a subscription directly: refresh tokens are single-use, so a second login on a machine fights the hub's and signs one of them out.

### Keep each harness isolated
Generic provider variables are read by many tools at once, so exporting them globally reroutes or breaks harnesses that were never meant to use the hub: OMP falls back to `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` for its own providers, the Hermes Claude-subscription plugin rejects every request while `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` is set, and SDK-based agents pick them up silently.

- Never export `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_BASE_URL` or `OPENAI_API_KEY` from `zsh/secrets.zsh`, `.zshrc` or any shared environment file. Each harness gets the hub only through its own config or its own launcher.
- Store each key in its own file, outside every repo: `~/.config/cliproxy/<harness>.key` (directory 700, files 600).
- `zsh/secrets.zsh` (gitignored) may export only `CLIPROXY_`-prefixed names, which no tool reads unless configured to; list the names (without values) in `zsh/secrets.example.zsh`:

  ```sh
  export CLIPROXY_BASE_URL="https://cliproxy.risktozero.sh"
  export CLIPROXY_CODEX_KEY="$(cat ~/.config/cliproxy/codex.key 2>/dev/null)"
  export CLIPROXY_OMP_KEY="$(cat ~/.config/cliproxy/omp.key 2>/dev/null)"
  ```

- Tracked configs (`claude/.claude/settings.json`, `codex/.codex/config.toml`, `omp/agent/models.yml`) may name a variable or key file but never contain a key.
- Processes not started from zsh (systemd units, launchd agents, GUI apps) need the variables in their own environment file, or a harness setting that reads the key file directly.

### Hook up every installed harness
When setting up or auditing a machine, detect installed harnesses (`command -v claude codex omp kimi amp opencode droid hermes`), create a key for each, back up each config before editing, point it at the hub, and report which were configured and which were skipped.

| Harness | Key | Configuration |
| --- | --- | --- |
| Claude Code | `~/.config/cliproxy/claude.key` | `claude/.claude/settings.json`: `"env": {"ANTHROPIC_BASE_URL": "https://cliproxy.risktozero.sh"}` and `"apiKeyHelper": "cat ~/.config/cliproxy/claude.key"`. Settings `env` applies only to Claude Code, and the helper also works when Claude Code is not launched from zsh. |
| Codex | `codex.key` → `CLIPROXY_CODEX_KEY` | `codex/.codex/config.toml`: top-level `model_provider = "cliproxy"` and `[model_providers.cliproxy]` with `name = "CLIProxyAPI"`, `base_url = "https://cliproxy.risktozero.sh/v1"`, `wire_api = "responses"`, `env_key = "CLIPROXY_CODEX_KEY"`, `requires_openai_auth = false`, `supports_websockets = true`. |
| OMP | `omp.key` → `CLIPROXY_OMP_KEY` | A separate `cliproxy` provider in `omp/agent/models.yml` with the hub `baseUrl` and `apiKey: CLIPROXY_OMP_KEY` (the variable name, not the value). Do not override the built-in `anthropic`/`openai` providers. Take `api`, `auth` and discovery fields from `omp://models.md`. |
| Others (Kimi Code, Amp, opencode, Droid, Hermes, ...) | `<harness>.key` → `CLIPROXY_<HARNESS>_KEY` | A separate custom provider or profile in the tool's own config, with the hub URL in the format it speaks (Anthropic at the root, OpenAI at `/v1`) and its own key variable. If the tool only reads generic variables, wrap just that command in `zsh/aliases.zsh` so they reach that one process, e.g. `tool() { OPENAI_BASE_URL="$CLIPROXY_BASE_URL/v1" OPENAI_API_KEY="$CLIPROXY_TOOL_KEY" command tool "$@"; }`. Look up which variables and fields the tool reads in its docs; do not guess. |

Verify every key with `curl -s "$CLIPROXY_BASE_URL/v1/models" -H "Authorization: Bearer $(cat ~/.config/cliproxy/<harness>.key)"` (expects a JSON model list), send a one-line prompt from each configured harness, and confirm each key shows up under API keys on the dashboard.

Claude subscriptions are intended for Claude Code. Routing them through other harnesses works through the hub but raises the risk of account action, so prefer non-Claude models in other harnesses when a choice exists.

The `cliproxy/` package (local Docker CLIProxyAPIPlus, Codex-only) is superseded by the hub; do not install it on new machines.

## Code Style Guidelines

### Shell Scripts (install.sh)
- Use `#!/usr/bin/env bash` shebang
- Enable strict error handling with `set -e`, `set -E`, `trap`
- Use meaningful variable names with underscores
- Color output using ANSI codes for better UX
- Provide clear error messages and exit codes

### Lua Configuration (nvim/)
- Follow LazyVim patterns and structure
- Use meaningful module names matching file paths
- Comment decisions with stylua ignore for formatting
- Use proper module returns and function definitions
- Keep plugin configurations self-contained

### General Configuration
- Maintain consistent indentation (2 spaces for Lua, standard for others)
- Use descriptive filenames following tool conventions
- Organize configurations by tool in separate directories
- Backup existing configs before overwriting

### Error Handling
- Provide helpful error messages with color-coded output
- Use proper exit codes (0 for success, 1 for failure)
- Implement graceful fallbacks for missing dependencies
- Log operations for debugging with VERBOSE=1

### Naming Conventions
- Directories: Use tool names (nvim/, zsh/, tmux/, starship/)
- Configuration files: Follow tool defaults (.zshrc, .tmux.conf)
- Variables: snake_case for shell, camelCase where appropriate for Lua