package main

import (
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type Installer func(ctx *JobContext, p Platform) error

// Native lists packages per package manager; they are batched into one call per run.
type Native struct {
	Brew, Cask, Apt, Pacman []string
}

func (n Native) For(pkg string) []string {
	switch pkg {
	case "brew":
		return n.Brew
	case "apt":
		return n.Apt
	case "pacman":
		return n.Pacman
	}
	return nil
}

type Tool struct {
	ID    string
	Label string
	Group string
	Hint  string
	// OptIn tools are offered but not preselected on platforms where it returns true.
	OptIn func(Platform) bool
	// Only restricts the tool to these systems; it is hidden elsewhere without comment.
	Only []OS
	// Needs lists tool IDs that must finish first when they are part of the same run.
	Needs       []string
	Native      Native
	AfterNative Installer
	// Custom installers per OS; the anyUnix key covers every system but Windows without a native package.
	Custom map[OS]Installer
	// Sudo reports whether the custom installer runs sudo on this platform.
	Sudo func(Platform) bool
	// Pending explains a successful installer whose tool still needs a manual step before it is detected.
	Pending   string
	Installed func(Platform) bool
}

func (t Tool) id() string { return t.ID }

const anyUnix OS = "unix"

type methodKind int

const (
	noMethod methodKind = iota
	nativeMethod
	customMethod
)

func (t Tool) method(p Platform) (methodKind, Installer) {
	if len(t.Only) > 0 && !slices.Contains(t.Only, p.OS) {
		return noMethod, nil
	}
	if p.Pkg != "" {
		casks := 0
		if p.Pkg == "brew" {
			casks = len(t.Native.Cask)
		}
		if len(t.Native.For(p.Pkg))+casks > 0 {
			return nativeMethod, nil
		}
	}
	if run, ok := t.Custom[p.OS]; ok {
		return customMethod, run
	}
	if run, ok := t.Custom[anyUnix]; ok && p.OS != Windows {
		return customMethod, run
	}
	return noMethod, nil
}

func (t Tool) needsSudo(p Platform) bool {
	if isRoot {
		return false
	}
	switch kind, _ := t.method(p); kind {
	case nativeMethod:
		return p.sudoPkg()
	case customMethod:
		return t.Sudo != nil && t.Sudo(p)
	}
	return false
}

// ---------------------------------------------------------------------------
// Installer building blocks
// ---------------------------------------------------------------------------

type scriptOpts struct {
	Shell string // sh (default) or bash
	Args  string
	Env   map[string]string
}

// script is a `curl | sh` installer; the env reaches the piped shell, not just curl.
func script(url string, opts scriptOpts) Installer {
	shell := opts.Shell
	if shell == "" {
		shell = "sh"
	}
	return func(ctx *JobContext, _ Platform) error {
		ctx.Status("running upstream installer")
		return ctx.Sh(fmt.Sprintf("curl -fsSL %s | %s -s -- %s", url, shell, opts.Args), opts.Env)
	}
}

// psScript runs an upstream PowerShell installer (the `irm <url> | iex` kind) with arguments.
func psScript(url string, env map[string]string, args ...string) Installer {
	return func(ctx *JobContext, _ Platform) error {
		ctx.Status("running upstream installer")
		return ctx.PS(strings.TrimSpace("& ([scriptblock]::Create((Invoke-RestMethod '"+url+"'))) "+strings.Join(args, " ")), env)
	}
}

// agyInstall runs Google's agy installer with `agy install --skip-path --skip-aliases`:
// PATH comes from zsh/.zshrc, and the plain call appends to the linked rc file even when
// ~/.local/bin is already on PATH. It fails if upstream drops the call it patches.
func agyInstall(ctx *JobContext, _ Platform) error {
	ctx.Status("running upstream installer")
	return ctx.Sh(`installer="$(curl -fsSL https://antigravity.google/cli/install.sh)"
case "$installer" in
*'"$BINARY_PATH" install'*) ;;
*) echo 'agy installer no longer runs "$BINARY_PATH" install; check it before installing' >&2; exit 1 ;;
esac
printf '%s\n' "$installer" | sed 's/"$BINARY_PATH" install/"$BINARY_PATH" install --skip-path --skip-aliases/' | bash`, nil)
}

func download(ctx *JobContext, url, dest string) error {
	ctx.Status("downloading " + path.Base(url))
	ctx.Log("GET " + url)
	res, err := http.Get(url)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("download failed (%s): %s", res.Status, url)
	}
	file, err := os.Create(dest)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = io.Copy(file, res.Body)
	return err
}

