# pstack in OMP

pstack skills use Cursor names. In OMP, read this file once per session, then map each Cursor name in a skill with the tables below. This file replaces `docs/harness/claude-code.md`, so ignore Claude Code names such as `Agent`, `TodoWrite`, `isolation: "worktree"` and `/pstack:<name>`.

`<pstack>` means `~/.omp/pstack/upstream`, the folder that holds `skills/`, `docs/guide/`, `README.md` and `UPSTREAM`. If a Cursor field has no row, drop it and say so. Never pass a field or value the tool schema rejects.

## Tools

| Cursor | OMP |
| --- | --- |
| `Task` | The `task` tool. One call is `{ context, tasks: [...] }` with one subagent per item. Every item needs `task` and `solutionSpace`, and may set `name`, `agent`, `model` and `isolated`. Items in one call start in parallel, so "spawn all N in one message" is one call with N items. |
| `AskQuestion` | The `ask` tool. Subagents never ask; `worker.md` already says so. |
| Open a todolist, or copy steps into the todolist tool | The `todo` tool. `init` with the playbook steps as items, copied verbatim. |
| Run another pstack skill (`/name` or "the **name** skill") | `read` `skill://<name>`, which is `<pstack>/skills/<name>/SKILL.md`, and follow it. Most pstack skills are hidden from the skill catalog but still resolve. When you tell the user to type one, write `/skill:<name>`. |
| `Grep`, `Glob` | `grep`, `glob`. |
| A built-in PR tool, review threads, CI | `bash` with `gh`. |
| `control-ui` from `cursor-team-kit` | The `agent-browser` skill, or the eval `browser` namespace. |
| `control-cli` from `cursor-team-kit` | `bash` with `pty: true`. |
| `/deslop` from `cursor-team-kit` | Not installed. Run the **unslop** skill on prose and **no-comments** on the diff instead, and say so. |
| Commit | Follow the session's commit instructions when it gives them (the eval `commit` namespace); otherwise `git`. |

## Subagent fields

| Cursor | OMP |
| --- | --- |
| `subagent_type: generalPurpose` | Omit `agent`. The bundled `task` agent runs. |
| `subagent_type: "poteto-agent"`, `"comment-sicko"` | `agent: "poteto-agent"`, `agent: "comment-sicko"`. Both live in `~/.omp/agent/agents/`. |
| `readonly: true` | Omit `agent`, and the brief says "do not edit files". Check `git status` afterward. Use `agent: "scout"` only for a pure file search: scout has no `bash`, so it cannot run `git log` or `gh`. |
| `readonly: false` | Omit. Subagents keep the session's MCP servers either way. |
| `environment: "cloud"` | `isolated: true` on a task item. The worker gets its own copy-on-write checkout. Its commits come back as branch `omp/task/<id>` and are not applied to your checkout (`task.isolation.merge: branch`, `task.isolation.apply: false`). You review that branch, push it, and open the PR. Name the base commit in the brief. For work that outlives one task call, see Long-lived workers below. |
| `environment: "local"` | Omit `isolated`. The worker shares your checkout, so give parallel local writers disjoint files. |
| `cloud_base_branch: <b>` | `isolated: true`, and the brief tells the worker to `git checkout <b>` first. |
| `run_in_background: true` | Omit. Every spawn is asynchronous and its result arrives on its own. Call `wait` only when nothing else is left to do. |
| `resume` | `write` the follow-up to `agent://<id>`. It wakes or revives that agent with its checkout and state. A fresh agent is still the default, per the Subagents section of **poteto-mode**. |
| `file_attachments` | List the paths in the brief. Put a large payload in `local://<name>.md` and pass that URL. |
| A worker's report | Arrives as the task result. Reread it with `read agent://<id>`. |
| A Project worker, an Autopilot PR owner, any worker that should outlive this turn | A long-lived worker. See Long-lived workers below. |
| A Project coordinator | This session, started with `/skill:poteto-mode`, in a herdr pane. |

Subagents may spawn one more generation (`task.maxRecursionDepth: 2`), so a `poteto-agent` can run **arena** or **swarm** itself.

## Long-lived workers

A task subagent lives inside this session and dies with it. When the work is a PR you will babysit for hours, or the operator should be able to watch and steer the worker, start a long-lived worker instead. Each one is a separate omp session in its own git worktree and its own herdr workspace.

1. Write the brief to a file: goal, base, scope, the bar, how to verify, what to report.
2. Run `~/.omp/pstack/herdr-worker.sh <name> --brief <file> --base <ref>`. Add `--model cliproxy/<id>` and `--thinking <level>` from the role's line in `models.md`. It prints JSON with `branch`, `path`, `workspace` and `pane`. It needs `HERDR_ENV=1`; outside herdr, use `isolated: true` on a task item instead.
3. End the turn. The worker writes its report to your `agent://<pid>`, and that message starts your next turn. Never poll the pane.
4. To steer a worker, `write` to its `agent://<pid>`. `read agent://peers?all` lists it under its worktree path. To watch it, `herdr pane read <pane> --source recent-unwrapped`.
5. Review its branch like any delegate's diff. When the branch is merged or dropped, close the worker with `herdr worktree remove --workspace <workspace>`.

Workers launched this way are omp sessions, so they load pstack, `models.md` and this adapter on their own. `herdr agent start` and `herdr agent prompt` do not work here: the panes run inside herdr-core shells, so herdr never detects the agent. `herdr-worker.sh` launches with `pane run` and reports through omp messaging for that reason.

## Models

