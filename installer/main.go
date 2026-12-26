// Command dotfiles-install links this repo's dotfiles and installs the tools they expect.
// install.sh builds and runs it; see `./install.sh --help`.
package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/huh/v2"
	"charm.land/lipgloss/v2"
)

const hubURL = "https://cliproxy.risktozero.sh/hub.html"

var hubKeyFile = homePath(".config", "cliproxy", "api-key")

func main() {
	code, err := run()
	switch {
	case errors.Is(err, errHelp):
		os.Exit(0)
	case errors.Is(err, huh.ErrUserAborted):
		fmt.Println("Setup cancelled; nothing was changed.")
		os.Exit(0)
	case errors.Is(err, tea.ErrInterrupted):
		logger{}.Warn("Interrupted; tools that were installing may be incomplete, re-run to finish")
		os.Exit(130)
	case err != nil:
		logger{}.Error(err.Error())
		os.Exit(1)
	}
	os.Exit(code)
}

func run() (int, error) {
	opts, err := parseArgs(os.Args[1:])
	if err != nil {
		return 1, err
	}
	if opts.DotfilesDir == "" {
		// install.sh builds the binary into <repo>/installer/.bin/.
		exe, err := os.Executable()
		if err != nil {
			return 1, err
		}
		opts.DotfilesDir = filepath.Join(filepath.Dir(exe), "..", "..")
	}
	dotfilesDir, err := filepath.Abs(opts.DotfilesDir)
	if err != nil || !exists(dotfilesDir) {
		return 1, fmt.Errorf("dotfiles directory not found: %q", opts.DotfilesDir)
	}
	prependPath(localBin, homePath(".bun", "bin"), homePath(".kimi-code", "bin"), homePath(".cargo", "bin"))
	platform, err := detectPlatform()
	if err != nil {
		return 1, err
	}
	stamp := time.Now().Format("20060102_150405")
	logDir := homePath(".cache", "dotfiles-install", stamp)
	backupDir := homePath(".dotfiles_backup", stamp)
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		return 1, err
	}
	defer os.Remove(logDir) // only succeeds when no job wrote a log

	log := logger{quiet: opts.Quiet}
	if !opts.Quiet {
		lipgloss.Printf("%s %s %s\n\n", cyan.Render("◆"), bold.Render("dotfiles"), dim.Render("· "+platform.Label+" · "+platform.Arch))
	}

	// -----------------------------------------------------------------------
	// Packages
	// -----------------------------------------------------------------------
	packages, otherOS, err := discoverPackages(dotfilesDir, platform)
	if err != nil {
		return 1, err
	}
	var chosen []DotPackage
	for _, pkg := range packages {
		if !pkg.optIn {
			chosen = append(chosen, pkg)
		}
	}
	if opts.Packages != nil {
		var unknown []string
		chosen = nil
		for _, id := range opts.Packages {
			switch {
			case slices.Contains(otherOS, id):
				log.Warn(id + ": not used on " + platform.Label + ", skipped")
			case !slices.ContainsFunc(packages, func(p DotPackage) bool { return p.ID == id }):
				unknown = append(unknown, id)
			}
		}
		if len(unknown) > 0 {
			return 1, fmt.Errorf("unknown package(s): %s; available: %s", strings.Join(unknown, ", "), strings.Join(packageIDs(packages), ", "))
		}
		for _, pkg := range packages {
			if slices.Contains(opts.Packages, pkg.ID) {
				chosen = append(chosen, pkg)
			}
		}
	}

	if opts.Unlink {
		targets := packages
		if opts.Packages != nil {
			targets = chosen
		}
		var results []*PackageResult
		for _, pkg := range targets {
			results = append(results, unlinkPackage(pkg, logDir))
		}
		problems := reportPackages(results, "Unlinked", log)
		return exitCode(problems), nil
	}

	canLink := platform.OS != Windows || symlinksAllowed()
	if !canLink {
		log.Warn("Linking needs Windows Developer Mode, which lets you create symlinks: turn it on (start ms-settings:developers) and re-run. Dotfiles are not linked this time.")
		chosen = nil
	}
	askPackages := opts.Packages == nil && canLink

	// -----------------------------------------------------------------------
	// Tools: probe all in parallel, offer only what is missing and installable here
	// -----------------------------------------------------------------------
	var selected, missing []Tool
	if !opts.LinkOnly {
		if platform.OS == MacOS && platform.Pkg == "" {
			log.Warn("Homebrew not found: brew-only tools are hidden. Install it from https://brew.sh and re-run.")
		}
		var offered []Tool
		var present, unavailable []string
		for _, tool := range tools {
			if kind, _ := tool.method(platform); kind != noMethod {
				offered = append(offered, tool)
			} else if len(tool.Only) == 0 {
				unavailable = append(unavailable, tool.Label)
			}
		}
		installed := probe(offered, platform)
		for i, tool := range offered {
			if installed[i] {
				present = append(present, tool.Label)
			} else {
				missing = append(missing, tool)
			}
		}
		log.Success(fmt.Sprintf("%d of %d tools already installed", len(present), len(offered)))
		if len(present) > 0 {
			log.Note(strings.Join(present, ", "))
		}
		if len(unavailable) > 0 {
			log.Note("No installer on " + platform.Label + ": " + strings.Join(unavailable, ", "))
		}

		for _, tool := range missing {
			if tool.OptIn == nil || !tool.OptIn(platform) || (tool.ID == "nvm" && opts.InstallNvm) || (tool.ID == "omp-computer-use" && opts.ComputerUse) {
				selected = append(selected, tool)
			}
		}
	}

	// -----------------------------------------------------------------------
	// Questions: one form, asked before anything runs so the run itself is unattended.
	// shift+tab goes back to an earlier page.
	// -----------------------------------------------------------------------
	info, statErr := os.Stat(hubKeyFile)
	hubKeyPresent := statErr == nil && info.Size() > 0
	replace := true
	if opts.Interactive {
		toolIDs := make([]string, len(selected))
		for i, tool := range selected {
			toolIDs[i] = tool.ID
		}
		pkgIDs := packageIDs(chosen)
		var hubKey string
		var groups []*huh.Group
		if len(missing) > 0 {
			options := make([]huh.Option[string], len(missing))
			for i, tool := range missing {
				key := fmt.Sprintf("%-10s %s", tool.Group, tool.Label)
				if tool.Hint != "" {
					key += "  (" + tool.Hint + ")"
				}
				options[i] = huh.NewOption(key, tool.ID)
			}
			groups = append(groups, huh.NewGroup(huh.NewMultiSelect[string]().
				Title("Install missing tools").
				Description("space toggles · / filters · enter continues").
				Options(options...).
				Height(min(len(options)+4, termHeight()-4)).
				Value(&toolIDs)))
		}
		if askPackages {
			options := make([]huh.Option[string], len(packages))
			for i, pkg := range packages {
				options[i] = huh.NewOption(fmt.Sprintf("%-11s %s", pkg.ID, dim.Render(packageHint(pkg))), pkg.ID)
			}
			description := ""
			if len(otherOS) > 0 {
				description = "Not for " + platform.Label + ": " + strings.Join(otherOS, ", ")
			}
			groups = append(groups, huh.NewGroup(huh.NewMultiSelect[string]().
				Title("Link dotfiles").
				Description(description).
				Options(options...).
				Height(min(len(options)+4, termHeight()-4)).
				Value(&pkgIDs)))
		}
		conflictsNow := func() []string { return conflicts(pick(packages, pkgIDs, DotPackage.id)) }
		// Follows the dotfiles page; with fixed packages it is only added when something conflicts,
		// so the form never consists of hidden pages alone.
		if askPackages || len(conflictsNow()) > 0 {
			groups = append(groups, huh.NewGroup(huh.NewConfirm().
				Title("Replace existing files?").
				DescriptionFunc(func() string { return strings.Join(conflictsNow(), "\n") }, &pkgIDs).
				Affirmative("Back up & replace").
				Negative("Skip them").
				Value(&replace)).
				WithHideFunc(func() bool { return len(conflictsNow()) == 0 }))
		}
		if !hubKeyPresent {
			// One key per machine, never in the repo (see the cliproxy-hub skill).
			groups = append(groups, huh.NewGroup(huh.NewInput().
				Title("CLIProxyAPI hub key").
				Description("Create one for this machine at "+hubURL+" · empty to skip").
				EchoMode(huh.EchoModePassword).
				Value(&hubKey)))
		}
		if len(groups) > 0 {
			if err := huh.NewForm(groups...).Run(); err != nil {
				return 1, err
			}
		}

		// The form clears itself; keep the answers on screen.
		selected = pick(missing, toolIDs, Tool.id)
		chosen = pick(packages, pkgIDs, DotPackage.id)
		if len(missing) > 0 {
			log.Success("Install: " + listOr(toolLabels(selected), "nothing"))
		}
		if askPackages {
			log.Success("Link: " + listOr(packageIDs(chosen), "nothing"))
		}
		if n := len(conflicts(chosen)); n > 0 && replace {
			log.Success(fmt.Sprintf("Replace %d existing file(s), backing them up", n))
		} else if n > 0 {
			log.Success(fmt.Sprintf("Keep %d existing file(s); those links are skipped", n))
		}
		if hubKey = strings.TrimSpace(hubKey); hubKey != "" {
			if err := saveHubKey(hubKey); err != nil {
				return 1, err
			}
			log.Success("Hub key saved to " + tilde(hubKeyFile))
		}
	}

	// -----------------------------------------------------------------------
	// Install
	// -----------------------------------------------------------------------
	var privileged []string
	for _, tool := range selected {
		if tool.needsSudo(platform) {
			privileged = append(privileged, tool.Label)
		}
	}
	if len(privileged) > 0 {
		log.Step("sudo is needed once for: " + strings.Join(privileged, ", "))
		if !acquireSudo() {
			log.Warn("No sudo access; skipping " + strings.Join(privileged, ", "))
			selected = slices.DeleteFunc(selected, func(t Tool) bool { return t.needsSudo(platform) })
		}
	}

	started := time.Now()
	problems := 0
	if len(selected) > 0 {
		log.Step(fmt.Sprintf("Installing %d tool(s)", len(selected)))
		mode := boardLines
		switch {
		case opts.Quiet:
			mode = boardQuiet
		case stdoutTTY && !opts.Verbose:
			mode = boardLive
		}
		results, err := runJobs(buildToolJobs(selected, platform), logDir, mode)
		if err != nil {
			return 1, err
		}
		if opts.Verbose {
			for _, result := range results {
				log.Info(bold.Render(result.Label) + "\n" + readLog(result.LogPath, 0))
			}
		}
		problems += reportTools(selected, results, platform, log)
	}

	enableCommitHook(dotfilesDir)

	// -----------------------------------------------------------------------
	// Link
	// -----------------------------------------------------------------------
	if !canLink {
		problems++
	}
	if len(chosen) > 0 {
		log.Step(fmt.Sprintf("Linking %d package(s)", len(chosen)))
		var results []*PackageResult
		for _, pkg := range chosen {
			results = append(results, linkPackage(pkg, replace, backupDir, logDir))
		}
		problems += reportPackages(results, "Linked", log)
		if exists(backupDir) {
			log.Info("Replaced files backed up to " + tilde(backupDir))
		}
	}

	if !hubKeyPresent && !opts.Interactive {
		log.Warn("No CLIProxyAPI hub key: create one at " + hubURL + " and save it to " + tilde(hubKeyFile) + " (mode 600)")
	}

	if !opts.Quiet {
		elapsed := time.Since(started).Round(time.Second)
		fmt.Println()
		if problems > 0 {
			lipgloss.Println(yellow.Render(fmt.Sprintf("◆ Finished in %s with %d problem(s) · logs in %s", elapsed, problems, tilde(logDir))))
		} else {
			msg := green.Render("◆ Done in " + elapsed.String())
			if len(selected) > 0 {
				msg += dim.Render(" · open a new shell to pick up new tools")
			}
			lipgloss.Println(msg)
		}
	}
	return exitCode(problems), nil
}

