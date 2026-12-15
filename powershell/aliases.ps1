# Aliases and agent launchers, the PowerShell counterpart of zsh/aliases.zsh.

function lg { lazygit @args }
function g { git @args }
function gs { git status @args }

function cc { claude --dangerously-skip-permissions @args }

# omp: stay in ~ instead of auto-switching to a temp directory (upstream default without --allow-home).
function omp { & (Get-Command omp -CommandType Application | Select-Object -First 1) --allow-home @args }

# Runs a script block with extra environment variables and restores them afterwards, like `VAR=value command` in zsh.
function Invoke-WithEnv([hashtable]$Vars, [scriptblock]$Command) {
    $saved = @{}
    foreach ($name in $Vars.Keys) {
        $saved[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, $Vars[$name])
    }
    try {
        & $Command
    } finally {
        foreach ($name in $saved.Keys) {
            [Environment]::SetEnvironmentVariable($name, $saved[$name])
        }
    }
}

# Claude Code against another Anthropic-compatible provider; the variables reach only this claude process.
function claudedev([string]$Provider) {
    $vars = switch ($Provider) {
        'zai' {
            @{ ANTHROPIC_BASE_URL = 'https://api.z.ai/api/anthropic'; ANTHROPIC_AUTH_TOKEN = $env:ANTHROPIC_AUTH_TOKEN_OG }
        }
        'mm' {
            @{
                ANTHROPIC_BASE_URL = 'https://api.minimax.io/anthropic'; ANTHROPIC_AUTH_TOKEN = $env:MINIMAX_API_KEY
                ANTHROPIC_MODEL = 'MiniMax-M2'; ANTHROPIC_SMALL_FAST_MODEL = 'MiniMax-M2'; API_TIMEOUT_MS = '3000000'
            }
        }
        default { @{} }
    }
    Invoke-WithEnv $vars { claude }
}

# Restore terminal input after a TUI leaves xterm mouse reporting enabled.
function fixmouse {
    $esc = [char]27
    [Console]::Write("$esc[?1006l$esc[?1003l$esc[?1002l$esc[?1000l")
    'Mouse reporting disabled.'
}

# eza - modern ls replacement; ls is a built-in alias, which would shadow a function of the same name.
if (Get-Command eza -ErrorAction SilentlyContinue) {
    Remove-Item Alias:ls -Force -ErrorAction SilentlyContinue
    function ls { eza --icons --group-directories-first @args }
    function ll { eza -l --icons --group-directories-first @args }
    function la { eza -la --icons --group-directories-first @args }
    function lt { eza --tree --level=2 --icons --group-directories-first @args }
    function lta { eza --tree --level=2 -a --icons --group-directories-first @args }
}