| Cursor | OMP |
| --- | --- |
| The `pstack-models.mdc` rule, `~/.cursor/rules/pstack-models.mdc` | `~/.omp/pstack/models.md`. Read it before your first spawn. Its role lines and labels match the Cursor rule. If the file or a role's line is missing, map the skill's default slug with the next row. |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh-fast` | `model: "cliproxy/claude-<family>-<version>:<effort>"`, such as `cliproxy/claude-opus-5-5:xhigh`. Drop `-fast`; OMP has no fast variant. |
| `gemini-4-neon-<effort>`, any `gemini-*` slug | `agy/gemini-4-hydrogen:<effort>`. Gemini runs through Google's Antigravity CLI on this machine, not the hub. |
| A role value `agy/<id>:<effort>` | A task item with `agent: "agy"` and no `model`. Start its `task` with the line `agy model: <id>, effort: <effort>`. The `agy` agent hands the whole brief to agy, which works in the item's checkout with its own tools, and returns agy's answer. A brief for agy is self-contained: agy cannot read `local://` or `agent://` URLs unless the relay copies them in, so name every file by path. |
| A `grok-*` or `gpt-*` slug | The same role's value in `models.md`. With no line, omit `model` and say so. |
| `auto` or `inherit-parent` | Omit `model`, and omit `agent` too, because `poteto-agent` pins Opus 5.5 xhigh. |
| A role value `<model> <effort>` | `cliproxy/<model>:<effort>`. |
| Effort ladder | Claude takes `minimal`, `low`, `medium`, `high`, `xhigh`. agy models take `low`, `medium`, `high`, `xhigh` (Gemini 4 Carbon stops at `high`; agy names a model's efforts when it rejects one). DeepSeek takes `low`, `high`, `max`: map `xhigh` and `high` to `high`, `medium` and `low` to `low`. |

`model` on a task item is one exact selector. It passes preflight only when that model is the value of a `modelRoles` entry in `~/.omp/agent/config.yml` (any effort level). A rejected selector is never passed again. Fall back to the role's line, then the calling skill's fallback, then the closest model the task tool description lists as approved. `agy/` values never go in `model`; they use `agent: "agy"`.

## setup-pstack

Follow the **setup-pstack** skill with these changes:

- Detect. The detected models are the ones `omp models cliproxy` lists that the task tool description also lists as approved, plus `agy models` (written `agy/<base id>:<effort>`, the base id without its effort suffix) when agy is signed in. A hub model without approval needs a `modelRoles` grant in `~/.omp/agent/config.yml` first; offer to add one. Write each value as `cliproxy/<id>:<effort>` or `agy/<id>:<effort>`, so the effort is the last token after `:`.
- Defaults. Map each default slug with the Models table: `claude-opus-5-5-xhigh-fast` is `cliproxy/claude-opus-5-5:xhigh`, `claude-opus-5-5-high-fast` is `cliproxy/claude-opus-5-5:high`, `claude-fable-5-2-high` is `cliproxy/claude-fable-5-2:high`, and `gemini-4-neon-xhigh` is `agy/gemini-4-hydrogen:xhigh`.
- Write. Write `~/.omp/pstack/models.md` with no frontmatter: the comment lines, the `# defaults: 3` line, the `# budget` line, and one line per role from step 5. Overwrite the whole file. It is tracked in the dotfiles repository, so say that the change shows in `git diff`.

## Paths

| Cursor | OMP |
| --- | --- |
| `.cursor/skills/` in a project | `.claude/skills/`. OMP and Claude Code both load project skills from there. |
| `~/.cursor/skills/` | `~/dotfiles/agents/skills/<name>/`, then run `~/dotfiles/agents/sync-skills.sh` to link it into every harness. |
| `~/.cursor/plugins/`, `.cursor-plugin/plugin.json` | `<pstack>`. The upstream commit and version are in `<pstack>/UPSTREAM`. |
| `.cursor/rules/*.mdc`, always-applied rules | The project's `AGENTS.md`. For a user-wide rule, `~/.omp/agent/rules/<name>.md` with `alwaysApply: true`. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists. Read the local copy and never fetch it. Give the user the URL when they need a link. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | `session://` lists this project's recent sessions, `session://<id>?detail=brief` reads one, and `history://<id>` reads a subagent. For full-text search across sessions, use the eval `archive` namespace; read `help://eval/archive` first. |

## Cursor-only features

OMP has no Cursor Automations, Bugbot, Cursor cloud agents, `/loop`, or Custom Modes. When a step needs one, put one line in your reply, `Skipped in OMP: <step>. <reason>.`, then go on to the next step. Do not stop, ask, or retry. When a later step needs what the skipped step made, leave a placeholder and name it in the line.

| Cursor | OMP |
| --- | --- |
| Cursor Automations: routines, `update_state` calls, `api2.cursor.sh/automations` webhooks, routine wakes, `SendToUser` secret requests, the benny pack | Skip with the line. |
| `/loop` | No wake command. Re-check the finish condition after each unit and keep going until it passes. While workers run, end the turn; their results start the next one. |
| Pinning `/poteto-mode` as a Custom Mode | Skip. The skill stays in the conversation once invoked. The user starts a new topic with "new task". |
| Bugbot | Bugbot comments on a GitHub PR are ordinary review threads, so triage them with `gh`. Skip a step that starts, waits for, or configures Bugbot when the PR has no Bugbot check or comment. |
| Cursor cloud agents | `environment: "cloud"` maps to `isolated: true`, and a long-lived cloud worker maps to `herdr-worker.sh`. Skip a step that needs the cloud agent itself, such as its dashboard or its own machine. |
| Grok Bot, Dr Eggbot, Cursor Projects UI | Skip with the line. |
| `/why` sources: team chat, tickets, docs, monitoring, errors, analytics | The MCP servers this session has (`~/.omp/agent/mcp.json`). A category with no server is an empty search; report it as one. |
