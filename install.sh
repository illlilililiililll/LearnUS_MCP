#!/bin/sh
set -eu

minimum=22.19.0
version=0.2.0
yes=false
dry=false
bundle=
root=$HOME/.learnus-mcp
while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes) yes=true ;;
    --dry-run) dry=true ;;
    --bundle) shift; bundle=${1:?missing bundle path} ;;
    *) echo 'Usage: sh install.sh [--yes] [--dry-run] [--bundle /path/to/learnus-mcp.tgz]' >&2; exit 2 ;;
  esac
  shift
done

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) echo 'Use install.ps1 on Windows.' >&2; exit 2 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo 'Node downloads support x64 and arm64.' >&2; exit 2 ;;
esac

satisfies() {
  [ -x "$1" ] || return 1
  installed=$("$1" --version 2>/dev/null) || return 1
  awk -v v="$installed" -v min="$minimum" 'BEGIN {
    if(v !~ /^v[0-9]+\.[0-9]+\.[0-9]+$/) exit 1
    split(substr(v,2), a, "."); split(min, b, ".");
    for(i=1;i<=3;i++){if(a[i]+0>b[i]+0) exit 0; if(a[i]+0<b[i]+0) exit 1}
  }'
}
node=$(command -v node || true)
source=system
owned=
if [ -z "$node" ] || ! satisfies "$node"; then
  node=
  for candidate in "$root"/node/node-v*-"$os"-"$arch"/bin/node; do
    if satisfies "$candidate"; then node=$candidate; break; fi
  done
  source=bundled
  if [ -n "$node" ]; then owned=$(basename "$(dirname "$(dirname "$node")")"); fi
fi

system_browser() {
  if [ "$os" = darwin ]; then
    for product in 'Google Chrome' 'Microsoft Edge' 'Chromium'; do
      for dir in /Applications "$HOME/Applications"; do
        [ ! -x "$dir/$product.app/Contents/MacOS/$product" ] || { printf '%s\n' "$dir/$product.app/Contents/MacOS/$product"; return; }
      done
    done
  else
    for product in google-chrome google-chrome-stable microsoft-edge microsoft-edge-stable chromium chromium-browser; do
      binary=$(command -v "$product" || true)
      [ -z "$binary" ] || { printf '%s\n' "$binary"; return; }
    done
  fi
  printf '%s\n' 'not detected; check Playwright cache'
}
if $dry; then
  printf 'Node: %s (%s)\nBrowser: %s\nTarget: %s\n' "$source" "${node:-download official LTS}" "$(system_browser)" "$root"
  exit 0
fi

umask 077
if [ -L "$root" ] || [ -L "$root/app" ] || [ -L "$root/node" ] || [ -L "$root/bin" ] || [ -L "$root/manifest.json" ]; then
  echo 'INSTALL_PATH_REDIRECTED' >&2
  exit 1
