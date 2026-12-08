---
name: agy
description: "Delegate a task to Google's Antigravity CLI (agy) as a subagent: Gemini 4 (Hydrogen, Neon, Carbon) and the Claude models of the user's Google AI plan, run by agy's own harness and tools in the current repo. Use for a second-vendor review or opinion, an independent implementation, or when the user asks for Gemini, agy or Antigravity."
---

# agy as a subagent

`agy` is Google's Antigravity CLI. Each machine runs its own copy (`~/.local/bin/agy`), signed in with the user's Google account. The hub also serves the account's Gemini models, running the hub host's own agy (see the **cliproxy-hub** skill); this skill is for running agy here, with its own tools.

## Terms

The user's setup runs the unmodified `agy` everywhere: as a subagent or tool from another harness, headless (`agy -p`), over ACP, and as one turn per request behind the hub. Do not read, copy or reuse agy's OAuth tokens outside agy, and do not share or pool the plan across people.

Hand agy whole tasks and let it work with its own tools. Through the hub it answers as a model (tools denied); for work that should edit files or run commands, use the subagent forms below instead.

## Run a task

In OMP, call the `agy` tool (`omp/agent/extensions/agy.ts`) instead of the command below: it takes `task`, optional `model` and `effort`, follows the session's thinking level when no effort is given, clamps it to what the model offers, and resumes with `conversation`. Elsewhere, run agy from the repository the task is about; agy works on the current directory.

```bash
agy --model gemini-4-hydrogen --effort high --dangerously-skip-permissions --output-format json \
  -p "Read .agy-brief.md in this repository and follow it."
```

- Model: a base id from `agy models`, without the effort suffix. `agy models` lists one line per effort (`gemini-4-hydrogen-high`); pass the base id and choose the effort with `--effort`.
- Effort: `low`, `medium`, `high`, `xhigh` (some models also take `max`). agy rejects an effort the model does not offer and names the ones it does.
- Brief: write anything longer than a few lines to a file in the repository (for example `.agy-brief.md`, deleted afterwards) and point the prompt at it. Put flags before `-p`: `-p` takes the next argument as the prompt. agy cannot read `local://`, `agent://` or `skill://` URLs; copy what it needs into the brief.
- Permissions: headless mode cannot prompt, so without `--dangerously-skip-permissions` every command is denied and agy returns an empty answer with `denied_actions`. For a review that must not change files, say so in the brief and check `git status` afterwards.
- Output: one JSON object. `response` is agy's answer; `status` is `SUCCESS` or `ERROR` with `error`; `conversation_id` resumes the same conversation with `--conversation <id>`.
- A turn takes as long as the task does; give the command a long timeout or run it in the background.

## Models

`agy models` shows what the user's plan offers. As of December 2026:

| Base id | What it is | Efforts |
| --- | --- | --- |
| `gemini-4-hydrogen` | Gemini 4 Hydrogen, Google's strongest coding model | low to xhigh |
| `gemini-4-neon` | Gemini 4 Neon | low to xhigh |
| `gemini-4-carbon` | Gemini 4 Carbon, faster | low to high |
| `claude-opus-5-5`, `claude-sonnet-5-5` | Claude through the Google plan | low to high |

## Setup

- Install: `curl -fsSL https://antigravity.google/cli/install.sh | bash` (the dotfiles installer does this without editing shell profiles).
- Sign in once per machine: run `agy` in a terminal and pick Google sign-in. `agy models` fails until it is signed in.
- Quota: `agy usage`. Every machine and every parallel run draws from the same plan quota.
- Updates: `agy update`. The hub host updates its copy daily.
- ACP clients (Zed, JetBrains, Android Studio, other ACP hosts) start `agy acp`; that is the same agent with an editor UI.
