"""Collect notices for the Cargo target and features used by each release."""

import hashlib
import json
from pathlib import Path
import re
import subprocess


MACOS = "aarch64-apple-darwin"
WINDOWS = "x86_64-pc-windows-msvc"
EDITIONS = {"local": "Local", "cloud": "API"}
PROFILES = tuple(EDITIONS)
REQUIRED_NOTICES = (
    "LICENSE",
    "skills/vibdle-core/PSTACK-LICENSE.txt",
    "ui/lucide-LICENSE.txt",
    "ui/vendor/marked-LICENSE.txt",
    "ui/vendor/dompurify-LICENSE.txt",
    "ui/vendor/pdfjs-dist-LICENSE.txt",
    "ui/vendor/pdfjs-bundled-LICENSE.txt",
    "ui/vendor/core-js-LICENSE.txt",
)
DEPENDENCY_LICENSES = Path(__file__).resolve().parent / "windows" / "dependency-licenses"
NOTICE_FILENAME = re.compile(
    r"^(?:licen[sc]e|notice|copyright|copying|unlicense|third[-_. ]party)(?:$|[-_. ])",
    re.IGNORECASE,
)
JSONSCHEMA = (
    "jsonschema-LICENSE.txt",
    "https://github.com/Stranger6667/jsonschema",
    "0399b89fe0145d6be90492f513d6319b44d479bf",
)
SIMD = (
    "simd-LICENSE.txt",
    "https://github.com/Nugine/simd",
    "d74c030d9dc4f3cae02146d1f497ff62726ef09a",
)
UPSTREAM_NOTICES = {
    ("jsonschema-graph", "0.66.1"): JSONSCHEMA,
    ("jsonschema-regex", "0.66.1"): JSONSCHEMA,
    ("jsonschema-value", "0.66.1"): JSONSCHEMA,
    ("uuid-simd", "0.8.0"): SIMD,
    ("vsimd", "0.8.0"): SIMD,
    ("whatlang", "0.18.0"): (
        "whatlang-LICENSE.txt",
        "https://github.com/greyblake/whatlang-rs",
        "584009bbdbd715681fc1c144ac986814104bedbc",
    ),
}

# Some crates carry additional licenses only in source comments. Each tuple
# pins an audited notice by path, inclusive line range and SHA-256 (LF, no
# final newline). Repeated identical headers need only one representative.
INLINE_NOTICES = {
    "futures-channel": ("0.3.34", (
        ("src/mpsc/queue.rs", 1, 26, "9aa540d518486b915a8d422db43288c62ccb11758672d7e97de4b619d3237917"),
    )),
    "micromap": ("0.3.0", (
        ("src/map/methods.rs", 1, 3, "45d423f1fd04c506752aa6b9dbe3c645a2079d02a8d8024a092ee16717f42364"),
    )),
    "fancy-regex": ("0.21.0", (
        ("src/vm.rs", 1, 19, "fcda03af34e1d21909cfecb669ce5490a457242e8dcfae2370fb1707d046b446"),
        ("src/optimize.rs", 1, 19, "e56f11e42a1b2427d76a55943299de2abe661b3bcfc3594d8d4058f9f702dbfb"),
        ("src/lib.rs", 1, 19, "6834545d8811773e1712d4ffb1d323a0090aedbb44ca3c068cb0886dea291b92"),
    )),
    "rtoolbox": ("0.0.6", (
        ("src/atty.rs", 1, 12, "470f7962150e4529824c8b66b3ed99606f2c1d0bb3e29263a3932860b51d9d26"),
    )),
    "icu_provider": ("2.4.0", (
        ("src/marker.rs", 251, 262, "ad209a1e60971c3c56ec7da1addf5bad6aa7685cc4c606dd36e9b30060fefbad"),
    )),
    "tower": ("0.5.3", (
        ("src/load/peak_ewma.rs", 38, 42, "5334f4728eeb64c480e7a8a9d9f579af93ee589231eef3521b406a796fe7250d"),
    )),
    "zerocopy": ("0.8.66", (
        ("src/lib.rs", 3, 3, "42a6db5acd23b734ae8330a49d26200940b245dcf03ef7db3693e3b7d5413a5b"),
        ("src/util/macro_util.rs", 3, 3, "826f89fdb81956ee712209dc8d1e80c82eb0cacd9bda55afcb63d21163a26fcb"),
        ("src/pointer/mod.rs", 3, 3, "4a936253b598f51c3b209688bb0dc58ed10f8ac29cc9ce7319d53d2d48343b29"),
        ("src/byte_slice.rs", 3, 3, "043f0be14048b1cba758c057da570d4029346e681c456aef17d67379794c7eda"),
        ("src/pointer/transmute.rs", 3, 3, "bd8173b675cd74447218e95083592c447c1cd75eeea42bbea4fdf08e131e1bea"),
    )),
}


def command(root, *args):
    return subprocess.check_output(args, cwd=root, encoding="utf-8")


