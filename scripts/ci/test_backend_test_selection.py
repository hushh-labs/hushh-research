#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contracts for change-aware backend test selection."""

from __future__ import annotations

import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import backend_test_selection as selection  # noqa: E402

P = "consent-protocol"
FILES = {
    selection.MANIFEST: "# list\n" + "\n".join([
        "tests/test_direct.py", "tests/test_lazy.py", "tests/test_patched.py", "tests/test_reads.py",
        "tests/test_scans.py", "tests/test_routes.py", "tests/test_far.py", "tests/test_runs_script.py",
        "tests/services/test_store_postgres.py", *(f"tests/test_other_{n}.py" for n in range(11)),
    ]) + "\n",
    f"{P}/tests/conftest.py": (
        "import pytest\nfrom hushh_mcp.settings import clear\n"
        "@pytest.fixture(autouse=True)\ndef gate(monkeypatch):\n    monkeypatch.setattr('hushh_mcp.gate.OPEN', True)\n"
    ),
    f"{P}/hushh_mcp/__init__.py": "",
    f"{P}/hushh_mcp/settings.py": "def clear(): ...\n",
    f"{P}/hushh_mcp/gate.py": "OPEN = False\n",
    f"{P}/hushh_mcp/pkg/__init__.py": "from .leaf import Leaf\n",
    f"{P}/hushh_mcp/pkg/leaf.py": "class Leaf: ...\n",
    f"{P}/hushh_mcp/one.py": "from hushh_mcp.pkg.leaf import Leaf\n",
    f"{P}/hushh_mcp/two.py": "from . import one\n",
    f"{P}/server.py": "from hushh_mcp import two\napp = two\n",
    f"{P}/db/migrations/001_a.sql": "select 1;\n",
    f"{P}/config/policy.json": "{}\n",
    f"{P}/config/orphan.json": "{}\n",
    f"{P}/docs/guide.md": "words\n",
    f"{P}/tests/wide_helper.py": "X = 1\n",
    f"{P}/tests/narrow_helper.py": "X = 1\n",
    f"{P}/tests/test_direct.py": "from hushh_mcp.pkg import Leaf\n",
    f"{P}/tests/test_lazy.py": "def test_a():\n    from hushh_mcp.one import Leaf\n",
    f"{P}/tests/test_patched.py": "def test_a(monkeypatch):\n    monkeypatch.setattr('hushh_mcp.two.one', None)\n",
    f"{P}/tests/test_reads.py": (
        "from pathlib import Path\nROOT = Path(__file__).parents[1]\n"
        "TEXT = (ROOT / 'config' / 'policy.json').read_text()\nfrom tests.narrow_helper import X\n"
    ),
    f"{P}/tests/test_scans.py": (
        "from pathlib import Path\nFILES = sorted((Path(__file__).parents[1] / 'db/migrations').glob('*.sql'))\n"
    ),
    f"{P}/tests/test_routes.py": "from server import app\nNAMES = [r for r in app.routes]\n",
    f"{P}/tests/test_far.py": "from server import app\n",
    f"{P}/tests/test_runs_script.py": "COMMAND = ['bash', 'scripts/ops/audit.sh']\n",
    "scripts/ops/audit.sh": "cat consent-protocol/config/audited.yaml\n",
    f"{P}/config/audited.yaml": "a: 1\n",
    f"{P}/tests/services/test_store_postgres.py": "import os\n",
    **{f"{P}/tests/test_other_{n}.py": "from tests.wide_helper import X\n" for n in range(11)},
    "hushh-webapp/app/page.tsx": "export {}\n",
}


def graph(changed=(), files=None):
    files = files or FILES
    return selection.build(files, files.__getitem__, changed)


def pick(*changed, files=None, **options):
    result = selection.choose(graph(changed, files), list(changed), **options)
    return result, set(result.parallel) | set(result.database)