// latestTag reads a repo's latest release tag from the /releases/latest redirect (no API rate limit).
func latestTag(repo string) (string, error) {
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Get("https://github.com/" + repo + "/releases/latest")
	if err != nil {
		return "", err
	}
	res.Body.Close()
	_, tag, ok := strings.Cut(res.Header.Get("Location"), "/tag/")
	if !ok || tag == "" {
		return "", fmt.Errorf("could not resolve the latest %s release", repo)
	}
	return tag, nil
}

// installBinary copies into ~/.local/bin through a rename, so replacing a running binary cannot fail with ETXTBSY.
func installBinary(src, name string) error {
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		return err
	}
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	dest := filepath.Join(localBin, name)
	if err := os.WriteFile(dest+".tmp", data, 0o755); err != nil {
		return err
	}
	return os.Rename(dest+".tmp", dest)
}

func forceSymlink(target, link string) error {
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		return err
	}
	_ = os.Remove(link)
	return os.Symlink(target, link)
}

// tarballBinary downloads a release tarball and installs one binary from it.
func tarballBinary(ctx *JobContext, url, binary string) error {
	tmp, err := os.MkdirTemp("", "dotfiles-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	archive := filepath.Join(tmp, path.Base(url))
	if err := download(ctx, url, archive); err != nil {
		return err
	}
	if err := ctx.Run("tar", "-xzf", archive, "-C", tmp); err != nil {
		return err
	}
	return installBinary(filepath.Join(tmp, binary), binary)
}

func neovimRelease(ctx *JobContext, p Platform) error {
	arch, err := p.cpu("x86_64", "arm64")
	if err != nil {
		return err
	}
	dir := "nvim-linux-" + arch
	optDir := homePath(".local", "opt")
	tmp, err := os.MkdirTemp("", "dotfiles-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	archive := filepath.Join(tmp, dir+".tar.gz")
	if err := download(ctx, "https://github.com/neovim/neovim/releases/latest/download/"+dir+".tar.gz", archive); err != nil {
		return err
	}
	if err := os.MkdirAll(optDir, 0o755); err != nil {
		return err
	}
	_ = os.RemoveAll(filepath.Join(optDir, dir))
	if err := ctx.Run("tar", "-xzf", archive, "-C", optDir); err != nil {
		return err
	}
	_ = os.RemoveAll(filepath.Join(optDir, "nvim"))
	if err := os.Rename(filepath.Join(optDir, dir), filepath.Join(optDir, "nvim")); err != nil {
		return err
	}
	return forceSymlink(filepath.Join(optDir, "nvim", "bin", "nvim"), filepath.Join(localBin, "nvim"))
}

func lazygitRelease(ctx *JobContext, p Platform) error {
	arch, err := p.cpu("x86_64", "arm64")
	if err != nil {
		return err
	}
	tag, err := latestTag("jesseduffield/lazygit")
	if err != nil {
		return err
	}
	asset := fmt.Sprintf("lazygit_%s_linux_%s.tar.gz", strings.TrimPrefix(tag, "v"), arch)
	return tarballBinary(ctx, "https://github.com/jesseduffield/lazygit/releases/download/"+tag+"/"+asset, "lazygit")
}

func ezaRelease(ctx *JobContext, p Platform) error {
	arch, err := p.cpu("x86_64", "aarch64")
	if err != nil {
		return err
	}
	return tarballBinary(ctx, "https://github.com/eza-community/eza/releases/latest/download/eza_"+arch+"-unknown-linux-gnu.tar.gz", "eza")
}

func treeSitterRelease(ctx *JobContext, p Platform) error {
	arch, err := p.cpu("x64", "arm64")
	if err != nil {
		return err
	}
	tmp, err := os.MkdirTemp("", "dotfiles-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	gz := filepath.Join(tmp, "tree-sitter.gz")
	if err := download(ctx, "https://github.com/tree-sitter/tree-sitter/releases/latest/download/tree-sitter-linux-"+arch+".gz", gz); err != nil {
		return err
	}
	in, err := os.Open(gz)
	if err != nil {
		return err
	}
	defer in.Close()
	reader, err := gzip.NewReader(in)
	if err != nil {
		return err
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(tmp, "tree-sitter"), data, 0o755); err != nil {
		return err
	}
	return installBinary(filepath.Join(tmp, "tree-sitter"), "tree-sitter")
}

func starshipScript(ctx *JobContext, p Platform) error {
	// -b keeps the binary in ~/.local/bin so the script never asks for sudo mid-run.
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		return err
	}
	return script("https://starship.rs/install.sh", scriptOpts{Args: "-y -b " + localBin})(ctx, p)
}

func setLoginShell(ctx *JobContext, _ Platform) error {
	found := which("zsh")
	if found == "" {
		return errors.New("zsh is not installed")
	}
	foundReal, _ := filepath.EvalSymlinks(found)
	// Prefer the path /etc/shells already lists (Arch resolves zsh via /usr/sbin but registers /usr/bin/zsh).
	shells, _ := os.ReadFile("/etc/shells")
	zsh := ""
	for _, line := range strings.Split(string(shells), "\n") {
		line = strings.TrimSpace(line)
		if real, err := filepath.EvalSymlinks(line); strings.HasPrefix(line, "/") && err == nil && real == foundReal {
			zsh = line
			break
		}
	}
	if zsh == "" {
		zsh = found
		if err := ctx.Run(sudo("sh", "-c", "echo '"+found+"' >> /etc/shells")...); err != nil {
			return err
		}
	}
	return ctx.Run(sudo("chsh", "-s", zsh, currentUser())...)
}

func bunGlobal(ctx *JobContext, pkg string) error {
	ctx.Status("bun install -g " + pkg)
	return ctx.Run("bun", "install", "-g", pkg)
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

const neovimMinMinor = 11 // LazyVim requires Neovim >= 0.11

var nvimVersion = regexp.MustCompile(`NVIM v(\d+)\.(\d+)`)

func cmdInstalled(name string) func(Platform) bool {
	return func(Platform) bool { return has(name) }
}

func succeeds(args ...string) func(Platform) bool {
	return func(Platform) bool { code, _ := capture(args...); return code == 0 }
}

var tools = []Tool{
	{
		ID: "core", Label: "Core packages", Hint: "git curl zsh unzip zstd gcc", Group: "System",
		Only: []OS{Debian, Arch},
		Native: Native{
			Apt:    []string{"git", "curl", "ca-certificates", "openssh-client", "less", "build-essential", "zsh", "unzip", "zstd", "xdg-utils"},
			Pacman: []string{"git", "curl", "gcc", "zsh", "unzip", "zstd", "xdg-utils"},
		},
		Installed: func(Platform) bool {
			for _, cmd := range []string{"git", "curl", "zsh", "unzip", "zstd", "gcc", "xdg-open"} {
				if !has(cmd) {
					return false
				}
			}
			return true
		},
	},
	{
		ID: "xcode", Label: "Xcode Command Line Tools", Hint: "opens Apple's installer window", Group: "System",
		Only:      []OS{MacOS},
		Custom:    map[OS]Installer{MacOS: func(ctx *JobContext, _ Platform) error { return ctx.Run("xcode-select", "--install") }},
		Pending:   "finish Apple's installer window, then re-run",
		Installed: succeeds("xcode-select", "-p"),
	},
	{
		ID: "shell", Label: "zsh as login shell", Group: "System",
		Only:      unix,
		Needs:     []string{"core"},
		Sudo:      func(Platform) bool { return true },
		Custom:    map[OS]Installer{anyUnix: setLoginShell},
		Installed: func(Platform) bool { return filepath.Base(loginShell()) == "zsh" },
	},
	{
		ID: "bun", Label: "Bun", Hint: "runtime for OMP and Playwright", Group: "System",
		Needs: []string{"core"}, // the Bun installer needs unzip
		Custom: map[OS]Installer{
			// SHELL=/bin/sh stops the installer from appending to the linked ~/.zshrc, which already sets PATH.
			anyUnix: script("https://bun.sh/install", scriptOpts{Shell: "bash", Env: map[string]string{"SHELL": "/bin/sh"}}),
			Windows: psScript("https://bun.sh/install.ps1", nil),
		},
		Installed: cmdInstalled("bun"),
	},
	{
		ID: "neovim", Label: "Neovim", Hint: fmt.Sprintf("≥ 0.%d", neovimMinMinor), Group: "Editor",
		Native: Native{Brew: []string{"neovim"}, Pacman: []string{"neovim"}},
		Custom: map[OS]Installer{Debian: neovimRelease, Linux: neovimRelease},
		Installed: func(Platform) bool {
			_, out := capture("nvim", "--version")
			match := nvimVersion.FindStringSubmatch(out)
			if match == nil {
				return false
			}
			major, _ := strconv.Atoi(match[1])
			minor, _ := strconv.Atoi(match[2])
			return major > 0 || minor >= neovimMinMinor
		},
	},
	{
		ID: "ripgrep", Label: "ripgrep", Group: "Editor",
		Native:    Native{Brew: []string{"ripgrep"}, Apt: []string{"ripgrep"}, Pacman: []string{"ripgrep"}},
		Installed: cmdInstalled("rg"),
	},
	{
		ID: "fd", Label: "fd", Group: "Editor",
		Native: Native{Brew: []string{"fd"}, Apt: []string{"fd-find"}, Pacman: []string{"fd"}},
		// Debian ships the binary as fdfind; LazyVim and shell aliases expect fd.
		AfterNative: func(*JobContext, Platform) error {
			if fdfind := which("fdfind"); !has("fd") && fdfind != "" {
				return forceSymlink(fdfind, filepath.Join(localBin, "fd"))
			}
			return nil
		},
		Installed: cmdInstalled("fd"),
	},
	{
		ID: "lazygit", Label: "LazyGit", Group: "Editor",
		Native:    Native{Brew: []string{"lazygit"}, Pacman: []string{"lazygit"}},
		Custom:    map[OS]Installer{Debian: lazygitRelease, Linux: lazygitRelease},
		Installed: cmdInstalled("lazygit"),
	},
	{
		ID: "tree-sitter", Label: "tree-sitter CLI", Group: "Editor",
		Native:    Native{Brew: []string{"tree-sitter-cli"}, Pacman: []string{"tree-sitter-cli"}},
		Custom:    map[OS]Installer{Debian: treeSitterRelease, Linux: treeSitterRelease},
		Installed: succeeds("tree-sitter", "--version"),
	},
	{
		ID: "starship", Label: "Starship prompt", Group: "Shell",
		Native:    Native{Brew: []string{"starship"}, Pacman: []string{"starship"}},
		Custom:    map[OS]Installer{Debian: starshipScript, Linux: starshipScript},
		Installed: cmdInstalled("starship"),
	},
	{
		ID: "ohmyzsh", Label: "Oh My Zsh", Group: "Shell",
		Only:  unix,
		Needs: []string{"core"},
		Custom: map[OS]Installer{anyUnix: script("https://raw.githubusercontent.com/ohmyzsh/ohmyzsh/master/tools/install.sh", scriptOpts{
			Args: "--unattended",
			Env:  map[string]string{"CHSH": "no", "RUNZSH": "no", "KEEP_ZSHRC": "yes"},
		})},
		Installed: func(Platform) bool { return exists(homePath(".oh-my-zsh")) },
	},
	{
		ID: "eza", Label: "eza", Group: "Shell",
		Native:    Native{Brew: []string{"eza"}, Pacman: []string{"eza"}},
		Custom:    map[OS]Installer{Debian: ezaRelease, Linux: ezaRelease},
		Installed: cmdInstalled("eza"),
	},
	{
		ID: "ghostty", Label: "Ghostty", Group: "Terminal",
		Native: Native{Cask: []string{"ghostty"}, Pacman: []string{"ghostty"}},
		Installed: func(p Platform) bool {
			return has("ghostty") || (p.OS == MacOS && exists("/Applications/Ghostty.app"))
		},
	},
	{
		ID: "herdr", Label: "herdr", Group: "Terminal",
		Custom: map[OS]Installer{
			anyUnix: script("https://herdr.dev/install.sh", scriptOpts{}),
			Windows: psScript("https://herdr.dev/install.ps1", nil),
		},
		Installed: cmdInstalled("herdr"),
	},
	{
		ID: "claude", Label: "Claude Code", Group: "AI agents",
		// With zstd (from core) the upstream script fetches the 151 MB compressed build instead of the 426 MB binary.
		Needs: []string{"core"},
		Custom: map[OS]Installer{
			anyUnix: script("https://claude.ai/install.sh", scriptOpts{Shell: "bash"}),
			Windows: psScript("https://claude.ai/install.ps1", nil),
		},
		Installed: cmdInstalled("claude"),
	},
	{
		ID: "codex", Label: "Codex CLI", Group: "AI agents",
		// The script asks "Start Codex now?" on /dev/tty (Read-Host on Windows), which a closed stdin does not prevent.
		Custom: map[OS]Installer{
			anyUnix: script("https://chatgpt.com/codex/install.sh", scriptOpts{Env: map[string]string{"CODEX_NON_INTERACTIVE": "1"}}),
			Windows: psScript("https://chatgpt.com/codex/install.ps1", map[string]string{"CODEX_NON_INTERACTIVE": "1"}),
		},
		Installed: cmdInstalled("codex"),
	},
	{
		ID: "agy", Label: "Antigravity CLI (agy)", Hint: "sign in once with `agy`", Group: "AI agents",
		// On Windows the installer may set the user PATH (no rc file involved) but not aliases, which would go into the linked profile.
		Custom:    map[OS]Installer{anyUnix: agyInstall, Windows: psScript("https://antigravity.google/cli/install.ps1", nil, "--skip-aliases")},
		Installed: cmdInstalled("agy"),
	},
	{
		ID: "kimi", Label: "Kimi Code", Group: "AI agents",
		// PATH comes from zsh/.zshrc; keep upstream from appending to the linked rc file. Windows keeps PATH in the user environment.
		Custom: map[OS]Installer{
			anyUnix: script("https://code.kimi.com/kimi-code/install.sh", scriptOpts{
				Shell: "bash", Env: map[string]string{"KIMI_NO_MODIFY_PATH": "1"},
			}),
			Windows: psScript("https://code.kimi.com/kimi-code/install.ps1", nil),
		},
		Installed: cmdInstalled("kimi"),
	},
	{
		ID: "omo", Label: "OmO", Group: "AI agents",
		Custom: map[OS]Installer{Windows: psScript("https://get.omo.dev/install.ps1", nil), anyUnix: func(ctx *JobContext, p Platform) error {
			env := map[string]string{"OMO_NO_MODIFY_PATH": "1"}
			if isRoot {
				// The OmO installer refuses root unless the root install is declared intentional.
				env["OMO_INSTALL_ALLOW_SUDO"] = "1"
			}
			return script("https://get.omo.dev/install.sh", scriptOpts{Shell: "bash", Env: env})(ctx, p)
		}},
		Installed: cmdInstalled("omo"),
	},
	{
		ID: "omp", Label: "OMP (Oh My Pi)", Hint: "on desktops Tern installs and updates it", Group: "AI agents",
		Needs: []string{"bun"},
		// Headless machines need it from here; on desktops Tern manages OMP, so only install it on request.
		OptIn:     func(p Platform) bool { return p.Desktop },
		Custom:    map[OS]Installer{anyUnix: ompInstall, Windows: ompInstall},
		Installed: cmdInstalled("omp"),
	},
	{
		ID: "rea", Label: "REA (Reverse Engineer Anything)", Hint: "MCP server + CLI; requires Node 22/24+", Group: "AI agents",
		Needs: []string{"nvm"},
		Custom: map[OS]Installer{
			anyUnix: reaInstallUnix,
			Windows: reaInstallWindows,
		},
		Installed: succeeds("rea", "--version"),
	},
	{
		ID: "tla", Label: "TLA+ model checker (tla-ts)", Hint: "TypeScript/JS to TLA+; requires Node 24+", Group: "AI agents",
		Needs: []string{"nvm"},
		Custom: map[OS]Installer{
			anyUnix: tlaInstallUnix,
			Windows: tlaInstallWindows,
		},
		Installed: cmdInstalled("tla"),
	},
	{
		ID: "omp-computer-use", Label: "OMP Computer Use", Hint: "macOS browser-relay, real-chrome relay, and Freefall", Group: "AI agents",
		Only:      []OS{MacOS},
		OptIn:     func(Platform) bool { return true },
		Needs:     []string{"core"},
		Custom:    map[OS]Installer{MacOS: ompComputerUseInstall},
		Installed: ompComputerUseInstalled,
	},
	{
		ID: "playwright", Label: "Playwright + browsers", Hint: "~500 MB of browsers", Group: "Extras",
		OptIn:     func(Platform) bool { return true },
		Needs:     []string{"bun"},
		Sudo:      func(p Platform) bool { return p.OS == Debian },
		Custom:    map[OS]Installer{anyUnix: playwrightInstall, Windows: playwrightInstall},
		Installed: cmdInstalled("playwright"),
	},
	{
		ID: "nvm", Label: "nvm + Node LTS", Hint: "Bun-first setups skip this", Group: "Extras",
		OptIn: func(Platform) bool { return true },
		Only:  unix,
		Custom: map[OS]Installer{anyUnix: func(ctx *JobContext, p Platform) error {
			if !exists(homePath(".nvm", "nvm.sh")) {
				// PROFILE=/dev/null: zsh/.zshrc already loads nvm.
				install := script("https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.4/install.sh", scriptOpts{
					Shell: "bash", Env: map[string]string{"PROFILE": "/dev/null"},
				})
				if err := install(ctx, p); err != nil {
					return err
				}
			}
			ctx.Status("nvm install --lts")
			return ctx.Sh(`export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh"; nvm install --lts; nvm alias default 'lts/*'`, nil)
		}},
		Installed: func(Platform) bool {
			return exists(homePath(".nvm", "nvm.sh")) && exists(homePath(".nvm", "alias", "default"))
		},
	},
}

func ompInstall(ctx *JobContext, _ Platform) error {
	if err := bunGlobal(ctx, "@oh-my-pi/pi-coding-agent"); err != nil {
		return err
	}
	// Bun blocks dependency postinstall scripts; onnxruntime-node needs its native binding.
	_ = ctx.Run("bun", "pm", "-g", "trust", "onnxruntime-node", "protobufjs")
	return nil
}

// reaInstallUnix installs rea-agents globally with Node (preferring nvm's default LTS over older
// distro Node), pins ~/.local/bin/rea to that Node binary so MCP clients work outside interactive
// shells, and registers Claude Code (~/.claude.json is machine-local runtime state).
func reaInstallUnix(ctx *JobContext, _ Platform) error {
	ctx.Status("npm install -g rea-agents")
	script := `set -e
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  export NVM_DIR="$HOME/.nvm"
  . "$NVM_DIR/nvm.sh"
fi
node_bin="$(command -v node)"
npm_bin="$(command -v npm)"
if [ -z "$node_bin" ] || [ -z "$npm_bin" ]; then
  echo "REA requires Node.js 22.23.4+ or 24.22.1+ with npm (select the nvm tool or install Node first)" >&2
  exit 1
fi
"$npm_bin" install --global --allow-scripts=frida rea-agents@latest
rea_bin="$(dirname "$node_bin")/rea"
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/rea" <<EOF
#!/usr/bin/env sh
exec "$node_bin" "$rea_bin" "\$@"
EOF
chmod +x "$HOME/.local/bin/rea"
if command -v claude >/dev/null 2>&1; then
  "$HOME/.local/bin/rea" mcp add --agent claude-code --command "rea mcp" || true
fi
if command -v amp >/dev/null 2>&1; then
  "$HOME/.local/bin/rea" mcp add --agent amp --command "rea mcp" || true
fi`
	return ctx.Sh(script, nil)
}

// tlaInstallUnix installs the tla-ts CLI globally with nvm's Node and pins ~/.local/bin/tla to that
// Node binary so non-interactive agent shells bypass older distro Node versions and cold npx.
func tlaInstallUnix(ctx *JobContext, _ Platform) error {
	ctx.Status("npm install -g tla@0.0.24")
	script := `set -e
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  export NVM_DIR="$HOME/.nvm"
  . "$NVM_DIR/nvm.sh"
fi
node_bin="$(command -v node)"
npm_bin="$(command -v npm)"
if [ -z "$node_bin" ] || [ -z "$npm_bin" ]; then
  echo "tla requires Node.js 24+ with npm (select the nvm tool or install Node first)" >&2
  exit 1
fi
"$npm_bin" install --global tla@0.0.24
tla_bin="$(dirname "$node_bin")/tla"
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/tla" <<EOF
#!/usr/bin/env sh
exec "$node_bin" "$tla_bin" "\$@"
EOF
chmod +x "$HOME/.local/bin/tla"`
	return ctx.Sh(script, nil)
}

func tlaInstallWindows(ctx *JobContext, _ Platform) error {
	ctx.Status("npm install -g tla@0.0.24")
	return ctx.Run("npm", "install", "--global", "tla@0.0.24")
}

func reaInstallWindows(ctx *JobContext, _ Platform) error {
	ctx.Status("npm install -g rea-agents")
	if err := ctx.Run("npm", "install", "--global", "--allow-scripts=frida", "rea-agents@latest"); err != nil {
		return err
	}
	if has("claude") {
		_ = ctx.Run("rea", "mcp", "add", "--agent", "claude-code", "--command", "rea mcp")
	}
	if has("amp") {
		_ = ctx.Run("rea", "mcp", "add", "--agent", "amp", "--command", "rea mcp")
	}
	return nil
}

func playwrightInstall(ctx *JobContext, p Platform) error {
	if err := bunGlobal(ctx, "playwright"); err != nil {
		return err
	}
	if p.OS == Debian {
		ctx.Status("system libraries")
		if err := ctx.Run(sudo("env", "PATH="+os.Getenv("PATH"), which("bun"), "x", "playwright", "install-deps")...); err != nil {
			return err
		}
	}
	ctx.Status("browsers")
	return ctx.Run("bun", "x", "playwright", "install")
}

// buildToolJobs makes one job for the batched native install plus one per custom installer, wired by Needs.
func buildToolJobs(selected []Tool, p Platform) []Job {
	var native []Tool
	jobOf := map[string]string{}
	for _, tool := range selected {
		jobOf[tool.ID] = tool.ID
		if kind, _ := tool.method(p); kind == nativeMethod {
			native = append(native, tool)
			jobOf[tool.ID] = "native"
		}
	}

	var jobs []Job
	if len(native) > 0 {
		var packages, casks []string
		for _, tool := range native {
			for _, name := range tool.Native.For(p.Pkg) {
				if !slices.Contains(packages, name) {
					packages = append(packages, name)
				}
			}
			if p.Pkg == "brew" {
				casks = append(casks, tool.Native.Cask...)
			}
		}
		jobs = append(jobs, Job{
			ID:    "native",
			Label: p.Pkg + ": " + strings.Join(append(slices.Clone(packages), casks...), " "),
			Run: func(ctx *JobContext) error {
				switch p.Pkg {
				case "apt":
					ctx.Status("apt-get update")
					if err := ctx.Run(sudo("apt-get", "update")...); err != nil {
						return err
					}
					ctx.Status("apt-get install")
					// Recommends would double the download (xdg-utils alone pulls in X11 tools); the few worth having are listed in core.
					if err := ctx.Run(sudo(append([]string{"env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends"}, packages...)...)...); err != nil {
						return err
					}
				case "pacman":
					if err := ctx.Run(sudo(append([]string{"pacman", "-S", "--needed", "--noconfirm"}, packages...)...)...); err != nil {
						return err
					}
				case "brew":
					env := map[string]string{"HOMEBREW_NO_ENV_HINTS": "1"}
					if len(packages) > 0 {
						if err := ctx.RunEnv(env, append([]string{"brew", "install"}, packages...)...); err != nil {
							return err
						}
					}
					if len(casks) > 0 {
						if err := ctx.RunEnv(env, append([]string{"brew", "install", "--cask"}, casks...)...); err != nil {
							return err
						}
					}
				}
				for _, tool := range native {
					if tool.AfterNative != nil {
						if err := tool.AfterNative(ctx, p); err != nil {
							return err
						}
					}
				}
				return nil
			},
		})
	}

	for _, tool := range selected {
		kind, run := tool.method(p)
		if kind != customMethod {
			continue
		}
		var deps []string
		for _, id := range tool.Needs {
			if job, ok := jobOf[id]; ok && !slices.Contains(deps, job) {
				deps = append(deps, job)
			}
		}
		// Privileged jobs wait for the package manager so apt/dpkg locks never collide (also when running as root).
		if tool.Sudo != nil && tool.Sudo(p) && len(native) > 0 && p.sudoPkg() && !slices.Contains(deps, "native") {
			deps = append(deps, "native")
		}
		jobs = append(jobs, Job{ID: tool.ID, Label: tool.Label, Deps: deps, Run: func(ctx *JobContext) error { return run(ctx, p) }})
	}
	return jobs
}
