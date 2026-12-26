# Dotfiles

A simple and customizable dotfiles management system with automatic dependency detection for different operating systems.

## Features

- Automatic symlinking of configuration files
- Cross-platform support (macOS, Debian/Ubuntu, Arch Linux, native Windows with PowerShell)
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
├── powershell/        # PowerShell profile (Windows only)
├── installer/         # The installer (Go), built and started by install.sh / install.ps1
├── install.sh         # Bootstrap: installs Go if missing, builds installer/, runs it
└── install.ps1        # The same for Windows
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

### Windows (native, no WSL)

In a normal (not Administrator) PowerShell:

```powershell
git clone https://github.com/yourusername/dotfiles.git
cd dotfiles
powershell -ExecutionPolicy Bypass -File .\install.ps1   # later runs: .\install.ps1
```

`install.ps1` sets the execution policy to `RemoteSigned` for your user (the linked profile is a script), installs Go from the official zip to `~\.local\go` if Go 1.21+ is missing, and builds and runs the same installer. Flags are the same as `install.sh`.

- **Symlinks need Developer Mode** (Settings › System › For developers, or `start ms-settings:developers`). Without it the installer still installs tools but links nothing and says so.
- **Tools**: Claude Code, Codex, Antigravity CLI, Kimi Code, OmO, herdr and Bun come from their official PowerShell installers, which add themselves to the user `PATH`; OMP and Playwright through `bun install -g`. Neovim, ripgrep, fd, LazyGit, tree-sitter, Starship and eza have no Windows installer yet (listed as "No installer on Windows"); install Git for Windows yourself, since Git Bash runs Claude Code's hooks and status line. zsh, Oh My Zsh, nvm, tmux and Ghostty are Unix-only.
- **Links**: `claude/`, `codex/`, `omp/`, `agents/` (plus the skill fan-out) and `starship/` link to the same places under `%USERPROFILE%` as on Unix; `nvim/` and `lazygit/` link to `%LOCALAPPDATA%`; `powershell/profile.ps1` becomes the all-hosts profile of both PowerShell 7 and Windows PowerShell (`Documents\PowerShell\profile.ps1`, `Documents\WindowsPowerShell\profile.ps1`).
- **Profile**: `powershell/` mirrors `zsh/`: `cliproxy.ps1` sets `CLIPROXY_BASE_URL`/`CLIPROXY_API_KEY` from the hub key file, `aliases.ps1` has `cc`, `claudedev`, `omp --allow-home`, the git and eza aliases. Per-machine values go in `powershell/secrets.ps1` (gitignored), which the profile loads when present.
- `.gitattributes` keeps `*.sh` and `.githooks/*` at LF line endings so Git Bash can run them.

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
      --computer-use       Also set up OMP computer use on macOS/Linux (off by default)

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

Unattended install on a personal Mac or Linux desktop with the opt-in OMP computer-use stack (`MjxOro/omp-computer-use`):
```bash
./install.sh -y --computer-use
```

## Linking Rules

The installer follows these rules for linking (`installer/dotfiles.go`):