func exitCode(problems int) int {
	if problems > 0 {
		return 1
	}
	return 0
}

func packageIDs(packages []DotPackage) []string {
	ids := make([]string, len(packages))
	for i, pkg := range packages {
		ids[i] = pkg.ID
	}
	return ids
}

// pick keeps the items whose id is in ids, in catalog order.
func pick[T any](items []T, ids []string, id func(T) string) []T {
	var kept []T
	for _, item := range items {
		if slices.Contains(ids, id(item)) {
			kept = append(kept, item)
		}
	}
	return kept
}

// conflicts lists the existing files and foreign symlinks that linking these packages would replace.
func conflicts(packages []DotPackage) []string {
	var found []string
	for _, pkg := range packages {
		for _, spec := range pkg.Specs {
			switch linkStateOf(spec) {
			case linkReplace:
				found = append(found, tilde(spec.Dest)+dim.Render("  backed up first"))
			case linkRelink:
				found = append(found, tilde(spec.Dest)+dim.Render("  symlink elsewhere"))
			}
		}
	}
	return found
}

func toolLabels(list []Tool) []string {
	labels := make([]string, len(list))
	for i, tool := range list {
		labels[i] = tool.Label
	}
	return labels
}

// listOr joins items for display, or returns empty when there are none.
func listOr(items []string, empty string) string {
	if len(items) == 0 {
		return empty
	}
	return strings.Join(items, ", ")
}

