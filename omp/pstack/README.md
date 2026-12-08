# pstack for OMP

This folder adapts [pstack](https://github.com/cursor/plugins/tree/main/pstack), Lauren Tan's (@poteto) agent workflow, to OMP and herdr. Upstream targets Cursor. This copy maps every Cursor feature to OMP or herdr, or names what has no equivalent.

Start with [GUIDE.md](./GUIDE.md): her philosophy, how the flow works, and how to use it day to day. This file is the reference for files, settings, models and maintenance.

## Files

| Path | Purpose | Edit by hand? |
|---|---|---|
| `upstream/` | Vendored skills, guide and README from `cursor/plugins` (`UPSTREAM` records the commit). | No. Run `sync.sh`. |
| `GUIDE.md` | Philosophy, how the flow maps to your setup, prompts, skill cheat sheet. | Yes |
| `ADAPTER.md` | Maps Cursor names to OMP: `Task` to the `task` tool, cloud agents to isolated subagents or herdr workers, model slugs to `cliproxy/...`. Every wrapped skill points here. | Yes |
| `models.md` | Per-role models, the OMP equivalent of `pstack-models.mdc`. `/skill:setup-pstack` rewrites it. | Yes |
| `herdr-worker.sh` | Starts a long-lived worker: a herdr worktree and workspace running omp, which reports to the coordinator's `agent://<pid>`. | Yes |
| `sync.sh` | Re-vendors upstream and regenerates the two agents. | Yes |

Settings in `../agent/config.yml`:

- `skills.customDirectories` loads `upstream/skills`. Most pstack skills are hidden from the model's catalog and run only when you type them.
- `task.perCallModel: on` lets a skill choose a model per subagent. A model passes only when it is a `modelRoles` value, which is why `pstack_deepseek` exists. Gemini needs no grant: its lane runs the `agy` agent (`../agent/agents/agy.md`), which hands the task to Google's Antigravity CLI on this machine.
- `task.maxRecursionDepth: 2` lets a delegate run its own swarm or arena.
- `task.isolation`: a task item with `isolated: true` gets a copy-on-write checkout. Its commits come back as branch `omp/task/<id>` and are not applied to your checkout.

## herdr workers

Usage: `herdr-worker.sh <name> --brief FILE [--base REF] [--cwd REPO] [--model SEL] [--thinking LEVEL] [--coordinator PID]`. It must run inside a herdr pane (`HERDR_ENV=1`); outside herdr, use an `isolated: true` task subagent instead. When to pick a worker over a task subagent is in [GUIDE.md](./GUIDE.md#short-jobs-vs-long-lived-workers).

Steer a worker by writing to its `agent://<pid>`. `agent://peers?all` lists workers by worktree path. Close one with `herdr worktree remove --workspace <id>`.

The launcher does not use `herdr agent start`. Your panes run inside `herdr-hc-shell` (herdr-core), so herdr never sees the agent in a pane and rejects `agent start` with `agent_pane_busy`. Tested on herdr 0.9.5.

## Models

`models.md` defaults: code, prose and judgment on Opus 5.5 xhigh. Swarm workers on Opus 5.5 high. Review and arena panels mix Opus 5.5, Gemini 4 Hydrogen and DeepSeek V4 Pro, because pstack relies on different vendors to catch different bugs. Gemini runs as an `agy` subagent with agy's own tools; Google's Antigravity terms allow that and forbid serving agy as a plain model, so the hub no longer lists Gemini. Upstream's panel also has Fable 5.2, which the hub's Claude subscriptions cannot run without usage credits; add it back to `models.md` once they can. Change roles with `/skill:setup-pstack`.

## Not ported

| Cursor feature | Status |
|---|---|
| Cloud agents (a VM per agent) | Replaced by herdr worktrees on this machine. |
| `/loop`, Automations, routines | No wake loop. The overnight playbooks run as long as the session keeps going. |
| Benny (Slack triage, then repro, then fix) | Not installed. It needs a listener that starts a session for each Slack message. |
| Bugbot | Bugbot comments are treated as ordinary PR review threads. |
| `cursor-team-kit` (`deslop`, `control-ui`, `control-cli`) | Replaced with `unslop` + `no-comments`, the `agent-browser` skill, and `bash` with a PTY. |

## Slack

Lauren's bots read Slack issue threads and answer with `/poteto-mode repro this ... show me a video`. Two levels:

1. Read access. Add a Slack MCP server to `../agent/mcp.json`. The OMP doc `omp://mcp-config.md` has a Slack example: `"type": "http"`, `"url": "https://mcp.slack.com/mcp"`, plus `oauth` with your Slack app's client ID and secret. With it, a coordinator can read a pasted thread link, and `/skill:why` searches team chat as one of its sources.
2. Slack-triggered runs, like Benny. These need a small service that receives Slack events and starts `omp -p "/skill:poteto-mode ..."` (or a herdr worker) per thread, then posts the result back. Build this after the Slack app exists.

## Update

```bash
~/.omp/pstack/sync.sh          # latest main
~/.omp/pstack/sync.sh <sha>    # pin a commit
```

The script fails loudly if upstream changes the wording it rewrites. Review `git diff omp/` before you commit.
