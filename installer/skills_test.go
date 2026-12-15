package main

import (
	"os"
	"path/filepath"
	"testing"
)

func writeSkill(t *testing.T, dir, body string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestSyncSkills(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	store := filepath.Join(repo, "agents", "skills")
	writeSkill(t, filepath.Join(store, "shared"), "shared")
	writeSkill(t, filepath.Join(store, "same"), "same")
	writeSkill(t, filepath.Join(store, "clash"), "store copy")

	// One agent directory outside the repo, one reached through a link into the repo (like ~/.claude).
	outside := filepath.Join(root, "home", ".codex", "skills")
	writeSkill(t, filepath.Join(outside, "new"), "installed by an agent")
	writeSkill(t, filepath.Join(outside, "same"), "same")
	writeSkill(t, filepath.Join(outside, "clash"), "agent copy")
	if err := os.Symlink(filepath.Join(root, "gone"), filepath.Join(outside, "dangling")); err != nil {
		t.Fatal(err)
	}
	writeSkill(t, filepath.Join(store, "dangling"), "dangling")
	foreign := filepath.Join(root, "elsewhere", "foreign")
	writeSkill(t, foreign, "foreign")
	if err := os.Symlink(foreign, filepath.Join(outside, "foreign")); err != nil {
		t.Fatal(err)
	}
	inRepo := filepath.Join(repo, "claude", ".claude")
	if err := os.MkdirAll(inRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	claudeHome := filepath.Join(root, "home", ".claude")
	if err := os.Symlink(inRepo, claudeHome); err != nil {
		t.Fatal(err)
	}

	agentDirs := []string{outside, filepath.Join(claudeHome, "skills")}
	if err := syncSkills(store, agentDirs, func(string) {}); err != nil {
		t.Fatal(err)
	}

	linked := func(dir, name string) {
		t.Helper()
		if !pointsAt(filepath.Join(dir, name), filepath.Join(store, name)) {
			t.Errorf("%s/%s does not link to the store", dir, name)
		}
	}
	for _, name := range []string{"shared", "same", "new", "dangling"} {
		linked(outside, name)
	}
	if data, err := os.ReadFile(filepath.Join(store, "new", "SKILL.md")); err != nil || string(data) != "installed by an agent" {
		t.Errorf("the agent's own skill was not adopted into the store: %q, %v", data, err)
	}
	if info, err := os.Lstat(filepath.Join(outside, "clash")); err != nil || !info.IsDir() {
		t.Errorf("a skill that differs from the store copy must stay a real directory: %v", err)
	}
	if real := realpath(filepath.Join(outside, "foreign")); real != realpath(foreign) {
		t.Errorf("a link to somewhere else must be left alone, now resolves to %q", real)
	}
	for _, name := range []string{"shared", "same", "new", "clash", "dangling"} {
		linked(filepath.Join(inRepo, "skills"), name)
	}
	if target, err := os.Readlink(filepath.Join(inRepo, "skills", "shared")); err != nil || filepath.IsAbs(target) {
		t.Errorf("links inside the repo must be relative to survive moving the checkout, got %q (%v)", target, err)
	}

	if err := unsyncSkills(store, agentDirs, func(string) {}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"shared", "new"} {
		if _, err := os.Lstat(filepath.Join(outside, name)); err == nil {
			t.Errorf("unsync left the store link %s", name)
		}
	}
	if !exists(filepath.Join(outside, "clash")) || !exists(filepath.Join(outside, "foreign")) {
		t.Error("unsync must remove only links into the store")
	}
}

func TestSyncSkillsIgnoresHidden(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	store := filepath.Join(repo, "agents", "skills")
	writeSkill(t, filepath.Join(store, "shared"), "shared")
	writeSkill(t, filepath.Join(store, ".system"), "store hidden dir")
	if err := os.WriteFile(filepath.Join(store, ".DS_Store"), []byte("junk"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(store, ".hidden.md"), []byte("hidden md"), 0o644); err != nil {
		t.Fatal(err)
	}

	codex := filepath.Join(root, "home", ".codex", "skills")
	writeSkill(t, filepath.Join(codex, ".system"), "codex system skill")
	writeSkill(t, filepath.Join(codex, ".agent-only"), "agent only hidden skill")
	if err := os.WriteFile(filepath.Join(codex, ".notes.md"), []byte("hidden note"), 0o644); err != nil {
		t.Fatal(err)
	}
	foreign := filepath.Join(root, "elsewhere", "hidden-target")
	writeSkill(t, foreign, "hidden target")
	if err := os.Symlink(foreign, filepath.Join(codex, ".hidden-link")); err != nil {
		t.Fatal(err)
	}

	factory := filepath.Join(root, "home", ".factory", "skills")
	if err := os.MkdirAll(factory, 0o755); err != nil {
		t.Fatal(err)
	}
	// Pre-existing hidden symlink into the store (from an older installer run) should be pruned.
	if err := os.Symlink(filepath.Join(store, ".system"), filepath.Join(factory, ".system")); err != nil {
		t.Fatal(err)
	}

	agentDirs := []string{codex, factory}
	if err := syncSkills(store, agentDirs, func(string) {}); err != nil {
		t.Fatal(err)
	}

	for _, dir := range agentDirs {
		if !pointsAt(filepath.Join(dir, "shared"), filepath.Join(store, "shared")) {
			t.Errorf("%s/shared does not link to the store", dir)
		}
		for _, name := range []string{".DS_Store", ".hidden.md"} {
			if _, err := os.Lstat(filepath.Join(dir, name)); err == nil {
				t.Errorf("hidden store entry %s was fanned out into %s", name, dir)
			}
		}
	}

	// Hidden store and agent directories must not be fanned out, and stale hidden store links must be pruned.
	for _, name := range []string{".system", ".agent-only"} {
		if _, err := os.Lstat(filepath.Join(factory, name)); err == nil {
			t.Errorf("hidden entry %s was fanned out or not pruned in factory", name)
		}
	}

	// Hidden agent entries must not be adopted into the store or replaced with links.
	for _, name := range []string{".agent-only", ".notes.md", ".hidden-link"} {
		if _, err := os.Lstat(filepath.Join(store, name)); err == nil {
			t.Errorf("hidden agent entry %s was adopted into the store", name)
		}
	}
	if real := realpath(filepath.Join(codex, ".hidden-link")); real != realpath(foreign) {
		t.Errorf("foreign hidden symlink must stay untouched, got %q", real)
	}
	if info, err := os.Lstat(filepath.Join(codex, ".system")); err != nil || !info.IsDir() {
		t.Errorf("hidden agent directory .system must remain a real directory: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(codex, ".system", "SKILL.md")); err != nil || string(data) != "codex system skill" {
		t.Errorf("hidden agent directory .system was modified: %q, %v", data, err)
	}
}
