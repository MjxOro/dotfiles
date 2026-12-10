# Agent Skills (shared)

One canonical store for Agent Skills (`<name>/SKILL.md`), read by every coding
agent on this machine. Tracked in git so skills propagate across machines.

## Layout

```
agents/
├── skills/            # canonical store: one dir per skill
│   ├── herdr/
│   │   └── SKILL.md
│   └── ...
├── .skill-lock.json   # skills CLI lock file
└── README.md
```

The installer links this package twice (same paths under `%USERPROFILE%` on Windows):

- `agents/` -> `~/.config/agents/` (Rule 1; Kimi's recommended generic path)
- `agents/` -> `~/.agents/` (skills-sh CLI global store)

The installer then symlinks every canonical skill into each installed
agent's native dir (`~/.claude/skills`, `~/.codex/skills`, `~/.kimi/skills`,
`~/.omp/agent/skills`). Kimi also merges the `~/.claude/skills` brand dir
natively, so no Kimi config is needed.

## Workflow

Install a skill globally (lands in the store via `~/.agents`):

```bash
npx skills add <owner>/<repo> --skill <name> -g
./install.sh -l -p agents       # Windows: .\install.ps1 -l -p agents
```

The sync adopts real dirs dropped by the CLI into the store, replaces
dangling/foreign-relative links (e.g. ones computed as if `~/.claude` were a
real dir), and links missing skills. Name collisions with differing content
are left alone; the job log names them. `./install.sh -u -p agents` removes
the fan-out links. The sync lives in `installer/skills.go`.
