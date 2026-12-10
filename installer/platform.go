package main

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
)

type OS string

const (
	MacOS   OS = "macos"
	Debian  OS = "debian"
	Arch    OS = "arch"
	Linux   OS = "linux" // any other distribution: scripts and release binaries only
	Windows OS = "windows"
)

// unix lists every system that runs the POSIX install scripts and zsh.
var unix = []OS{MacOS, Debian, Arch, Linux}

type Platform struct {
	OS    OS
	Label string
	Arch  string // GOARCH: amd64, arm64, ...
	Pkg   string // brew, apt, pacman, or "" when no supported package manager exists
	// Desktop machines run GUI apps such as Tern, which installs and updates OMP itself.
	Desktop bool
}

func readOSRelease() map[string]string {
	values := map[string]string{}
	file, err := os.Open("/etc/os-release")
	if err != nil {
		return values
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		if key, value, ok := strings.Cut(scanner.Text(), "="); ok {
			values[key] = strings.Trim(value, `"`)
		}
	}
	return values
}

func detectPlatform() (Platform, error) {
	arch := runtime.GOARCH
	switch runtime.GOOS {
	case "darwin":
		for _, dir := range []string{"/opt/homebrew/bin", "/usr/local/bin"} {
			if exists(dir + "/brew") {
				prependPath(dir)
			}
		}
		pkg := ""
		if has("brew") {
			pkg = "brew"
		}
		return Platform{OS: MacOS, Label: "macOS", Arch: arch, Pkg: pkg, Desktop: true}, nil
	case "linux":
		release := readOSRelease()
		ids := append([]string{release["ID"]}, strings.Fields(release["ID_LIKE"])...)
		label := release["PRETTY_NAME"]
		if label == "" {
			label = "Linux"
		}
		desktop := hasDesktopSession()
		switch {
		case slices.Contains(ids, "debian") || slices.Contains(ids, "ubuntu"):
			return Platform{OS: Debian, Label: label, Arch: arch, Pkg: "apt", Desktop: desktop}, nil
		case slices.Contains(ids, "arch"):
			return Platform{OS: Arch, Label: label, Arch: arch, Pkg: "pacman", Desktop: desktop}, nil
		default:
			return Platform{OS: Linux, Label: label, Arch: arch, Desktop: desktop}, nil
		}
	case "windows":
		// Where the upstream installers put binaries; they edit the user PATH, which this process does not see.
		localAppData := os.Getenv("LOCALAPPDATA")
		prependPath(filepath.Join(localAppData, "agy", "bin"),
			filepath.Join(localAppData, "Programs", "OpenAI", "Codex", "bin"), filepath.Join(localAppData, "Programs", "Herdr", "bin"))
		return Platform{OS: Windows, Label: "Windows", Arch: arch, Desktop: true}, nil
	default:
		return Platform{}, fmt.Errorf("unsupported operating system: %s", runtime.GOOS)
	}
}

// hasDesktopSession reports a running display server or an installed desktop session,
// so a desktop reached over SSH still counts as one.
func hasDesktopSession() bool {
	if os.Getenv("WAYLAND_DISPLAY") != "" || os.Getenv("DISPLAY") != "" {
		return true
	}
	for _, dir := range []string{"/usr/share/xsessions", "/usr/share/wayland-sessions"} {
		if entries, err := os.ReadDir(dir); err == nil && len(entries) > 0 {
			return true
		}
	}
	return false
}

// cpu maps the CPU to a project's release-asset naming; projects only ship amd64 and arm64 builds we use.
func (p Platform) cpu(amd64, arm64 string) (string, error) {
	switch p.Arch {
	case "amd64":
		return amd64, nil
	case "arm64":
		return arm64, nil
	}
	return "", fmt.Errorf("no prebuilt binary for CPU %s", p.Arch)
}

// sudoPkg reports whether the package manager needs root; Homebrew installs per user.
func (p Platform) sudoPkg() bool { return p.Pkg == "apt" || p.Pkg == "pacman" }
