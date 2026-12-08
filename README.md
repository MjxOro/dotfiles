# Dotfiles

A simple and customizable dotfiles management system with automatic dependency detection for different operating systems.

## Features

- Automatic symlinking of configuration files
- Cross-platform support (macOS, Debian/Ubuntu, Arch Linux)
- Selective package installation/linking
- Automatic dependency management
- Interactive and non-interactive modes
- Backup of existing configurations

## Directory Structure

The repository follows a simple structure:

```
dotfiles/
├── docs/              # Shared setup guides and reference docs
├── tools/             # Helper scripts and templates for local services
├── nvim/              # NeoVim configuration (links to ~/.config/nvim/)
├── starship/          # Starship prompt config (links to ~/.config/starship/)
├── tmux/              # Tmux configuration
│   └── .tmux.conf     # Links to ~/.tmux.conf
├── zsh/               # Zsh configuration
│   └── .zshrc         # Links to ~/.zshrc
├── installer/         # The installer (Go), built and started by install.sh
└── install.sh         # Bootstrap: installs Go if missing, builds installer/, runs it
```

## Installation

### Quick Start

```bash
git clone https://github.com/yourusername/dotfiles.git
cd dotfiles
./install.sh
```

`install.sh` only bootstraps: if Go 1.21+ is missing it installs the official tarball to `~/.local/go` (linked into `~/.local/bin`; `curl` is installed first on bare Linux), runs `go build` in `installer/` (cached, so reruns rebuild in under a second) and execs the binary from `installer/.bin/`. Every question comes first, in one form whose pages you can revisit with shift+tab; then everything runs unattended:

1. **Tools**: all tools are checked in parallel. Already-installed tools are listed, never offered again; tools with no installer for this OS are not offered at all. Missing tools are picked in one grouped checklist (heavy extras such as Playwright browsers and nvm start unchecked).
2. **Dotfiles**: packages for other systems (aerospace, sketchybar, borders on Linux) are hidden. Existing files that the ticked packages would replace are listed on one confirmation page (they are backed up first); the page is skipped when nothing conflicts.
3. **Hub key**: asked only when `~/.config/cliproxy/api-key` is missing.
4. **Run**: sudo is requested once up front. Native packages install in a single `apt-get`/`pacman`/`brew` call; upstream installers and GitHub release downloads run in parallel with a live status board (one line per job when output is not a terminal). Command output goes to `~/.cache/dotfiles-install/<timestamp>/`, and a failure shows the tail of its log.

### Options

```
Usage: ./install.sh [OPTIONS]

Options:
  -h, --help               Show this help message
  -d, --dotfiles-dir dir   Dotfiles dir (default: the repo containing install.sh)
  -l, --link-only          Only link dotfiles, don't install tools
  -u, --unlink             Unlink dotfiles for the given packages (default: all)
  -y, --yes                No prompts: install every missing default tool, link every package,
                           back up and replace conflicting files
  -i, --interactive        Force prompts (default when attached to a terminal)
  -q, --quiet              Only print problems (implies no prompts)
  -v, --verbose            Print each job's full log when it finishes (also VERBOSE=1)
  -p, --packages list      Comma-separated list of packages to link/unlink (e.g. nvim,tmux,zsh)
      --install-nvm        Also install nvm + Node LTS (off by default)

Short flags combine (-ly).
```

### Examples

Link only specific packages:
```bash
./install.sh -p nvim,zsh
```

Unlink all managed dotfiles:
```bash
./install.sh -u
```

Only link dotfiles without installing tools:
```bash
./install.sh -l
```

Unattended install (missing default tools, all packages, conflicts backed up and replaced):
```bash
./install.sh -y
```

## Linking Rules

The installer follows these rules for linking (`installer/dotfiles.go`):

