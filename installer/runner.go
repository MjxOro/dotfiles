package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"charm.land/bubbles/v2/spinner"
	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
)

// JobContext sends every command's output to the job's log file, never to the terminal.
type JobContext struct {
	LogPath string
	mu      sync.Mutex
	detail  string
}

func (c *JobContext) Status(text string) {
	c.mu.Lock()
	c.detail = text
	c.mu.Unlock()
}

func (c *JobContext) Detail() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.detail
}

func (c *JobContext) Log(line string) {
	if file, err := os.OpenFile(c.LogPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		fmt.Fprintln(file, line)
		file.Close()
	}
}

// RunEnv runs a command with extra environment variables. Stdin is /dev/null, so an
// installer that unexpectedly prompts fails instead of hanging invisibly.
func (c *JobContext) RunEnv(env map[string]string, args ...string) error {
	c.Log("$ " + strings.Join(args, " "))
	file, err := os.OpenFile(c.LogPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer file.Close()
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stdout, cmd.Stderr = file, file
	cmd.Env = os.Environ()
	for key, value := range env {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	err = cmd.Run()
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return fmt.Errorf("%s exited with code %d", filepath.Base(args[0]), exitErr.ExitCode())
	}
	return err
}

func (c *JobContext) Run(args ...string) error { return c.RunEnv(nil, args...) }

// Sh runs a bash script without -u: nvm.sh and several upstream installers reference unset variables.
func (c *JobContext) Sh(script string, env map[string]string) error {
	return c.RunEnv(env, "bash", "-c", "set -eo pipefail\n"+script)
}

// PS runs a Windows PowerShell script; -NonInteractive makes a prompting installer fail instead of hang.
func (c *JobContext) PS(script string, env map[string]string) error {
	return c.RunEnv(env, "powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
		"$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'\n"+script)
}

type Job struct {
	ID    string
	Label string
	Deps  []string
	Run   func(*JobContext) error
}

type JobState string

const (
	pending JobState = "pending"
	running JobState = "running"
	done    JobState = "done"
	failed  JobState = "failed"
	skipped JobState = "skipped"
)

type JobResult struct {
	Label   string
	State   JobState
	Err     string
	LogPath string
}

type BoardMode int

const (
	boardLive BoardMode = iota
	boardLines
	boardQuiet
)

type entry struct {
	job     Job
	ctx     *JobContext
	state   JobState
	err     string
	started time.Time
	elapsed time.Duration
}

func (e *entry) describe(frame string, width int) string {
	width -= 6
	label := e.job.Label
	secs := func(d time.Duration) string {
		if d < time.Second {
			return ""
		}
		return dim.Render(fmt.Sprintf(" %ds", int(d.Seconds())))
	}
	switch e.state {
	case running:
		detail := truncate(e.ctx.Detail(), width-len(label)-10)
		if detail != "" {
			detail = dim.Render("  " + detail)
		}
		return fmt.Sprintf("%s %s%s%s", frame, label, detail, secs(time.Since(e.started)))
	case done:
		return fmt.Sprintf("%s %s%s", green.Render("✓"), label, secs(e.elapsed))
	case failed:
		return fmt.Sprintf("%s %s  %s", red.Render("✗"), label, red.Render(truncate(e.err, width-len(label)-4)))
	case skipped:
		return fmt.Sprintf("%s %s  %s", yellow.Render("−"), label, dim.Render(e.err))
	default:
		return fmt.Sprintf("%s %s", gray.Render("○"), dim.Render(label))
	}
}

type jobDone struct {
	index int
	err   error
}

// board is the Bubble Tea model that schedules the jobs: each starts as soon as its dependencies
// succeed, and a failed dependency skips its dependents. Only Update touches the entries; jobs run
// as commands and report back with jobDone.
type board struct {
	entries []*entry
	byID    map[string]*entry
	mode    BoardMode
	active  int
	width   int
	spinner spinner.Model
}

func (b *board) Init() tea.Cmd {
	cmd := b.advance()
	if b.mode == boardLive {
		return tea.Batch(cmd, b.spinner.Tick)
	}
	return cmd
}

func (b *board) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case jobDone:
		e := b.entries[msg.index]
		b.active--
		e.elapsed = time.Since(e.started)
		if msg.err != nil {
			e.state, e.err = failed, msg.err.Error()
		} else {
			e.state = done
		}
		b.report(e)
		return b, b.advance()
	case spinner.TickMsg:
		var cmd tea.Cmd
		b.spinner, cmd = b.spinner.Update(msg)
		return b, cmd
	case tea.WindowSizeMsg:
		b.width = msg.Width
	}
	return b, nil
}

func (b *board) View() tea.View {
	if b.mode != boardLive {
		return tea.NewView("")
	}
	// The trailing newline leaves the cursor below the board, so output after it cannot overwrite the last row.
	var view strings.Builder
	for _, e := range b.entries {
		view.WriteString("  " + e.describe(b.spinner.View(), b.width) + "\n")
	}
	return tea.NewView(view.String())
}

// report prints a finished job in the line modes; the live view shows every job already.
func (b *board) report(e *entry) {
	if b.mode == boardLines || (b.mode == boardQuiet && e.state == failed) {
		lipgloss.Printf("  %s\n", e.describe("", b.width))
	}
}

// advance starts every job that is ready, skips those whose dependencies failed, and quits once nothing runs.
func (b *board) advance() tea.Cmd {
	var cmds []tea.Cmd
	for changed := true; changed; {
		changed = false
		for i, e := range b.entries {
			if e.state != pending {
				continue
			}
			ready := true
			for _, id := range e.job.Deps {
				dep, ok := b.byID[id]
				if !ok {
					continue
				}
				if dep.state == failed || dep.state == skipped {
					e.state, e.err = skipped, "needs "+dep.job.Label
					b.report(e)
					changed = true
					break
				}
				ready = ready && dep.state == done
			}
			if e.state != pending || !ready {
				continue
			}
			b.active++
			e.state, e.started = running, time.Now()
			cmds = append(cmds, func() tea.Msg { return jobDone{i, e.job.Run(e.ctx)} })
		}
	}
	if b.active == 0 {
		return tea.Quit
	}
	return tea.Batch(cmds...)
}

// runJobs runs the jobs under a live board on a terminal, or prints a line per finished job.
// Input stays with the terminal (cooked mode), so Ctrl-C reaches the installers as SIGINT too
// and the board stops with tea.ErrInterrupted.
func runJobs(jobs []Job, logDir string, mode BoardMode) (map[string]JobResult, error) {
	b := &board{byID: map[string]*entry{}, mode: mode, width: termWidth(),
		spinner: spinner.New(spinner.WithSpinner(spinner.MiniDot), spinner.WithStyle(cyan))}
	for _, job := range jobs {
		e := &entry{job: job, ctx: &JobContext{LogPath: filepath.Join(logDir, job.ID+".log")}, state: pending}
		b.entries = append(b.entries, e)
		b.byID[job.ID] = e
	}
	// The inline view cannot scroll: a board taller than the terminal falls back to lines.
	if b.mode == boardLive && len(b.entries) >= termHeight()-2 {
		b.mode = boardLines
	}
	options := []tea.ProgramOption{tea.WithInput(nil)}
	if b.mode != boardLive {
		options = append(options, tea.WithoutRenderer())
	}
	if _, err := tea.NewProgram(b, options...).Run(); err != nil {
		return nil, err
	}

	results := map[string]JobResult{}
	for _, e := range b.entries {
		results[e.job.ID] = JobResult{Label: e.job.Label, State: e.state, Err: e.err, LogPath: e.ctx.LogPath}
	}
	return results, nil
}
