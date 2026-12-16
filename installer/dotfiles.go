package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

type LinkSpec struct {
	Name string // backup name, may contain "/"
	Src  string
	Dest string
}

// LinkState: ok (already linked), fresh (nothing there), relink (symlink elsewhere), replace (real file/dir, backed up first).
type LinkState string

const (
	linkOK      LinkState = "ok"
	linkFresh   LinkState = "new"
	linkRelink  LinkState = "relink"
	linkReplace LinkState = "replace"
)

type hookContext struct {
	dir       string
	backupDir string
	job       *JobContext
	warn      func(string)
}

type packageRule struct {
	only  []OS
	optIn bool
	hint  string
	// links replaces the default `<pkg>/ -> ~/.config/<pkg>` link.
	links func(dir string, p Platform) []LinkSpec
	// prepare runs before linking and returns a reason to defer the package.
	prepare     func(dir string) string
	afterLink   func(hookContext) error
	afterUnlink func(hookContext) error
}

type DotPackage struct {
	packageRule
	ID    string
	Dir   string
	Specs []LinkSpec
}

func (p DotPackage) id() string { return p.ID }

// notPackages are repo directories that hold no dotfiles.
var notPackages = map[string]bool{"docs": true, "tools": true, "installer": true}

// homeDotfiles are dot-entries inside any package that link straight into $HOME.
var homeDotfiles = map[string]bool{".zshrc": true, ".tmux": true, ".tmux.conf": true, ".claude": true}

