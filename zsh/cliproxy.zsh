# CLIProxyAPI hub (see the cliproxy-hub skill). Exports hub-specific names only, never the generic
# ANTHROPIC_*/OPENAI_* variables. The per-machine key stays in ~/.config/cliproxy/api-key.
export CLIPROXY_BASE_URL="https://cliproxy.risktozero.sh"
if [[ -r "$HOME/.config/cliproxy/api-key" ]]; then
  export CLIPROXY_API_KEY="$(<"$HOME/.config/cliproxy/api-key")"
  export STENCIL_API_KEY="${STENCIL_API_KEY:-$CLIPROXY_API_KEY}"
fi
