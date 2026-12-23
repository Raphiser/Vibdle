"""Exercise package integrity on any CI host, without launching a Mac binary."""

import hashlib
import json
from pathlib import Path
import re
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import package


class PackageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        setting = patch.object(package, "ROOT", root)
        setting.start()
        self.addCleanup(setting.stop)
        (root / "Cargo.toml").write_text('[package]\nversion = "0.1.0"\n')
        (root / "Cargo.lock").touch()
        (root / "build.sh").touch()
        (root / "src").mkdir()
        (root / "src/main.rs").touch()
        (root / "PRIVACY.md").write_text("How to remove local data")
        (root / "packaging").mkdir()
        self.unicode = root / "packaging/Unicode-LICENSE.txt"
        self.unicode.write_bytes((Path(__file__).resolve().parents[1] / self.unicode.name).read_bytes())
        (root / "ui").mkdir()
        (root / "ui/quality.js").write_text("const reviewRuleVersion = 18;")
        self.stdlib = root / "share/doc/rust/COPYRIGHT-library.html"
        self.stdlib.parent.mkdir(parents=True)
        self.stdlib.write_bytes(b"<html>Standard library licenses</html>")
        self.license = root / "example-crate/LICENSE"
        self.license.parent.mkdir()
        self.license.write_text("Example crate permission notice")
        commands = patch.object(package.rust_notices, "command", side_effect=self.cargo)
        commands.start()
        self.addCleanup(commands.stop)
        for profile in package.PROFILES:
            for name in package.files(profile):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
                if name in package.rust_notices.REQUIRED_NOTICES:
                    path.write_text(f"Notice for {name}")
            launcher, executable = package.files(profile)[:2]
            (root / launcher).chmod(0o755)
            # Synthetic Mach-O prefix and a single embedded asset.
            (root / executable).write_bytes(bytes.fromhex("cffaedfe0c000001") + (root / "ui/quality.js").read_bytes())
            (root / executable).chmod(0o755)
        for profile in package.PROFILES:
            package.build(profile, package.source_id())

    def cargo(self, root, *args):
        if args == ("rustc", "--print", "sysroot"):
            return str(root)
        self.assertIn("--locked", args)
        feature = "--features" in args
        if feature:
            self.assertEqual(args[args.index("--features") + 1], "cloud")
        else:
            self.assertIn("--no-default-features", args)
        dep = "cloud-dep" if feature else "local-dep"
        if args[:2] == ("cargo", "tree"):
            self.assertEqual(args[args.index("--edges") + 1], "normal,build")
            self.target = args[args.index("--target") + 1]
            return f"vibdle v0.1.0\n{dep} v1.0.0\n"
        self.assertEqual(args[:2], ("cargo", "metadata"))
        self.assertEqual(args[args.index("--filter-platform") + 1], self.target)
        return json.dumps({
            "resolve": {"root": "root"},
            "packages": [
                {"id": "root", "name": "vibdle", "version": "0.1.0"},
                {"id": "dependency", "name": dep, "version": "1.0.0", "license": "MIT",
                 "license_file": None, "repository": None, "manifest_path": str(self.license.parent / "Cargo.toml")},
                {"id": "dev", "name": "dev-only", "version": "0.1.0"},
            ],
        })

    def test_target_and_profile_notices(self):
        script = package.ROOT / "packaging/windows/generate-notices.py"
        script.parent.mkdir(parents=True)
        script.write_bytes((Path(__file__).resolve().parents[1] / "windows/generate-notices.py").read_bytes())
        for profile in package.PROFILES:
            edition = "API" if profile == "cloud" else "Local"
            self.assertEqual(package.paths(profile)[0].name, f"Vibdle-{edition}-macOS-arm64.zip")
            with zipfile.ZipFile(package.paths(profile)[0]) as archive:
                self.assertIn(f"Vibdle {edition}.command", archive.namelist())
                self.assertIn(f"dist/vibdle-{edition.lower()}", archive.namelist())
                text = archive.read("licenses/THIRD-PARTY-NOTICES.txt").decode()
                self.assertIn(f"Third-party notices for Vibdle {edition}", text)
                self.assertIn("aarch64-apple-darwin", text)
                self.assertIn(f"{profile}-dep 1.0.0", text)
                self.assertIn(self.license.read_text(), text)
                self.assertIn(self.unicode.read_text(encoding="utf-8"), text)
                self.assertEqual(archive.read("PRIVACY.md"), b"How to remove local data")
                self.assertEqual(archive.read("licenses/RUST-STANDARD-LIBRARY-COPYRIGHT.html"), self.stdlib.read_bytes())
                self.assertIn("ui/vendor/core-js-LICENSE.txt", archive.namelist())
                self.assertIn("ui/vendor/pdfjs-bundled-LICENSE.txt", archive.namelist())
            output = package.ROOT / "windows" / profile
            args = [str(script), "--output", str(output)]
            if profile == "cloud":
                args += ["--profile", profile]
            with patch.object(sys, "argv", args):
                runpy.run_path(str(script), run_name="__main__")
            text = (output / "THIRD-PARTY-NOTICES.txt").read_text()
            self.assertIn(f"Third-party notices for Vibdle {edition}", text)
            self.assertIn("x86_64-pc-windows-msvc", text)
            self.assertIn(f"{profile}-dep 1.0.0", text)
            self.assertIn(self.unicode.read_text(encoding="utf-8"), text)
            self.assertEqual((output / "RUST-STANDARD-LIBRARY-COPYRIGHT.html").read_bytes(), self.stdlib.read_bytes())

    def test_missing_or_damaged_unicode_notice(self):
        notices = package.rust_notices
        for contents in (self.unicode.read_bytes()[:-20], b"", None):
            if contents is None:
                self.unicode.unlink()
            else:
                self.unicode.write_bytes(contents)
            for target in (notices.MACOS, notices.WINDOWS):
                with self.subTest(target=target, missing=contents is None):
                    with self.assertRaisesRegex(ValueError, "Unicode"):
                        notices.collect(package.ROOT, target, "local")

    def test_missing_or_empty_ui_notice(self):
        for name in ("marked", "dompurify", "pdfjs-dist", "pdfjs-bundled", "core-js"):
            with self.subTest(name=name):
                path = package.ROOT / f"ui/vendor/{name}-LICENSE.txt"
                original = path.read_bytes()
                path.unlink()
                with self.assertRaisesRegex(ValueError, "Missing or empty distribution notice"):
                    package.build("local", package.source_id())
                path.write_bytes(b"  \n")
                with self.assertRaisesRegex(ValueError, "Missing or empty distribution notice"):
                    package.rust_notices.collect(package.ROOT, package.rust_notices.WINDOWS, "cloud")
                path.write_bytes(original)

    def test_crate_license_and_inline_bsd_are_both_collected(self):
        notices = package.rust_notices
        version, spans = notices.INLINE_NOTICES["futures-channel"]
        self.assertEqual(spans[0][:3], ("src/mpsc/queue.rs", 1, 26))
        dep = {"name": "futures-channel", "version": version, "license_file": None,
               "manifest_path": str(self.license.parent / "Cargo.toml")}
        source = self.license.parent / "src/mpsc/queue.rs"
        source.parent.mkdir(parents=True)
        comment = "/* Copyright Example\n * Binary distribution conditions\n */"
        source.write_bytes((comment + "\nfn private_code() {}\n").replace("\n", "\r\n").encode())
        digest = hashlib.sha256(comment.encode()).hexdigest()
        fixture = {"futures-channel": (version, (("src/mpsc/queue.rs", 1, 3, digest),))}
        with patch.dict(notices.INLINE_NOTICES, fixture):
            texts = [text for _, text in notices.collected_notices(dep)]
            self.assertEqual(texts, [self.license.read_text(), comment])
            with self.assertRaisesRegex(ValueError, "Review source notices"):
                notices.collected_notices(dict(dep, version="0.4.0"))
            source.write_text("// different notice")
            with self.assertRaisesRegex(ValueError, "Source notice changed"):
                notices.collected_notices(dep)
            source.unlink()
            with self.assertRaisesRegex(ValueError, "Missing or invalid notice source"):
                notices.collected_notices(dep)

    def test_additional_mit_copyright_is_preserved(self):
        source = self.license.parent / "src/map/methods.rs"
        source.parent.mkdir(parents=True)
        credit = ("// SPDX-FileCopyrightText: Copyright (c) 2023-2026 Yegor Bugayenko\n"
                  "// SPDX-FileCopyrightText: Copyright (c) 2025 owtotwo\n"
                  "// SPDX-License-Identifier: MIT")
        source.write_text(credit + "\n\nuse super::Map;\n")
        dep = {"name": "micromap", "version": "0.3.0", "license_file": None,
               "manifest_path": str(self.license.parent / "Cargo.toml")}
        self.assertEqual(package.rust_notices.collected_notices(dep)[-1][1], credit)

    @patch.object(package, "smoke")
    def test_wrong_profile_or_missing_generated_notice(self, launch):
        archive = package.paths("local")[0]
        with zipfile.ZipFile(archive) as original:
            contents = {info.filename: (info, original.read(info)) for info in original.infolist()}
        name = "licenses/THIRD-PARTY-NOTICES.txt"
        for data, expected in [(package.generated_notices("cloud")[name], "outdated licenses/THIRD-PARTY"),
                               (None, "unexpected ZIP entries")]:
            with zipfile.ZipFile(archive, "w") as modified:
                for path, (info, current) in contents.items():
                    if path != name or data is not None:
                        modified.writestr(info, data if path == name else current)
            with self.assertRaisesRegex(ValueError, expected):
                package.verify()
        launch.assert_not_called()

    def test_generated_notices_rechecked_against_toolchain(self):
        self.license.write_text("Changed license")
        with self.assertRaisesRegex(ValueError, "outdated licenses/THIRD-PARTY-NOTICES"):
            package.verify()
        package.build("local", package.source_id())
        self.stdlib.write_text("<html>New copyright</html>")
        with self.assertRaisesRegex(ValueError, "outdated licenses/RUST-STANDARD-LIBRARY"):
            package.verify()
        self.stdlib.unlink()
        with self.assertRaisesRegex(ValueError, "COPYRIGHT-library.html"):
            package.build("cloud", package.source_id())
        self.license.unlink()
        with self.assertRaisesRegex(ValueError, "No license file found"):
            package.build("cloud", package.source_id())

    @patch.object(package, "smoke")
    def test_one_profile_out_of_date(self, launch):
        package.verify()
        self.assertEqual(launch.call_count, 2)
        (package.ROOT / "src/main.rs").write_text("// changed")
        package.build("local", package.source_id())
        with self.assertRaisesRegex(ValueError, "cloud: stale package metadata"):
            package.verify()

    @patch.object(package, "smoke")
    def test_private_path_is_rejected(self, launch):
        package.verify()
        launch.reset_mock()
        path = package.ROOT / "dist/vibdle-local"
        path.write_bytes(path.read_bytes() + b"/Users/example/src/main.rs")
        package.build("local", package.source_id())
        with self.assertRaisesRegex(ValueError, "private path in dist/vibdle-local"):
            package.verify()
        launch.assert_not_called()

    def test_guides_and_their_images_are_included(self):
        names = package.files("local")
        source = Path(__file__).resolve().parents[2]
        for guide in ("docs/user-guide.md", "docs/user-guide.en.md"):
            self.assertIn(guide, names)
            for image in re.findall(r"\]\((images/[^)]+)\)", (source / guide).read_text(encoding="utf-8")):
                self.assertIn(f"docs/{image}", names)

    def test_binary_or_rules_out_of_date(self):
        path = package.ROOT / "dist/vibdle-local"
        path.write_bytes(path.read_bytes() + b"changed")
        with self.assertRaisesRegex(ValueError, "outdated dist/vibdle-local"):
            package.verify()
        (package.ROOT / "ui/quality.js").write_text("const reviewRuleVersion = 19;")
        with self.assertRaisesRegex(ValueError, "stale embedded asset"):
            package.build("local", package.source_id())


if __name__ == "__main__":
    unittest.main()