var packageRules = map[string]packageRule{
	"aerospace":  {only: []OS{MacOS}},
	"sketchybar": {only: []OS{MacOS}},
	"borders":    {only: []OS{MacOS}},
	"tmux":       {only: unix},
	"zsh":        {only: unix},
	// Neovim and LazyGit read %LOCALAPPDATA% on Windows instead of ~/.config.
	"nvim":    {links: configDirLink},
	"lazygit": {links: configDirLink},
	"powershell": {
		only: []OS{Windows},
		// profile.ps1 is the all-hosts profile of PowerShell 7 and of Windows PowerShell; it loads the
		// other scripts from ~/.config/powershell.
		links: func(dir string, _ Platform) []LinkSpec {
			profile := filepath.Join(dir, "profile.ps1")
			docs := documentsDir()
			return []LinkSpec{
				{"powershell", dir, homePath(".config", "powershell")},
				{"PowerShell/profile.ps1", profile, filepath.Join(docs, "PowerShell", "profile.ps1")},
				{"WindowsPowerShell/profile.ps1", profile, filepath.Join(docs, "WindowsPowerShell", "profile.ps1")},
			}
		},
	},
	"cliproxy": {
		optIn: true,
		hint:  "legacy local proxy, superseded by the hub",
		links: func(dir string, _ Platform) []LinkSpec {
			return []LinkSpec{{"cliproxy", dir, homePath(".cliproxy")}}
		},
		afterLink: func(h hookContext) error { return reconcileCliproxy(h.dir, filepath.Join(h.backupDir, "cliproxy")) },
	},
	"omp": {
		links: func(dir string, _ Platform) []LinkSpec { return []LinkSpec{{"omp", dir, homePath(".omp")}} },
		afterLink: func(h hookContext) error {
			reconcileOmp(h.dir, filepath.Join(h.backupDir, "omp"))
			patch := filepath.Join(h.dir, "scripts", "patch-global-omp.mjs")
			// Nothing to patch without OMP. Tern updates the OMP it manages by downloading only the changed
			// parts between versions, so locally patched files would fight it: leave OMP alone when Tern is here.
			if !exists(patch) || !has("omp") || has("tern") {
				return nil
			}
			if !has("bun") {
				h.warn("OMP compatibility patch skipped: bun is not installed")
				return nil
			}
			if err := h.job.Run("bun", patch); err != nil {
				reason := err.Error()
				for _, line := range strings.Split(readLog(h.job.LogPath, 0), "\n") {
					if strings.HasPrefix(line, "error: ") {
						reason = strings.TrimPrefix(line, "error: ")
					}
				}
				h.warn("OMP compatibility patch does not match this OMP version (" + reason + "); update omp/scripts/patch-global-omp.mjs")
			}
			return nil
		},
	},
	"agents": {
		// ~/.config/agents: Kimi's generic skills path. ~/.agents: skills-sh CLI global store.
		links: func(dir string, _ Platform) []LinkSpec {
			return []LinkSpec{
				{"agents", dir, homePath(".config", "agents")},
				{"agents-home", dir, homePath(".agents")},
				{"hub-agy", filepath.Join(dir, "bin", "hub-agy"), homePath(".local", "bin", "hub-agy")},
			}
		},
		afterLink: func(h hookContext) error {
			return syncSkills(filepath.Join(h.dir, "skills"), agentSkillDirs(), h.job.Log)
		},
		afterUnlink: func(h hookContext) error {
			return unsyncSkills(filepath.Join(h.dir, "skills"), agentSkillDirs(), h.job.Log)
		},
	},
	"codex": {
		// ~/.codex also holds the standalone install, so only the tracked config files are linked.
		links: func(dir string, _ Platform) []LinkSpec {
			return []LinkSpec{
				{"codex/config.toml", filepath.Join(dir, ".codex", "config.toml"), homePath(".codex", "config.toml")},
				{"codex/agy.config.toml", filepath.Join(dir, ".codex", "agy.config.toml"), homePath(".codex", "agy.config.toml")},
				{"codex/AGENTS.md", filepath.Join(filepath.Dir(dir), "agents", "rules", "go-scripts.md"), homePath(".codex", "AGENTS.md")},
			}
		},
	},
	"omo": {
		// ~/.omo also holds auth, caches, logs, sessions, and runtimes, so only the tracked config files are linked.
		links: func(dir string, _ Platform) []LinkSpec {
			return []LinkSpec{
				{"omo/omo.jsonc", filepath.Join(dir, "omo.jsonc"), homePath(".omo", "omo.jsonc")},
				{"omo/agent/settings.json", filepath.Join(dir, "agent", "settings.json"), homePath(".omo", "agent", "settings.json")},
				{"omo/agent/models.json", filepath.Join(dir, "agent", "models.json"), homePath(".omo", "agent", "models.json")},
				{"omo/agent/mcp.json", filepath.Join(dir, "agent", "mcp.json"), homePath(".omo", "agent", "mcp.json")},
				{"omo/agent/AGENTS.md", filepath.Join(filepath.Dir(dir), "agents", "rules", "go-scripts.md"), homePath(".omo", "agent", "AGENTS.md")},
			}
		},
	},
	"opencode": {
		// ~/.config/opencode also holds AGENTS.md, skills, themes, tui.json, and node_modules, so only opencode.json is linked.
		links: func(dir string, _ Platform) []LinkSpec {
			return []LinkSpec{
				{"opencode/opencode.json", filepath.Join(dir, "opencode.json"), homePath(".config", "opencode", "opencode.json")},
			}
		},
	},
	"factory": {
		// ~/.factory also holds sessions, cache, logs, droids, plugins, skills, and history.json, so only tracked config files are linked.
		links: func(dir string, _ Platform) []LinkSpec {
			return []LinkSpec{
				{"factory/settings.json", filepath.Join(dir, "settings.json"), homePath(".factory", "settings.json")},
				{"factory/mcp.json", filepath.Join(dir, "mcp.json"), homePath(".factory", "mcp.json")},
			}
		},
	},
	"antigravity": {
		// ~/.gemini/config also holds projects, personal config, and skills, so only mcp_config.json is linked.
		links: func(dir string, _ Platform) []LinkSpec {
			return []LinkSpec{
				{"antigravity/mcp_config.json", filepath.Join(dir, "mcp_config.json"), homePath(".gemini", "config", "mcp_config.json")},
			}
		},
	},
	"kimi": {
		// ~/.kimi-code also holds auth, sessions, and local state, so only mcp.json is linked.
		links: func(dir string, _ Platform) []LinkSpec {
			return []LinkSpec{
				{"kimi/mcp.json", filepath.Join(dir, "mcp.json"), homePath(".kimi-code", "mcp.json")},
			}
		},
	},
	"herdr": {
		// herdr-hc-shell and the socket handling are Unix-only.
		only: unix,
		// ~/.config/herdr holds server runtime (session.json, sockets, logs); only config.toml is linked.
		links: func(dir string, _ Platform) []LinkSpec {
			return []LinkSpec{{"herdr/config.toml", filepath.Join(dir, "config.toml"), homePath(".config", "herdr", "config.toml")}}
		},
		prepare: migrateHerdrLegacySymlink,
	},
	"ghostty": {
		only: unix,
		links: func(dir string, p Platform) []LinkSpec {
			specs := []LinkSpec{{"ghostty", dir, homePath(".config", "ghostty")}}
			if p.OS == MacOS {
				specs = append(specs, LinkSpec{"ghostty/macOS-config", filepath.Join(dir, "config"),
					homePath("Library", "Application Support", "com.mitchellh.ghostty", "config")})
			}
			return specs
		},
	},
}

