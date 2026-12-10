# Dotfiles bootstrap for Windows: make sure Go exists, build the installer in installer\
# and run it. Options are the same as ./install.sh; see `.\install.ps1 --help`.
#
# First run on a fresh machine (scripts are blocked until the execution policy allows them):
#   powershell -ExecutionPolicy Bypass -File .\install.ps1

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$DotfilesDir = $PSScriptRoot
$InstallerDir = Join-Path $DotfilesDir 'installer'
$InstallerBin = Join-Path $InstallerDir '.bin\dotfiles-install.exe'

function Fail([string]$Message) {
    Write-Host $Message -ForegroundColor Red
    exit 1
}

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Fail 'Run this from a normal PowerShell, not as Administrator: the agent installers install per user.'
}

# The linked PowerShell profile is a script, which the default policy blocks.
if ((Get-ExecutionPolicy -Scope CurrentUser) -eq 'Undefined' -and
    (Get-ExecutionPolicy -Scope LocalMachine) -in 'Undefined', 'Restricted', 'AllSigned') {
    Write-Host 'Allowing local scripts for this user (execution policy RemoteSigned)...'
    # Saved even when a narrower scope overrides it (e.g. `-ExecutionPolicy Bypass` for this run), but
    # that override is reported as an error, which ErrorActionPreference=Stop would make fatal.
    try {
        Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force
    } catch {
        if ($_.FullyQualifiedErrorId -notlike 'ExecutionPolicyOverride*') { throw }
    }
}

# Official zip into ~\.local\go, as install.sh does; only this script uses it, so the user PATH stays untouched.
$GoRoot = Join-Path $HOME '.local\go'
$env:PATH = "$(Join-Path $GoRoot 'bin');$env:PATH"

# Go 1.21+ fetches the exact toolchain installer/go.mod asks for on its own (GOTOOLCHAIN=auto).
$goUsable = $false
if (Get-Command go -ErrorAction SilentlyContinue) {
    $version = (& go env GOVERSION) -replace '^go1\.(\d+).*$', '$1'
    $goUsable = $version -match '^\d+$' -and [int]$version -ge 21
}
if (-not $goUsable) {
    $arch = switch ($env:PROCESSOR_ARCHITECTURE) {
        'AMD64' { 'amd64' }
        'ARM64' { 'arm64' }
        default { Fail "No Go build for CPU $env:PROCESSOR_ARCHITECTURE" }
    }
    $goVersion = ((Invoke-RestMethod 'https://go.dev/VERSION?m=text') -split "`n")[0].Trim()
    Write-Host "Installing $goVersion to $GoRoot..."
    $tmp = Join-Path ([IO.Path]::GetTempPath()) "go-$([guid]::NewGuid())"
    New-Item -ItemType Directory $tmp | Out-Null
    try {
        $zip = Join-Path $tmp 'go.zip'
        Invoke-WebRequest "https://go.dev/dl/$goVersion.windows-$arch.zip" -OutFile $zip
        # Windows' own tar.exe unpacks zips far faster than Expand-Archive.
        & tar.exe -xf $zip -C $tmp
        if ($LASTEXITCODE) { Fail 'Unpacking Go failed' }
        if (Test-Path $GoRoot) { Remove-Item $GoRoot -Recurse -Force }
        New-Item -ItemType Directory -Force (Split-Path $GoRoot) | Out-Null
        Move-Item (Join-Path $tmp 'go') $GoRoot
    } finally {
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# Incremental: unchanged sources rebuild from Go's build cache in well under a second.
Push-Location $InstallerDir
try {
    & go build -buildvcs=false -o $InstallerBin .
    if ($LASTEXITCODE) { Fail 'Building the installer failed (go build in installer\)' }
} finally {
    Pop-Location
}

# PowerShell turns `-p nvim,zsh` into an array; give the installer back the comma-separated list it expects.
$forwarded = foreach ($arg in $args) { if ($arg -is [array]) { $arg -join ',' } else { $arg } }
& $InstallerBin --dotfiles-dir $DotfilesDir @forwarded
exit $LASTEXITCODE