class GraphTest(unittest.TestCase):
    def test_negative_control_unrelated_change_selects_nothing(self):
        for path in ("hushh-webapp/app/page.tsx", f"{P}/docs/guide.md"):
            result, chosen = pick(path)
            self.assertEqual((result.mode, chosen), ("none", set()), path)

    def test_imports_lazy_imports_reexports_and_string_targets(self):
        _, chosen = pick(f"{P}/hushh_mcp/pkg/leaf.py", depth=1)
        self.assertIn("tests/test_direct.py", chosen)  # through the package re-export
        _, chosen = pick(f"{P}/hushh_mcp/one.py", depth=1)
        self.assertIn("tests/test_lazy.py", chosen)
        _, chosen = pick(f"{P}/hushh_mcp/two.py", depth=1)
        self.assertIn("tests/test_patched.py", chosen)

    def test_files_read_by_path_scan_and_script(self):
        self.assertEqual(pick(f"{P}/config/policy.json")[1], {"tests/test_reads.py"})
        self.assertEqual(pick(f"{P}/config/audited.yaml")[1], {"tests/test_runs_script.py"})
        migration = pick(f"{P}/db/migrations/001_a.sql")[0]
        self.assertEqual(migration.parallel, ("tests/test_scans.py",))
        self.assertEqual(migration.database, ("tests/services/test_store_postgres.py",))

    def test_depth_bounds_everything_but_route_inventories(self):
        _, chosen = pick(f"{P}/hushh_mcp/pkg/leaf.py")
        self.assertIn("tests/test_routes.py", chosen)
        self.assertNotIn("tests/test_far.py", chosen)
        self.assertIn("tests/test_far.py", pick(f"{P}/hushh_mcp/pkg/leaf.py", depth=None)[1])

    def test_changed_and_deleted_files(self):
        self.assertEqual(pick(f"{P}/tests/test_far.py")[1], {"tests/test_far.py"})
        remaining = {k: v for k, v in FILES.items() if not k.endswith("/one.py")}
        self.assertIn("tests/test_lazy.py", pick(f"{P}/hushh_mcp/one.py", files=remaining)[1])

    def test_narrow_helper_selects_its_users_only(self):
        self.assertEqual(pick(f"{P}/tests/narrow_helper.py")[1], {"tests/test_reads.py"})


class SelectEverythingTest(unittest.TestCase):
    def assertAll(self, path, files=None):
        result, chosen = pick(path, files=files)
        self.assertEqual(result.mode, "all", (path, result.reason))
        self.assertEqual(len(chosen), 20, path)

    def test_shared_inputs(self):
        for path in sorted(selection.GLOBAL_FILES) + [prefix + "x" for prefix in selection.GLOBAL_PREFIXES]:
            self.assertAll(path)
        self.assertAll(f"{P}/tests/services/conftest.py")

    def test_modules_loaded_for_every_test(self):
        self.assertAll(f"{P}/hushh_mcp/settings.py")
        self.assertAll(f"{P}/hushh_mcp/gate.py")

    def test_widely_used_helper(self):
        self.assertAll(f"{P}/tests/wide_helper.py")

    def test_backend_file_nothing_mentions(self):
        self.assertAll(f"{P}/config/orphan.json")

    def test_other_events_destinations_and_missing_lists(self):
        everything = sum(1 for line in (ROOT / selection.MANIFEST).read_text().splitlines()
                         if line.strip() and not line.startswith("#"))
        for event, base, changed in (
            ("merge_group", "dev", ["docs/a.md"]),
            ("merge_group", "uat", ["docs/a.md"]),
            ("merge_group", "main", ["docs/a.md"]),
            ("merge_group", "uat-isolated", ["docs/a.md"]),
            ("merge_group", "integration/pr-train", ["docs/a.md"]),
            ("merge_group", "dev", [f"{P}/hushh_mcp/services/one_location_circle_service.py"]),
            ("workflow_dispatch", "dev", ["docs/a.md"]), ("", "dev", ["docs/a.md"]),
            ("pull_request", "uat", ["docs/a.md"]), ("pull_request", "main", ["docs/a.md"]),
            ("pull_request", "", ["docs/a.md"]), ("pull_request", "dev", None),
        ):
            result = selection.select(event, base, changed)
            self.assertEqual(result.mode, "all", (event, base, changed))
            self.assertEqual(len(result.parallel) + len(result.database), everything)
            if event == "merge_group":
                self.assertEqual(
                    selection.lane_outputs(result, "true"),
                    {"backend_tests": "all", "backend_test_files": "", "database": "true"},
                    (event, base, changed),
                )

    def test_unparseable_source_and_stale_manifest(self):
        for broken in ({f"{P}/hushh_mcp/one.py": "def ("}, {f"{P}/tests/test_far.py": None}):
            files = {k: v for k, v in {**FILES, **broken}.items() if v is not None}
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                for name, text in files.items():
                    (root / name).parent.mkdir(parents=True, exist_ok=True)
                    (root / name).write_text(text, encoding="utf-8")
                subprocess.run(["git", "init", "-q", temp], check=True)  # noqa: S603
                subprocess.run(["git", "-C", temp, "add", "-A"], check=True)  # noqa: S603
                result = selection.select("pull_request", "dev", [f"{P}/hushh_mcp/two.py"], root=root)
            self.assertEqual(result.mode, "all")
            self.assertIn("dependency graph unavailable", result.reason)