1. Top-level non-dot-prefixed directories (like nvim, starship) link to ~/.config/
2. Specific dotfiles (.zshrc, .tmux, .tmux.conf, .claude) inside package directories link to $HOME
3. Tool-specific exceptions link only tracked config while runtime stays local: `omp/` -> `~/.omp/`, `codex/.codex/config.toml` -> `~/.codex/config.toml`, `herdr/config.toml` -> `~/.config/herdr/config.toml` (herdr's session.json, sockets, and logs live in `~/.config/herdr/` unlinked)
4. `aerospace/`, `sketchybar/` and `borders/` are macOS-only; `cliproxy/` (legacy local proxy, superseded by the hub) is never selected by default

## Tools

The catalog lives in `installer/tools.go`. Each tool declares how it is detected and how it installs per OS: a native package (batched), an upstream install script, or a GitHub release binary in `~/.local/bin`.

| Tool | macOS | Debian/Ubuntu | Arch |
|---|---|---|---|
| Core packages (git, curl, zsh, unzip, gcc) | Xcode Command Line Tools | apt | pacman |
| Neovim ≥ 0.11, ripgrep, fd, LazyGit, tree-sitter CLI | brew | apt (ripgrep, fd) / GitHub releases (Neovim in `~/.local/opt/nvim`, LazyGit, tree-sitter) | pacman |
| Starship, eza | brew | install script / GitHub release | pacman |
| Ghostty | brew cask | not offered (no package) | pacman |
| Oh My Zsh, herdr, Claude Code, Codex, Antigravity CLI (agy), Kimi Code, OmO | install scripts | install scripts | install scripts |
| Bun (runtime for OMP and Playwright) | install script | install script | install script |
| OMP (preselected only on headless machines), Playwright (opt-in) | `bun install -g` | `bun install -g` | `bun install -g` |
| nvm + Node LTS (opt-in, `--install-nvm`) | install script | install script | install script |
| zsh as login shell | `chsh` via sudo | `chsh` via sudo | `chsh` via sudo |

On desktops (macOS, or Linux with a running display or an installed desktop session) Tern installs and updates OMP itself, so OMP starts unchecked there; on servers and other headless machines it is preselected. Linking `omp/` re-applies `omp/scripts/patch-global-omp.mjs` to the global OMP install, except when `tern` is installed: Tern's incremental OMP updates would fight locally patched files.

Upstream installers that would edit shell rc files run with `KIMI_NO_MODIFY_PATH=1`, `OMO_NO_MODIFY_PATH=1`, `KEEP_ZSHRC=yes` and `PROFILE=/dev/null`; `PATH` comes from `zsh/.zshrc`. Installed tools are skipped; update them with their own updaters (`herdr update`, `brew upgrade`, ...).

## Customization

To add a new package:

1. Create a new directory in the dotfiles repo, e.g., `foo/`
2. Put configuration files in it
3. Run `./install.sh -p foo` to link only this package or `./install.sh` to link all

`cliproxy/` now links to `~/.cliproxy/`, and `omp/` now links to `~/.omp/`. Sensitive per-machine files stay local through the package `.gitignore` files, while tracked config and script changes propagate across machines after a pull.

Installer-managed CLIs whose home directory holds a versioned binary (Kimi Code in `~/.kimi-code/`) are installed by `installer/tools.go` with `PATH` from `zsh/.zshrc`, not symlinked as packages. To add a tool, add an entry to `tools` there.

### Agent skills (shared across Claude Code, Codex, Kimi, OMP)

`agents/skills/` is the canonical store (one dir per `<name>/SKILL.md`), tracked in git.
`install.sh` links it to `~/.config/agents/` and `~/.agents/`, then `agents/sync-skills.sh`
fans every skill out to each installed agent's native dir (`~/.claude/skills`,
`~/.codex/skills`, `~/.kimi/skills`, `~/.omp/agent/skills`).

```bash
npx skills add <owner>/<repo> --skill <name> -g  # lands in the store via ~/.agents
./agents/sync-skills.sh                          # adopt + relink
./install.sh -p agents                           # link-only path (runs the sync)
```

### Proxy workflows

Proxy setup now lives in `docs/proxies.md` so Codex and `oh-my-pi` share one reference. That guide is now OpenAI-only, defaults to the headless device-code login flow for Codex/OpenAI accounts, and assumes the current user has working Docker daemon access for the local proxy on `localhost:8317`.

### Machine-specific overrides (avoid merge conflicts)

Keep shared defaults in tracked files, and put per-machine values in `zsh/secrets.zsh`.

1. Copy `zsh/secrets.example.zsh` to `zsh/secrets.zsh`
2. Add host/user specific paths and env vars there
3. Keep `.zshrc` generic (`$HOME`, conditional path checks) so shared config stays merge-friendly

`zsh/secrets.zsh` is gitignored, so local changes do not create branch conflicts.

## OS Support

- **macOS**: Fully supported, uses Homebrew when available (brew-only tools are hidden until it is installed)
- **Debian/Ubuntu**: Fully supported with apt plus GitHub release binaries for tools apt ships too old or not at all
- **Arch Linux**: Fully supported with pacman
- **Other Linux**: Install scripts and GitHub release binaries only; native packages need manual installation

## Troubleshooting

- Each failed tool prints the tail of its log; full logs are in `~/.cache/dotfiles-install/<timestamp>/`
- `./install.sh -v` (or `VERBOSE=1 ./install.sh`) prints every job's log as it finishes
- Look for backups in `~/.dotfiles_backup/` if you need to restore configuration
- Check installer changes with `cd installer && go vet ./... && go build -o .bin/dotfiles-install .`

## License

This project is licensed under the MIT License - see the LICENSE file for details.
