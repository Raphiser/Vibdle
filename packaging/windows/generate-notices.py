"""Collect complete license and notice files for the Windows installer."""

import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packaging"))
import rust_notices


def generate(output, profile="local"):
    notices = rust_notices.collect(ROOT, rust_notices.WINDOWS, profile)
    output.mkdir(parents=True, exist_ok=True)
    for name, contents in notices.items():
        (output / name).write_bytes(contents)
    print(f"Collected Windows {rust_notices.EDITIONS[profile]} Cargo and standard library notices.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--profile", choices=rust_notices.PROFILES, default="local")
    args = parser.parse_args()
    generate(args.output, args.profile)
