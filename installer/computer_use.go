package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const defaultComputerUseRepo = "MjxOro/omp-computer-use"

func ompComputerUseRepo() string {
	if repo := strings.TrimSpace(os.Getenv("OMP_COMPUTER_USE_REPO")); repo != "" {
		return repo
	}
	return defaultComputerUseRepo
}

func ompComputerUseDir() string {
	if dir := strings.TrimSpace(os.Getenv("OMP_COMPUTER_USE_DIR")); dir != "" {
		return dir
	}
	return homePath("projects", "omp-computer-use")
}

func ompComputerUseInstalled(_ Platform) bool {
	return exists(homePath(".local", "bin", "cua-doctor")) &&
		exists(homePath(".local", "bin", "freefall-brain-launcher")) &&
		exists(homePath(".local", "bin", "freefall-mcp-launcher")) &&
		exists(homePath(".local", "bin", "real-chrome-relay")) &&
		exists(homePath(".config", "freefall", "config.toml"))
}

func cloneComputerUseRepo(ctx *JobContext, repo, dir string) error {
	if err := os.MkdirAll(filepath.Dir(dir), 0o755); err != nil {
		return err
	}
	ctx.Status("cloning " + repo)

	if has("gh") {
		if code, _ := capture("gh", "auth", "status"); code == 0 {
			if err := ctx.Run("gh", "repo", "clone", repo, dir); err == nil {
				return nil
			}
			_ = os.RemoveAll(dir)
		}
	}

	var lastErr error
	for _, url := range []string{
		"git@github.com:" + repo + ".git",
		"https://github.com/" + repo + ".git",
	} {
		if err := ctx.Run("git", "clone", url, dir); err == nil {
			return nil
		} else {
			lastErr = err
			_ = os.RemoveAll(dir)
		}
	}

	return fmt.Errorf("failed to clone %s (ensure `gh auth login` or GitHub SSH key is configured): %w", repo, lastErr)
}

func ompComputerUseInstall(ctx *JobContext, _ Platform) error {
	dir := ompComputerUseDir()
	setupScript := filepath.Join(dir, "setup.sh")

	if !exists(setupScript) {
		if err := cloneComputerUseRepo(ctx, ompComputerUseRepo(), dir); err != nil {
			return err
		}
	} else if exists(filepath.Join(dir, ".git")) {
		if code, out := capture("git", "-C", dir, "status", "--porcelain"); code == 0 && strings.TrimSpace(out) == "" {
			ctx.Status("updating omp-computer-use")
			_ = ctx.Run("git", "-C", dir, "pull", "--ff-only")
		}
	}

	ctx.Status("running setup.sh")
	return ctx.Run(setupScript)
}
