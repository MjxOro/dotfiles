# PowerShell profile for PowerShell 7 and Windows PowerShell 5.1, the Windows counterpart of zsh/.zshrc.
# The installer links it to Documents\PowerShell\profile.ps1 and Documents\WindowsPowerShell\profile.ps1,
# and this directory to ~/.config/powershell. Keep it ASCII: Windows PowerShell reads BOM-less files as ANSI.

# Most installers add themselves to the user PATH; these ones may not.
foreach ($dir in "$HOME\.kimi-code\bin", "$HOME\.bun\bin", "$HOME\.local\bin") {
    if ((Test-Path $dir) -and ($env:PATH -split ';') -notcontains $dir) {
        $env:PATH = "$dir;$env:PATH"
    }
}

$env:EDITOR = 'nvim'

# The other scripts here (aliases.ps1, cliproxy.ps1 and a gitignored secrets.ps1 for per-machine values).
foreach ($script in Get-ChildItem "$HOME\.config\powershell\*.ps1" -ErrorAction SilentlyContinue) {
    if ($script.Name -ne 'profile.ps1') {
        . $script.FullName
    }
}

if (Get-Command starship -ErrorAction SilentlyContinue) {
    $env:STARSHIP_CONFIG = "$HOME\.config\starship\starship.toml"
    Invoke-Expression (& starship init powershell)
}