func packageHint(pkg DotPackage) string {
	if pkg.hint != "" {
		return pkg.hint
	}
	if len(pkg.Specs) == 0 {
		return "nothing to link"
	}
	var dests []string
	linked := true
	for _, spec := range pkg.Specs {
		dests = append(dests, tilde(spec.Dest))
		linked = linked && linkStateOf(spec) == linkOK
	}
	if linked {
		return "linked"
	}
	return strings.Join(dests, ", ")
}

// probe checks every tool concurrently; several checks spawn `--version` commands.
func probe(list []Tool, p Platform) []bool {
	installed := make([]bool, len(list))
	var wg sync.WaitGroup
	for i, tool := range list {
		wg.Add(1)
		go func() {
			defer wg.Done()
			installed[i] = tool.Installed(p)
		}()
	}
	wg.Wait()
	return installed
}

func saveHubKey(key string) error {
	dir := filepath.Dir(hubKeyFile)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(hubKeyFile, []byte(key+"\n"), 0o600); err != nil {
		return err
	}
	return os.Chmod(hubKeyFile, 0o600)
}

func readLog(path string, lines int) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	text := strings.TrimRight(string(data), "\n")
	if lines > 0 {
		all := strings.Split(text, "\n")
		text = strings.Join(all[max(0, len(all)-lines):], "\n")
	}
	return text
}

