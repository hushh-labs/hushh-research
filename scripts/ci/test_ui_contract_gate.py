"""Protect the Back UI authority gate and its required regression owners."""
from pathlib import Path
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


def job_block(workflow, name):
    match = re.search(rf"^  {re.escape(name)}:\n(.*?)(?=^  [\w-]+:|\Z)", workflow, re.M | re.S)
    if not match:
        raise ValueError(f"Missing job: {name}")
    return match.group(1)


def validate(workflow):
    preflight = job_block(workflow, "preflight-checks")
    depth = "fetch-depth: ${{ (inputs.uat_candidate_sha || inputs.production_recovery_sha) && '0' || github.event_name == 'merge_group' && '0' || github.event_name == 'workflow_dispatch' && (github.ref == 'refs/heads/uat' || github.ref == 'refs/heads/uat-isolated') && inputs.scope == 'all' && inputs.uat_base_sha != '' && '0' || '2' }}"
    bounded_history = "--unshallow" in preflight and "--filter=blob:none" in preflight
    full_history = bool(re.search(r"^          fetch-depth: 0$", preflight, re.M))
    if ((depth not in preflight and not full_history and not bounded_history)
            or "base=\"$(python3 scripts/ci/resolve-ui-contract-base.py)\"" not in preflight
            or "UI_CONTRACT_BASE_SHA: ${{ steps.ui-base.outputs.sha }}" not in preflight):
        raise ValueError("UI review inheritance requires the verified tested merge base and its history")
    if depth not in job_block(workflow, "web-core-check"):
        raise ValueError("Web Core must retain the target base for the same UI check")
    if (
        "- &prepare_recovery" not in preflight
        or 'if [ -n "$PRODUCTION_RECOVERY_SHA" ]; then\n            base="$UAT_CI_BASE"\n          else' not in preflight
    ):
        raise ValueError("Recovery UI checks require the verified application and comparison base")
    if re.search(r"^    (if|needs|continue-on-error):", preflight, re.M):
        raise ValueError("UI contracts must run independently with failures enforced")
    if not re.search(r"^\s+run: npm run verify:ui-back-contracts\s*$", preflight, re.M):
        raise ValueError("Back read-only verifier missing or failure suppressed")
    if not re.search(r"^\s+run: npm ci --ignore-scripts --no-audit --progress=false\s*\n\s+working-directory: hushh-webapp/scripts/architecture/ui-contract-tools\s*$", preflight, re.M):
        raise ValueError("Fast UI gate must use the isolated locked parser install")
    if "name: Require every UI contract step" not in preflight:
        raise ValueError("Consolidated preflight must explicitly verify every UI contract step")
    for name in ("preflight-gate", "ci-status"):
        gate = job_block(workflow, name)
        needs = re.search(r"^    needs:\n((?:      - [^\n]+\n)+)", gate, re.M)
        if not needs or "      - preflight-checks\n" not in needs.group(1):
            raise ValueError(f"UI not required by {name}")
        bound_result = 'PREFLIGHT_CHECKS="${{ needs[\'preflight-checks\'].result }}"'
        if bound_result not in gate:
            raise ValueError(f"UI skips must fail {name}")
        if name == "ci-status" and 'if [ "$PREFLIGHT_CHECKS" != "success" ]; then' not in gate:
            raise ValueError(f"UI skips must fail {name}")
        if name == "preflight-gate" and 'case "$PREFLIGHT_CHECKS" in' not in gate:
            raise ValueError(f"UI skips must fail {name}")
    status = job_block(workflow, "ci-status")
    for lane in ("WEB_CORE", "WEB_FULL_SUITE"):
        if f'[ "${lane}" != "success" ]' not in status:
            raise ValueError(f"Frontend changes must require {lane} regressions")


def validate_runner(source):
    for call in (r"verifyBackNavigation\(root,\s*false,\s*index\)", r"syncSearchContracts\(root,\s*true,\s*index\)"):
        if not re.search(call, source):
            raise ValueError("Both existing owners must execute in read-only mode")
    for verifier in ("generate-surface-map.mjs", "generate-kai-action-gateway.mjs", "verify-siri-action-contract.mjs", "generate-route-orchestration-index.mjs", "back-navigation.test.mjs", "search-contracts.test.mjs"):
        if verifier not in source:
            raise ValueError(f"Missing UI verifier: {verifier}")


