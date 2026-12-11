#!/usr/bin/env bash
#
# Dotfiles bootstrap: make sure Go exists, build the installer in installer/
# (interactive TUI, parallel installs, linking) and run it.
# Options are documented in `./install.sh --help`.

set -euo pipefail

DOTFILES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALLER_DIR="$DOTFILES_DIR/installer"
INSTALLER_BIN="$INSTALLER_DIR/.bin/dotfiles-install"
GO_ROOT="$HOME/.local/go"
export PATH="$HOME/.local/bin:$GO_ROOT/bin:$PATH"

fail() {
  printf '\033[0;31m%s\033[0m\n' "$1" >&2
  exit 1
}

# Go 1.21+ fetches the exact toolchain installer/go.mod asks for on its own (GOTOOLCHAIN=auto).
go_usable() {
  command -v go >/dev/null 2>&1 || return 1
  local version minor
  version="$(go env GOVERSION 2>/dev/null)" || return 1
  minor="$(printf '%s' "$version" | sed -E 's/^go1\.([0-9]+).*/\1/')"
  [[ "$minor" =~ ^[0-9]+$ ]] && [ "$minor" -ge 21 ]
}

# A bare Linux image may lack curl, which the Go download needs.
ensure_curl() {
  command -v curl >/dev/null 2>&1 && return 0
  local sudo_cmd=()
  [ "$(id -u)" -ne 0 ] && sudo_cmd=(sudo)
  printf 'Installing curl (needed to download Go)...\n'
  if command -v apt-get >/dev/null 2>&1; then
    "${sudo_cmd[@]}" apt-get update -qq >/dev/null && "${sudo_cmd[@]}" apt-get install -y -qq curl ca-certificates >/dev/null
  elif command -v pacman >/dev/null 2>&1; then
    "${sudo_cmd[@]}" pacman -S --needed --noconfirm curl
  else
    fail "Install curl first, then re-run ./install.sh"
  fi
}

# Official tarball into ~/.local/go (no sudo), with go/gofmt linked into ~/.local/bin,
# which zsh/.zshrc already puts on PATH.
install_go() {
  local os arch version tmp
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail "Unsupported OS: $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "No Go build for CPU $(uname -m)" ;;
  esac
  version="$(curl -fsSL 'https://go.dev/VERSION?m=text' | head -n 1)"
  printf 'Installing %s to %s...\n' "$version" "$GO_ROOT"
  tmp="$(mktemp -d)"
  curl -fsSL "https://go.dev/dl/$version.$os-$arch.tar.gz" | tar -xz -C "$tmp"
  rm -rf "$GO_ROOT"
  mkdir -p "$(dirname "$GO_ROOT")" "$HOME/.local/bin"
  mv "$tmp/go" "$GO_ROOT"
  rm -rf "$tmp"
  ln -sfn "$GO_ROOT/bin/go" "$HOME/.local/bin/go"
  ln -sfn "$GO_ROOT/bin/gofmt" "$HOME/.local/bin/gofmt"
}

if ! go_usable; then
  ensure_curl
  install_go
fi

# Incremental: unchanged sources rebuild from Go's build cache in well under a second. No VCS stamp:
# it costs a git call and fails when the repo belongs to another user (e.g. a root run).
(cd "$INSTALLER_DIR" && go build -buildvcs=false -o "$INSTALLER_BIN" .) || fail "Building the installer failed (go build in installer/)"

exec "$INSTALLER_BIN" --dotfiles-dir "$DOTFILES_DIR" "$@"
