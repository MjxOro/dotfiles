package main

import (
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
)

var (
	home     = mustHome()
	localBin = filepath.Join(home, ".local", "bin")
	isRoot   = os.Geteuid() == 0
)

func mustHome() string {
	dir, err := os.UserHomeDir()
	if err != nil {
		fmt.Fprintln(os.Stderr, "cannot determine home directory:", err)
		os.Exit(1)
	}
	return dir
}

func homePath(parts ...string) string {
	return filepath.Join(append([]string{home}, parts...)...)
}

// prependPath puts dirs at the front of PATH for this process and every child it starts,
// so tools installed mid-run (into ~/.local/bin, ~/.bun/bin, ...) are found immediately.
func prependPath(dirs ...string) {
	parts := filepath.SplitList(os.Getenv("PATH"))
	for i := len(dirs) - 1; i >= 0; i-- {
		if !slices.Contains(parts, dirs[i]) {
			parts = append([]string{dirs[i]}, parts...)
		}
	}
	os.Setenv("PATH", strings.Join(parts, string(os.PathListSeparator)))
}

func which(cmd string) string {
	path, err := exec.LookPath(cmd)
	if err != nil {
		return ""
	}
	return path
}

func has(cmd string) bool { return which(cmd) != "" }

// capture runs a command and returns its exit code and combined output; a missing executable reports 127.
func capture(args ...string) (int, string) {
	out, err := exec.Command(args[0], args[1:]...).CombinedOutput()
	if exitErr, ok := err.(*exec.ExitError); ok {
		return exitErr.ExitCode(), string(out)
	}
	if err != nil {
		return 127, ""
	}
	return 0, string(out)
}

// sudo prefixes a command with non-interactive sudo; credentials are cached once by acquireSudo.
func sudo(args ...string) []string {
	if isRoot {
		return args
	}
	return append([]string{"sudo", "-n"}, args...)
}

// acquireSudo prompts for the password once and keeps the timestamp fresh while jobs run.
func acquireSudo() bool {
	if isRoot {
		return true
	}
	if !has("sudo") {
		return false
	}
	cmd := exec.Command("sudo", "-v")
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if cmd.Run() != nil {
		return false
	}
	go func() {
		for range time.Tick(time.Minute) {
			_ = exec.Command("sudo", "-n", "-v").Run()
		}
	}()
	return true
}

func currentUser() string {
	if u, err := user.Current(); err == nil {
		return u.Username
	}
	return os.Getenv("USER")
}

// loginShell is the shell recorded for the user, not $SHELL (which only changes at the next login).
func loginShell() string {
	name := currentUser()
	if runtime.GOOS == "darwin" {
		_, out := capture("dscl", ".", "-read", "/Users/"+name, "UserShell")
		_, shell, _ := strings.Cut(out, ":")
		return strings.TrimSpace(shell)
	}
	_, out := capture("getent", "passwd", name)
	fields := strings.Split(strings.TrimSpace(out), ":")
	if len(fields) < 7 {
		return ""
	}
	return fields[6]
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
