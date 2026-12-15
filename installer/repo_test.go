package main

// Repo rules that are checked here instead of written into AGENTS.md. Each failure says why the rule exists.

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func gitLines(t *testing.T, args ...string) []string {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", repoRoot(t)}, args...)...).Output()
	if err != nil {
		t.Fatalf("git %s: %v", strings.Join(args, " "), err)
	}
	return strings.Fields(string(out))
}

func TestNoIgnoredFileIsTracked(t *testing.T) {
	if files := gitLines(t, "ls-files", "--cached", "--ignored", "--exclude-standard"); len(files) > 0 {
		t.Errorf(".gitignore marks these as runtime state, but they are committed; untrack them with git rm --cached:\n  %s",
			strings.Join(files, "\n  "))
	}
}

// vendoredSkills holds skill trees copied from upstream by a sync script and loaded through
// skills.customDirectories; they are regenerated, never edited here.
var vendoredSkills = []string{"omp/pstack/upstream/skills/"}

func TestSkillsLiveInSharedStore(t *testing.T) {
	for _, file := range gitLines(t, "ls-files", "*SKILL.md") {
		if strings.HasPrefix(file, "agents/skills/") || slices.ContainsFunc(vendoredSkills, func(dir string) bool { return strings.HasPrefix(file, dir) }) {
			continue
		}
		t.Errorf("%s: skills live in agents/skills/<name>/ so ./install.sh -l -p agents links them into every agent", file)
	}
}

// Shell exports and their PowerShell equivalents ($env:X = ..., [Environment]::SetEnvironmentVariable('X', ...)).
var globalProviderExport = regexp.MustCompile(`(?i)^\s*(?:export\s+|typeset -x\s+|declare -x\s+|\$env:|\[Environment\]::SetEnvironmentVariable\(\s*['"])` +
	`(ANTHROPIC_(?:BASE_URL|AUTH_TOKEN|API_KEY)|OPENAI_(?:BASE_URL|API_KEY))(?:\s*=|['"])`)

func TestNoGlobalProviderVariables(t *testing.T) {
	root := repoRoot(t)
	for _, file := range gitLines(t, "ls-files", "--cached", "--others", "--exclude-standard",
		"*.zsh", "*.sh", "*.bash", "*zshrc", "*bashrc", "*profile", "*.ps1") {
		data, err := os.ReadFile(filepath.Join(root, file))
		if err != nil {
			continue // deleted in the working tree
		}
		for i, line := range strings.Split(string(data), "\n") {
			if match := globalProviderExport.FindStringSubmatch(line); match != nil {
				t.Errorf("%s:%d exports %s to the whole shell. OMP falls back to it for its own providers and the Hermes "+
					"Claude plugin rejects every request while it is set; scope it to one command (VAR=... command tool, "+
					"Invoke-WithEnv in PowerShell) or use the agent's own config", file, i+1, match[1])
			}
		}
	}
}

func TestHubKeyIsNotCommitted(t *testing.T) {
	key, err := os.ReadFile(hubKeyFile)
	if err != nil || len(bytes.TrimSpace(key)) == 0 {
		t.Skip("no hub key on this machine")
	}
	cmd := exec.Command("git", "-C", repoRoot(t), "grep", "-l", "-F", "-e", string(bytes.TrimSpace(key)))
	out, err := cmd.Output()
	if err == nil {
		t.Errorf("the hub key from %s is in tracked files; configs must read the key file instead:\n%s", hubKeyFile, out)
	}
}

func TestCommitMsgHook(t *testing.T) {
	hook := filepath.Join(repoRoot(t), ".githooks", "commit-msg")
	cases := []struct {
		message string
		ok      bool
	}{
		{"feat: share one commit hook with every agent\n\nWhy and how it was verified.\n", true},
		{"fix: OMP sessions no longer report over the pane\n", true},
		{"chore: drop comment lines\n# Please enter the commit message\n", true},
		{"docs: cut at the scissors\n# ------------------------ >8 ------------------------\ndiff --git a/x b/x\n", true},
		{"Merge branch 'main'\n", true},
		{"Revert \"feat: something\"\n", true},
		{"chore(omp): scoped subject\n", false},
		{"refactor!: breaking marker\n", false},
		{"Update dotfiles\n", false},
		{"fix: Capitalized summary\n", false},
		{"fix: trailing period.\n", false},
		{"fix: " + strings.Repeat("x", 68) + "\n", false},
		{"fix: body without a blank line\nsecond line\n", false},
		{"fix: attribution trailer\n\nCo-authored-by: Claude <noreply@anthropic.com>\n", false},
		{"fix: generated line\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n", false},
	}
	for _, c := range cases {
		file := filepath.Join(t.TempDir(), "COMMIT_EDITMSG")
		if err := os.WriteFile(file, []byte(c.message), 0o644); err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command("bash", hook, file).CombinedOutput()
		if got := err == nil; got != c.ok {
			t.Errorf("message %q: accepted=%v, want %v\n%s", c.message, got, c.ok, out)
		}
	}
}