1. Top-level non-dot-prefixed directories (like nvim, starship) link to ~/.config/
2. Specific dotfiles (.zshrc, .tmux, .tmux.conf, .claude) inside package directories link to $HOME
3. Tool-specific exceptions link only tracked config while runtime stays local: `omp/` -> `~/.omp/`, `codex/.codex/config.toml` -> `~/.codex/config.toml`, `herdr/config.toml` -> `~/.config/herdr/config.toml` (herdr's session.json, sockets, and logs live in `~/.config/herdr/` unlinked)
4. `aerospace/`, `sketchybar/` and `borders/` are macOS-only; `zsh/`, `tmux/`, `herdr/` and `ghostty/` are Unix-only; `powershell/` is Windows-only; `cliproxy/` (legacy local proxy, superseded by the hub) is never selected by default
5. On Windows, `nvim/` and `lazygit/` link to `%LOCALAPPDATA%\<name>` and `powershell/profile.ps1` to both PowerShell profile folders in Documents

## Tools

The catalog lives in `installer/tools.go`. Each tool declares how it is detected and how it installs per OS: a native package (batched), an upstream install script, or a GitHub release binary in `~/.local/bin`.

| Tool | macOS | Debian/Ubuntu | Arch | Windows |
|---|---|---|---|---|
| Core packages (git, curl, zsh, unzip, zstd, gcc) | Xcode Command Line Tools | apt (without recommended packages) | pacman | not offered |
| Neovim ≥ 0.11, ripgrep, fd, LazyGit, tree-sitter CLI | brew | apt (ripgrep, fd) / GitHub releases (Neovim in `~/.local/opt/nvim`, LazyGit, tree-sitter) | pacman | not offered |
| Starship, eza | brew | install script / GitHub release | pacman | not offered |
| Ghostty | brew cask | not offered (no package) | pacman | not offered |
| herdr, Claude Code, Codex, Antigravity CLI (agy), Kimi Code, OmO | install scripts | install scripts | install scripts | PowerShell install scripts |
| Oh My Zsh | install script | install script | install script | not offered |
| Bun (runtime for OMP and Playwright) | install script | install script | install script | PowerShell install script |
| OMP (preselected only on headless machines), Playwright (opt-in) | `bun install -g` | `bun install -g` | `bun install -g` | `bun install -g` |
| OMP Computer Use (opt-in, `--computer-use`) | `MjxOro/omp-computer-use` `setup.sh` | `MjxOro/omp-computer-use` `setup.sh` | `MjxOro/omp-computer-use` `setup.sh` | not offered |
| nvm + Node LTS (opt-in, `--install-nvm`) | install script | install script | install script | not offered |
| zsh as login shell | `chsh` via sudo | `chsh` via sudo | `chsh` via sudo | not offered |

On desktops (macOS, Windows, or Linux with a running display or an installed desktop session) Tern installs and updates OMP itself, so OMP starts unchecked there; on servers and other headless machines it is preselected. Linking `omp/` re-applies `omp/scripts/patch-global-omp.mjs` to the global OMP install, except when `tern` is installed: Tern's incremental OMP updates would fight locally patched files.

Upstream installers that would edit shell rc files run with `KIMI_NO_MODIFY_PATH=1`, `OMO_NO_MODIFY_PATH=1`, `KEEP_ZSHRC=yes` and `PROFILE=/dev/null`; `PATH` comes from `zsh/.zshrc`. On Windows the installers keep `PATH` in the user environment instead, and agy skips its aliases so the linked profile stays untouched. Installed tools are skipped; update them with their own updaters (`herdr update`, `brew upgrade`, ...).

## Customization

To add a new package:

1. Create a new directory in the dotfiles repo, e.g., `foo/`
2. Put configuration files in it
3. Run `./install.sh -p foo` to link only this package or `./install.sh` to link all

`cliproxy/` now links to `~/.cliproxy/`, and `omp/` now links to `~/.omp/`. Sensitive per-machine files stay local through the package `.gitignore` files, while tracked config and script changes propagate across machines after a pull.

Installer-managed CLIs whose home directory holds a versioned binary (Kimi Code in `~/.kimi-code/`) are installed by `installer/tools.go` with `PATH` from `zsh/.zshrc`, not symlinked as packages. To add a tool, add an entry to `tools` there.

### Agent skills (shared across Claude Code, Codex, Kimi, OMP)

`agents/skills/` is the canonical store (one dir per `<name>/SKILL.md`), tracked in git.
The installer links it to `~/.config/agents/` and `~/.agents/`, then fans every skill out
to each installed agent's native dir (`~/.claude/skills`, `~/.codex/skills`,
`~/.kimi/skills`, `~/.omp/agent/skills`), on Windows too (`installer/skills.go`).

```bash
npx skills add <owner>/<repo> --skill <name> -g  # lands in the store via ~/.agents
./install.sh -l -p agents                        # adopt + relink (Windows: .\install.ps1 -l -p agents)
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
- **Windows 10/11**: Native PowerShell setup through `install.ps1` with the upstream PowerShell installers; symlinks need Developer Mode
- **Arch Linux**: Fully supported with pacman
- **Other Linux**: Install scripts and GitHub release binaries only; native packages need manual installation

## Troubleshooting

- Each failed tool prints the tail of its log; full logs are in `~/.cache/dotfiles-install/<timestamp>/`
- `./install.sh -v` (or `VERBOSE=1 ./install.sh`) prints every job's log as it finishes
- Look for backups in `~/.dotfiles_backup/` if you need to restore configuration
- Check installer changes with `cd installer && go vet ./... && go build -o .bin/dotfiles-install .`

## License

This project is licensed under the MIT License - see the LICENSE file for details.
