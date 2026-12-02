package main

import (
	"os"
	"strings"

	"charm.land/lipgloss/v2"
	"golang.org/x/term"
)

var (
	stdoutTTY = term.IsTerminal(int(os.Stdout.Fd()))
	stdinTTY  = term.IsTerminal(int(os.Stdin.Fd()))

	bold   = lipgloss.NewStyle().Bold(true)
	dim    = lipgloss.NewStyle().Faint(true)
	red    = lipgloss.NewStyle().Foreground(lipgloss.Red)
	green  = lipgloss.NewStyle().Foreground(lipgloss.Green)
	yellow = lipgloss.NewStyle().Foreground(lipgloss.Yellow)
	cyan   = lipgloss.NewStyle().Foreground(lipgloss.Cyan)
	gray   = lipgloss.NewStyle().Foreground(lipgloss.BrightBlack)
)

// logger prints one symbol-prefixed entry per call; quiet mode keeps only warnings and errors.
// Output goes through lipgloss, which strips styling when stdout is not a terminal.
type logger struct{ quiet bool }

func (l logger) print(symbol, msg string) {
	lines := strings.Split(msg, "\n")
	lipgloss.Printf("%s %s\n", symbol, lines[0])
	for _, line := range lines[1:] {
		lipgloss.Printf("  %s\n", line)
	}
}

func (l logger) Step(msg string) {
	if !l.quiet {
		l.print(cyan.Render("◇"), bold.Render(msg))
	}
}

func (l logger) Info(msg string) {
	if !l.quiet {
		l.print(gray.Render("●"), msg)
	}
}

func (l logger) Note(msg string) {
	if !l.quiet {
		l.print(" ", dim.Render(msg))
	}
}

func (l logger) Success(msg string) {
	if !l.quiet {
		l.print(green.Render("✓"), msg)
	}
}

func (l logger) Warn(msg string) { l.print(yellow.Render("▲"), msg) }

func (l logger) Error(msg string) { l.print(red.Render("✗"), msg) }

func termWidth() int {
	if width, _, err := term.GetSize(int(os.Stdout.Fd())); err == nil && width > 0 {
		return width
	}
	return 80
}

func termHeight() int {
	if _, height, err := term.GetSize(int(os.Stdout.Fd())); err == nil && height > 0 {
		return height
	}
	return 24
}

func truncate(text string, width int) string {
	runes := []rune(text)
	if width <= 1 {
		return ""
	}
	if len(runes) > width {
		return string(runes[:width-1]) + "…"
	}
	return text
}

func tilde(path string) string {
	if strings.HasPrefix(path, home) {
		return "~" + strings.TrimPrefix(path, home)
	}
	return path
}
