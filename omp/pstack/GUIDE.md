# pstack guide: Lauren's philosophy and how to run it on your setup

Read this first. [README.md](./README.md) is the reference: files, settings, models, what isn't ported, and how to update. Lauren's own guide, written for Cursor, is in [upstream/docs/guide/](./upstream/docs/guide/README.md).

## Who she is and what pstack is

Lauren Tan ([@poteto](https://x.com/poteto)) has worked on large codebases at Meta, Netflix and Cursor. She is on the React core team and works on React Compiler. pstack is the set of skills she uses every day to ship code with agents. She published it in [cursor/plugins](https://github.com/cursor/plugins/tree/main/pstack). This folder has a copy adapted to omp and herdr.

## The philosophy

Her starting point: AI writes too much slop code, and output without quality is not worth having. "If you want to go fast, go deep first." pstack aims for less code of higher quality, not more lines.

The ideas behind it:

1. **Earn trust in one agent, then run many.** Parallel agents only help when you can trust each one's work. Get a single agent to verify its own work first. "Fearless parallelism" comes after that.
2. **Proof, not claims.** "It compiles" and "tests pass" don't count as evidence. The agent checks the real thing: runs the command, walks the UI flow, reads back the stored value, compares before and after profiles. A confident reply with no evidence is a warning sign. Verification is usually the step that waits on a human, so give the agent the tools to do it itself. That is why she calls the per-project verification skill the most important piece.
3. **State the goal and how to check it, not the steps.** You describe what you want and what "done" means. The playbook supplies the method. Don't write specs and don't list skills to run. "The best spec is code." She doesn't believe in planning up front; settle open questions by building prototypes.
4. **The structure lives in playbooks, not in your prompt.** `poteto-mode` matches your request to one of 22 playbooks and copies its steps into the todo list word for word, so no step gets dropped. That is why short prompts work: you supply the intent, the playbook supplies the rigor.
5. **Small, deletable changes.** Prefer deletion and the smallest change that works. Remove dead code before adding new code. Migrate callers and delete the old API in the same change, with no compatibility shims. Fix the root cause, not the symptom.
6. **Don't block on the human.** Agents proceed on anything reversible and show you the result, and you correct course afterwards. They ask only before irreversible actions. Workers never ask you questions.
7. **Different models catch different bugs.** Reviews (`interrogate`) and design contests (`arena`) use models from several vendors on purpose.
8. **Fix the environment, not the agent.** If you correct the same mistake twice, turn it into a lint, a type, a test or a script (`/skill:correct`). A correction in chat helps only that one run.
9. **Steer with principle names.** pstack has 24 one-rule principles, such as "prove it works" or "subtract before you add". One name in a message redirects the agent more precisely than a paragraph of instructions, and the agent has to say which decision the principle changed.
10. **Your codebase is the agent's memory.** From her talk [All Code is Slop Except Mine](https://www.youtube.com/watch?v=O_zcc6Xl12g): the code is one of the largest inputs an agent reads, and agents copy whatever pattern is already there. A bad pattern in the repo gets repeated by every later agent, and code now arrives fast enough that the architecture grows on its own ("organic architecture"). So fix the repo, not the prompt: group code by feature, enforce boundaries with lint, and make the patterns worth copying.

### The 24 principles

| Group | Principles |
|---|---|
| How much to build | laziness protocol, subtract before you add, foundational thinking (data structures first), redesign from first principles, attack the premise, minimize reader load, outcome-oriented execution, experience first, exhaust the design space (2-3 prototypes), build the lever (write the tool that does or proves the work) |
| Architecture | model the domain, boundary discipline, type system discipline, make operations idempotent, migrate callers then delete legacy APIs, separate before serializing shared state |
| Verification | prove it works, fix root causes, sequence verifiable units, test behavior not implementation, explain the number |
| Delegation | guard the context window, never block on the human |
| Meta | encode lessons in structure |

Full rules: `upstream/skills/principle-*/SKILL.md`.

## How her setup works

```mermaid
flowchart TD
  U[You: /skill:poteto-mode + goal + how to check it] --> C[Coordinator: omp in a herdr pane]
  C --> P{Match a playbook}
  P --> T[Todo list = the playbook's steps, word for word]
  T --> S1[Short jobs: task subagents<br/>how / why / swarm / interrogate / arena]
  T --> S2[Long jobs: herdr-worker.sh<br/>own worktree + herdr workspace + omp]
  S1 --> R[Results come back to the coordinator]
  S2 -->|writes PASS / ISSUES / BLOCKED to agent://coordinator| R
  R --> V[Check the real result, review the diff]
  V --> O[Open PR / report back]
```

| Piece | What it does | Her setup (Cursor) | Your setup |
|---|---|---|---|
| Coordinator | Owns the task, the todo list and every subagent. Never writes code itself. | A Cursor chat or Project with `/poteto-mode` as a custom mode | omp in a herdr pane; type `/skill:poteto-mode` |
| Playbooks | 22 step lists: bug fix, feature, refactor, perf, prototype, investigation, babysit a PR, autopilot, overnight run, and more | `skills/poteto-mode/playbooks/` | same files in `upstream/` |
| `worker.md` | Rules every subagent reads first: the brief is the whole bar, never ask the human, open PRs ready for review | same | same |
| `poteto-agent` | The subagent type for delegates. It reads `poteto-mode` before working. | Cursor subagent | `omp/agent/agents/poteto-agent.md`, Opus 5.5 xhigh |
| `comment-sicko` | Read-only reviewer that strips comments and flags code that needs one to make sense | Cursor subagent | `omp/agent/agents/comment-sicko.md` |
| Isolated workers | One machine or checkout per worker, so parallel agents don't overwrite each other | Cursor cloud agents (one VM each) | `isolated: true` task subagents (own checkout), or `herdr-worker.sh` (own worktree, herdr workspace and omp, visible and steerable) |
| Model per role | Which model codes, judges and reviews | `/setup-pstack` writes a Cursor rule | `models.md`: Opus 5.5 for code; panels mix Opus 5.5 and DeepSeek V4 Pro through the cliproxy hub with Gemini 4 Hydrogen run by the `agy` agent (Google's Antigravity CLI on this machine) |
| Verification skill | A project-specific way to launch, drive and check the real app | `/create-verification-skill` | same, written to `.claude/skills/verify-<app>/` in the project |
| Long runs | Keep going until the finish condition passes | Cursor `/loop` and Automations | No wake loop in omp. The coordinator keeps going until the check passes, and herdr workers outlive the turn. |
| Slack | Bots read issue threads, reproduce bugs and reply with proof | Benny automation | Not set up yet; see README, Slack |

## The team

The team isn't a fixed list of agents that sit waiting. The coordinator hires for each task: it starts fresh agents in the roles the playbook calls for, briefs each one, and the agent goes away when its job is done. Only two of these roles have their own agent file. The rest are defined by the skill that starts them, which writes the brief and picks the model from `models.md`.

```mermaid
flowchart TD
  You --> Lead["Coordinator (lead)<br/>omp + /skill:poteto-mode<br/>plans, delegates, checks proof; never codes"]
  Lead --> Eng["Engineers: poteto-agent<br/>Opus 5.5 xhigh, one per piece of work"]
  Lead --> Owners["PR owners: herdr workers<br/>one per PR in autopilot, live for hours"]
  Lead --> Arena["arena: 3 runners, different vendors,<br/>same task; 1 judge merges the best parts"]
  Lead --> Interr["interrogate: 3 reviewers, different vendors,<br/>try to break the diff"]
  Lead --> Swarm["swarm: N workers, one slice each,<br/>one combined report"]
  Lead --> Verif["Verifiers: fresh agents that re-check<br/>a PR before it merges"]
  Lead --> Sicko["comment-sicko: comment reviewer"]
  Lead --> Scouts["omp built-ins: scout (search),<br/>reviewer, security-reviewer, vision"]
```

Why she does it this way:

- **Fresh context every time.** A new agent starts with only its brief and the rules (`worker.md`, `poteto-mode`). A long-lived persona collects stale context and drifts. `poteto-agent`'s own instructions say to spawn a fresh one per task.
- **The role is in the brief.** What a reviewer or judge should do depends on the task, so the skill that starts it (`arena`, `interrogate`, `swarm`) writes that brief each time. A fixed "reviewer persona" file would duplicate or contradict it.
- **Vendors, not personas, make the panel diverse.** Three reviewers on different model families catch different bugs. Three personas on one model mostly don't.

So you don't build or manage the team. You talk to the lead, and it staffs the job.

### Making your own agents

Add an agent when a role keeps coming back with the same instructions, tools or model, for example a verifier that always drives your app the same way or a researcher limited to read-only tools. An agent is one Markdown file:

- `omp/agent/agents/<name>.md` in this repo (linked to `~/.omp/agent/agents/`): available in every project.
- `.omp/agents/<name>.md` inside one project: only there, and it overrides a user agent with the same name.

```md
---
name: verifier
description: Proves a change works by driving the real app. Use after a delegate reports done.
tools: read, grep, find, bash
model: cliproxy/claude-opus-5-5
thinking-level: high
autoloadSkills: [verify-myapp]
---

Run the change against the real app with the loaded verify skill. Report PASS, ISSUES or BLOCKED with the exact commands and output. Do not edit files.
```

| Field | Meaning |
|---|---|
| `name` | What the coordinator passes as `agent:` when it starts one. The file name doesn't matter. |
| `description` | When to use it. The coordinator reads this to decide, so say when, not who. |
| `tools` | Tools it gets. Leave out to get the default set. Drop `edit`/`write` for read-only roles. |
| `model`, `thinking-level` | Fixed model and effort. Use a `cliproxy/...` id. |
| `autoloadSkills` | Skills loaded before its first message, like typing `/skill:<name>`. |
| `spawns` | Which agents it may start itself (`scout`, `*`). Leave out for none. |

omp rediscovers agent files each time it starts one, so a new file works right away when you name it ("have the verifier check it"). The coordinator's own list of agents to pick from refreshes in the next session. `poteto-agent` and `comment-sicko` are generated by `sync.sh`, so edit the script, not those two files.

## Using it

### First time in a project

1. Open a herdr pane in the repository and start `omp`.
2. Run `/skill:create-verification-skill`. It inspects the repository, writes a project skill that can launch and drive your app, and proves it once. Everything else depends on it.
3. Optional: `/skill:setup-pstack` to change which models handle which roles.

### Everyday prompts

Start with `/skill:poteto-mode`, then give up to five things in plain words: the goal, the done check, the proof you want to see, what you already know, and real constraints ("repro first", "don't change code yet").

```text
/skill:poteto-mode the export button double-submits on slow networks. repro first, then fix. show me the request log before and after.
/skill:poteto-mode new task. how does the retry queue work? don't change any code.
/skill:poteto-mode build two prototypes of the settings layout behind a switcher. screenshots of each.
/skill:poteto-mode read this thread. restate the issue in your own words. don't change code yet.
```

- Once invoked, the mode stays on for the conversation. Follow-ups can be `continue` or `do it`.
- Changing subject: start with `new task` so it picks a new playbook instead of treating your message as the next step.
- Leave out how to do it and your guess at the cause, at first. Let it restate the problem before you share your hunch.
- Don't list skills ("use architect, then arena..."). The playbook already orders them.

### Steering a run

One line is usually enough:

```text
apply prove it works. run the real import and show me the written rows.
subtract before you add. delete the old adapters first.
i said repro first. i did not ask for a fix yet.
```

### Leaving it running

Give a finish condition that can pass or fail, never a duration:

```text
/skill:poteto-mode i'm going to bed. migrate every caller to the new parser in a fresh worktree off main.
done means zero old callers, all parser fixtures pass, old api deleted.
keep a decision log. don't ask me before committing. if you're truly stuck, stop and write up why.
```

Next morning: `/skill:show-me-your-work catch me up`, or `/skill:ketchup` for a quick status. Only loop work you already trust: you've seen the task done once, the agent has the verification skill, and you've turned repeated failures into checks.

For several independent PRs: `full autopilot on this queue` (merges) or `autopilot these, but don't merge` (you land them). Each PR gets its own owner and a separate verification pass.

### Short jobs vs long-lived workers

| | Task subagent | herdr worker |
|---|---|---|
| Use for | research, reviews, swarms, short edits | a PR you'll babysit for hours, autopilot PR owners, work that should outlive the turn |
| Started by | the coordinator, automatically | the coordinator, or you: `~/.omp/pstack/herdr-worker.sh <name> --brief brief.md --base main` |
| Where you see it | inside the coordinator's session | its own herdr workspace; watch it and type into it |
| Checkout | shared, or its own with `isolated: true` | its own worktree on branch `pstack/<name>` |
| Reports | as the task result | writes `PASS` / `ISSUES` / `BLOCKED` to the coordinator, which wakes it |

Close a finished worker with `herdr worktree remove --workspace <id>`.

## Skill cheat sheet

Type each as `/skill:<name>`. `poteto-mode` calls most of them for you.

| Skill | Use it when |
|---|---|
| `poteto-mode` | Any non-trivial task. The default entry point. |
| `poteto-help` | You don't know which skill fits. It answers and gives you a prompt to send. |
| `how` / `why` / `teach` | How a subsystem works / why it was built that way (from commits and PRs) / both, explained from the ground up. |
| `recall` | Rebuild your context on a topic from past sessions. |
| `in-your-own-words` | Have the agent restate your goal before it starts. |
| `sharpen` / `reframe` | Make a prompt deeper before sending / find the right words for a problem you can't name yet. |
| `architect` | Settle types, call sites and module shape before writing code that crosses a function boundary. |
| `arena` | Several models attempt the same task; take the best parts of each. |
| `swarm` | N workers over separate slices (one per package, say); one combined report. |
| `interrogate` | Models from different vendors try to break a diff; only findings a rerun proves are kept. |
| `blast-radius` | What could this small change break elsewhere? |
| `tdd` | Bug fix with a cheap local test path: failing test first. |
| `benchmark-checklist` | Vet a speedup or regression number before trusting it. |
| `create-verification-skill` / `maintain-verification-skill` | Build / repair the project's verification skill. |
| `create-formal-verification-skill` | Prove a property tests can't reach (races, retries, state machines). |
| `figure-it-out` | Large work no playbook fits; designs the run's phases first. |
| `show-me-your-work` | Keep a decision log you can audit later. |
| `ketchup` / `ketchup-video` / `bro` | Catch up on a running chat / the same as a video / restate the last reply in plain words. |
| `unslop` / `no-comments` / `technical-writing` | Clean up prose / strip comments from a diff / write docs to a standard. |
| `correct` / `reflect` | Turn repeated mistakes into checks / save what a long task taught as a skill edit. |
| `automate-me` | Draft your own `<you>-mode` skill from how you actually work. |

## Case study: making a repo agent-friendly

Takuya Matsuyama (Inkdrop) applied idea 10 to his monorepo after watching her talk: [How I fixed 55 bugs in a week by making my monorepo more agent-friendly](https://www.devas.life/how-i-fixed-55-bugs-in-a-week-by-making-my-monorepo-more-agent-friendly/). His agents kept patching the nearest file and adding comments that justified their changes, and writing more rules didn't help. What he changed:

| Step | What he did | Result | pstack equivalent |
|---|---|---|---|
| Directory structure is context | Grouped code by feature (`features/<name>/` holding its components, actions, reducer and tests, with one `index.ts` entry point) instead of by kind (`components/` with 330 flat files, `utils/`). | Agents and he can see the scope of a change from the path. | principles: model the domain, minimize reader load |
| Enforce the boundaries | Lint forbids imports across boundaries (main process vs renderer); every IPC channel is typed against one shared contract. | Many illegal imports found and removed. | principles: boundary discipline, type system discipline |
| Strict lint | Adopted [@nkzw/oxlint-config](https://github.com/nkzw-tech/oxlint-config), an anti-slop rule set. | 11,589 findings at the start; `rules-of-hooks` alone found 18 real bugs. | `/skill:correct`, principle: encode lessons in structure |
| Tests before risky fixes | Before each lint fix that changes behavior (e.g. adding an effect dependency), agents wrote component tests against the old code first: about 2,600 tests across four apps that had none. | About 55 bugs fixed, each with a test that failed first. | `/skill:tdd`, principles: test behavior not implementation, prove it works |

The traps he hit, worth planning for:

- Lint auto-fixers aren't always safe: renamed variables, broke a React Native `crypto` alias, rewrote `declare var` in a `.d.ts`. Review autofix output like any other diff.
- Moving many files at once conflicts with open branches (145 conflicts when merging `main`). Land the moves first, or in small steps.
- Re-exporting state from a feature's `index.ts` created import cycles; he fixed it by giving each feature a second public file, `state.ts`.
- Verification lagged the code: no packaged build or full CI run yet when he wrote it. Don't call the refactor done until the real app runs (prove it works).

To run the same thing here, her guide has a one-prompt version (07-overnight):

```text
/skill:poteto-mode refactor this repo so its architecture is more agent friendly. use /correct and /architect on past commits and review comments to find the mistakes agents make most here. use /recall for context from past chats. answer open questions with prototypes instead of asking me. come back with a plan backed by real data. once i approve it, run it with autopilot-stack or autopilot-full, and ask me which.
```

## Make it yours

`poteto-mode` is her style. Once you've used it on a few real tasks, run `/skill:automate-me`. It reads your past sessions and drafts your own mode skill that routes through pstack. Then `/skill:correct` turns the mistakes agents keep making in your repos into checks.
