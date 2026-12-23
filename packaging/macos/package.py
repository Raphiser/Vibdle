"""Create the two Apple Silicon distributions and verify their extracted engines."""

import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packaging"))
import rust_notices

PROFILES = rust_notices.PROFILES


def check(condition, message):
    if not condition:
        raise ValueError(message)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def source_id():
    # A change limited to Rust, a built-in skill or a vendor file must also
    # invalidate a previously packaged engine, even with the same app version.
    inputs = [ROOT / "Cargo.toml", ROOT / "Cargo.lock", ROOT / "build.sh"]
    for folder in ("src", "ui", "skills"):
        inputs.extend(p for p in (ROOT / folder).rglob("*") if p.is_file() and not p.name.startswith("."))
    hashes = {p.relative_to(ROOT).as_posix(): sha256(p.read_bytes()) for p in inputs}
    return sha256(json.dumps(hashes, sort_keys=True).encode())


def files(profile):
    edition = rust_notices.EDITIONS[profile]
    notices = set(rust_notices.REQUIRED_NOTICES)
    notices.update(p.relative_to(ROOT).as_posix() for p in (ROOT / "ui/vendor").glob("*-LICENSE.txt"))
    return [
        f"Vibdle {edition}.command", f"dist/vibdle-{edition.lower()}",
        "README.md", "README.en.md", "PRIVACY.md", "docs/extensions.md",
        "docs/user-guide.md", "docs/user-guide.en.md",
        *(f"docs/images/vibdle-{name}.png" for name in ("api", "home", "meeting", "schedule")),
        "skills/brief/SKILL.md", "skills/vibdle-core/SKILL.md",
        "ui/app-icon.png", "ui/vendor/README.md",
        *sorted(notices),
    ]


def private_paths(archive):
    """Entries that reveal the home or build folder of the packaging machine."""
    patterns = {str(Path.home()).encode(), str(ROOT).encode(), b"/Users/", b"/private/tmp/"}
    with zipfile.ZipFile(archive) as package:
        return [name for name in package.namelist() if any(p in package.read(name) for p in patterns)]


def generated_notices(profile):
    notices = rust_notices.collect(ROOT, rust_notices.MACOS, profile)
    return {f"licenses/{name}": data for name, data in notices.items()}


def metadata(profile, archive, source, notices=None):
    if notices is None:
        notices = generated_notices(profile)
    names = files(profile)
    with zipfile.ZipFile(archive) as package:
        check(sorted(package.namelist()) == sorted([*names, *notices]), f"{profile}: unexpected ZIP entries")
        for name, expected in notices.items():
            check(package.read(name) == expected, f"{profile}: outdated {name} in ZIP")
        for index, name in enumerate(names):
            check(package.read(name) == (ROOT / name).read_bytes(), f"{profile}: outdated {name} in ZIP")
            if index < 2:
                check(package.getinfo(name).external_attr >> 16 & 0o111, f"{name} is not executable")
        engine = package.read(names[1])
    check(engine.startswith(bytes.fromhex("cffaedfe0c000001")), "Expected an arm64 Mach-O executable")
    for asset in (ROOT / "ui").rglob("*"):
        if asset.suffix in {".js", ".mjs", ".css", ".png", ".html"}:
            check(asset.read_bytes() in engine, f"{profile}: stale embedded asset {asset.name}")
    quality = (ROOT / "ui/quality.js").read_text(encoding="utf-8")
    rules = re.search(r"^const reviewRuleVersion = (\d+);", quality, re.M)
    version = re.search(r'^version\s*=\s*"([^"]+)"', (ROOT / "Cargo.toml").read_text(), re.M)
    check(rules and version, "Missing review rule version or app version")
    return {
        "profile": profile, "version": version.group(1), "reviewRuleVersion": int(rules.group(1)),
        "sourceSha256": source, "engineSha256": sha256(engine), "archiveSha256": sha256(archive.read_bytes()),
    }


