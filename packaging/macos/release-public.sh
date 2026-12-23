#!/bin/sh
# Run with sh packaging/macos/release-public.sh on Apple Silicon.
# This wraps build.sh release without changing the embedded assets or Cargo features.
# package.py verify rejects a ZIP that still contains a home or build path.
set -eu
cd "$(dirname "$0")/../.."
export PYTHONDONTWRITEBYTECODE=1
# Keep each path as one argument even in a checkout with spaces.
if [ -n "${CARGO_ENCODED_RUSTFLAGS:-}" ] || [ -n "${RUSTFLAGS:-}" ]; then
    echo "Review existing Rust flags before setting path mappings." >&2
    exit 1
fi
base="$(pwd -P)"
us="$(printf '\037')"
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$HOME=/build/user$us--remap-path-prefix=$base=."
sh build.sh release