def dependencies(root, target, profile):
    if profile not in PROFILES or target not in (MACOS, WINDOWS):
        raise ValueError(f"Unsupported build: {target} {profile}")
    common = ("--locked", "--no-default-features") if profile == "local" else ("--locked", "--features", "cloud")
    tree = command(
        root, "cargo", "tree", *common, "--target", target,
        "--edges", "normal,build", "--prefix", "none", "--format", "{p}",
    )
    resolved = set(re.findall(r"^(\S+) v(\S+)", tree, re.MULTILINE))
    metadata = json.loads(
        command(root, "cargo", "metadata", *common, "--filter-platform", target, "--format-version", "1")
    )
    packages = {}
    for package in metadata["packages"]:
        key = (package["name"], package["version"])
        if key not in resolved:
            continue
        if key in packages:
            raise ValueError(f"Ambiguous Cargo package {key[0]} {key[1]}")
        packages[key] = package
    if unresolved := resolved.difference(packages):
        raise ValueError(f"Missing Cargo package metadata: {sorted(unresolved)}")

    root_id = metadata["resolve"]["root"]
    result = [packages[key] for key in sorted(packages) if packages[key]["id"] != root_id]
    if not result:
        raise ValueError(f"No Cargo dependencies found for {target} {profile}")
    return result


def inline_notices(package, location):
    name, version = package["name"], package["version"]
    if name not in INLINE_NOTICES:
        return []
    reviewed, spans = INLINE_NOTICES[name]
    if version != reviewed:
        raise ValueError(f"Review source notices for {name} {version} (last reviewed {reviewed})")
    entries = []
    for relative, first, last, expected in spans:
        path = location / relative
        if not path.resolve().is_relative_to(location) or not path.is_file():
            raise ValueError(f"Missing or invalid notice source in {name}: {relative}")
        lines = path.read_text(encoding="utf-8-sig").splitlines()
        notice = "\n".join(lines[first - 1:last])
        if hashlib.sha256(notice.encode("utf-8")).hexdigest() != expected:
            raise ValueError(f"Source notice changed in {name} {version}: {relative}")
        entries.append((f"{relative} (lines {first}-{last})", notice))
    return entries


def collected_notices(package):
    location = Path(package["manifest_path"]).parent.resolve()
    paths = {
        path
        for path in location.rglob("*")
        if NOTICE_FILENAME.match(path.name) and path.is_file()
    }
    if package["license_file"]:
        paths.add(location / package["license_file"])
    if paths:
        entries = []
        for path in sorted(paths):
            if not path.resolve().is_relative_to(location):
                raise ValueError(f"License file escapes package directory for {package['name']}")
            entries.append((path.relative_to(location).as_posix(), path.read_text(encoding="utf-8-sig")))
        return entries + inline_notices(package, location)

    name, version = package["name"], package["version"]
    if (name, version) not in UPSTREAM_NOTICES:
        raise ValueError(f"No license file found for {name} {version}. Review its upstream license.")
    local_file, repository, commit = UPSTREAM_NOTICES[(name, version)]
    vcs = json.loads((location / ".cargo_vcs_info.json").read_text(encoding="utf-8"))
    if vcs["git"]["sha1"] != commit:
        raise ValueError(f"Upstream revision for {name} {version} changed")
    text = (DEPENDENCY_LICENSES / local_file).read_text(encoding="utf-8")
    return [(f"LICENSE from {repository}/blob/{commit}/LICENSE", text)]


def collect(root, target, profile):
    for name in REQUIRED_NOTICES:
        path = root / name
        if not path.is_file() or not path.read_text(encoding="utf-8-sig").strip():
            raise ValueError(f"Missing or empty distribution notice: {name}")

    # Preserve the upstream notice with the generated Unicode tables, offline.
    path = root / "packaging/Unicode-LICENSE.txt"
    unicode_text = path.read_text(encoding="utf-8") if path.is_file() else ""
    if hashlib.sha256(unicode_text.encode()).hexdigest() != "e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96":
        raise ValueError("Missing or changed Unicode notice. Check https://www.unicode.org/license.txt")

    packages = dependencies(root, target, profile)
    header = [
        f"Third-party notices for Vibdle {EDITIONS[profile]}",
        "",
        f"Cargo target {target}.",
        f"Packages in the locked runtime and build dependency tree: {len(packages)}.",
        "The Rust standard library notices are in RUST-STANDARD-LIBRARY-COPYRIGHT.html.",
        "pstack, Lucide and browser library notices accompany this file in the distribution.",
    ]
    sections = ["\n".join(header), "\n".join([
        "Unicode Character Database 18.0.0 (tables in unicode-script 0.5.9)",
        "https://www.unicode.org/Public/18.0.0/ucd/",
        "https://www.unicode.org/license.txt", "", unicode_text.rstrip(),
    ])]
    for package in packages:
        if package["name"] == "unicode-script" and package["version"] != "0.5.9":
            raise ValueError("Review Unicode table version and notice for updated unicode-script")
        entries = [
            f"{package['name']} {package['version']}",
            f"Declared license {package['license'] or package['license_file']}",
        ]
        if package["repository"]:
            entries.append(f"Upstream {package['repository']}")
        for origin, notice in collected_notices(package):
            if not notice.strip():
                raise ValueError(f"Empty notice in {package['name']} {origin}")
            entries.extend(["", origin, "", notice.rstrip()])
        sections.append("\n".join(entries))

    sysroot = Path(command(root, "rustc", "--print", "sysroot").strip())
    stdlib = sysroot / "share" / "doc" / "rust" / "COPYRIGHT-library.html"
    html = stdlib.read_bytes() if stdlib.is_file() else b""
    if not html.strip():
        raise ValueError("Rust standard library COPYRIGHT-library.html is missing or empty in the build toolchain")
    notices = ("\n\n" + "-" * 72 + "\n\n").join(sections) + "\n"
    return {
        "THIRD-PARTY-NOTICES.txt": notices.encode("utf-8"),
        "RUST-STANDARD-LIBRARY-COPYRIGHT.html": html,
    }
