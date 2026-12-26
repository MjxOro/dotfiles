package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestOmpComputerUseToolPlatformGating(t *testing.T) {
	idx := slices.IndexFunc(tools, func(tool Tool) bool { return tool.ID == "omp-computer-use" })
	if idx < 0 {
		t.Fatalf("omp-computer-use tool not registered in tools slice")
	}
	tool := tools[idx]

	for _, plat := range []Platform{
		{OS: MacOS, Label: "macOS", Arch: "arm64", Pkg: "brew", Desktop: true},
		{OS: Debian, Label: "Ubuntu", Arch: "amd64", Pkg: "apt", Desktop: true},
		{OS: Arch, Label: "Arch Linux", Arch: "amd64", Pkg: "pacman", Desktop: true},
		{OS: Linux, Label: "Linux", Arch: "amd64", Desktop: false},
	} {
		if kind, fn := tool.method(plat); kind != customMethod || fn == nil {
			t.Fatalf("omp-computer-use on %s: got kind=%v fn=%v, want customMethod", plat.OS, kind, fn)
		}
		if tool.OptIn == nil || !tool.OptIn(plat) {
			t.Errorf("omp-computer-use must be OptIn=true on %s so unattended installs skip it by default", plat.OS)
		}
	}

	win := Platform{OS: Windows, Label: "Windows", Arch: "amd64", Desktop: true}
	if kind, _ := tool.method(win); kind != noMethod {
		t.Errorf("omp-computer-use should not be offered on Windows (got kind=%v)", kind)
	}
}

func TestComputerUseCLIFlag(t *testing.T) {
	opts, err := parseArgs(nil)
	if err != nil {
		t.Fatalf("parseArgs(nil): %v", err)
	}
	if opts.ComputerUse {
		t.Errorf("ComputerUse should default to false")
	}

	opts, err = parseArgs([]string{"--computer-use"})
	if err != nil {
		t.Fatalf("parseArgs(--computer-use): %v", err)
	}
	if !opts.ComputerUse {
		t.Errorf("ComputerUse should be true when --computer-use is passed")
	}
}

func TestOmpComputerUseInstallRunsSetupScript(t *testing.T) {
	tmp := t.TempDir()
	fakeHome := filepath.Join(tmp, "home")
	repoDir := filepath.Join(tmp, "omp-computer-use")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatal(err)
	}

	marker := filepath.Join(tmp, "setup-ran")
	script := "#!/bin/sh\nset -eu\nmkdir -p \"$HOME/.local/bin\" \"$HOME/.config/freefall\"\n" +
		"touch \"$HOME/.local/bin/cua-doctor\" \"$HOME/.local/bin/freefall-brain-launcher\" \"$HOME/.local/bin/freefall-mcp-launcher\" \"$HOME/.local/bin/real-chrome-relay\" \"$HOME/.config/freefall/config.toml\"\n" +
		"printf 'ok\\n' > " + marker + "\n"
	setupPath := filepath.Join(repoDir, "setup.sh")
	if err := os.WriteFile(setupPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	origHome := home
	home = fakeHome
	t.Cleanup(func() { home = origHome })
	t.Setenv("HOME", fakeHome)
	t.Setenv("OMP_COMPUTER_USE_DIR", repoDir)

	mac := Platform{OS: MacOS, Label: "macOS", Arch: "arm64", Pkg: "brew", Desktop: true}
	if ompComputerUseInstalled(mac) {
		t.Fatalf("expected ompComputerUseInstalled=false before setup.sh runs")
	}

	ctx := &JobContext{LogPath: filepath.Join(tmp, "job.log")}
	if err := ompComputerUseInstall(ctx, mac); err != nil {
		t.Fatalf("ompComputerUseInstall: %v", err)
	}

	got, err := os.ReadFile(marker)
	if err != nil {
		t.Fatalf("expected setup.sh marker file: %v", err)
	}
	if strings.TrimSpace(string(got)) != "ok" {
		t.Errorf("unexpected marker content: %q", string(got))
	}
	if !ompComputerUseInstalled(mac) {
		t.Errorf("expected ompComputerUseInstalled=true after setup.sh ran")
	}
}