// discoverPackages treats every top-level directory as a package; packageRules add exceptions.
// Packages meant for other systems are returned separately.
func discoverPackages(dotfilesDir string, p Platform) (packages []DotPackage, otherOS []string, err error) {
	entries, err := os.ReadDir(dotfilesDir)
	if err != nil {
		return nil, nil, err
	}
	for _, entry := range entries {
		id := entry.Name()
		if !entry.IsDir() || id[0] == '.' || notPackages[id] {
			continue
		}
		rule := packageRules[id]
		if len(rule.only) > 0 && !slices.Contains(rule.only, p.OS) {
			otherOS = append(otherOS, id)
			continue
		}
		dir := filepath.Join(dotfilesDir, id)
		base := []LinkSpec{{id, dir, homePath(".config", id)}}
		if rule.links != nil {
			base = rule.links(dir, p)
		}
		inner, _ := os.ReadDir(dir)
		for _, item := range inner {
			if homeDotfiles[item.Name()] {
				base = append(base, LinkSpec{item.Name(), filepath.Join(dir, item.Name()), homePath(item.Name())})
			}
		}
		var specs []LinkSpec
		for _, spec := range base {
			if exists(spec.Src) {
				specs = append(specs, spec)
			}
		}
		packages = append(packages, DotPackage{packageRule: rule, ID: id, Dir: dir, Specs: specs})
	}
	sort.Slice(packages, func(i, j int) bool { return packages[i].ID < packages[j].ID })
	return packages, otherOS, nil
}

// enableCommitHook points git at .githooks so commit messages are checked; a hooks path set to anything else is kept.
func enableCommitHook(dotfilesDir string) {
	if !has("git") || !exists(filepath.Join(dotfilesDir, ".git")) {
		return
	}
	if _, current := capture("git", "-C", dotfilesDir, "config", "--local", "core.hooksPath"); strings.TrimSpace(current) == "" {
		capture("git", "-C", dotfilesDir, "config", "--local", "core.hooksPath", ".githooks")
	}
}

func realpath(path string) string {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return ""
	}
	return real
}

func linkStateOf(spec LinkSpec) LinkState {
	info, err := os.Lstat(spec.Dest)
	if err != nil {
		return linkFresh
	}
	destReal := realpath(spec.Dest)
	linkedHere := destReal != "" && destReal == realpath(spec.Src)
	if info.Mode()&os.ModeSymlink != 0 {
		if linkedHere {
			return linkOK
		}
		return linkRelink
	}
	// Reached through a parent directory that already links into the repo: replacing it would delete the source.
	if linkedHere {
		return linkOK
	}
	return linkReplace
}

type PackageResult struct {
	ID       string
	Changed  []string
	Skipped  []string
	Errors   []string
	Warnings []string
	LogPath  string
}

