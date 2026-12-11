# CLIProxyAPI hub (see the cliproxy-hub skill). Sets hub-specific names only, never the generic
# ANTHROPIC_*/OPENAI_* variables. The per-machine key stays in ~/.config/cliproxy/api-key.
$env:CLIPROXY_BASE_URL = 'https://cliproxy.risktozero.sh'
if (Test-Path "$HOME\.config\cliproxy\api-key") {
    $env:CLIPROXY_API_KEY = "$(Get-Content -Raw "$HOME\.config\cliproxy\api-key")".Trim()
}
