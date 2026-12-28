#!/bin/bash
# Builds the standalone executables: one self-contained file per platform.
#
# Usage: build-binaries.sh [target...]   (default: every supported target)
set -euo pipefail

ALL_TARGETS=(bun-linux-x64 bun-linux-arm64 bun-darwin-x64 bun-darwin-arm64 bun-windows-x64)
TARGETS=("$@")
if [ ${#TARGETS[@]} -eq 0 ]; then TARGETS=("${ALL_TARGETS[@]}"); fi

# The native file-watching addon each target embeds (server/native-watcher.ts).
addon_for() {
  case "$1" in
    bun-linux-x64) echo watcher-linux-x64-glibc ;;
    bun-linux-arm64) echo watcher-linux-arm64-glibc ;;
    bun-darwin-x64) echo watcher-darwin-x64 ;;
    bun-darwin-arm64) echo watcher-darwin-arm64 ;;
    bun-windows-x64) echo watcher-win32-x64 ;;
    *) echo "Unknown target: $1" >&2; return 1 ;;
  esac
}

# `bun install` only fetches the addon for this machine; get the others when
# cross-compiling.
for target in "${TARGETS[@]}"; do
  addon=$(addon_for "$target")
  if [ ! -f "node_modules/@parcel/${addon}/watcher.node" ]; then
    echo "Fetching native addons for other platforms..."
    bun install --frozen-lockfile --os='*' --cpu='*'
    break
  fi
done

VERSION=$(bun -e "console.log(require('./package.json').version)")

rm -rf dist
# (package.json's build script blanks NEXT_PUBLIC_DEV_API_PORT, which Bun would
# otherwise load from .env.development, tying the UI to port 3000.)
bun run build
bun scripts/generate-binary-entry.ts

for target in "${TARGETS[@]}"; do
  outdir="dist/${target}"
  mkdir -p "$outdir"

  binary_name="filenet"
  if [[ "$target" == *windows* ]]; then
    binary_name="filenet.exe"
  fi

  echo "Compiling ${target}..."
  # The workers are extra entry points so they're embedded too; see
  # resolveWorkerPath in server/runtime-paths.ts for how they're found.
  #
  # --define bakes NODE_ENV and APP_VERSION into the compiled binary at
  # build time (bun build --compile does not set NODE_ENV at runtime on its
  # own), so dev-only behavior (e.g. permissive CORS in server/ui-server.ts)
  # can never be active in a shipped executable, and the auto-updater
  # (server/updater.ts) always knows its own version.
  #
  # Don't read .env or bunfig.toml from whatever folder the app happens to
  # be started in.
  bun build --compile --target="$target" \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --define "process.env.NODE_ENV=\"production\"" \
    --define "process.env.APP_VERSION=\"${VERSION}\"" \
    --outfile "${outdir}/${binary_name}" \
    server/binary-entry.generated.ts \
    server/scan-worker.ts server/watcher-worker.ts server/hash-worker.ts

  # Zipped to keep the executable bit, and because installed versions look
  # for exactly this archive name when updating.
  (cd "$outdir" && zip -q "../filenet-${target}.zip" "$binary_name")
  echo "Packaged dist/filenet-${target}.zip"
done

echo "Generating checksums..."
# sha256sum is GNU coreutils and isn't on stock macOS; shasum prints the
# same format.
(
  cd dist
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum filenet-*.zip > SHA256SUMS.txt
  else
    shasum -a 256 filenet-*.zip > SHA256SUMS.txt
  fi
)