class RepositoryTest(unittest.TestCase):
    _snapshot: selection.Graph | None = None

    def use_repository_snapshot(self):
        """Opt in only for read-only queries against this checkout, never fixture builds."""
        cls = type(self)
        tracked_files, build = selection.tracked_files, selection.build
        checkout = tracked_files(ROOT)

        def inventory(root):
            return checkout if root == ROOT else tracked_files(root)

        def read_only_build(files, read, extra=()):
            # Identity matters: even a temporary checkout with identical paths is separate.
            if files is not checkout:
                return build(files, read, extra)
            # Deleted paths affect import resolution. Keep the ordinary build for them.
            tracked = frozenset(files)
            if not tracked.issuperset(extra):
                return build(files, read, extra)
            if cls._snapshot is None or cls._snapshot.files != tracked:
                cls._snapshot = build(files, read)
                cls.addClassCleanup(setattr, cls, "_snapshot", None)
            return cls._snapshot

        self.enterContext(patch.object(selection, "tracked_files", inventory))
        self.enterContext(patch.object(selection, "build", read_only_build))

    def run_main(self, payload):
        with tempfile.TemporaryDirectory() as temp:
            changed = Path(temp, "changed.json")
            changed.write_text(payload, encoding="utf-8")
            out = io.StringIO()
            with redirect_stdout(out), redirect_stderr(io.StringIO()):
                code = selection.main(["--event", "pull_request", "--base-ref", "dev", "--changed-files", str(changed)])
        self.assertEqual(code, 0)
        return json.loads(out.getvalue())

    def test_real_module_selects_its_own_tests_in_manifest_order(self):
        self.use_repository_snapshot()
        result = self.run_main(json.dumps(json.dumps([f"{P}/hushh_mcp/services/one_location_circle_service.py"])))
        self.assertEqual(result["mode"], "selected")
        self.assertIn("tests/services/test_location_circle_command_postgres.py", result["database"])
        manifest = (ROOT / selection.MANIFEST).read_text(encoding="utf-8").split()
        self.assertEqual(result["parallel"], sorted(result["parallel"], key=manifest.index))
        self.assertLess(len(result["parallel"]), 700)

    def test_one_skill_changes_reach_budget_and_toolset_contracts(self):
        # Use the real manifest, loader and imports without parsing the whole repo again.
        contracts = {
            "tests/test_memory_ryow_and_tasks_reminders.py",
            "tests/test_wave2b_adk_skill_toolset_and_prefix_cache.py",
            "tests/test_harness_model_agnostic_kernel.py",
        }
        manifest = (ROOT / selection.MANIFEST).read_text(encoding="utf-8").splitlines()
        files = dict(FILES)
        for test in contracts:
            self.assertIn(test, manifest)
            files[selection.MANIFEST] += test + "\n"
        for path in (*contracts, "hushh_mcp/one_adk/skill_toolset.py"):
            files[f"{P}/{path}"] = (ROOT / P / path).read_text(encoding="utf-8")

        skills = f"{P}/hushh_mcp/agents/one/skills"
        files[f"{skills}/goals-and-schedules/SKILL.md"] = ""
        for change in ("goals-and-schedules/SKILL.md", "other/references/removed.md", "new/assets/data.json"):
            result, chosen = pick(f"{skills}/{change}", files=files)
            self.assertEqual(result.mode, "selected", change)
            self.assertEqual(chosen, contracts, change)
        self.assertFalse(pick(f"{P}/docs/guide.md", files=files)[1] & contracts)

    def test_unreadable_list_runs_everything(self):
        self.assertEqual(self.run_main("")["mode"], "all")

    def test_manifest_additions_select_the_new_tests_and_any_other_edit_selects_all(self):
        # Reason: guards strict raw-line manifest additions in backend selection and fail-closed fallback.
        self.use_repository_snapshot()
        head = (ROOT / selection.MANIFEST).read_text(encoding="utf-8")
        entries = [x for x in head.splitlines() if x.strip() and not x.startswith("#")]
        sample = entries[3]
        db_sample = next(x for x in entries if selection.DATABASE_TEST.search(x))
        base = "\n".join(x for x in head.splitlines() if x != sample) + "\n"
        self.assertEqual(
            selection.added_manifest_tests(
                base, head, changed=[selection.MANIFEST, f"{P}/{sample}"], root=ROOT
            ),
            [sample],
        )
        for label, other_base, other_head, other_changed in (
            ("none-base", None, head, [selection.MANIFEST, f"{P}/{sample}"]),
            ("empty-base", "", head, [selection.MANIFEST, f"{P}/{sample}"]),
            (
                "comment-only-base",
                "# header\n",
                "# header\ntests/test_a.py\n",
                [selection.MANIFEST, f"{P}/tests/test_a.py"],
            ),
            (
                "trailing-newline-drift",
                base.rstrip("\n"),
                head,
                [selection.MANIFEST, f"{P}/{sample}"],
            ),
            (
                "removed-entry",
                head + "tests/test_removed.py\n",
                head,
                [selection.MANIFEST, f"{P}/{sample}"],
            ),
            (
                "reordered",
                "\n".join(reversed(entries)) + "\n",
                head,
                [selection.MANIFEST, f"{P}/{sample}"],
            ),
            ("zero-line-noop", head, head, [selection.MANIFEST, f"{P}/{sample}"]),
            ("unedited-file", base, head, [selection.MANIFEST]),
            (
                "crlf",
                base.replace("\n", "\r\n"),
                head.replace("\n", "\r\n"),
                [selection.MANIFEST, f"{P}/{sample}"],
            ),
            (
                "comment-added",
                base,
                base + f"# c\n{sample}\n",
                [selection.MANIFEST, f"{P}/{sample}"],
            ),
            ("blank-added", base, base + f"\n{sample}\n", [selection.MANIFEST, f"{P}/{sample}"]),
            (
                "duplicate-existing",
                head,
                head + f"{sample}\n",
                [selection.MANIFEST, f"{P}/{sample}"],
            ),
            (
                "duplicate-added",
                base,
                base + f"{sample}\n{sample}\n",
                [selection.MANIFEST, f"{P}/{sample}"],
            ),
            (
                "dotdot-path",
                base,
                base + "tests/../tests/test_a.py\n",
                [selection.MANIFEST, f"{P}/tests/../tests/test_a.py"],
            ),
            (
                "dotslash-path",
                base,
                base + f"./{sample}\n",
                [selection.MANIFEST, f"{P}/./{sample}"],
            ),
            (
                "double-slash",
                base,
                base + sample.replace("/", "//", 1) + "\n",
                [selection.MANIFEST, f"{P}/{sample}"],
            ),
            ("leading-slash", base, base + f"/{sample}\n", [selection.MANIFEST, f"{P}//{sample}"]),
            (
                "missing-file",
                base,
                base + "tests/test_nonexistent_missing.py\n",
                [selection.MANIFEST, f"{P}/tests/test_nonexistent_missing.py"],
            ),
        ):
            with self.subTest(case=label):
                self.assertIsNone(
                    selection.added_manifest_tests(
                        other_base, other_head, changed=other_changed, root=ROOT
                    )
                )

        def pick(base_text, changed_paths):
            return selection.select("pull_request", "dev", changed_paths, base_manifest=base_text)

        added = pick(base, [selection.MANIFEST, f"{P}/{sample}"])
        self.assertEqual(added.mode, "selected")
        self.assertIn(sample, added.parallel + added.database)
        # Unedited added manifest entry (manifest-only PR) must fail closed to all.
        self.assertEqual(pick(base, [selection.MANIFEST]).mode, "all")
        self.assertEqual(pick(None, [selection.MANIFEST, f"{P}/{sample}"]).mode, "all")

        # Pure additive DB test must stay in result.database and keep database=true.
        base_without_db = "\n".join(x for x in head.splitlines() if x != db_sample) + "\n"
        added_db = pick(base_without_db, [selection.MANIFEST, f"{P}/{db_sample}"])
        self.assertEqual(added_db.mode, "selected")
        self.assertIn(db_sample, added_db.database)
        self.assertEqual(selection.lane_outputs(added_db, "true")["database"], "true")

        # Pure additive parallel-only test must run affected parallel and keep database=false.
        parallel_sample = next(x for x in entries if not selection.DATABASE_TEST.search(x))
        base_without_parallel = (
            "\n".join(x for x in head.splitlines() if x != parallel_sample) + "\n"
        )
        added_parallel = pick(base_without_parallel, [selection.MANIFEST, f"{P}/{parallel_sample}"])
        self.assertEqual(added_parallel.mode, "selected")
        self.assertIn(parallel_sample, added_parallel.parallel)
        self.assertEqual(selection.lane_outputs(added_parallel, "true")["database"], "false")

        # Symlinked test file must be rejected even if present on disk and in changed.
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / f"{P}/tests").mkdir(parents=True)
            real = root / f"{P}/tests/test_real.py"
            real.write_text("def test_ok(): assert True\n", encoding="utf-8")
            link = root / f"{P}/tests/test_link.py"
            link.symlink_to(real)
            self.assertIsNone(
                selection.added_manifest_tests(
                    "tests/test_real.py\n",
                    "tests/test_real.py\ntests/test_link.py\n",
                    changed=[selection.MANIFEST, f"{P}/tests/test_link.py"],
                    root=root,
                )
            )

    def test_lane_outputs_name_files_only_for_a_small_selection(self):
        def outputs(parallel, database, lane="true", mode="selected"):
            return selection.lane_outputs(selection.Selection(mode, "", parallel, database), lane)
        self.assertEqual(outputs(("a", "b"), ("p",)), {
            "backend_tests": "affected", "backend_test_files": "a b p", "database": "true"})
        self.assertEqual(outputs(("a",), ("p",), "false"), {
            "backend_tests": "affected", "backend_test_files": "a", "database": "false"})
        self.assertEqual(outputs(("a",), ())["database"], "false")
        for large in (outputs(("a",) * 401, ()), outputs((), ("p",) * 61), outputs(("a",), ("p",), mode="all")):
            self.assertEqual(large, {"backend_tests": "all", "backend_test_files": "", "database": "true"})


if __name__ == "__main__":
    unittest.main()