fi
mkdir -p "$root"
work=$(mktemp -d "$root/.install-XXXXXXXX")
fresh_node=
fresh_app=false
handed_off=false
locked=false
cleanup() {
  if ! $handed_off; then
    if [ -n "$fresh_node" ]; then rm -rf -- "$fresh_node"; fi
    if $fresh_app; then rm -rf -- "$root/app"; fi
  fi
  if $locked; then rmdir -- "$root/.install.lock"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
manual() {
  echo 'Manual: https://nodejs.org/en/download and https://playwright.dev/docs/browsers' >&2
  echo 'From a source checkout: npm i && npx learnus-mcp setup && npx learnus-mcp install --all' >&2
}
die() { echo "$1" >&2; manual; exit 1; }
mkdir "$root/.install.lock" 2>/dev/null || die 'Another LearnUs install is in progress.'
locked=true
fetch() {
  curl -fSsL --proto '=https' --proto-redir '=https' --connect-timeout 15 --retry 2 "$1" -o "$2.part" ||
    { rm -f -- "$2.part"; die 'Download failed.'; }
  mv -- "$2.part" "$2"
}
approve() {
  size=$(curl -fsSIL --proto '=https' --proto-redir '=https' --max-time 8 "$2" |
    awk 'tolower($1)=="content-length:" {size=$2+0} END {if(size)printf "%.1f MiB", size/1048576; else printf "unknown size"}')
  printf '%s · %s · %s\n' "$1" "$size" "$2"
  printf 'Installation directory: %s\n' "$root"
  if $yes; then return; fi
  [ -t 0 ] || die 'Run in an interactive terminal or use --yes.'
  printf 'Download? [Y/n] '
  IFS= read -r reply || die 'Download declined.'
  case "$reply" in ''|[Yy]|[Yy][Ee][Ss]) : ;; *) die 'Download declined.' ;; esac
}
checksum() {
  actual=$(if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{print tolower($1)}')
  [ "$actual" = "$2" ] || die 'SHA-256 mismatch.'
}
archive_safe() {
  tar -tf "$1" > "$work/entries" || die 'Invalid archive.'
  awk -v top="$2" 'NF && ($0 != top && index($0,top "/")!=1 || $0 ~ /(^|\/)\.\.($|\/)/) {exit 1}' "$work/entries" ||
    die 'Unexpected archive path.'
}

if [ -z "$node" ]; then
  major=${minimum%%.*}
  latest=https://nodejs.org/dist/latest-v$major.x
  fetch "$latest/SHASUMS256.txt" "$work/node-shas"
  asset=$(awk -v platform="-$os-$arch.tar.xz" '$2 ~ /^node-v[0-9]+\.[0-9]+\.[0-9]+-/ && index($2,platform)==length($2)-length(platform)+1 && length($1)==64 {print $2; exit}' "$work/node-shas")
  if [ -z "$asset" ] && [ "$os" = darwin ]; then
    asset=$(awk -v platform="-$os-$arch.tar.gz" '$2 ~ /^node-v[0-9]+\.[0-9]+\.[0-9]+-/ && index($2,platform)==length($2)-length(platform)+1 && length($1)==64 {print $2; exit}' "$work/node-shas")
  fi
  printf '%s\n' "$asset" | grep -Eq '^node-v[0-9]+\.[0-9]+\.[0-9]+-(darwin|linux)-(x64|arm64)\.tar\.(xz|gz)$' || die 'No official Node asset found.'
  owned=${asset%.tar.*}
  release=${owned#node-}; release=${release%%-*}
  url=https://nodejs.org/dist/$release/$asset
  approve 'Node.js LTS' "$url"
  fetch "${url%/*}/SHASUMS256.txt" "$work/node-pinned-shas"
  hash=$(awk -v asset="$asset" '$2==asset {print tolower($1); exit}' "$work/node-pinned-shas")
  fetch "$url" "$work/$asset"
  checksum "$work/$asset" "$hash"
  archive_safe "$work/$asset" "$owned"
  mkdir -p "$work/node" "$root/node"
  tar -xf "$work/$asset" -C "$work/node"
  satisfies "$work/node/$owned/bin/node" || die 'Downloaded Node is below the required version.'
  [ ! -e "$root/node/$owned" ] || die 'Bundled Node path already exists but could not be reused.'
  mv -- "$work/node/$owned" "$root/node/$owned"
  fresh_node=$root/node/$owned
  node=$root/node/$owned/bin/node
fi

if [ -f "$root/app/dist/bootstrap.js" ] && [ ! -f "$root/manifest.json" ]; then
  die 'The existing application does not have an installation manifest.'
fi
if [ ! -f "$root/app/dist/bootstrap.js" ]; then
  [ ! -e "$root/app" ] || die 'The application directory is already occupied.'
  asset=learnus-mcp-$version.tgz
  release=https://github.com/illlilililiililll/LearnUS_MCP/releases/download/v$version
  if [ -z "$bundle" ]; then
    approve 'LearnUs MCP bundle' "$release/$asset"
    fetch "$release/SHA256SUMS" "$work/SHA256SUMS"
    fetch "$release/$asset" "$work/$asset"
    bundle=$work/$asset
  else
    [ -f "$bundle" ] || die 'Bundle does not exist.'
    cp -- "$(dirname "$bundle")/SHA256SUMS" "$work/SHA256SUMS" || die 'Missing SHA256SUMS beside the bundle.'
    asset=$(basename "$bundle")
  fi
  hash=$(awk -v asset="$asset" '$2==asset {print tolower($1); exit}' "$work/SHA256SUMS")
  checksum "$bundle" "$hash"
  archive_safe "$bundle" package
  tar -xf "$bundle" -C "$work"
  [ -f "$work/package/dist/bootstrap.js" ] || die 'Bundle has no installer entry point.'
  mv -- "$work/package" "$root/app"
  fresh_app=true
fi

handed_off=true
[ -n "$fresh_node" ] || owned=-
if $yes; then "$node" "$root/app/dist/bootstrap.js" "$source" "$owned" --yes
else "$node" "$root/app/dist/bootstrap.js" "$source" "$owned"
fi