func linkPackage(pkg DotPackage, replace bool, backupDir, logDir string) *PackageResult {
	job := &JobContext{LogPath: filepath.Join(logDir, "link-"+pkg.ID+".log")}
	result := &PackageResult{ID: pkg.ID, LogPath: job.LogPath}
	if pkg.prepare != nil {
		if reason := pkg.prepare(pkg.Dir); reason != "" {
			result.Skipped = append(result.Skipped, reason)
			return result
		}
	}

	for _, spec := range pkg.Specs {
		state := linkStateOf(spec)
		if state == linkOK {
			continue
		}
		if state != linkFresh && !replace {
			result.Skipped = append(result.Skipped, tilde(spec.Dest)+" exists")
			continue
		}
		if err := applyLink(spec, state, backupDir, job); err != nil {
			result.Errors = append(result.Errors, fmt.Sprintf("%s: %v", tilde(spec.Dest), err))
			continue
		}
		result.Changed = append(result.Changed, spec.Dest)
	}

	if len(result.Errors) == 0 && pkg.afterLink != nil {
		hook := hookContext{pkg.Dir, backupDir, job, func(msg string) { result.Warnings = append(result.Warnings, msg) }}
		if err := pkg.afterLink(hook); err != nil {
			result.Errors = append(result.Errors, "post-link step failed: "+err.Error())
		}
	}
	return result
}

func applyLink(spec LinkSpec, state LinkState, backupDir string, job *JobContext) error {
	switch state {
	case linkReplace:
		backup := filepath.Join(backupDir, spec.Name)
		if err := os.MkdirAll(filepath.Dir(backup), 0o755); err != nil {
			return err
		}
		job.Log("backup " + spec.Dest + " -> " + backup)
		if err := copyTree(spec.Dest, backup); err != nil {
			return fmt.Errorf("backup failed: %w", err)
		}
		if err := os.RemoveAll(spec.Dest); err != nil {
			return err
		}
	case linkRelink:
		if err := os.Remove(spec.Dest); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(filepath.Dir(spec.Dest), 0o755); err != nil {
		return err
	}
	return os.Symlink(spec.Src, spec.Dest)
}

// unlinkPackage removes only symlinks that point at this package's sources.
func unlinkPackage(pkg DotPackage, logDir string) *PackageResult {
	job := &JobContext{LogPath: filepath.Join(logDir, "unlink-"+pkg.ID+".log")}
	result := &PackageResult{ID: pkg.ID, LogPath: job.LogPath}
	for _, spec := range pkg.Specs {
		info, err := os.Lstat(spec.Dest)
		switch {
		case err != nil:
			continue
		case info.Mode()&os.ModeSymlink == 0:
			result.Skipped = append(result.Skipped, tilde(spec.Dest)+" is not a symlink")
		case realpath(spec.Dest) != realpath(spec.Src):
			result.Skipped = append(result.Skipped, tilde(spec.Dest)+" points elsewhere")
		default:
			if err := os.Remove(spec.Dest); err != nil {
				result.Errors = append(result.Errors, err.Error())
				continue
			}
			result.Changed = append(result.Changed, spec.Dest)
		}
	}
	if pkg.afterUnlink != nil {
		hook := hookContext{pkg.Dir, "", job, func(msg string) { result.Warnings = append(result.Warnings, msg) }}
		if err := pkg.afterUnlink(hook); err != nil {
			result.Warnings = append(result.Warnings, "post-unlink step failed: "+err.Error())
		}
	}
	return result
}

// ---------------------------------------------------------------------------
// Package hooks
// ---------------------------------------------------------------------------

// restoreFromBackup copies runtime state from a backup into the repo package:
// directories merge, files never overwrite.
func restoreFromBackup(backup, target string) {
	info, err := os.Lstat(backup)
	if err != nil {
		return
	}
	if info.IsDir() || !exists(target) {
		_ = copyTree(backup, target)
	}
}

func reconcileCliproxy(dir, backup string) error {
	for _, sub := range []string{"auths", "logs"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o755); err != nil {
			return err
		}
	}
	for _, item := range []string{"config.yaml", "auths", "logs"} {
		restoreFromBackup(filepath.Join(backup, item), filepath.Join(dir, item))
	}
	config := filepath.Join(dir, "config.yaml")
	if !exists(config) {
		if err := copyTree(filepath.Join(dir, "config.yaml.example"), config); err != nil {
			return err
		}
	}
	return os.Chmod(config, 0o600)
}

