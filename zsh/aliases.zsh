# basic Commands
alias ll="ls -la"

# git
alias lg="lazygit"
alias g="git"
alias gs="git status"

# misc
alias updateZsh="source ~/.zshrc"

# omp: stay in ~ instead of auto-switching to /tmp (upstream default without --allow-home)
alias omp='omp --allow-home'

fixmouse() {
  # Restore terminal input after a TUI or tmux leaves xterm mouse reporting enabled.
  printf '\e[?1006l\e[?1003l\e[?1002l\e[?1000l'

  if [[ -t 0 ]]; then
    stty sane
  fi

  if [[ "${1:-}" == "--hard" ]]; then
    reset
    return
  fi

  printf '\nMouse reporting disabled and tty restored. Run fixmouse --hard if the terminal is still broken.\n'
}

alias cc="claude --dangerously-skip-permissions"

# Claude Code against another Anthropic-compatible provider; the variables reach only this claude process.
claudedev() {
  case "${1:-}" in
    zai)
      ANTHROPIC_BASE_URL="https://api.z.ai/api/anthropic" ANTHROPIC_AUTH_TOKEN="$ANTHROPIC_AUTH_TOKEN_OG" command claude
      ;;
    kimi)
      ANTHROPIC_BASE_URL="https://api.moonshot.ai/anthropic" ANTHROPIC_AUTH_TOKEN=redacted \
        ANTHROPIC_MODEL=kimi-k2-thinking ANTHROPIC_SMALL_FAST_MODEL=kimi-latest command claude
      ;;
    mm)
      ANTHROPIC_BASE_URL="https://api.minimax.io/anthropic" ANTHROPIC_AUTH_TOKEN="$MINIMAX_API_KEY" \
        ANTHROPIC_MODEL=MiniMax-M2 ANTHROPIC_SMALL_FAST_MODEL=MiniMax-M2 API_TIMEOUT_MS=3000000 command claude
      ;;
    *)
      command claude
      ;;
  esac
}

#tmux dev
fdev() {
  local session="fdev"

  # Kill any existing session
  tmux kill-session -t "$session" 2>/dev/null

  # Create attached session and build layout in one tmux command
  tmux new-session -s "$session" \; \
    split-window -h \; \
    split-window -h \; \
    split-window -h \; \
    select-pane -t 0 \; \
    split-window -v \; \
    send-keys -t 0 "echo 'start'" C-m \; \
    send-keys -t 1 "echo 'start'" C-m \; \
    send-keys -t 2 "echo 'start'" C-m \; \
    send-keys -t 3 "echo 'start'" C-m \; \
    select-pane -t 0
}
dev() {
  local session="dev"
  local editor="${2:-nvim}"

  # Kill any existing sessions
  tmux kill-session -t "$session" 2>/dev/null
  tmux kill-session -t "agents" 2>/dev/null

  # Create dev session with panes
  tmux new-session -s "$session" \; \
    split-window -h -p 20 \; \
    split-window -v -p 20 -t 0 \; \
    split-window -h -p 50 -t 1 \; \
    send-keys -t 0 "$editor ." C-m \; \
    send-keys -t 1 "echo 'ready'" C-m \; \
    send-keys -t 2 "echo 'ready'" C-m \; \
    send-keys -t 3 "claudedev" C-m \; \
    select-pane -t 0 \; \
    new-window -n "agents" \; \
    split-window -h \; \
    split-window -h \; \
    split-window -h -t 0 \; \
    send-keys -t 0 "echo 'start'" C-m \; \
    send-keys -t 1 "echo 'start'" C-m \; \
    send-keys -t 2 "echo 'start'" C-m \; \
    send-keys -t 3 "echo 'start'" C-m \; \
    select-pane -t 0
}
tkill() {
  local target="${1:-dev}"   # default to "dev" if no arg given
  tmux kill-session -t "$target" 2>/dev/null
}

tmux_nvim_lazygit_layout() {
  local session="nvlg"

  tmux kill-session -t "$session" 2>/dev/null
  tmux new-session -d -s "$session" -c "$PWD"
  tmux split-window -h -t "$session":0 -c "$PWD"
  tmux send-keys -t "$session":0.0 "nvim ." C-m
  tmux send-keys -t "$session":0.1 "lazygit" C-m
  tmux select-pane -t "$session":0.0

  if [ -n "$TMUX" ]; then
    tmux switch-client -t "$session"
  else
    tmux attach-session -t "$session"
  fi
}

alias nvlg="tmux_nvim_lazygit_layout"
