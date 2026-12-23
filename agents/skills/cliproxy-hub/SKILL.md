---
name: cliproxy-hub
description: "Model access through the self-hosted CLIProxyAPI hub (cliproxy.risktozero.sh). Use when setting up or auditing a machine, pointing a coding agent (Claude Code, Codex, OMP, OmO, Kimi, Hermes, ...) at the hub, handling the per-machine hub key, or debugging hub auth (401s, missing models)."
---

# CLIProxyAPI hub

Every machine set up from the dotfiles reaches models through the hub instead of logging each agent into provider subscriptions.

- Endpoint: `https://cliproxy.risktozero.sh` (Anthropic API at the root, OpenAI-compatible API at `/v1`). Source and deployment: `~/projects/CLIProxyAPI` on the home server (`deploy/hub/README.md`).
- Models: the Claude subscriptions signed in on the hub, OpenGateway's DeepSeek models (`deepseek/deepseek-v4.1-flash-ultrafast`, `deepseek/deepseek-v4.1-flash-eco`, `deepseek/deepseek-flash`, `deepseek/deepseek-v4-pro`), Meta Muse (`muse-*`), and Vercel AI Gateway (`vercel/<provider>/<model>`, auto-discovered from `https://ai-gateway.vercel.sh/v1/models` once a Vercel AI Gateway key is added on the dashboard under Subscriptions → Vercel AI Gateway key). Both API formats work for every model.
- OpenGateway DeepSeek auto-sync: `CLIProxyAPI` runs a background auto-sync worker that refreshes active `deepseek/*` models every 30 minutes from `https://apis.opengateway.ai/v1/models` along with live release badges from `https://opengateway.ai/models`. It publishes live `metadata.display_name`, `context_window`, `max_output_tokens`, `input_modalities`, and list `pricing` on `/v1/models`, auto-hides deprecated models (such as `deepseek/deepseek-v4-flash`), and keeps hidden backwards-compatible versioned and legacy aliases routable.
- Google AI Ultra plan models (`gemini-ultra-omp/helium`, `gemini-ultra-omp/hydrogen`, `gemini-ultra-omp/neon`, `gemini-ultra-omp/carbon`, `gemini-ultra-omp/3.5-flash-lite`, aliased from the plan's bare ids `gemini-helium`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.5-flash-lite`) come from the hub's own `google-ai-ultra` OAuth login (Subscriptions → Google AI Ultra (Gemini)). Sign in once on the hub; every machine's OMP uses the `gemini-ultra-omp/*` ids through the `cliproxy` provider (the hub advertises each model's effort ladder and limits in `/v1/models` metadata; dotfiles pin Anthropic adaptive-thinking mode and list prices in `modelOverrides`). Keep them distinct from `agy/*`, which runs through host agy on the hub box. Do not run `/login google-ai-ultra` on individual machines: that grant is device-bound (DPoP key never leaves the machine, 7 days) and OMP excludes it from its auth-broker, so it cannot be shared.
- Google AI plan models (`agy/gemini-4-hydrogen`, `agy/gemini-4-neon`, `agy/gemini-4-carbon`, `agy/claude-opus-5-5`, `agy/claude-sonnet-5-5`, the `agy/gemini-pro-orchestrator*` models) ride the hub through the native `agy-host` executor, which routes `/v1/messages`, `/v1/chat/completions`, and `/v1/responses` into persistent host `/v1/agy` sessions (`--mode auto --dangerously-skip-permissions`) keyed 1:1 by harness session ID with warm cache, multimodal media attachment support (`text`, `image`, `audio`, `video`), tool-step progress streaming, last-step context usage reporting, and automatic idle cleanup. One entry per model, never one per effort level: set the reasoning level in the agent (OMP's thinking level, Claude Code's effort, Codex's reasoning effort), which becomes `agy --effort`.
- Key: one API key per machine, named after the host, created at `https://cliproxy.risktozero.sh/hub.html` (Google sign-in, `mattheweoro@gmail.com` only). Every agent on that machine uses it.
- Subscriptions (Claude, ChatGPT/Codex, Kimi) are signed in only on the hub dashboard. Do not log an agent into a subscription directly: refresh tokens are single-use, so a second login on a machine fights the hub's and signs one of them out.
- The key lives in `~/.config/cliproxy/api-key` (directory 700, file 600), outside every repo. `./install.sh` asks for it when the file is missing. Agents read that file directly, so sessions started outside zsh (herdr, tern, services, GUI apps) authenticate too. The tracked `zsh/cliproxy.zsh` derives `CLIPROXY_BASE_URL` and `CLIPROXY_API_KEY` from it for scripts and env-only tools.
- Never export the generic `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_BASE_URL` or `OPENAI_API_KEY` globally: OMP falls back to them for its own providers, and the Hermes Claude-subscription plugin rejects every request while they are set. The repo checks (`installer/repo_test.go`) fail on such exports.
- Tracked configs read the key file or `CLIPROXY_API_KEY` and never contain the key; the repo checks fail if the key appears in a tracked file.

## Which provider serves a model

The id prefix decides the route. Display names in every agent's picker are `<label> · <model>`, so billing and provider stay visible when a phone cuts the name. Do not use a colon: OMP drops a leading `Label: ` from model names.

| ID prefix | Label | Billing | Served by |
|---|---|---|---|
| `claude-` | `Sub Claude` | Subscription | Claude subscriptions signed in on the hub |
| `agy/` | `Sub agy` | Subscription | Google AI plan through the host's Antigravity CLI |
| `gemini-ultra-omp/` | `Sub Ultra` | Subscription | Google AI Ultra login on the hub |
| `stencil/` | `Sub OMP Pass` | Subscription | OMP Pass (Stencil Cloud), 5-hour and weekly allowance |
| `muse-` | `PAYG Meta` | Pay as you go | Meta API key |
| `deepseek/` | `PAYG OpenGW` | Pay as you go | OpenGateway |
| `openrouter/` | `PAYG OpenRtr` | Pay as you go | OpenRouter |
| `fireworks/` | `Sub Nexus` | Subscription | Fireworks Nexus personal plan, rolling 5-hour allowance |

- `Sub`: flat fee with usage limits. Prices shown next to these models are list prices, not charges.
- `PAYG`: every token is charged.

Defaults go to the Google plan first (`gemini-ultra-omp/neon`, then `agy/gemini-4-neon`), then DeepSeek for fast work. Never make Opus a default, a role or a fallback: the Claude subscription's limit is too small, so it runs only when the user picks it. Do not make `agy/*` the default in a config shared between machines: it runs on the hub box and works on that box's files.

`claude-opus-5-6` is Opus 5.6 on the subscription; `claude-opus-5-5` stays selectable. Do not use `stencil/anthropic/claude-opus-5-6` in its place: OMP Pass only serves it to the omp CLI's own sign-in, so the hub returns 503.

## Hook up every installed agent

Detect installed agents (`command -v claude codex omp omo kimi amp opencode droid hermes`), back up each config before editing, point each at the hub, and report which were configured and which were skipped.

| Agent | Configuration |
| --- | --- |
| Claude Code | `claude/.claude/settings.json`: `"env": {"ANTHROPIC_BASE_URL": "https://cliproxy.risktozero.sh"}` and `"apiKeyHelper": "cat \"$HOME/.config/cliproxy/api-key\""`. Settings `env` applies only to Claude Code. |
| Codex | `codex/.codex/config.toml` defines `[model_providers.cliproxy]` (`base_url = "https://cliproxy.risktozero.sh/v1"`, `wire_api = "responses"`, `env_key = "CLIPROXY_API_KEY"`, `requires_openai_auth = false`) while keeping the default `gpt-6.1-sol` provider intact until a ChatGPT/Codex subscription is signed in on the hub. `codex/.codex/agy.config.toml` adds a v2 profile (`codex -p agy`, default `agy/gemini-4-neon`) so Codex can run any `agy/*` model via the hub. Codex reads only environment variables (`env_key`), so a Codex session started outside zsh needs `CLIPROXY_API_KEY` in its own environment. |
| OMP | A separate `cliproxy` provider in `omp/agent/models.yml` with `baseUrl: https://cliproxy.risktozero.sh`, `api: anthropic-messages`, `apiKey: '!cat "$HOME/.config/cliproxy/api-key"'` and `discovery.type: openai-models-list`; every `modelRoles` entry in `omp/agent/config.yml` uses `cliproxy/<model>`. A bare variable name would be sent literally when the variable is unset. Leave the built-in `anthropic`/`openai` providers alone. Take `api`, `auth` and discovery fields from `omp://models.md`. |
| OmO | Tracked in dotfiles (`omo/omo.jsonc`, `omo/agent/settings.json`, `omo/agent/models.json`) and file-linked into `~/.omo/` by `./install.sh`, leaving local runtime/auth untouched. `omo/agent/models.json` defines a separate `cliproxy` provider with `"baseUrl": "https://cliproxy.risktozero.sh"`, `"api": "anthropic-messages"`, `"apiKey": "!cat \"$HOME/.config/cliproxy/api-key\""`, and `models` entries covering Claude, `agy/*`, DeepSeek, and Meta Muse models. `omo/agent/settings.json` sets `"defaultProvider": "cliproxy"`, and `omo/omo.jsonc` uses `cliproxy/<model>` refs. |
| OpenCode | Tracked in `opencode/opencode.json` (linked to `~/.config/opencode/opencode.json`) with a `cliproxy` provider (`@ai-sdk/anthropic`, `baseURL: "https://cliproxy.risktozero.sh/v1"`, `apiKey: "{env:CLIPROXY_API_KEY}"`). |
| Factory Droid | Tracked in `factory/settings.json` (linked to `~/.factory/settings.json`) with `customModels` using `provider: "anthropic"`, `baseUrl: "https://cliproxy.risktozero.sh"`, and `apiKey: "${CLIPROXY_API_KEY}"`. |
| Hermes | Only on hosts where Hermes is separately installed (`macmini` runs OMP, not Hermes). Configure `providers.cliproxy` in `~/.hermes/config.yaml` (`api: https://cliproxy.risktozero.sh/v1`, `key_env: CLIPROXY_API_KEY`, `transport: openai_chat`; reads `CLIPROXY_API_KEY` from `~/.hermes/.env` or the shell). |
| Others (Kimi Code, Amp, ...) | The tool's own custom-provider setting with the hub URL (Anthropic at the root, OpenAI at `/v1`) and `CLIPROXY_API_KEY`. If a tool only reads the generic variables, wrap that one command in `zsh/aliases.zsh`, e.g. `tool() { OPENAI_BASE_URL="$CLIPROXY_BASE_URL/v1" OPENAI_API_KEY="$CLIPROXY_API_KEY" command tool "$@"; }`. Check the tool's docs for field names; do not guess. |

Verify with `curl -s "$CLIPROXY_BASE_URL/v1/models" -H "Authorization: Bearer $CLIPROXY_API_KEY"` (expects a JSON model list), then send a one-line prompt from each configured agent.

## Session costs

Most hub models do not publish prices in `/v1/models` or `usage.cost` (OpenGateway DeepSeek models publish live list `pricing` on `/v1/models` via the auto-sync worker), and installed harnesses still maintain client-side fallback costs at list price (USD per 1M tokens):

- **OMP:** `providers.cliproxy.modelOverrides.<id>.cost` in `omp/agent/models.yml` (`openai-models-list` discovery defaults every model to $0, which hides the status-line cost segment). When adding a new hub model, add its `cost` override and a `name` starting with its route label there, then run `omp models refresh`.
- **Claude Code:** computes `cost.total_cost_usd` client-side at list price for Claude IDs and displays it through `claude/.claude/statusline.sh` (wired via `statusLine` in `claude/.claude/settings.json`). Unknown non-Claude IDs (`agy/*`, `deepseek/*`) fall back to the Opus rate unless `/etc/claude-code/managed-settings.json` (macOS: `/Library/Application Support/ClaudeCode/managed-settings.json`) sets `modelPricing.overrides`.
- **OmO:** `providers.cliproxy.models[].cost` in `omo/agent/models.json` (linked to `~/.omo/agent/models.json`).
- **Codex and Kimi Code:** no custom-provider cost configuration or proxy cost display exists.

Claude subscriptions are intended for Claude Code. Routing them through other agents works through the hub but raises the risk of account action, so prefer non-Claude models in other agents when a choice exists.

The `cliproxy/` package (local Docker CLIProxyAPIPlus, Codex-only) is superseded by the hub; do not install it on new machines.
