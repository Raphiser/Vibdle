#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ -x .build/cargo/bin/cargo ]; then
    export CARGO_HOME="$PWD/.build/cargo" RUSTUP_HOME="$PWD/.build/rustup"
    export PATH="$CARGO_HOME/bin:$PATH"
fi
mkdir -p dist
case "${1:-local}" in
    local) profile=local; edition=local ;;
    api|cloud|home) profile=cloud; edition=api ;;
    release|verify)
        if [ "$(uname -sm)" != 'Darwin arm64' ]; then
            echo 'Mac distribution requires an Apple Silicon Mac.' >&2
            exit 1
        fi
        if [ "$1" = release ]; then
            sh ./build.sh local
            sh ./build.sh api
        fi
        exec python3 packaging/macos/package.py verify ;;
    *) echo 'usage: ./build.sh [local|api|release|verify]' >&2; exit 1 ;;
esac
source_id=
if [ "$(uname -sm)" = 'Darwin arm64' ]; then
    source_id=$(python3 packaging/macos/package.py source)
fi
if [ "$profile" = local ]; then
    cargo build --locked --release --no-default-features
else
    cargo build --locked --release --features cloud
fi
output=dist/vibdle-$edition
# A running UI may still be using the previous binary.
stage=$(mktemp dist/.vibdle.XXXXXX)
cp "${CARGO_TARGET_DIR:-target}/release/vibdle" "$stage"
chmod 755 "$stage"
mv -f "$stage" "$output"
# Older launchers and local QA scripts still reference the original file name.
if [ "$profile" = cloud ]; then
    legacy=$(mktemp dist/.vibdle.XXXXXX)
    cp "$output" "$legacy"
    chmod 755 "$legacy"
    mv -f "$legacy" dist/vibdle-home
fi
if [ -n "$source_id" ]; then
    python3 packaging/macos/package.py "$profile" "$source_id"
fi
