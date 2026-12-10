# Dotfiles

Config, skills and rules shared by every coding agent on every machine, plus the tools around them. `./install.sh` (`.\install.ps1` in PowerShell on Windows) builds and runs the Go installer in `installer/`; `./install.sh --help` lists its flags.

## Checks
- `cd installer && go vet ./... && go test ./...` checks the installer and the repo rules. Run it before every commit.
- `.githooks/commit-msg` checks commit messages; the installer turns it on for this clone.
- When an agent repeats a mistake, add a check to one of these instead of a line to this file.

## One setup for every agent
- A skill, rule or setting added for one agent goes to every installed agent that supports it, in the same change. If an agent cannot support it, say so in the commit body.
- Prefer shared, tool-neutral files (`agents/skills/`, this file) over copies inside one agent's config.
- Add skills with `npx skills add <owner>/<repo> --skill <name> -g`, then run `./install.sh -l -p agents` (`.\install.ps1 -l -p agents` on Windows) to link them into every agent.
- Models come from the CLIProxyAPI hub; the `cliproxy-hub` skill covers keys, agent setup and verification. Sign subscriptions in only on the hub dashboard: refresh tokens are single-use, so logging an agent in directly signs the hub out.

## Installer
- `install.sh` and `install.ps1` stay minimal bootstraps: ensure Go, build `installer/`, run it.
- Every question is asked before the first install; jobs then run unattended. An upstream installer that prompts or edits shell rc files or the PowerShell profile gets its opt-out variable or flag.

## Commits
`git log` is how the user reviews agent work, and the next agent copies whatever style it finds there.
- Before committing a working tree with mixed changes, show the user the planned commits (subject and files for each) and wait for approval.
- One logical change per commit. Moves and renames go in a commit of their own, with no content changes.
- Commit only your own changes; other edits in the tree belong to the user or another agent.
- Never commit secrets or runtime state; add new runtime files to `.gitignore`.
- Subject: `type: summary` (feat, fix, refactor, perf, docs, test, ci, chore, revert) naming the effect on the whole setup, not the agent or file that changed.
- Body: prose on why, what changes for the user, and how it was verified (or that nothing was run). Reasons go here, not into code comments.