// reportTools re-probes every selected tool so the summary reflects the machine, not exit codes.
// Tools from the batched package-manager call share one job, so each failed job is reported once.
func reportTools(selected []Tool, results map[string]JobResult, p Platform, log logger) int {
	installed := probe(selected, p)
	var ok []string
	var jobOrder []string
	missingByJob := map[string][]Tool{}
	for i, tool := range selected {
		if installed[i] {
			ok = append(ok, tool.Label)
			continue
		}
		jobID := tool.ID
		if kind, _ := tool.method(p); kind == nativeMethod {
			jobID = "native"
		}
		if _, seen := missingByJob[jobID]; !seen {
			jobOrder = append(jobOrder, jobID)
		}
		missingByJob[jobID] = append(missingByJob[jobID], tool)
	}
	if len(ok) > 0 {
		log.Success("Installed: " + strings.Join(ok, ", "))
	}

	problems := 0
	for _, jobID := range jobOrder {
		missing := missingByJob[jobID]
		result, ran := results[jobID]
		if ran && result.State == done {
			for _, tool := range missing {
				pending := tool.Pending
				if pending == "" {
					pending = "installer finished but the tool is not on PATH yet; open a new shell"
				}
				log.Warn(tool.Label + ": " + pending)
			}
			continue
		}
		problems += len(missing)
		labels := strings.Join(toolLabels(missing), ", ")
		msg := labels + ": not installed"
		if ran {
			msg = labels + ": " + result.Err
			if result.State == failed {
				if tail := readLog(result.LogPath, 8); tail != "" {
					msg += "\n" + dim.Render(tail)
				}
			}
			msg += "\n" + dim.Render(tilde(result.LogPath))
		}
		log.Error(msg)
	}
	return problems
}

func reportPackages(results []*PackageResult, verb string, log logger) int {
	var changed, unchanged []string
	problems := 0
	for _, r := range results {
		switch {
		case len(r.Errors) > 0:
			problems++
		case len(r.Changed) > 0:
			changed = append(changed, r.ID)
		case len(r.Skipped) == 0:
			unchanged = append(unchanged, r.ID)
		}
	}
	if len(changed) > 0 {
		log.Success(verb + ": " + strings.Join(changed, ", "))
	}
	if len(unchanged) > 0 {
		log.Info(dim.Render("Already in place: " + strings.Join(unchanged, ", ")))
	}
	for _, r := range results {
		for _, skipped := range r.Skipped {
			log.Warn(r.ID + ": skipped, " + skipped)
		}
		for _, warning := range r.Warnings {
			log.Warn(r.ID + ": " + warning)
		}
		for _, e := range r.Errors {
			log.Error(r.ID + ": " + e + "\n" + dim.Render(tilde(r.LogPath)))
		}
	}
	return problems
}
