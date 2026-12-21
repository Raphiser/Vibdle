#!/bin/sh
# Run with sh packaging/macos/release-public.sh on Apple Silicon.
# This wraps build.sh release without changing the embedded assets or Cargo features.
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
python3 -B - <<'PY'
from pathlib import Path
import zipfile
for edition in ('Local','API'):
    package=Path('dist')/f'Vibdle-{edition}-macOS-arm64.zip'
    with zipfile.ZipFile(package) as z:
        for n in z.namelist():
            data=z.read(n)
            if any(pattern in data for pattern in (str(Path.home()).encode(),str(Path.cwd()).encode(),b'/Users/',b'/private/tmp/')):
                raise SystemExit(f'Private path detected in {package.name} / {n}')
    print('No private home or build paths:',package.name)
PY