var ompRuntime = []string{
	"agent/agent.db", "agent/agent.db-shm", "agent/agent.db-wal",
	"agent/history.db", "agent/history.db-shm", "agent/history.db-wal",
	"agent/models.db", "agent/models.db-shm", "agent/models.db-wal",
	"agent/sessions", "agent/terminal-sessions", "gpu_cache.json", "logs",
}

func reconcileOmp(dir, backup string) {
	_ = os.MkdirAll(filepath.Join(dir, "agent"), 0o755)
	_ = os.MkdirAll(filepath.Join(dir, "logs"), 0o755)
	for _, item := range ompRuntime {
		restoreFromBackup(filepath.Join(backup, item), filepath.Join(dir, item))
	}
}

var herdrRuntime = []string{"session.json", ".plugins.lock", "release-notes.json", "herdr-server.log", "herdr-client.log", "herdr.sock", "herdr-client.sock"}

// migrateHerdrLegacySymlink: older installs linked ~/.config/herdr to the repo directory. Turn it
// into a real directory (moving runtime state out of the repo) so only config.toml is linked.
func migrateHerdrLegacySymlink(dir string) string {
	target := homePath(".config", "herdr")
	info, err := os.Lstat(target)
	if err != nil || info.Mode()&os.ModeSymlink == 0 || realpath(target) != realpath(dir) {
		return ""
	}
	// Rewriting the directory under a live server orphans its sockets and kills every pane.
	for _, sock := range []string{filepath.Join(target, "herdr.sock"), filepath.Join(target, "herdr-client.sock"), filepath.Join(dir, "herdr.sock")} {
		if info, err := os.Stat(sock); err == nil && info.Mode()&os.ModeSocket != 0 {
			return "herdr server is running: stop it (`herdr server stop`, from outside herdr) and re-run with -p herdr"
		}
	}
	if err := os.Remove(target); err != nil {
		return "could not remove legacy symlink " + tilde(target) + ": " + err.Error()
	}
	if err := os.MkdirAll(target, 0o755); err != nil {
		return "could not create " + tilde(target) + ": " + err.Error()
	}
	for _, item := range herdrRuntime {
		from, to := filepath.Join(dir, item), filepath.Join(target, item)
		if _, err := os.Lstat(from); err == nil && !exists(to) {
			_ = os.Rename(from, to)
		}
	}
	return ""
}

// configDirLink links a package to ~/.config/<pkg>, or to %LOCALAPPDATA%\<pkg> where Windows tools look instead.
func configDirLink(dir string, p Platform) []LinkSpec {
	id := filepath.Base(dir)
	if p.OS == Windows {
		return []LinkSpec{{id, dir, filepath.Join(os.Getenv("LOCALAPPDATA"), id)}}
	}
	return []LinkSpec{{id, dir, homePath(".config", id)}}
}

// documentsDir asks Windows for the Documents folder, which OneDrive often moves out of the profile.
func documentsDir() string {
	if code, out := capture("powershell", "-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('MyDocuments')"); code == 0 && strings.TrimSpace(out) != "" {
		return strings.TrimSpace(out)
	}
	return homePath("Documents")
}

// symlinksAllowed reports whether this user may create symlinks: on Windows that takes Developer Mode or an admin shell.
func symlinksAllowed() bool {
	dir, err := os.MkdirTemp("", "dotfiles-")
	if err != nil {
		return false
	}
	defer os.RemoveAll(dir)
	return os.Symlink(dir, filepath.Join(dir, "link")) == nil
}

// copyTree copies a file or directory like `cp -RL`: symlinks are followed, existing files overwritten,
// and entries that are neither files nor directories (sockets, dangling links) skipped.
func copyTree(src, dst string) error {
	info, err := os.Stat(src)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	switch {
	case info.IsDir():
		if err := os.MkdirAll(dst, 0o755); err != nil {
			return err
		}
		entries, err := os.ReadDir(src)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if err := copyTree(filepath.Join(src, entry.Name()), filepath.Join(dst, entry.Name())); err != nil {
				return err
			}
		}
		return nil
	case info.Mode().IsRegular():
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		in, err := os.Open(src)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, info.Mode().Perm())
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			out.Close()
			return err
		}
		return out.Close()
	}
	return nil
}
