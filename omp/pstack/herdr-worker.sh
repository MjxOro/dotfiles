#!/usr/bin/env bash
#
# Start a long-lived pstack worker: its own git worktree, its own herdr
# workspace, its own omp session. This is the OMP/herdr stand-in for a Cursor
# cloud agent. The worker reports back by writing to the coordinator's
# agent://<pid>, which wakes the coordinator; herdr agent detection is not used
# (it cannot see agents inside herdr-core wrapper shells).
#
# Usage:
#   herdr-worker.sh <name> --brief FILE [--base REF] [--cwd REPO]
#                   [--model SELECTOR] [--thinking LEVEL] [--coordinator PID]
#
#   name         worker name; branch pstack/<name>, herdr workspace label <name>
#   --brief      task brief (markdown); copied to the state dir the worker reads
#   --base       commit or branch the worktree starts from (default HEAD)
#   --cwd        repository to branch from (default $PWD)
#   --model      omp model selector (default cliproxy/claude-opus-5-5)
#   --thinking   omp thinking level (default xhigh)
#   --coordinator  omp pid to report to (default: the calling omp session)
#
# Prints one JSON object: name, branch, path, workspace, pane, brief, coordinator.
# Env: HERDR_SESSION selects a named herdr session (tests); default is the caller's.
#
set -euo pipefail

die() { printf 'herdr-worker: %s\n' "$*" >&2; exit 1; }

[[ $# -ge 1 && $1 != -* ]] || die "usage: herdr-worker.sh <name> --brief FILE [--base REF] [--cwd REPO] [--model SEL] [--thinking LEVEL] [--coordinator PID]"
NAME="$1"; shift
[[ $NAME =~ ^[a-z][a-z0-9-]{0,31}$ ]] || die "name must match [a-z][a-z0-9-]{0,31}: $NAME"

BRIEF="" BASE="HEAD" REPO="$PWD" MODEL="cliproxy/claude-opus-5-5" THINKING="xhigh"
COORD="${PI_TERMINAL_OWNER_PID:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --brief) BRIEF="$2"; shift 2 ;;
    --base) BASE="$2"; shift 2 ;;
    --cwd) REPO="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --thinking) THINKING="$2"; shift 2 ;;
    --coordinator) COORD="$2"; shift 2 ;;
    *) die "unknown flag $1" ;;
  esac
done

[[ -f $BRIEF ]] || die "--brief FILE is required and must exist"
[[ $COORD =~ ^[0-9]+$ ]] || die "no coordinator pid: run from an omp session or pass --coordinator PID"
H=(herdr)
if [[ -n ${HERDR_SESSION:-} ]]; then
  H+=(--session "$HERDR_SESSION")
elif [[ ${HERDR_ENV:-} != 1 ]]; then
  die "not inside a herdr pane (HERDR_ENV != 1); use an isolated task subagent instead"
fi
git -C "$REPO" rev-parse --verify --quiet "$BASE^{commit}" >/dev/null || die "base $BASE is not a commit in $REPO"

HERE="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
WORKER_MD="$HERE/upstream/skills/poteto-mode/worker.md"
[[ -f $WORKER_MD ]] || die "$WORKER_MD missing; run $HERE/sync.sh"
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/pstack/briefs"
mkdir -p "$STATE"
BRIEF_COPY="$STATE/$NAME.md"
cp "$BRIEF" "$BRIEF_COPY"

created="$("${H[@]}" worktree create --cwd "$REPO" --branch "pstack/$NAME" --base "$BASE" --label "$NAME" --no-focus)" \
  || die "herdr worktree create failed: $created"
PANE="$(jq -r '.result.root_pane.pane_id' <<<"$created")"
WS="$(jq -r '.result.workspace.workspace_id' <<<"$created")"
WT="$(jq -r '.result.worktree.path' <<<"$created")"
[[ $PANE == *:* && -d $WT ]] || die "unexpected worktree create response: $created"

# Wait for the shell to draw its prompt so the launch line is not typed into a half-started terminal.
"${H[@]}" pane wait-output "$PANE" --regex '\S' --timeout 20000 >/dev/null || die "pane $PANE never drew a prompt"
sleep 1

KICKOFF="Read $WORKER_MD before anything else. You are pstack worker '$NAME' in worktree $WT on branch pstack/$NAME. Your coordinator is omp agent://$COORD. Read $BRIEF_COPY and do that task with /skill:poteto-mode rules. Commit on your branch; do not push or open a PR unless the brief says so. When you finish or are blocked, write your report to agent://$COORD: first line PASS, ISSUES, or BLOCKED, then branch, head SHA, evidence, and open questions. The coordinator may message you; act on it."
printf -v LAUNCH 'omp --model %q --thinking %q %q' "$MODEL" "$THINKING" "$KICKOFF"
"${H[@]}" pane run "$PANE" "$LAUNCH" >/dev/null || die "pane run failed in $PANE"

jq -n --arg name "$NAME" --arg branch "pstack/$NAME" --arg path "$WT" --arg workspace "$WS" \
  --arg pane "$PANE" --arg brief "$BRIEF_COPY" --arg coordinator "agent://$COORD" \
  '{name:$name, branch:$branch, path:$path, workspace:$workspace, pane:$pane, brief:$brief, coordinator:$coordinator}'