class UiGateTests(unittest.TestCase):
    def setUp(self):
        self.workflow = (ROOT / ".github/workflows/ci.yml").read_text()

    def test_back_gate_is_mandatory(self):
        validate(self.workflow)
        self.assertNotIn("  back-navigation-contracts:", self.workflow)
        self.assertNotIn("  search-web-contracts:", self.workflow)

    def test_generated_review_artifacts_cannot_be_forced_back_into_git(self):
        env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        index = subprocess.check_output(["git", "rev-parse", "--git-path", "index"], cwd=ROOT, env=env, text=True).strip()
        index = Path(index) if Path(index).is_absolute() else ROOT / index
        with tempfile.TemporaryDirectory(prefix="ui-artifact-index-") as directory:
            selected = Path(directory) / "index"
            shutil.copyfile(index, selected)
            env["GIT_INDEX_FILE"] = str(selected)
            check = ["node", "scripts/verify-doc-runtime-parity.cjs"]
            result = subprocess.run(check, cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            blob = subprocess.check_output(["git", "rev-parse", "HEAD:hushh-webapp/package.json"], cwd=ROOT, env=env, text=True).strip()
            generated = "hushh-webapp/contracts/ui-review/back/" + "a" * 64 + ".json"
            subprocess.run(["git", "update-index", "--add", "--cacheinfo", f"100644,{blob},{generated}"], cwd=ROOT, env=env, check=True)
            result = subprocess.run(check, cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Generated evidence/report artifacts must not be tracked", result.stdout + result.stderr)

    def test_skip_and_failure_suppression_are_rejected(self):
        preflight = job_block(self.workflow, "preflight-checks")
        with self.assertRaises(ValueError):
            validate(self.workflow.replace(preflight, preflight.replace("--unshallow", "--shallow")))
        for old, new in (("&& '0' || '2'", "&& '1' || '1'"), ("UI_CONTRACT_BASE_SHA:", "UNPINNED_BASE:")):
            with self.assertRaises(ValueError):
                validate(self.workflow.replace(old, new))
        for rule in ("if: false", "needs: [paths]", "continue-on-error: true"):
            with self.assertRaises(ValueError):
                validate(self.workflow.replace("  preflight-checks:\n", f"  preflight-checks:\n    {rule}\n"))
        with self.assertRaises(ValueError):
            validate(self.workflow.replace("npm run verify:ui-back-contracts", "npm run verify:ui-back-contracts || true"))
        with self.assertRaises(ValueError):
            validate(self.workflow.replace("name: Require every UI contract step", "name: Skipped"))

    def test_each_aggregate_rejects_removed_dependency_and_skip_check(self):
        for name in ("preflight-gate", "ci-status"):
            gate = job_block(self.workflow, name)
            weakened_checks = (
                gate.replace("      - preflight-checks\n", ""),
                gate.replace("needs['preflight-checks'].result", "needs.other.result"),
            )
            if name == "ci-status":
                guard = 'if [ "$PREFLIGHT_CHECKS" != "success" ]; then'
                weakened_checks += (
                    gate.replace(guard, 'if [ "$PREFLIGHT_CHECKS" == "success" ]; then'),
                    gate.replace(guard, ""),
                )
            for weakened in weakened_checks:
                with self.assertRaises(ValueError):
                    validate(self.workflow.replace(gate, weakened))

    def test_behavioral_owners_cannot_be_skipped(self):
        for lane in ("WEB_CORE", "WEB_FULL_SUITE"):
            with self.assertRaises(ValueError):
                validate(self.workflow.replace(f'[ "${lane}" != "success" ]', '[ "other" != "success" ]'))
        core = (ROOT / "scripts/ci/web-core-check.sh").read_text()
        self.assertIn("npm run verify:ui-contracts", core)
        self.assertNotIn("npm run test:ui-contract-validators", core)
        # verify:ui-contracts already executes both mutation-test owners.
        validate_runner((ROOT / "hushh-webapp/scripts/architecture/verify-ui-contracts.mjs").read_text())
        scripts = json.loads((ROOT / "hushh-webapp/package.json").read_text())["scripts"]
        self.assertEqual(scripts["verify:ui-back-contracts"], "node ./scripts/architecture/verify-ui-contracts.mjs --back-only")
        self.assertEqual(scripts["verify:ui-contracts"], "node ./scripts/architecture/verify-ui-contracts.mjs")
        self.assertEqual(scripts["build:ui-contracts"], "npm run build:back-contracts && npm run build:search-contracts")
        self.assertIn("back-navigation.test.mjs", scripts["test:ui-contract-validators"])
        self.assertIn("search-contracts.test.mjs", scripts["test:ui-contract-validators"])
        self.assertEqual(scripts["verify:back-contracts"], "node ./scripts/architecture/verify-back-navigation.mjs && node --test ./scripts/architecture/back-navigation.test.mjs && npm run test:back-hierarchy")
        behavior = scripts["test:back-hierarchy"]
        for required in ("back-hierarchy.contract.test.ts", "top-shell-back.test.ts", "android-back.test.ts", "app-edge-back-gesture.test.tsx", "pkm-natural-panel.test.tsx", "one-location-agent-page.test.tsx", "profile-pane.test.ts", "wallet-card-browser.test.tsx", "wallet-card-workspace.test.tsx", "location-immersive-map.test.tsx"):
            self.assertIn(required, behavior)
        for forbidden in ("passWithNoTests", "||", "--exclude", "--testNamePattern", "--grep"):
            self.assertNotIn(forbidden, behavior)

    def test_tooling_tracks_the_existing_parser_without_app_dependencies(self):
        web = json.loads((ROOT / "hushh-webapp/package-lock.json").read_text())
        tools_dir = ROOT / "hushh-webapp/scripts/architecture/ui-contract-tools"
        tools = json.loads((tools_dir / "package.json").read_text())
        lock = json.loads((tools_dir / "package-lock.json").read_text())
        parser = web["packages"]["node_modules/typescript"]
        self.assertEqual(tools["dependencies"], {"typescript": parser["version"]})
        self.assertEqual(set(lock["packages"]), {"", "node_modules/typescript"})
        self.assertEqual(lock["packages"]["node_modules/typescript"]["integrity"], parser["integrity"])

    def test_fast_runner_cannot_stamp_or_drop_existing_owners(self):
        source = (ROOT / "hushh-webapp/scripts/architecture/verify-ui-contracts.mjs").read_text()
        validate_runner(source)
        for old, new in (("verifyBackNavigation(root, false, index)", "verifyBackNavigation(root, true, index)"), ("syncSearchContracts(root, true, index)", "syncSearchContracts(root, false, index)"), ("generate-kai-action-gateway.mjs", "missing.mjs")):
            with self.assertRaises(ValueError):
                validate_runner(source.replace(old, new))

    def test_review_base_uses_bound_merge_parent_and_rejects_wrong_head(self):
        with tempfile.TemporaryDirectory() as directory:
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=directory, text=True, stderr=subprocess.DEVNULL).strip()
            git("init", "-b", "main")
            git("config", "user.name", "Synthetic UI CI")
            git("config", "user.email", "ui-ci@example.invalid")
            git("commit", "--allow-empty", "-m", "old event base")
            old = git("rev-parse", "HEAD")
            git("checkout", "-b", "pr")
            git("commit", "--allow-empty", "-m", "release change")
            head = git("rev-parse", "HEAD")
            git("checkout", "main")
            git("commit", "--allow-empty", "-m", "new main UI")
            base = git("rev-parse", "HEAD")
            git("merge", "--no-ff", "-m", "tested PR merge", "pr")
            merge = git("rev-parse", "HEAD")
            event = Path(directory) / "event.json"
            env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
            env.update(GITHUB_EVENT_NAME="pull_request", GITHUB_EVENT_PATH=str(event), GITHUB_SHA=merge)
            def run(payload):
                event.write_text(json.dumps(payload))
                return subprocess.run(["python3", str(ROOT / "scripts/ci/resolve-ui-contract-base.py")], cwd=directory, env=env, text=True, capture_output=True)
            payload = {"pull_request": {"base": {"sha": old}, "head": {"sha": head}}}
            result = run(payload)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), base)
            payload["pull_request"]["head"]["sha"] = old
            self.assertNotEqual(run(payload).returncode, 0)
            payload["pull_request"]["head"]["sha"] = head
            env["GITHUB_SHA"] = old
            self.assertNotEqual(run(payload).returncode, 0)
            env["GITHUB_SHA"] = merge
            git("checkout", "pr")
            self.assertNotEqual(run(payload).returncode, 0)
            env["GITHUB_EVENT_NAME"] = "workflow_dispatch"
            self.assertEqual(run({}).stdout.strip(), "")
            env.update(GITHUB_REF="refs/heads/uat", GITHUB_SHA=head)
            uat = {"inputs": {"scope": "all", "uat_base_sha": old}}
            self.assertEqual(run(uat).stdout.strip(), old)
            uat["inputs"]["uat_base_sha"] = base
            self.assertEqual(run(uat).stdout.strip(), base)
            env["GITHUB_REF"] = "refs/heads/uat-isolated"
            self.assertNotEqual(run(uat).returncode, 0)
            env["GITHUB_REF"] = "refs/heads/uat"
            uat["inputs"]["uat_base_sha"] = "f" * 40
            self.assertNotEqual(run(uat).returncode, 0)
            uat["inputs"]["uat_base_sha"] = "invalid"
            self.assertNotEqual(run(uat).returncode, 0)
            uat["inputs"]["uat_base_sha"] = old
            env["GITHUB_SHA"] = merge
            self.assertNotEqual(run(uat).returncode, 0)
            env["GITHUB_REF"] = "refs/heads/main"
            isolated = {"inputs": {"scope": "all", "uat_base_sha": old, "uat_candidate_sha": head}}
            self.assertEqual(run(isolated).stdout.strip(), old)
            isolated["inputs"]["uat_candidate_sha"] = merge
            self.assertNotEqual(run(isolated).returncode, 0)

    def test_web_core_uses_the_same_verified_review_base(self):
        source = (ROOT / "scripts/ci/web-core-check.sh").read_text()
        self.assertIn('UI_CONTRACT_BASE_SHA="$(python3 "$REPO_ROOT/scripts/ci/resolve-ui-contract-base.py")"', source)
        self.assertIn("export UI_CONTRACT_BASE_SHA\n", source)

    def test_web_core_joins_both_checks_before_build_and_preserves_failures(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GITHUB_"))}
            env.update(PATH=f"{root}{os.pathsep}{env['PATH']}", WEB_CI_DEPS_INSTALLED="0",
                       WEB_CI_CLEAN_INSTALL="0", UI_CONTRACT_BASE_SHA="fixture",
                       HUSHH_HOST_MEM_GIB="32")
            subprocess.run(["git", "init", "-q"], cwd=root, env=env, check=True)
            (root / "scripts/ci").mkdir(parents=True)
            shutil.copy(ROOT / "scripts/ci/web-common.sh", root / "scripts/ci")
            (root / "deploy/mail-api").mkdir(parents=True)
            web = root / "hushh-webapp"
            web.mkdir()
            (web / "package-lock.json").touch()
            (web / "next.config.ts").touch()
            (root / "node").write_text("#!/bin/sh\nexit 0\n")
            (root / "npm").write_text("""#!/usr/bin/env bash
case "${2:-}" in
  typecheck|lint)
    touch "$2.started"
    for ((i=0; i<100; i++)); do
      [[ -f typecheck.started && -f lint.started ]] && break
      sleep 0.02
    done
    (( i < 100 )) || exit 124
    touch "$2.done"
    if [[ $2 == typecheck ]]; then exit "$TSC"; else exit "$LINT"; fi ;;
  build)
    [[ -f typecheck.done && -f lint.done ]] || exit 125
    touch built ;;
esac
""")
            for tool in ("node", "npm"):
                (root / tool).chmod(0o755)
            cases = [
                (0, 0, 0, []), (3, 0, 1, []), (0, 4, 1, []),
                (3, 4, 1, ["--recovery"]), (124, 0, 124, []), (0, 127, 127, ["--recovery"]),
            ]
            for tsc, lint, expected, args in cases:
                with self.subTest(tsc=tsc, lint=lint):
                    for marker in ("typecheck.started", "lint.started", "typecheck.done", "lint.done", "built"):
                        (web / marker).unlink(missing_ok=True)
                    result = subprocess.run(
                        ["bash", str(ROOT / "scripts/ci/web-core-check.sh"), *args], cwd=root,
                        env=dict(env, TSC=str(tsc), LINT=str(lint)), timeout=10, capture_output=True, text=True,
                    )
                    self.assertEqual(result.returncode, expected, result.stderr)
                    self.assertTrue((web / "typecheck.done").exists() and (web / "lint.done").exists())
                    self.assertEqual((web / "built").exists(), expected < 124)
                    if expected == 1:
                        for label, status in (("typecheck", tsc), ("lint", lint)):
                            if status:
                                self.assertIn(f"{label} (exit {status})", result.stderr)

    def test_web_core_shares_tsbuildinfo_and_configures_eslint_concurrency(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GITHUB_"))}
            env.update(
                PATH=f"{root}{os.pathsep}{env['PATH']}",
                WEB_CI_DEPS_INSTALLED="0",
                WEB_CI_CLEAN_INSTALL="0",
                UI_CONTRACT_BASE_SHA="fixture",
            )
            subprocess.run(["git", "init", "-q"], cwd=root, env=env, check=True)
            (root / "scripts/ci").mkdir(parents=True)
            shutil.copy(ROOT / "scripts/ci/web-common.sh", root / "scripts/ci")
            (root / "deploy/mail-api").mkdir(parents=True)
            web = root / "hushh-webapp"
            (web / "node_modules/.bin").mkdir(parents=True)
            (web / "package-lock.json").touch()
            (web / "next.config.ts").touch()
            (root / "node").write_text("#!/bin/sh\nexit 0\n")
            (web / "node_modules/.bin/next").write_text(
                '#!/usr/bin/env bash\nprintf "next %s\\n" "$*" >> "$CALL_LOG"\nexit 0\n'
            )
            (root / "npm").write_text(
                '#!/usr/bin/env bash\nprintf "npm %s\\n" "$*" >> "$CALL_LOG"\nexit 0\n'
            )
            for tool in (root / "node", root / "npm", web / "node_modules/.bin/next"):
                tool.chmod(0o755)

            log = root / "calls.log"
            result = subprocess.run(
                ["bash", str(ROOT / "scripts/ci/web-core-check.sh")],
                cwd=root,
                env=dict(env, CALL_LOG=str(log), NEXT_DIST_DIR=".next-custom"),
                timeout=10,
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            calls = log.read_text().splitlines()
            self.assertIn("next typegen", calls)
            self.assertIn(
                "npm run typecheck -- --declarationMap false --emitDeclarationOnly false "
                "--tsBuildInfoFile .next-custom/cache/.tsbuildinfo",
                calls,
            )
            self.assertIn("npm run lint -- --concurrency 2", calls)
            self.assertLess(calls.index("next typegen"), calls.index("npm run build"))

            log.unlink()
            recovery = subprocess.run(
                ["bash", str(ROOT / "scripts/ci/web-core-check.sh"), "--recovery"],
                cwd=root,
                env=dict(env, CALL_LOG=str(log)),
                timeout=10,
                capture_output=True,
                text=True,
            )
            self.assertEqual(recovery.returncode, 0, recovery.stderr)
            recovery_calls = log.read_text().splitlines()
            self.assertIn("npm run typecheck", recovery_calls)
            self.assertIn("npm run lint", recovery_calls)
            self.assertNotIn("next typegen", recovery_calls)

            bad = subprocess.run(
                ["bash", str(ROOT / "scripts/ci/web-core-check.sh")],
                cwd=root,
                env=dict(env, CALL_LOG=str(log), WEB_CORE_ESLINT_CONCURRENCY="0"),
                timeout=10,
                capture_output=True,
                text=True,
            )
            self.assertEqual(bad.returncode, 2)
            self.assertIn("Invalid WEB_CORE_ESLINT_CONCURRENCY", bad.stderr)

    def test_web_core_auto_sizes_eslint_serializes_low_ram_and_supports_fast_dev_pr(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "GITHUB_"))}
            env.pop("NODE_OPTIONS", None)
            env.update(
                PATH=f"{root}{os.pathsep}{env['PATH']}",
                WEB_CI_DEPS_INSTALLED="0",
                WEB_CI_CLEAN_INSTALL="0",
                UI_CONTRACT_BASE_SHA="fixture",
            )
            subprocess.run(["git", "init", "-q"], cwd=root, env=env, check=True)
            (root / "scripts/ci").mkdir(parents=True)
            shutil.copy(ROOT / "scripts/ci/web-common.sh", root / "scripts/ci")
            (root / "scripts/ci/resolve-ui-contract-base.py").write_text("print('fixture')\n")
            (root / "deploy/mail-api").mkdir(parents=True)
            web = root / "hushh-webapp"
            (web / "node_modules/.bin").mkdir(parents=True)
            (web / "components/ui").mkdir(parents=True)
            (web / "components/ui/card item.tsx").write_text("export const x = 1;\n")
            (web / "components/ui/other.tsx").write_text("export const y = 2;\n")
            (web / "package-lock.json").touch()
            (web / "next.config.ts").touch()
            (web / "tsconfig.json").write_text(json.dumps({
                "include": ["app/**/*.ts", "components/**/*.tsx", ".next/types/**/*.ts"],
                "exclude": ["node_modules", ".next"],
            }))
            (root / "node").write_text("#!/bin/sh\nexit 0\n")
            (web / "node_modules/.bin/next").write_text(
                '#!/usr/bin/env bash\n'
                'printf "next %s\\n" "$*" >> "$CALL_LOG"\n'
                'if [ "${1:-}" = "typegen" ] && [ "${SKIP_VALIDATOR_EMIT:-0}" != "1" ] && [ "${NEXT_EXIT:-0}" = "0" ]; then\n'
                '  mkdir -p "${NEXT_DIST_DIR:-.next}/types"\n'
                '  printf "export {};\\n" > "${NEXT_DIST_DIR:-.next}/types/validator.ts"\n'
                'fi\n'
                'exit "${NEXT_EXIT:-0}"\n'
            )
            (web / "node_modules/.bin/eslint").write_text(
                '#!/usr/bin/env bash\n'
                'printf "eslint-start\\n" >> "$ORDER_LOG"\n'
                'printf "eslint-env NODE_OPTIONS=%s\\n" "${NODE_OPTIONS:-<unset>}" >> "$CALL_LOG"\n'
                'printf "eslint %s\\n" "$*" >> "$CALL_LOG"\n'
                'for arg in "$@"; do printf "arg:%s\\n" "$arg" >> "$ARGS_LOG"; done\n'
                'exit 0\n'
            )
            (root / "npm").write_text(
                '#!/usr/bin/env bash\n'
                'if [ "${2:-}" = "typecheck" ]; then\n'
                '  printf "tsc-start\\n" >> "$ORDER_LOG"\n'
                '  sleep 0.05\n'
                '  printf "tsc-end\\n" >> "$ORDER_LOG"\n'
                'elif [ "${2:-}" = "lint" ]; then\n'
                '  printf "lint-start\\n" >> "$ORDER_LOG"\n'
                'fi\n'
                'printf "npm-env NODE_OPTIONS=%s\\n" "${NODE_OPTIONS:-<unset>}" >> "$CALL_LOG"\n'
                'printf "npm %s\\n" "$*" >> "$CALL_LOG"\n'
                'exit 0\n'
            )
            for tool in (root / "node", root / "npm", web / "node_modules/.bin/next", web / "node_modules/.bin/eslint"):
                tool.chmod(0o755)

            log = root / "calls.log"
            order = root / "order.log"
            args_log = root / "args.log"

            def run_core(extra_env):
                for p in (log, order, args_log):
                    p.unlink(missing_ok=True)
                    p.touch()
                return subprocess.run(
                    ["bash", str(ROOT / "scripts/ci/web-core-check.sh")],
                    cwd=root,
                    env=dict(env, CALL_LOG=str(log), ORDER_LOG=str(order), ARGS_LOG=str(args_log), **extra_env),
                    timeout=15,
                    capture_output=True,
                    text=True,
                )

            # 16 vCPU / 62 GiB CI runner -> --concurrency 8, full build, no forced NODE_OPTIONS
            high = run_core({"GITHUB_ACTIONS": "true", "HUSHH_HOST_CPUS": "16", "HUSHH_HOST_MEM_GIB": "62"})
            self.assertEqual(high.returncode, 0, high.stderr)
            high_calls = log.read_text().splitlines()
            self.assertIn("npm run lint -- --concurrency 8", high_calls)
            self.assertIn("npm run build", high_calls)
            self.assertIn("npm-env NODE_OPTIONS=<unset>", high_calls)

            # 4 vCPU / 15 GiB GitHub runner -> --concurrency 3
            mid = run_core({"GITHUB_ACTIONS": "true", "HUSHH_HOST_CPUS": "4", "HUSHH_HOST_MEM_GIB": "15"})
            self.assertEqual(mid.returncode, 0, mid.stderr)
            self.assertIn("npm run lint -- --concurrency 3", log.read_text().splitlines())

            # <=10 GiB runner -> --concurrency 2, NODE_OPTIONS=--max-old-space-size=4096, serialized tsc before lint
            low = run_core({"GITHUB_ACTIONS": "true", "HUSHH_HOST_CPUS": "4", "HUSHH_HOST_MEM_GIB": "8"})
            self.assertEqual(low.returncode, 0, low.stderr)
            low_calls = log.read_text().splitlines()
            low_order = order.read_text().splitlines()
            self.assertIn("npm run lint -- --concurrency 2", low_calls)
            self.assertIn("npm-env NODE_OPTIONS=--max-old-space-size=4096", low_calls)
            self.assertLess(low_order.index("tsc-end"), low_order.index("lint-start"))

            # Fast dev PR mode with safe non-boundary changed files (including spaces!)
            changed = root / "changed.json"
            changed.write_text(json.dumps([
                "hushh-webapp/components/ui/card item.tsx",
                "hushh-webapp/components/ui/other.tsx",
            ]))
            fast = run_core({
                "GITHUB_ACTIONS": "true",
                "HUSHH_HOST_CPUS": "16",
                "HUSHH_HOST_MEM_GIB": "62",
                "WEB_CORE_FAST_DEV_PR": "1",
                "WEB_CORE_CHANGED_FILES_FILE": str(changed),
            })
            self.assertEqual(fast.returncode, 0, fast.stderr)
            fast_calls = log.read_text().splitlines()
            fast_args = args_log.read_text().splitlines()
            self.assertIn("next typegen", fast_calls)
            self.assertIn(
                "npm run typecheck -- -p .next/cache/tsconfig.fast-dev-pr.json "
                "--declarationMap false --emitDeclarationOnly false --tsBuildInfoFile .next/cache/.tsbuildinfo",
                fast_calls,
            )
            fast_ts = json.loads((web / ".next/cache/tsconfig.fast-dev-pr.json").read_text())
            self.assertIn("../../.next/types/**/*.ts", fast_ts["include"])
            self.assertNotIn("../../.next", fast_ts["exclude"])
            self.assertNotIn("npm run build", fast_calls)
            self.assertNotIn("npm run lint -- --concurrency 8", fast_calls)
            self.assertIn("arg:--max-warnings=0", fast_args)
            self.assertIn("arg:--", fast_args)
            self.assertIn("arg:components/ui/card item.tsx", fast_args)
            self.assertIn("arg:components/ui/other.tsx", fast_args)

            # Fast dev PR mode MUST fail closed to full build if next typegen emits no validator.ts
            shutil.rmtree(web / ".next", ignore_errors=True)
            no_val = run_core({
                "GITHUB_ACTIONS": "true",
                "HUSHH_HOST_CPUS": "16",
                "HUSHH_HOST_MEM_GIB": "62",
                "WEB_CORE_FAST_DEV_PR": "1",
                "WEB_CORE_CHANGED_FILES_FILE": str(changed),
                "SKIP_VALIDATOR_EMIT": "1",
            })
            self.assertEqual(no_val.returncode, 0, no_val.stderr)
            self.assertIn("npm run build", log.read_text().splitlines())

            # Fast dev PR mode with WEB_CORE_BASE_SHA MUST use --no-renames so renamed boundary files fail closed
            git_env = {**env, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@e"}
            (web / "app").mkdir(parents=True, exist_ok=True)
            (web / "app/layout.tsx").write_text("export default function Layout() { return null; }\n")
            subprocess.run(["git", "add", "."], cwd=root, env=git_env, check=True)
            subprocess.run(["git", "commit", "-qm", "base"], cwd=root, env=git_env, check=True)
            base_sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, env=git_env, capture_output=True, text=True, check=True).stdout.strip()
            subprocess.run(["git", "mv", "hushh-webapp/app/layout.tsx", "hushh-webapp/components/ui/moved-layout.tsx"], cwd=root, env=git_env, check=True)
            subprocess.run(["git", "commit", "-qm", "rename boundary"], cwd=root, env=git_env, check=True)
            renamed = run_core({
                "GITHUB_ACTIONS": "true",
                "HUSHH_HOST_CPUS": "16",
                "HUSHH_HOST_MEM_GIB": "62",
                "WEB_CORE_FAST_DEV_PR": "1",
                "WEB_CORE_BASE_SHA": base_sha,
            })
            self.assertEqual(renamed.returncode, 0, renamed.stderr)
            self.assertIn("npm run build", log.read_text().splitlines())
            self.assertIn("boundary or config file changed: hushh-webapp/app/layout.tsx", renamed.stdout)

            # Fast dev PR mode MUST fail hard if next typegen fails (no || true!)
            bad_typegen = run_core({
                "GITHUB_ACTIONS": "true",
                "HUSHH_HOST_CPUS": "16",
                "HUSHH_HOST_MEM_GIB": "62",
                "WEB_CORE_FAST_DEV_PR": "1",
                "WEB_CORE_CHANGED_FILES_FILE": str(changed),
                "NEXT_EXIT": "1",
            })
            self.assertEqual(bad_typegen.returncode, 1)
            self.assertIn("Next typegen (exit 1)", bad_typegen.stderr)

            # Fast dev PR mode MUST fail closed to full path on boundary/config/unsafe/truncated changes
            for risky in (
                ["hushh-webapp/next.config.ts"],
                ["hushh-webapp/package.json"],
                ["hushh-webapp/tsconfig.json"],
                ["hushh-webapp/app/layout.tsx"],
                ["hushh-webapp/app/api/foo/route.ts"],
                ["hushh-webapp/packages/morphy/src/index.ts"],
                ["-evil.tsx"],
                [],
                [f"hushh-webapp/components/ui/f{i}.tsx" for i in range(3000)],
            ):
                changed.write_text(json.dumps(risky))
                fb = run_core({
                    "GITHUB_ACTIONS": "true",
                    "HUSHH_HOST_CPUS": "16",
                    "HUSHH_HOST_MEM_GIB": "62",
                    "WEB_CORE_FAST_DEV_PR": "1",
                    "WEB_CORE_CHANGED_FILES_FILE": str(changed),
                })
                self.assertEqual(fb.returncode, 0, (risky[:2], fb.stderr))
                fb_calls = log.read_text().splitlines()
                self.assertIn("npm run build", fb_calls, risky[:2])
                self.assertIn("npm run lint -- --concurrency 8", fb_calls, risky[:2])

    def test_core_scanner_keeps_architecture_and_accessibility_not_appearance(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "scripts/architecture/verify-design-system.mjs"
            script.parent.mkdir(parents=True)
            shutil.copyfile(ROOT / "hushh-webapp/scripts/architecture/verify-design-system.mjs", script)
            sources = {
                "components/ui/button.tsx": "export const Button = () => <button />;",
                "packages/morphy/src/index.ts": "export {};",
                "components/profile/profile-workspace-page.tsx": "export {};",
                "components/profile/pkm-data-manager.tsx": "const SummaryTile = () => null;",
                "components/dashboard/one-agent-roster.tsx": '<section aria-label="One agents" />',
                "components/app-ui/settings-ui.tsx": "<h2>Settings</h2>",
                "components/app-ui/page-sections.tsx": "export function SectionHeader() { return <h2>Section</h2>; }\nexport function ContentSurface() {}",
            }
            for name, source in sources.items():
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(source)
            def run(*args):
                return subprocess.run(["node", str(script), *args], text=True, capture_output=True, check=False)
            self.assertEqual(run("--core").returncode, 0)
            self.assertIn("missing required design-system policy doc", run().stderr)
            for name, broken, reason in (
                ("components/ui/button.tsx", 'import "@/lib/vault/session";', "forbidden app-specific code"),
                ("components/dashboard/one-agent-roster.tsx", "<section />", "accessible agents label"),
                ("components/app-ui/settings-ui.tsx", "<div>Settings</div>", "accessible compact headings"),
            ):
                with self.subTest(name=name):
                    (root / name).write_text(broken)
                    result = run("--core")
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn(reason, result.stderr)
                    (root / name).write_text(sources[name])

    def test_core_runtime_ratchet_ignores_appearance_but_preserves_input_and_baseline(self):
        script = ROOT / "hushh-webapp/scripts/architecture/verify-render-performance.mjs"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "components").mkdir()
            component = root / "components/example.tsx"
            component.write_text('const c = "transition-all";\n')
            def run(*args):
                return subprocess.run(["node", str(script), *args], cwd=root, text=True, capture_output=True, check=False)
            self.assertEqual(run("--core").returncode, 0)
            self.assertIn("[transition-all]", run().stderr)
            component.write_text('window.addEventListener("touchmove", () => {}, { passive: false });\n')
            self.assertIn("[non-passive-touch-on-root]", run("--core").stderr)
            self.assertEqual(run("--write-allowlist").returncode, 0)
            baseline = root / "scripts/architecture/render-performance-allowlist.json"
            saved = baseline.read_bytes()
            self.assertEqual(run("--core").returncode, 0)
            self.assertEqual(run("--core", "--write-allowlist").returncode, 2)
            self.assertEqual(baseline.read_bytes(), saved)
            component.write_text("")
            self.assertIn("Tighten the entry", run("--core").stderr)


if __name__ == "__main__":
    unittest.main()
