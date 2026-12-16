"""Exercise advisory updates with synthetic lockfiles and no package manager access."""

import base64
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import security_lock_patch as updater  # noqa: E402


def record(name, old, new, manifest="hushh-webapp/package-lock.json", **extra):
    return {
        "ecosystem": "npm" if manifest.startswith("hushh-webapp/") else "pip",
        "package": name, "manifest_path": manifest, "current_version_on_target": old,
        "first_patched_version": new, "first_patched_versions": [new],
        "resolved_versions": [old], "alert_numbers": [1], **extra,
    }


def artifact(name, version):
    digest = hashlib.sha512(f"{name}-{version}".encode()).digest()
    return {"version": version, "integrity": "sha512-" + base64.b64encode(digest).decode(),
            "resolved": f"https://registry.npmjs.org/{name}/-/{name}-{version}.tgz"}


def python_lock(version):
    base = "https://files.pythonhosted.org/packages/00/01/" + "a" * 60 + "/"

    def dist(suffix):
        filename = f"filelock-{version}{suffix}"
        digest = hashlib.sha256(filename.encode()).hexdigest()
        return f'{{url="{base}{filename}",hash="sha256:{digest}"}}'

    return (f'[[package]]\nname="filelock"\nversion="{version}"\n'
            f'sdist={dist(".tar.gz")}\nwheels=[{dist("-py3-none-any.whl")}]\n')


class PatchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.web = self.root / updater.NPM
        self.web.mkdir()
        self.manifest = {"overrides": {"glob": {"minimatch": "11.0.8"}}}
        self.packages = {
            "": {"name": "fixture"},
            "node_modules/tar": artifact("tar", "7.5.24"),
            "node_modules/consumer": {"dependencies": {"semver": "^7.8.5"}, "version": "1.0.0"},
            "node_modules/semver": artifact("semver", "7.8.5"),
            "node_modules/glob/node_modules/minimatch": artifact("minimatch", "11.0.8"),
        }
        for i in range(4):
            self.packages[f"node_modules/old{i}/node_modules/semver"] = artifact("semver", "6.3.1")
        (self.web / "package.json").write_text(json.dumps(self.manifest))
        (self.web / "package-lock.json").write_text(json.dumps({"packages": self.packages}))
        self.semver = record("semver", "7.8.5", "7.8.6", resolved_versions=["6.3.1", "7.8.5"])
        mock = patch.object(updater.subprocess, "run")
        self.run_command = mock.start()
        self.addCleanup(mock.stop)
        self.run_command.return_value.returncode = 0

    def test_transitive_patch_preserves_four_older_copies_and_real_constraints(self):
        def resolve(args, cwd, env, **kwargs):
            self.assertIn("--ignore-scripts", args)
            self.assertNotIn("GH_TOKEN", env)
            manifest = json.loads((cwd / "package.json").read_text())
            if args[1] == "install":
                self.assertIn("--package-lock-only", args)
                self.assertEqual(manifest["overrides"]["semver@7.8.5"], "7.8.6")
                self.packages["node_modules/semver"] = artifact("semver", "7.8.6")
                (cwd / "package-lock.json").write_text(json.dumps({"packages": self.packages}))
            else:
                self.assertEqual(args[1:4], ("ci", "--dry-run", "--offline"))
                self.assertEqual(manifest, self.manifest)
            return updater.subprocess.CompletedProcess(args, 0)

        self.run_command.side_effect = resolve
        self.assertEqual(updater.apply_patch(self.root, [self.semver]), ["hushh-webapp/package-lock.json"])
        self.assertEqual(self.run_command.call_count, 2)
        self.assertEqual(json.loads((self.web / "package-lock.json").read_text())["packages"], self.packages)

    def test_npm_refuses_invalid_digest_or_url_even_after_smoke(self):
        lock = self.web / "package-lock.json"
        before = lock.read_bytes()

        def resolve(args, cwd, **kwargs):
            (cwd / "package-lock.json").write_text(json.dumps({"packages": self.packages}))
            return updater.subprocess.CompletedProcess(args, 0)

        self.run_command.side_effect = resolve
        for fields in ({"integrity": "sha512-"}, {"integrity": "sha512-YQ=="},
                       {"integrity": "sha512-!"}, {"resolved": "https://example.org/semver.tgz"}):
            self.packages["node_modules/semver"] = dict(artifact("semver", "7.8.6"), **fields)
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                updater.apply_patch(self.root, [self.semver])
            self.assertEqual(lock.read_bytes(), before)

    def test_nested_override_and_unrelated_change(self):
        target = record("minimatch", "11.0.8", "11.0.10")
        def resolve(args, cwd, **kwargs):
            self.packages["node_modules/glob/node_modules/minimatch"] = artifact("minimatch", "11.0.10")
            (cwd / "package-lock.json").write_text(json.dumps({"packages": self.packages}))
            return updater.subprocess.CompletedProcess(args, 0)

        self.run_command.side_effect = resolve
        self.packages["node_modules/tar"]["version"] = "8.0.2"
        with self.assertRaises(ValueError):
            updater.apply_patch(self.root, [target])
        self.assertEqual(json.loads((self.web / "package.json").read_text()), self.manifest)
        self.packages["node_modules/tar"]["version"] = "7.5.24"
        self.assertEqual(set(updater.apply_patch(self.root, [target])),
                         {"hushh-webapp/package-lock.json", "hushh-webapp/package.json"})
        manifest = json.loads((self.web / "package.json").read_text())
        self.assertEqual(manifest["overrides"]["glob"]["minimatch"], "11.0.10")

    def test_major_unknown_conflicting_stale_or_mixed_refuse_before_resolution(self):
        for records in (
            [record("tar", "7.5.24", "8.0.2")],
            [dict(self.semver, current_version_on_target=None)],
            [dict(self.semver, resolved_versions=["7.8.5"])],
            [dict(self.semver, alert_numbers=[])],
            [dict(self.semver, first_patched_versions=[None, "7.8.6"])],
            [self.semver, dict(self.semver, first_patched_versions=["7.8.7"], first_patched_version="7.8.7")],
            [self.semver, dict(self.semver, ecosystem="pip")],
        ):
            with self.subTest(records=records), self.assertRaises(ValueError):
                updater.apply_patch(self.root, records)
        self.run_command.assert_not_called()

    def test_no_resolution_or_failed_smoke_leaves_original(self):
        lock = self.web / "package-lock.json"
        before = lock.read_bytes()
        for status in (0, 1):
            self.run_command.return_value.returncode = status
            with self.assertRaises(ValueError):
                updater.apply_patch(self.root, [self.semver])
            self.assertEqual(lock.read_bytes(), before)

    def test_direct_pin_stays_exact_and_smoke_must_pass(self):
        name = "tool"
        manifest = {"dependencies": {name: "1.2.3"}}
        (self.web / "package.json").write_text(json.dumps(manifest))
        self.packages[""] = manifest
        self.packages["node_modules/tool"] = artifact(name, "1.2.3")
        lock = self.web / "package-lock.json"
        lock.write_text(json.dumps({"packages": self.packages}))
        before = lock.read_bytes()

        def resolve(args, cwd, **kwargs):
            if args[1] == "install":
                self.packages[""] = json.loads((cwd / "package.json").read_text())
                self.packages["node_modules/tool"] = artifact(name, "1.2.4")
                (cwd / "package-lock.json").write_text(json.dumps({"packages": self.packages}))
            return updater.subprocess.CompletedProcess(args, smoke if args[1] == "ci" else 0)

        self.run_command.side_effect = resolve
        records = [record(name, "1.2.3", "1.2.4")]
        smoke = 1
        with self.assertRaises(ValueError):
            updater.apply_patch(self.root, records)
        self.assertEqual(lock.read_bytes(), before)
        smoke = 0
        updater.apply_patch(self.root, records)
        self.assertEqual(json.loads((self.web / "package.json").read_text())["dependencies"][name], "1.2.4")

    def test_uv_lock_and_export_alerts_share_exact_upgrade_and_reject_export_drift(self):
        backend = self.root / updater.PIP
        backend.mkdir()
        (backend / "pyproject.toml").write_text("[project]\n")
        exporter = backend / updater.EXPORT_SCRIPT
        exporter.parent.mkdir()
        old = python_lock("4.2.4")
        new = python_lock("4.3.0")
        (backend / "uv.lock").write_text(old)
        (backend / "requirements.txt").write_text("filelock==4.2.4\n")
        (backend / "requirements-dev.txt").write_text("other==1.0.0\n")
        records = [record("filelock", "4.2.4", "4.3.0", f"consent-protocol/{file}")
                   for file in ("uv.lock", "requirements.txt")]

        def resolve(args, cwd, env, **kwargs):
            self.assertEqual(env["UV_NO_BUILD"], "1")
            if args[0] == "uv" and "--check" not in args:
                self.assertEqual(args.count("filelock==4.3.0"), 1)
                (cwd / "uv.lock").write_text(resolved)
            elif args[0] == "bash":
                self.assertEqual(args[1], str(exporter.resolve()))
                (cwd / "requirements.txt").write_text("filelock==4.3.0\n" + extra)
            return updater.subprocess.CompletedProcess(args, 0)

        with self.assertRaisesRegex(ValueError, "Dev exporter"):
            updater.apply_patch(self.root, records)
        exporter.symlink_to(backend / "requirements.txt")
        with self.assertRaisesRegex(ValueError, "Dev exporter"):
            updater.apply_patch(self.root, records)
        self.run_command.assert_not_called()
        exporter.unlink()
        exporter.touch()
        self.run_command.side_effect = resolve
        extra = ""
        for resolved in (
            new.replace("4.3.0-py3", "4.2.4-py3"),
            new.replace("filelock-4.3.0.tar", "other-4.3.0.tar"),
            new.replace("sha256:", "sha256:0", 1),
            new.replace("files.pythonhosted.org", "example.org"),
            new.replace("sha256:", "md5:"),
            new.split("wheels=")[0],
            new.replace(new.splitlines()[2], ""),
            new.rsplit("sha256:", 1)[0] + old.rsplit("sha256:", 1)[1],
            new.rsplit(",hash=", 1)[0] + "}]",
        ):
            with self.subTest(resolved=resolved), self.assertRaises(ValueError):
                updater.apply_patch(self.root, records)
            self.assertEqual((backend / "uv.lock").read_text(), old)
        resolved = new
        extra = "unexpected==1.0.0\n"
        with self.assertRaises(ValueError):
            updater.apply_patch(self.root, records)
        self.assertEqual((backend / "uv.lock").read_text(), old)
        extra = ""
        self.assertEqual(set(updater.apply_patch(self.root, records)),
                         {"consent-protocol/uv.lock", "consent-protocol/requirements.txt"})
        self.assertEqual(self.run_command.call_args.args[0][-1], "--check")


if __name__ == "__main__":
    unittest.main()
