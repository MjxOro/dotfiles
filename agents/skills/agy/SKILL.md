---
name: agy
description: "Talk to Google's Antigravity CLI (agy) as a terminal agent through the CLIProxyAPI hub (/v1/agy) or locally: Gemini 4 (Hydrogen, Neon, Carbon) and the Claude models of the user's Google AI plan, run by agy's own harness and tools with native persistent conversations and warm prompt caching. Use for a second-vendor review or opinion, an independent implementation, back-and-forth collaboration with Gemini, or when the user asks for Gemini, agy or Antigravity."
---

# agy as a terminal agent (hub-first, auth once)

`agy` is Google's Antigravity CLI. Instead of signing into Google on every device or routing `agy` as a raw model proxy (which fights host history management and breaks prompt caching), `agy` runs unmodified on the hub host behind `/v1/agy/*` (authenticated with this machine's existing `CLIPROXY_API_KEY`). Any harness on any device discovers it, opens a persistent session, talks back and forth, and pulls edits back as a git patch.

## Terms

Unmodified `agy` runs with its own tools and native `--conversation <id>` persistence, invoked as a tool or subagent from another harness (explicitly permitted by Google Antigravity Terms §6). Never copy or reuse `agy`'s OAuth tokens outside `agy`, and never share the plan across people.

## Discovery & back-and-forth workflow

### In OMP
Use the `agy` tool (`omp/agent/extensions/agy.ts`). It discovers `/v1/agy` on the hub automatically (falling back to local `agy` if the hub is unreachable; override with `AGY_MODE=hub|local`):

- Discover hub status, models, quota, and open sessions: `agy(action="status")` or `agy(action="sessions")`
- Start a task: `agy(task="Review auth.go for race conditions", model="gemini-4-hydrogen", effort="high")`
  - On the hub host, `agy` works directly in the current directory (`workspace_kind: "host"`).
  - On any other machine, `agy` creates a managed workspace on the hub and uploads the current git repo snapshot automatically (`sync: false` for an empty workspace).
  - The footer prints `[hub agy · session <id> · <model> (<effort>) · cache <N>%]`.
- Continue back and forth (same `agy` conversation, warm cache): `agy(session="<id>", task="Now patch the race in TokenStore and add a test.")`
- Inspect or apply `agy`'s edits from a remote machine: `agy(action="diff", session="<id>")`, `agy(action="pull", session="<id>")`, `agy(action="close", session="<id>")`.

### In Claude Code, Codex, OmO, Kimi, Hermes, or a terminal
Use `hub-agy` (linked at `~/.local/bin/hub-agy` by `./install.sh`, reads `CLIPROXY_API_KEY` or `~/.config/cliproxy/api-key`):

```bash
hub-agy status                                          # discover hub agy, models, quota, sessions
hub-agy start --model gemini-4-neon --effort high "Audit src/auth.ts"
hub-agy say <session_id> "Fix issue #2 and run the tests"
hub-agy diff <session_id>                               # inspect unified diff
hub-agy pull <session_id>                               # git apply into local repo
hub-agy close <session_id>                              # delete session & managed workspace
hub-agy chat [--model gemini-4-hydrogen] [<session_id>] # interactive REPL (/diff /pull /status /exit)
```

- Pass `-` as the prompt to read a longer brief from stdin (`hub-agy start - < brief.md`).
- Pass `--stream` to stream `agy`'s answer live, or `--json` for machine-readable output.
- `agy` cannot read `local://`, `agent://`, or `skill://` URLs: paste any needed context into the prompt or workspace files.

### Local `agy` fallback
When offline or running `agy` locally without the hub:

```bash
agy --model gemini-4-hydrogen --effort high --dangerously-skip-permissions --output-format json \
  -p "Read .agy-brief.md in this repository and follow it."
```

Resume locally with `--conversation <conversation_id>` from the JSON output.

## Models

Run `hub-agy models` (or `agy models` locally) for the live list. Typical base IDs (pass base ID + `--effort`):

| Base id | What it is | Efforts |
| --- | --- | --- |
| `gemini-4-hydrogen` | Gemini 4 Hydrogen, Google's strongest coding model | low to xhigh |
| `gemini-4-neon` | Gemini 4 Neon | low to xhigh |
| `gemini-4-carbon` | Gemini 4 Carbon, faster | low to high |
| `claude-opus-5-5`, `claude-sonnet-5-5` | Claude through the Google plan | low to high |

## Setup

- **Hub sign-in (once for all devices):** sign in on the hub dashboard (`https://cliproxy.risktozero.sh/hub.html`, Subscriptions → Google). `cliproxy-agent-login` runs `agy` on the hub host; no Google login is needed on laptops or workstations.
- **Per-device auth:** `~/.config/cliproxy/api-key` (same key every harness already uses for the hub).
- **Updates:** the hub host updates `agy` daily (`cliproxy-agent-update@agy.timer`).