#!/bin/sh
# Install or upgrade gjetr-relay in ~/.local/bin, with no sudo.
#
#   curl -fsSL https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.sh | sh
#
# It finds the newest relay-v* release through the GitHub API (the repo's
# "latest" release is the Obsidian plugin's, so it is never used), downloads
# the binary for this OS and architecture with checksums.txt, checks the
# SHA-256, and installs it. GJETR_RELAY_VERSION=1.2.3 pins a version.
# Run it again to upgrade, then `gjetr-relay service install` restarts the
# service on the new binary.
set -eu

REPO="nytafar/obsidian-herdr"
API_URL="${GJETR_RELAY_API_URL:-https://api.github.com/repos/$REPO/releases?per_page=100}"
DOWNLOAD_URL="${GJETR_RELAY_DOWNLOAD_URL:-https://github.com/$REPO/releases/download}"
BIN_DIR="$HOME/.local/bin"

die() {
	printf 'gjetr-relay install: %s\n' "$*" >&2
	exit 1
}

# The asset for an OS and machine as uname prints them.
os_part() {
	case "$1" in
	Linux) echo linux ;;
	Darwin) echo darwin ;;
	MINGW* | MSYS* | CYGWIN*) die "on Windows, run install.ps1 in PowerShell: irm https://raw.githubusercontent.com/$REPO/main/relay/install.ps1 | iex" ;;
	*) die "unsupported OS: $1 (Linux and macOS; Windows has install.ps1)" ;;
	esac
}

arch_part() {
	case "$1" in
	x86_64 | amd64) echo amd64 ;;
	aarch64 | arm64) echo arm64 ;;
	*) die "unsupported architecture: $1 (amd64 and arm64 only)" ;;
	esac
}

asset_name() {
	o="$(os_part "$1")" || exit 1
	a="$(arch_part "$2")" || exit 1
	echo "gjetr-relay-$o-$a"
}

fetch() {
	if command -v curl >/dev/null 2>&1; then
		curl -fsSL -o "$2" "$1" || die "download failed: $1"
	elif command -v wget >/dev/null 2>&1; then
		wget -q -O "$2" "$1" || die "download failed: $1"
	else
		die "need curl or wget"
	fi
}

sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d ' ' -f 1
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | cut -d ' ' -f 1
	else
		die "need sha256sum or shasum to verify the download"
	fi
}

# The newest relay-v* tag. The API lists releases newest first.
newest_tag() {
	fetch "$API_URL" "$1/releases.json"
	tr ',' '\n' <"$1/releases.json" |
		sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\(relay-v[^"]*\)".*/\1/p' |
		head -n 1
}

uname_s="${GJETR_RELAY_UNAME_S:-$(uname -s)}"
uname_m="${GJETR_RELAY_UNAME_M:-$(uname -m)}"

if [ "${1:-}" = "--print-asset" ]; then
	asset_name "$uname_s" "$uname_m"
	exit 0
fi

asset="$(asset_name "$uname_s" "$uname_m")"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

if [ -n "${GJETR_RELAY_VERSION:-}" ]; then
	v="${GJETR_RELAY_VERSION#relay-}"
	v="${v#v}"
	case "$v" in
	'' | *[!0-9A-Za-z.+-]*) die "GJETR_RELAY_VERSION is not a version: $GJETR_RELAY_VERSION" ;;
	esac
	tag="relay-v$v"
else
	tag="$(newest_tag "$tmp")"
	[ -n "$tag" ] || die "no relay-v* release found at $API_URL"
fi

printf 'Installing gjetr-relay %s (%s)\n' "${tag#relay-v}" "$asset"
fetch "$DOWNLOAD_URL/$tag/$asset" "$tmp/$asset"
fetch "$DOWNLOAD_URL/$tag/checksums.txt" "$tmp/checksums.txt"

want="$(awk -v a="$asset" '$2 == a || $2 == "*" a { print $1 }' "$tmp/checksums.txt")"
[ -n "$want" ] || die "$asset is not listed in checksums.txt"
got="$(sha256_of "$tmp/$asset")"
[ "$want" = "$got" ] || die "SHA-256 mismatch for $asset: expected $want, got $got"

mkdir -p "$BIN_DIR"
chmod 755 "$tmp/$asset"
# Copy beside the target, then rename over it: a running relay keeps its
# old binary until it restarts.
cp "$tmp/$asset" "$BIN_DIR/.gjetr-relay.new"
mv -f "$BIN_DIR/.gjetr-relay.new" "$BIN_DIR/gjetr-relay"

printf 'Installed %s\n' "$BIN_DIR/gjetr-relay"
case ":$PATH:" in
*":$BIN_DIR:"*) ;;
*) printf 'Note: %s is not on your PATH; use the full path above.\n' "$BIN_DIR" ;;
esac
printf 'Next: %s service install\n' "$BIN_DIR/gjetr-relay"
