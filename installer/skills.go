package main

import (
	"bytes"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// The skills store (agents/skills/<name>/SKILL.md) is shared by every agent: each installed agent's own
// skills directory gets one symlink per skill. The skills CLI's global store (~/.agents/skills) is the
// same directory through the ~/.agents link, so `npx skills add ... -g` lands in the repo directly.

// agentSkillDirs lists the skills directory of every installed agent.
func agentSkillDirs() []string {
	var dirs []string
	for _, agent := range []struct{ home, skills string }{
		{homePath(".claude"), homePath(".claude", "skills")},
		{homePath(".codex"), homePath(".codex", "skills")},
		{homePath(".kimi-code"), homePath(".kimi-code", "skills")},
		{homePath(".kimi"), homePath(".kimi", "skills")},
		{homePath(".omp"), homePath(".omp", "agent", "skills")},
		{homePath(".omo"), homePath(".omo", "agent", "skills")},
		{homePath(".factory"), homePath(".factory", "skills")},
		{homePath(".config", "opencode"), homePath(".config", "opencode", "skills")},
		{homePath(".gemini", "config"), homePath(".gemini", "config", "skills")},
	} {
		if exists(agent.home) {
			dirs = append(dirs, agent.skills)
		}
	}
	return dirs
}

// syncSkills adopts skills that agents installed into their own directory into the store, then links
// every store skill into every agent directory. Entries that differ from the store copy or link
// somewhere else are left alone and noted in the log.
func syncSkills(store string, agentDirs []string, log func(string)) error {
	if err := os.MkdirAll(store, 0o755); err != nil {
		return err
	}
	if real := realpath(store); real != "" {
		store = real
	}
	for _, agentDir := range agentDirs {
		if err := os.MkdirAll(agentDir, 0o755); err != nil {
			return err
		}
		// ~/.claude links into this repo, so its skills get relative links that survive moving the checkout.
		if real := realpath(agentDir); real != "" {
			agentDir = real
		}
		log("syncing " + agentDir)
		entries, err := os.ReadDir(agentDir)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") {
				link := filepath.Join(agentDir, entry.Name())
				if pointsAt(link, filepath.Join(store, entry.Name())) {
					if err := os.Remove(link); err != nil {
						return err
					}
					log("pruned hidden store link " + link)
				}
				continue
			}
			if isSkillEntry(entry) {
				if err := adoptOrLink(store, agentDir, entry.Name(), log); err != nil {
					return err
				}
			}
		}
		entries, err = os.ReadDir(store)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			if !entry.IsDir() && !strings.HasSuffix(entry.Name(), ".md") {
				continue
			}
			if _, err := os.Lstat(filepath.Join(agentDir, entry.Name())); err != nil {
				if err := linkSkill(store, filepath.Join(store, entry.Name()), filepath.Join(agentDir, entry.Name()), log); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// unsyncSkills removes the agent links that point into the store; real directories stay.
func unsyncSkills(store string, agentDirs []string, log func(string)) error {
	for _, agentDir := range agentDirs {
		entries, err := os.ReadDir(agentDir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			link := filepath.Join(agentDir, entry.Name())
			if pointsAt(link, filepath.Join(store, entry.Name())) {
				if err := os.Remove(link); err != nil {
					return err
				}
				log("unlinked " + link)
			}
		}
	}
	return nil
}

func isSkillEntry(entry fs.DirEntry) bool {
	if strings.HasPrefix(entry.Name(), ".") {
		return false
	}
	return entry.IsDir() || entry.Type()&fs.ModeSymlink != 0 || strings.HasSuffix(entry.Name(), ".md")
}

// pointsAt reports whether link is a symlink that resolves to target.
func pointsAt(link, target string) bool {
	info, err := os.Lstat(link)
	if err != nil || info.Mode()&fs.ModeSymlink == 0 {
		return false
	}
	resolved := realpath(link)
	return resolved != "" && resolved == realpath(target)
}

func adoptOrLink(store, agentDir, name string, log func(string)) error {
	stored, entry := filepath.Join(store, name), filepath.Join(agentDir, name)
	info, err := os.Lstat(entry)
	if err != nil || pointsAt(entry, stored) {
		return nil
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		if exists(entry) {
			log("WARNING: " + entry + " is a foreign link; left alone")
			return nil
		}
		log("replacing dangling link " + entry)
		return linkSkill(store, stored, entry, log)
	}
	if exists(stored) {
		if !sameTree(entry, stored) {
			log("WARNING: " + entry + " differs from the store copy; left alone")
			return nil
		}
		if err := os.RemoveAll(entry); err != nil {
			return err
		}
		return linkSkill(store, stored, entry, log)
	}
	if err := os.Rename(entry, stored); err != nil {
		// The store and the agent directory may sit on different volumes.
		if err := copyTree(entry, stored); err != nil {
			return err
		}
		if err := os.RemoveAll(entry); err != nil {
			return err
		}
	}
	log("adopted " + entry + " into the store")
	return linkSkill(store, stored, entry, log)
}

// linkSkill replaces link with a symlink to the store entry, relative when the link itself lives in the repo.
func linkSkill(store, stored, link string, log func(string)) error {
	target := stored
	repo := filepath.Dir(filepath.Dir(store))
	if rel, err := filepath.Rel(repo, link); err == nil && !strings.HasPrefix(rel, "..") {
		if rel, err := filepath.Rel(filepath.Dir(link), stored); err == nil {
			target = rel
		}
	}
	if err := os.Remove(link); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := os.Symlink(target, link); err != nil {
		return err
	}
	log("linked " + filepath.Base(link) + " <- " + target)
	return nil
}

// sameTree compares two files or directory trees by content, following symlinks like `diff -r`.
func sameTree(a, b string) bool {
	filesA, filesB := treeFiles(a), treeFiles(b)
	if filesA == nil || filesB == nil || len(filesA) != len(filesB) {
		return false
	}
	for rel, data := range filesA {
		other, ok := filesB[rel]
		if !ok || !bytes.Equal(data, other) {
			return false
		}
	}
	return true
}

func treeFiles(root string) map[string][]byte {
	files := map[string][]byte{}
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		files[filepath.ToSlash(rel)] = data
		return nil
	})
	if err != nil {
		return nil
	}
	return files
}