def smoke(profile, archive):
    # Start the extracted engine with its own profile. Never launch --open,
    # consult an OS vault, or call provider endpoints during packaging.
    with tempfile.TemporaryDirectory(prefix="Vibdle 압축 검사 ") as work:
        name = files(profile)[1]
        with zipfile.ZipFile(archive) as package:
            engine = Path(package.extract(name, work))
            engine.chmod(package.getinfo(name).external_attr >> 16 & 0o777)
        env = dict(PATH=os.environ["PATH"], HOME=work, VIBDLE_CONFIG_DIR=work,
                   VIBDLE_KEY_STORAGE="memory", VIBDLE_AUTO_DIAGNOSE="0",
                   VIBDLE_LOCAL_BASE_URL="http://127.0.0.1:1/v1")
        help_text = subprocess.check_output([engine, "--help"], cwd=work, env=env,
                                            stderr=subprocess.STDOUT, timeout=10)
        check(b"Vibdle by Raphiser" in help_text, f"{profile}: missing attribution")
        check((b"Vibdle API" in help_text) == (profile == "cloud"), f"{profile}: wrong build features")
        command = rust_notices.EDITIONS[profile].lower()
        with subprocess.Popen([engine, command, "ui"], cwd=work, env=env, stdout=subprocess.PIPE) as child:
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(child.stdout, selectors.EVENT_READ)
                    check(selector.select(15), f"{profile}: startup timed out")
                url = child.stdout.readline().decode().strip()
                check(re.fullmatch(r"http://127\.0\.0\.1:\d+/\?key=[0-9a-f]{64}", url),
                      f"{profile}: invalid UI address")
                client = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                                     urllib.request.HTTPCookieProcessor())
                page = client.open(url, timeout=5).read().decode()
                url = url.partition("?")[0]
                token = re.search(r'name="vibdle-token" content="([0-9a-f]{64})"', page)
                check(token, f"{profile}: missing UI session")
                req = urllib.request.Request(url + "api/status", headers={"X-Vibdle-Token": token.group(1)})
                status = json.loads(client.open(req, timeout=5).read())
                expected = "local" if profile == "local" else "openrouter"
                check(status["profile"] == expected, f"{profile}: wrong profile")
                js = client.open(url + "quality.js", timeout=5).read()
                check(js == (ROOT / "ui/quality.js").read_bytes(), f"{profile}: wrong UI rules")
            finally:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()


def paths(profile):
    archive = ROOT / "dist" / f"Vibdle-{rust_notices.EDITIONS[profile]}-macOS-arm64.zip"
    return archive, archive.with_suffix(".zip.json")


def build(profile, source):
    check(source == source_id(), "Build inputs changed. Rebuild the package.")
    notices = generated_notices(profile)
    archive, info = paths(profile)
    with tempfile.TemporaryDirectory(dir=archive.parent) as work:
        staged = Path(work) / archive.name
        with zipfile.ZipFile(staged, "w", zipfile.ZIP_DEFLATED) as package:
            for name in files(profile):
                package.write(ROOT / name, name)
            for name, contents in notices.items():
                package.writestr(name, contents)
        manifest = metadata(profile, staged, source, notices)
        sidecar = Path(work) / info.name
        sidecar.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        staged.replace(archive)
        sidecar.replace(info)
    print(f"Packaged {archive.name} with review rules {manifest['reviewRuleVersion']}")


def verify():
    source = source_id()
    for profile in PROFILES:
        archive, info = paths(profile)
        actual = metadata(profile, archive, source)
        check(json.loads(info.read_text()) == actual, f"{profile}: stale package metadata, rebuild both profiles")
        leaks = private_paths(archive)
        check(not leaks, f"{profile}: private path in {', '.join(leaks)}. Build with sh packaging/macos/release-public.sh")
        smoke(profile, archive)
        print(f"Verified {archive.name} {actual['archiveSha256']}")
    check(source == source_id(), "Build inputs changed during verification")


if __name__ == "__main__":
    if sys.argv[1:] == ["source"]:
        print(source_id())
    elif sys.argv[1:] == ["verify"]:
        verify()
    elif len(sys.argv) == 3 and sys.argv[1] in PROFILES:
        build(sys.argv[1], sys.argv[2])
    else:
        sys.exit("Use ./build.sh local, api, release or verify")
