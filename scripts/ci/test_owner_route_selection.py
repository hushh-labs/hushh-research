#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contracts for the owner route: protected dev pull requests prove every lane themselves."""

from __future__ import annotations

import io
import json
import os
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import gha_workflow as gha  # noqa: E402
import owner_route_selection as selection  # noqa: E402

WORKFLOW = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
FRONTEND_ONLY = ["hushh-webapp/app/page.tsx", "docs/guide.md"]


def run_main(
    event: str, base: str, payload: str, *, base_manifest: Path | None = None
) -> dict[str, str]:
    with tempfile.TemporaryDirectory() as temp:
        changed = Path(temp, "changed.json")
        changed.write_text(payload, encoding="utf-8")
        argv = ["--event", event, "--base-ref", base, "--changed-files", str(changed)]
        if base_manifest is not None:
            argv.extend(["--base-manifest", str(base_manifest)])
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            assert selection.main(argv) == 0
    return dict(line.split("=", 1) for line in out.getvalue().splitlines())



def _load_preflight_integration_contract() -> tuple[str, str]:
    """Return (unit-owner-route run script, preflight-checks integration_lane expr).

    Uses PyYAML/yq when present, then consent-protocol/.venv, then a narrow stdlib
    extractor so repo-governance passes under system python3 without PyYAML/yq.
    """
    workflow_path = ROOT / ".github/workflows/ci.yml"
    try:
        job = gha.load_yaml(workflow_path)["jobs"]["preflight-checks"]
        step = next(s for s in job["steps"] if s.get("id") == "unit-owner-route")
        return str(step["run"]), str(job["outputs"]["integration_lane"])
    except RuntimeError:
        pass

    venv_py = ROOT / "consent-protocol/.venv/bin/python"
    if venv_py.is_file():
        probe = subprocess.run(
            [
                str(venv_py),
                "-c",
                "import json, sys, yaml; "
                "job = yaml.safe_load(open(sys.argv[1], encoding='utf-8'))['jobs']['preflight-checks']; "
                "step = next(s for s in job['steps'] if s.get('id') == 'unit-owner-route'); "
                "print(json.dumps([step['run'], job['outputs']['integration_lane']]))",
                str(workflow_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if probe.returncode == 0 and probe.stdout.strip():
            run_text, expr_text = json.loads(probe.stdout)
            return str(run_text), str(expr_text)

    # Pure stdlib fallback for minimal CI images without PyYAML/yq/venv.
    import re
    import textwrap

    expr_match = re.search(
        r"^      integration_lane:\s*(.+?)\s*$",
        WORKFLOW,
        re.M,
    )
    if not expr_match:
        raise RuntimeError("Could not find preflight-checks.outputs.integration_lane in ci.yml")
    expr = expr_match.group(1).strip().strip('"').strip("'")

    step_match = re.search(
        r"id:\s*unit-owner-route\b.*?^        run:\s*\|\n((?:          .*\n|\s*\n)+)",
        WORKFLOW,
        re.M | re.S,
    )
    if not step_match:
        raise RuntimeError("Could not find unit-owner-route run block in ci.yml")
    return textwrap.dedent(step_match.group(1)), expr


class OwnerRouteSelectionTests(unittest.TestCase):
    def test_ordinary_dev_pull_request_stays_narrowed(self) -> None:
        values = run_main("pull_request", "dev", json.dumps(FRONTEND_ONLY))
        self.assertEqual(values["owner_route"], "false")
        self.assertEqual(values["unit_selection"], "dev-pull-request")

    def test_integration_skip_needs_a_complete_dev_ui_diff(self) -> None:
        ui = [
            "hushh-webapp/components/direct-messages/thread.tsx",
            "hushh-webapp/components/calendar/chip.module.css",
            "hushh-webapp/app/(home)/feed/page.tsx",
            "hushh-webapp/app/globals.css",
            "hushh-webapp/lib/copy/mail-terminology.ts",
            "hushh-webapp/lib/calendar/invite-copy.ts",
        ]
        mixed = [
            "consent-protocol/api/service.py", "db/migration.sql", ".github/workflows/ci.yml",
            "hushh-webapp/app/api/data/page.tsx", "hushh-webapp/app/api/route.ts",
            "hushh-webapp/proxy.ts", "hushh-webapp/components/proxy/display.tsx",
            "hushh-webapp/components/user/SessionCard.tsx", "hushh-webapp/components/auth/logo.css",
            "hushh-webapp/components/list.test.tsx", "hushh-webapp/components/__tests__/helper.tsx",
            "hushh-webapp/components/passkey-prompt.tsx", "hushh-webapp/app/signup/page.tsx",
            "hushh-webapp/components/form-schema.tsx", "hushh-webapp/lib/auth/login-copy.ts",
            "hushh-webapp/components/routes/route.contract.tsx", "hushh-webapp/app/login/page.tsx",
            "hushh-webapp/components/account-deletion.tsx", "hushh-webapp/lib/services/client.ts",
            "hushh-webapp/components/../other.tsx", "hushh-webapp/package.json", "docs/guide.md",
        ]
        for event, base in (("pull_request", "dev"), ("merge_group", "refs/heads/dev"),
                            ("merge_group", "dev")):
            with self.subTest(event=event, base=base):
                self.assertEqual(run_main(event, base, json.dumps(ui))["dev_ui_only"], "true")
                for path in mixed:
                    with self.subTest(path=path):
                        values = run_main(event, base, json.dumps([path, *ui]))
                        self.assertEqual(values["dev_ui_only"], "false")
                for raw in ("", "[]", "null", "bad", json.dumps(ui * 500)):
                    self.assertEqual(run_main(event, base, raw)["dev_ui_only"], "false")
        for event in ("pull_request", "merge_group", "workflow_dispatch", "push"):
            for base in ("uat", "refs/heads/main", "dev-other", ""):
                self.assertEqual(run_main(event, base, json.dumps(ui))["dev_ui_only"], "false")
        for event in ("workflow_dispatch", "push"):
            self.assertEqual(run_main(event, "dev", json.dumps(ui))["dev_ui_only"], "false")

    def test_merge_group_integration_covers_the_whole_dev_stack(self) -> None:
        step_run, integration_expr = _load_preflight_integration_contract()
        migration = "consent-protocol/db/migrations/999_example.sql"
        ui = "hushh-webapp/components/card.tsx"
        css = "hushh-webapp/components/card.css"
        for lower, upper, has_dev, required in (
            (migration, ui, True, "true"),
            (ui, migration, True, "true"),
            (ui, css, True, "false"),
            (ui, css, False, "true"),
        ):
            with self.subTest(lower=lower, upper=upper, has_dev=has_dev), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                env = {"HOME": tmp, "PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM": "1"}

                def git(*args: str) -> None:
                    subprocess.run(
                        ["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", *args],
                        check=True, cwd=root, env=env, capture_output=True,
                    )

                git("init", "-q")
                git("commit", "--allow-empty", "-qm", "base")
                if has_dev:
                    git("update-ref", "refs/remotes/origin/dev", "HEAD")
                for path in (lower, upper):
                    (root / path).parent.mkdir(parents=True, exist_ok=True)
                    (root / path).write_text("change")
                    git("add", path)
                    git("commit", "-qm", path)

                (root / "scripts").symlink_to(ROOT / "scripts", target_is_directory=True)
                (root / "top").write_text(upper + "\n")
                env.update(
                    EVENT_NAME="merge_group", BASE_REF="refs/heads/dev", BASE_MANIFEST="manifest",
                    CI_CHANGED_FILES_FILE="top", CHANGED_FILES="files.json", GITHUB_OUTPUT="out",
                )
                subprocess.run(["bash", "-ec", step_run], cwd=root, env=env, check=True)
                outputs = dict(line.split("=", 1) for line in (root / "out").read_text().splitlines())
                context = {
                    "github": {"event_name": "merge_group"},
                    "steps": {
                        "unit-owner-route": {"outputs": outputs},
                        "resolve": {"outputs": {"frontend": "true", "backend": "false", "document": "false"}},
                        "filter": {"outputs": {"integration_input": "false"}},
                    },
                }
                self.assertEqual(gha.evaluate(integration_expr, context), required)

    def test_protected_pipeline_path_runs_every_lane(self) -> None:
        for path in (".github/workflows/ci.yml", "scripts/ci/queue_combined_result.py",
                     "config/release-version.json", "hushh-webapp/scripts/testing/affected-tests.mjs"):
            with self.subTest(path=path):
                values = run_main("pull_request", "dev", json.dumps([*FRONTEND_ONLY, path]))
                self.assertEqual(values["owner_route"], "true")
                self.assertEqual(values["unit_selection"], "wide")
                self.assertIn(path, values["owner_route_reason"])

    def test_semantic_pipeline_file_runs_every_lane(self) -> None:
        for path in selection.SEMANTIC_PIPELINE_PATHS:
            with self.subTest(path=path):
                self.assertEqual(run_main("pull_request", "dev", json.dumps([path]))["owner_route"], "true")

    def test_unknown_or_truncated_inventory_fails_wide(self) -> None:
        for payload in ("", "not json", "[]", json.dumps(["x"] * 3000)):
            with self.subTest(payload=payload[:20]):
                values = run_main("pull_request", "dev", payload)
                self.assertEqual(values["owner_route"], "true")
                self.assertEqual(values["unit_selection"], "wide")

    def test_other_events_and_destinations_are_never_narrowed(self) -> None:
        for event, base in (("merge_group", "dev"), ("pull_request", "main"), ("pull_request", "uat"), ("push", "")):
            with self.subTest(event=event, base=base):
                values = run_main(event, base, json.dumps(FRONTEND_ONLY))
                self.assertEqual(values["owner_route"], "false")
                self.assertEqual(values["unit_selection"], "wide")

    def test_semantic_paths_mirror_the_protected_edit_guard(self) -> None:
        guard = runpy.run_path(str(ROOT / "scripts/ci/verify-protected-pipeline-edits.py"))
        self.assertEqual(tuple(guard["SEMANTIC_PIPELINE_PATHS"]), selection.SEMANTIC_PIPELINE_PATHS)

    def test_additive_manifest_table_narrows_only_strict_new_pr_tests(self) -> None:
        # Reason: guards owner-route narrowing for pure manifest additions and fail-closed on any other edit.
        manifest = "consent-protocol/scripts/test-ci.manifest.txt"
        base_lines = ["# header", "", "tests/test_a.py", "tests/test_b.py"]
        base_text = "\n".join(base_lines) + "\n"
        new_one = "tests/test_new_one.py"
        new_two = "tests/test_new_two.py"
        new_db = "tests/services/test_new_postgres.py"
        created = (new_one, new_two, new_db)

        def make_root(
            temp: str, head_text: str | None, *, extra_files: tuple[str, ...] = created
        ) -> Path:
            root = Path(temp)
            (root / "config").mkdir(parents=True, exist_ok=True)
            (root / "config/ci-governance.json").write_text(
                (ROOT / "config/ci-governance.json").read_text(encoding="utf-8"), encoding="utf-8"
            )
            if head_text is not None:
                (root / manifest).parent.mkdir(parents=True, exist_ok=True)
                (root / manifest).write_bytes(head_text.encode("utf-8"))
            for rel in extra_files:
                path = root / "consent-protocol" / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("def test_ok(): assert True\n", encoding="utf-8")
            return root

        cases = [
            # (label, event, base_ref, base_manifest, head_text, changed, extra_files, expected_owner)
            (
                "one-added-end",
                "pull_request",
                "dev",
                base_text,
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                False,
            ),
            (
                "one-added-mid",
                "pull_request",
                "dev",
                base_text,
                "\n".join(["# header", "", "tests/test_a.py", new_one, "tests/test_b.py"]) + "\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                False,
            ),
            (
                "multiple-added",
                "pull_request",
                "dev",
                base_text,
                base_text + f"{new_one}\n{new_two}\n",
                [manifest, f"consent-protocol/{new_one}", f"consent-protocol/{new_two}"],
                created,
                False,
            ),
            (
                "added-db-test",
                "pull_request",
                "dev",
                base_text,
                base_text + f"{new_db}\n",
                [manifest, f"consent-protocol/{new_db}"],
                created,
                False,
            ),
            (
                "removed-line",
                "pull_request",
                "dev",
                base_text,
                "\n".join(["# header", "", "tests/test_a.py", new_one]) + "\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "moved-line",
                "pull_request",
                "dev",
                base_text,
                "\n".join(["# header", "", "tests/test_b.py", "tests/test_a.py", new_one]) + "\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "renamed-line",
                "pull_request",
                "dev",
                base_text,
                "\n".join(["# header", "", "tests/test_a.py", new_one]) + "\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "reordered-lines",
                "pull_request",
                "dev",
                base_text,
                "\n".join(["tests/test_b.py", "# header", "", "tests/test_a.py", new_one]) + "\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "duplicate-existing",
                "pull_request",
                "dev",
                base_text,
                base_text + "tests/test_a.py\n",
                [manifest, "consent-protocol/tests/test_a.py"],
                (*created, "tests/test_a.py"),
                True,
            ),
            (
                "duplicate-added",
                "pull_request",
                "dev",
                base_text,
                base_text + f"{new_one}\n{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "comment-added",
                "pull_request",
                "dev",
                base_text,
                base_text + f"# section\n{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "comment-edited",
                "pull_request",
                "dev",
                base_text,
                base_text.replace("# header", "# edited") + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "comment-removed",
                "pull_request",
                "dev",
                base_text,
                "\n".join(["", "tests/test_a.py", "tests/test_b.py", new_one]) + "\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "blank-line-added",
                "pull_request",
                "dev",
                base_text,
                base_text + f"\n{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "blank-line-removed",
                "pull_request",
                "dev",
                base_text,
                "\n".join(["# header", "tests/test_a.py", "tests/test_b.py", new_one]) + "\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "indent-edit-added",
                "pull_request",
                "dev",
                base_text,
                base_text + f"  {new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "trailing-space-existing",
                "pull_request",
                "dev",
                base_text,
                base_text.replace("tests/test_a.py", "tests/test_a.py ") + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "crlf-head",
                "pull_request",
                "dev",
                base_text,
                base_text.replace("\n", "\r\n") + f"{new_one}\r\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "trailing-newline-dropped",
                "pull_request",
                "dev",
                base_text,
                base_text + new_one,
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "zero-line-noop",
                "pull_request",
                "dev",
                base_text,
                base_text,
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "unedited-file",
                "pull_request",
                "dev",
                base_text,
                base_text + f"{new_one}\n",
                [manifest],
                created,
                True,
            ),
            (
                "deleted-or-missing-file",
                "pull_request",
                "dev",
                base_text,
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                (),
                True,
            ),
            (
                "invalid-dotdot",
                "pull_request",
                "dev",
                base_text,
                base_text + "tests/../tests/test_new_one.py\n",
                [manifest, "consent-protocol/tests/../tests/test_new_one.py"],
                created,
                True,
            ),
            (
                "invalid-dotslash",
                "pull_request",
                "dev",
                base_text,
                base_text + "./tests/test_new_one.py\n",
                [manifest, "consent-protocol/./tests/test_new_one.py"],
                created,
                True,
            ),
            (
                "invalid-double-slash",
                "pull_request",
                "dev",
                base_text,
                base_text + "tests//test_new_one.py\n",
                [manifest, "consent-protocol/tests//test_new_one.py"],
                created,
                True,
            ),
            (
                "invalid-leading-slash",
                "pull_request",
                "dev",
                base_text,
                base_text + "/tests/test_new_one.py\n",
                [manifest, "consent-protocol//tests/test_new_one.py"],
                created,
                True,
            ),
            (
                "second-protected-path",
                "pull_request",
                "dev",
                base_text,
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}", ".github/workflows/ci.yml"],
                created,
                True,
            ),
            (
                "second-semantic-path",
                "pull_request",
                "dev",
                base_text,
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}", "hushh-webapp/package.json"],
                created,
                True,
            ),
            (
                "missing-base-manifest",
                "pull_request",
                "dev",
                None,
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "empty-base-manifest",
                "pull_request",
                "dev",
                "",
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "unreadable-head-manifest",
                "pull_request",
                "dev",
                base_text,
                None,
                [manifest, f"consent-protocol/{new_one}"],
                created,
                True,
            ),
            (
                "changed-none",
                "pull_request",
                "dev",
                base_text,
                base_text + f"{new_one}\n",
                None,
                created,
                True,
            ),
            (
                "uat-base-never-narrowed",
                "pull_request",
                "uat",
                base_text,
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                False,
            ),
            (
                "main-base-never-narrowed",
                "pull_request",
                "main",
                base_text,
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                False,
            ),
            (
                "merge-group-never-narrowed",
                "merge_group",
                "dev",
                base_text,
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                False,
            ),
            (
                "dispatch-never-narrowed",
                "workflow_dispatch",
                "dev",
                base_text,
                base_text + f"{new_one}\n",
                [manifest, f"consent-protocol/{new_one}"],
                created,
                False,
            ),
        ]
        for (
            label,
            event,
            base_ref,
            base_manifest,
            head_text,
            changed,
            extra,
            expected_owner,
        ) in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as temp:
                root = make_root(temp, head_text, extra_files=extra)
                owner, _ = selection.select(
                    event, base_ref, changed, root=root, base_manifest=base_manifest
                )
                self.assertEqual(owner, expected_owner, label)

        # Verify CLI --base-manifest handles missing/unreadable files fail-closed and valid additions narrowed.
        head = (ROOT / manifest).read_text(encoding="utf-8")
        entries = [line for line in head.splitlines() if line.strip() and not line.startswith("#")]
        sample_test = entries[3]
        base_without_sample = (
            "\n".join(line for line in head.splitlines() if line != sample_test) + "\n"
        )
        with tempfile.TemporaryDirectory() as temp:
            base_file = Path(temp, "base.txt")
            base_file.write_text(base_without_sample, encoding="utf-8")
            values = run_main(
                "pull_request",
                "dev",
                json.dumps([manifest, f"consent-protocol/{sample_test}"]),
                base_manifest=base_file,
            )
            self.assertEqual(values["owner_route"], "false")
            self.assertEqual(values["unit_selection"], "dev-pull-request")
            missing_values = run_main(
                "pull_request",
                "dev",
                json.dumps([manifest, f"consent-protocol/{sample_test}"]),
                base_manifest=Path(temp, "missing.txt"),
            )
            self.assertEqual(missing_values["owner_route"], "true")
            self.assertEqual(missing_values["unit_selection"], "wide")
            bad_utf8 = Path(temp, "bad.txt")
            bad_utf8.write_bytes(b"\xff\xfe\x00")
            bad_values = run_main(
                "pull_request",
                "dev",
                json.dumps([manifest, f"consent-protocol/{sample_test}"]),
                base_manifest=bad_utf8,
            )
            self.assertEqual(bad_values["owner_route"], "true")
            self.assertEqual(bad_values["unit_selection"], "wide")
            crlf_base = Path(temp, "crlf-base.txt")
            crlf_base.write_bytes(base_without_sample.replace("\n", "\r\n").encode("utf-8"))
            crlf_values = run_main(
                "pull_request",
                "dev",
                json.dumps([manifest, f"consent-protocol/{sample_test}"]),
                base_manifest=crlf_base,
            )
            self.assertEqual(crlf_values["owner_route"], "true")
            self.assertEqual(crlf_values["unit_selection"], "wide")


class OwnerRouteWiringTests(unittest.TestCase):
    """The workflow must widen every narrowed lane when the owner route is selected."""

    def test_path_filters_select_and_publish_the_owner_route(self) -> None:
        self.assertIn("id: owner-route", WORKFLOW)
        self.assertIn("python3 scripts/ci/owner_route_selection.py --event pull_request", WORKFLOW)
        self.assertGreaterEqual(WORKFLOW.count('--base-manifest "$BASE_MANIFEST"'), 3)
        self.assertIn("owner_route: ${{ steps.owner-route.outputs.owner_route || 'false' }}", WORKFLOW)
        self.assertIn("unit_selection: ${{ needs['preflight-checks'].outputs.unit_selection }}", WORKFLOW)

    def test_backend_database_mcp_and_integration_are_not_deferred_on_the_owner_route(self) -> None:
        self.assertIn("steps.owner-route.outputs.owner_route == 'false' &&\n"
                      "          steps.resolve.outputs.backend == 'true'", WORKFLOW)
        self.assertIn("github.event_name == 'pull_request' && steps.owner-route.outputs.owner_route == 'false' && "
                      "(steps.backend-tests.outputs.database", WORKFLOW)
        self.assertIn('[ "$EVENT_NAME:$TARGET_REF" = pull_request:dev ] && [ "$OWNER_ROUTE" = false ]', WORKFLOW)

    def test_frontend_units_run_the_wide_selection_on_the_owner_route(self) -> None:
        self.assertIn("CI_UNIT_SELECTION: ${{ steps.unit-owner-route.outputs.unit_selection || 'wide' }}", WORKFLOW)
        self.assertIn("CI_UNIT_SELECTION: ${{ needs['preflight-gate'].outputs.unit_selection || 'wide' }}", WORKFLOW)

    def test_receipt_counts_the_wide_frontend_selection_as_complete(self) -> None:
        start = WORKFLOW.index("QUEUE_LANES_DEFERRED: >-")
        expression = WORKFLOW[start:WORKFLOW.index("'false' || 'true' }}", start)]
        self.assertIn("needs['preflight-gate'].outputs.unit_selection == 'wide'", expression)


if __name__ == "__main__":
    unittest.main()
