package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/spf13/pflag"
)

type Options struct {
	DotfilesDir string
	LinkOnly    bool
	Unlink      bool
	Yes         bool
	Interactive bool
	Quiet       bool
	Verbose     bool
	Packages    []string // nil: not given
	InstallNvm  bool
	ComputerUse bool
}

// errHelp is returned after --help printed the usage.
var errHelp = errors.New("help requested")

const usageHead = `Dotfiles installer

Usage: ./install.sh [OPTIONS]

Options:
`

const usageTail = `
Short flags combine (-ly). Tool output goes to ~/.cache/dotfiles-install/<timestamp>/;
replaced files are backed up to ~/.dotfiles_backup/<timestamp>/.

Examples:
  ./install.sh -p nvim,zsh         Link only nvim and zsh (tools are still offered)
  ./install.sh -l -p agents        Relink the skills store and re-run the skill sync
  ./install.sh -y --computer-use   Install defaults plus macOS/Linux OMP computer-use setup
  ./install.sh -u                  Unlink all managed dotfiles
`

func parseArgs(args []string) (Options, error) {
	var opts Options
	var help, interactive bool
	flags := pflag.NewFlagSet("install.sh", pflag.ContinueOnError)
	flags.SortFlags = false
	flags.SetOutput(io.Discard) // errors are reported once, by main
	flags.BoolVarP(&help, "help", "h", false, "Show this help message")
	flags.StringVarP(&opts.DotfilesDir, "dotfiles-dir", "d", "", "Dotfiles `dir` (default: the repo containing install.sh)")
	flags.BoolVarP(&opts.LinkOnly, "link-only", "l", false, "Only link dotfiles, don't install tools")
	flags.BoolVarP(&opts.Unlink, "unlink", "u", false, "Unlink dotfiles for the given packages (default: all)")
	flags.BoolVarP(&opts.Yes, "yes", "y", false, "No prompts: install every missing default tool, link every package,\nback up and replace conflicting files")
	flags.BoolVarP(&interactive, "interactive", "i", false, "Force prompts (default when attached to a terminal)")
	flags.BoolVarP(&opts.Quiet, "quiet", "q", false, "Only print problems (implies no prompts)")
	flags.BoolVarP(&opts.Verbose, "verbose", "v", false, "Print each job's full log when it finishes (also VERBOSE=1)")
	flags.StringSliceVarP(&opts.Packages, "packages", "p", nil, "Comma-separated `list` of packages to link/unlink (e.g. nvim,tmux,zsh)")
	flags.BoolVar(&opts.InstallNvm, "install-nvm", false, "Also install nvm + Node LTS (off by default)")
	flags.BoolVar(&opts.ComputerUse, "computer-use", false, "Also set up OMP computer use on macOS/Linux (off by default)")

	if err := flags.Parse(args); err != nil {
		return opts, fmt.Errorf("%w (see ./install.sh --help)", err)
	}
	if help {
		fmt.Print(usageHead + flags.FlagUsages() + usageTail)
		return opts, errHelp
	}
	if flags.NArg() > 0 {
		return opts, fmt.Errorf("unexpected argument %q (see ./install.sh --help)", flags.Arg(0))
	}
	if interactive && (opts.Yes || opts.Quiet) {
		return opts, errors.New("--interactive cannot be combined with --yes or --quiet")
	}
	opts.Interactive = interactive || (stdinTTY && stdoutTTY && !opts.Yes && !opts.Quiet)
	opts.Verbose = opts.Verbose || os.Getenv("VERBOSE") == "1"
	if flags.Changed("packages") {
		ids := []string{}
		for _, id := range opts.Packages {
			if id = strings.TrimSpace(id); id != "" {
				ids = append(ids, id)
			}
		}
		opts.Packages = ids
	}
	return opts, nil
}
