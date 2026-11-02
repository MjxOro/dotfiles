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
- Key: one API key per machine, named after the host, created at `https://cliproxy.risktozero.sh/hub.html` (Google sign-in, `mattheweoro@gmail.com` only). Every harness on that machine uses it.
- Subscriptions (Claude, ChatGPT/Codex, Kimi) are signed in only on the hub dashboard. Do not log a harness into a subscription directly: refresh tokens are single-use, so a second login on a machine fights the hub's and signs one of them out.
- The key lives only in `zsh/secrets.zsh` (gitignored), under hub-specific names; list the names (without values) in `zsh/secrets.example.zsh`:

  ```sh
  export CLIPROXY_BASE_URL="https://cliproxy.risktozero.sh"
  export CLIPROXY_API_KEY="<key from the dashboard>"
  ```

- Never export the generic `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_BASE_URL` or `OPENAI_API_KEY` globally. Many tools read them at once: OMP falls back to them for its own providers, and the Hermes Claude-subscription plugin rejects every request while they are set. Each harness gets the hub through its own config instead.
- Tracked configs (`claude/.claude/settings.json`, `codex/.codex/config.toml`, `omp/agent/models.yml`) reference `CLIPROXY_API_KEY` and never contain the key.

### Hook up every installed harness
When setting up or auditing a machine, detect installed harnesses (`command -v claude codex omp omo kimi amp opencode droid hermes`), back up each config before editing, point each at the hub, and report which were configured and which were skipped.

| Harness | Configuration |
| --- | --- |
| Claude Code | `claude/.claude/settings.json`: `"env": {"ANTHROPIC_BASE_URL": "https://cliproxy.risktozero.sh"}` and `"apiKeyHelper": "printf %s \"$CLIPROXY_API_KEY\""`. Settings `env` applies only to Claude Code. |
| Codex | `codex/.codex/config.toml`: top-level `model_provider = "cliproxy"` and `[model_providers.cliproxy]` with `name = "CLIProxyAPI"`, `base_url = "https://cliproxy.risktozero.sh/v1"`, `wire_api = "responses"`, `env_key = "CLIPROXY_API_KEY"`, `requires_openai_auth = false`, `supports_websockets = true`. |
| OMP | A separate `cliproxy` provider in `omp/agent/models.yml` with the hub `baseUrl` and `apiKey: CLIPROXY_API_KEY` (the variable name). Leave the built-in `anthropic`/`openai` providers alone. Take `api`, `auth` and discovery fields from `omp://models.md`. |
| OmO | Local files, not in this repo. `~/.omo/agent/models.json`: a separate `cliproxy` provider with `"baseUrl": "https://cliproxy.risktozero.sh"`, `"api": "anthropic-messages"`, `"apiKey": "$CLIPROXY_API_KEY"` (the `$` is required; a bare name is a literal) and `models` entries for the Claude ids the hub serves. `~/.omo/agent/settings.json`: `"defaultProvider": "cliproxy"`. `~/.omo/omo.jsonc`: model refs `cliproxy/<model>` instead of `anthropic-subscription/...`. |
| Others (Kimi Code, Amp, opencode, Droid, Hermes, ...) | The tool's own custom-provider setting with the hub URL (Anthropic at the root, OpenAI at `/v1`) and `CLIPROXY_API_KEY`. If a tool only reads the generic variables, wrap that one command in `zsh/aliases.zsh`, e.g. `tool() { OPENAI_BASE_URL="$CLIPROXY_BASE_URL/v1" OPENAI_API_KEY="$CLIPROXY_API_KEY" command tool "$@"; }`. Check the tool's docs for field names; do not guess. |

Processes not started from zsh (systemd units, launchd agents, GUI apps) need `CLIPROXY_API_KEY` in their own environment file.

Verify with `curl -s "$CLIPROXY_BASE_URL/v1/models" -H "Authorization: Bearer $CLIPROXY_API_KEY"` (expects a JSON model list), then send a one-line prompt from each configured harness.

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