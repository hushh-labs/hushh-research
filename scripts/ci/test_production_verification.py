"""Read-only Production verification binds health to the exact serving pair."""

from __future__ import annotations

import copy
from contextlib import contextmanager, redirect_stderr, redirect_stdout
import importlib.util
from io import StringIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
SOURCE = Path(__file__).with_name("verify-current-production.py")
SPEC = importlib.util.spec_from_file_location("verify_current_production", SOURCE)
assert SPEC and SPEC.loader
verify = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(verify)

SHA = "a" * 40
DIGEST = "sha256:" + "b" * 64
REPOSITORY = "hushh-labs/hushh-research"


@contextmanager
def _release_version_fixture(version: str):
    """Isolate historical 26.12.19 maintenance tests from later repo release bumps."""
    original_read_text = Path.read_text

    def _read_text(self: Path, *args, **kwargs):
        if self == Path("config/release-version.json"):
            return json.dumps({"version": version})
        return original_read_text(self, *args, **kwargs)

    with mock.patch.object(Path, "read_text", _read_text):
        yield


def documents():
    result = {}
    for service in verify.SERVICES:
        revision = f"{service}-serving1"
        labels = {
            "serving.knative.dev/service": service,
            "deploy-env": "production",
            "deploy-source": "deploy-production",
            "deploy-sha": SHA,
        }
        env = [
            {"name": "HUSHH_DEPLOY_ENV", "value": labels["deploy-env"]},
            {"name": "HUSHH_DEPLOY_SOURCE", "value": labels["deploy-source"]},
            {"name": "HUSHH_DEPLOY_SHA", "value": SHA},
            {"name": "DB_PASSWORD", "value": "secret-fixture-value"},
        ]
        container = {
            "name": service,
            "resources": {"limits": {"cpu": "1", "memory": "1Gi"}},
            "ports": [{"containerPort": 8080}],
            "startupProbe": {"httpGet": {"path": "/health", "port": 8080}},
            "env": copy.deepcopy(env),
        }
        config = {
            "serviceAccountName": "runtime@example.invalid",
            "containerConcurrency": 40,
            "timeoutSeconds": 300,
            "containers": [copy.deepcopy(container)],
        }
        service_payload = {
            "metadata": {
                "name": service,
                "uid": f"service-{service}",
                "generation": 7,
            },
            "spec": {"template": {"spec": copy.deepcopy(config)}},
            "status": {
                "traffic": [
                    {"revisionName": revision, "percent": 100},
                    {"revisionName": f"{service}-candidate2", "percent": 0},
                ],
                "latestCreatedRevisionName": f"{service}-candidate2",
            },
        }
        revision_payload = {
            "metadata": {"name": revision, "uid": f"revision-{service}", "labels": labels},
            "spec": copy.deepcopy(config),
            "status": {
                "conditions": [{"type": "Ready", "status": "True"}],
                "imageDigest": f"gcr.io/hushh-pda/{service}@{DIGEST}",
            },
        }
        result[("services", service)] = service_payload
        result[("revisions", revision)] = revision_payload
    return result


def read_document(source, resource, name):
    return source[(resource, name)]


def verify_inputs(operation: str) -> dict[str, str]:
    return {
        "operation": operation,
        "sha": "" if operation == "verify_current" else SHA,
        "emergency_source_ref": "",
        "emergency_reason": "",
        "main_approval_sha": "",
        "restoration_validation_run": "",
        "restoration_activation_run_id": "",
        "restoration_activation_attempt": "",
        "scope": "auto",
        "run_predeploy_backup_job": "false",
        "enable_one_email_kyc": "false",
        "drive_live_mode": "preserve",
        "backend_image_source": "build-from-source",
        "phone_rollback_sha": "",
        "phone_rollback_qualification": "uat",
        "phone_phase": "standard",
        "phone_worker_stage_run_id": "",
        "phone_activation_run_id": "",
        "phone_schema_origin_run_id": "",
        "phone_schema_origin_attempt": "",
        "nearby_check_in_cohort": "all",
        "frontend_auth_domain_refresh": "false",
        "traffic_posture": "stage_dark",
        "promote_dark_train": "false",
    }


def validate_dispatch(
    inputs,
    *,
    event_name="workflow_dispatch",
    ref="refs/heads/main",
    repository=REPOSITORY,
    hold_active=False,
):
    with tempfile.TemporaryDirectory() as directory:
        hold_path = Path(directory) / "production-dark-stage-hold.json"
        hold_path.write_text(json.dumps({"active": hold_active}), encoding="utf-8")
        return verify.validate_dispatch(
            inputs,
            event_name=event_name,
            ref=ref,
            repository=repository,
            hold_path=hold_path,
        )


class ProductionVerificationTests(unittest.TestCase):
    def test_maintenance_web_alias_requires_notice_or_verified_permanent_redirect(self):
        from scripts.ops import maintenance_checks as checks

        run_hosts = (
            "hushh-webapp-745506018753.us-central1.run.app",
            "hushh-webapp-f2gsa4kfsq-uc.a.run.app",
        )
        deadline = checks.time.monotonic() + 60
        notice = checks.NOTICE.encode()
        self.addCleanup(checks.configure_hosts, ("stage",))
        for target, prefix, extra in (
            (checks.cfg.PRODUCTION, "", ()),
            (checks.cfg.UAT, "uat.", run_hosts),
        ):
            with mock.patch.object(checks.cfg, "current", target):
                checks.configure_hosts(("stage",))
            alias = prefix + "one.hushh.ai"
            ai, si = prefix + "one.hussh.ai", prefix + "one.hussh.si"
            self.assertEqual(checks.WEB, (ai, si, *extra))
            self.assertEqual(checks.WEB_REDIRECTS, (alias,))
            for host in (ai, si, alias):
                self.assertIn("https://" + host, checks.ORIGINS)
            for host in extra:
                self.assertNotIn("https://" + host, checks.ORIGINS)

            required = [(host, "/") for host in (*checks.WEB, alias)]
            for failed in [*required, (alias, checks.SESSION)]:
                with self.subTest(failed=failed), mock.patch.object(
                    checks, "_probe", side_effect=lambda _, host, path, fail=failed, **kw: (host, path) != fail
                ):
                    self.assertFalse(checks._closed(deadline))

            root = f"https://{ai}/"
            other = "https://one.hussh.ai/" if prefix else "https://uat.one.hussh.ai/"
            for status, location, body, reason, accepted in (
                (301, root, b"", "Moved", True),
                (308, f"https://{si}/", b"", "Moved", True),
                (503, None, notice, "Unavailable", True),
                (503, None, b"missing notice", "Unavailable", False),
                (200, root, notice, "OK", False),
                (404, root, b"", "Missing", False),
                (302, root, b"", "Moved", False),
                (307, root, b"", "Moved", False),
                (301, None, b"", "Moved", False),
                (301, other, b"", "Moved", False),
                (301, f"https://{alias}/", b"", "Moved", False),
                (301, "https://evil.example/", b"", "Moved", False),
                (301, f"https://{run_hosts[0]}/", b"", "Moved", False),
                (301, f"http://{ai}/", b"", "Moved", False),
                (301, root + "login", b"", "Moved", False),
                (301, root, b"404", "Moved", False),
                (301, root, b"", "ref404", False),
            ):
                with self.subTest(alias=alias, status=status, location=location, body=body, reason=reason):
                    headers = {"Retry-After": "60", "Content-Type": "text/html", "Cache-Control": "no-store"}
                    if location:
                        headers["Location"] = location
                    with mock.patch.object(checks.http.client, "HTTPSConnection") as connect:
                        conn = connect.return_value
                        response = conn.getresponse.return_value
                        response.status, response.reason = status, reason
                        response.read.return_value = body
                        response.getheader.side_effect = headers.get
                        self.assertEqual(checks._probe_web_redirect(deadline, alias), accepted)
                        connect.assert_called_once_with(alias, timeout=mock.ANY)
                        conn.request.assert_called_once_with(
                            "GET", "/", headers={"Accept": "text/html", "Cache-Control": "no-cache"}
                        )
                        if status in (301, 308):
                            response.read.assert_called_once_with(4096)
                            self.assertFalse(checks._probe(deadline, ai, "/"))
                            self.assertFalse(checks._probe(deadline, alias, checks.SESSION))

    def test_maintenance_vault_probes_never_signal_a_missing_vault(self):
        from scripts.ops import maintenance_checks as checks

        hosts = {checks.API, *checks.POD_HOSTS}
        paths = {"/db/vault/" + suffix for suffix in ("check", "get", "bootstrap-state", "pre-vault-state")}
        seen = set()
        detail = {"code": "MAINTENANCE", "message": checks.NOTICE}
        notice = json.dumps({**detail, "detail": detail}).encode()
        headers = {"Retry-After": "60", "Content-Type": "application/json", "Cache-Control": "no-store"}
        response = mock.Mock(status=503, reason="Service Unavailable")
        response.read.return_value = notice
        response.getheader.side_effect = headers.get
        response.getheaders.return_value = list(headers.items())

        def connect(host, timeout):
            conn = mock.Mock()
            def request(method, path, body, headers):
                self.assertEqual((method, body), ("POST", b"{}"))
                self.assertNotIn("Authorization", headers)
                seen.add((host, path))
            conn.request.side_effect = request
            conn.getresponse.return_value = response
            return conn

        with mock.patch.object(checks.http.client, "HTTPSConnection", side_effect=connect):
            deadline = checks.time.monotonic() + 60
            for opened, status in ((False, 503), (True, 401)):
                seen.clear()
                response.status = status
                self.assertTrue(checks.vault_round(deadline, opened=opened))
                self.assertEqual(seen, {(host, path) for host in hosts for path in paths})
                for bad in (200, 404):
                    response.status = bad
                    with self.assertRaises(SystemExit):
                        checks.vault_round(deadline, opened=opened)
            response.status = 503
            response.getheaders.return_value = [("x-cloud-trace-context", "id404")]
            self.assertTrue(checks.vault_round(deadline, opened=False))
            for field in ("reason", "body"):
                response.reason = "ref404" if field == "reason" else "Service Unavailable"
                response.read.return_value = notice + b"404" if field == "body" else notice
                with self.assertRaises(SystemExit):
                    checks.vault_round(deadline, opened=False)

    def test_only_recovery_accepts_a_verified_descendant(self):
        import sys

        with mock.patch.object(sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]):
            import production_maintenance as maintenance

        head = "b" * 40
        plan = {"main": SHA, "sha": "c" * 40, "expires": float("inf")}
        env = {"GITHUB_RUN_ATTEMPT": "1", "GITHUB_SHA": SHA, "APPLICATION_SHA": plan["sha"]}
        with mock.patch.dict(maintenance.os.environ, env), mock.patch.object(
            maintenance.subprocess, "run"
        ) as git:
            for phase in ("abort", "refence", "restored", "open", "resume"):
                with self.subTest(phase=phase):
                    maintenance.valid(plan, phase)
                    git.assert_not_called()
                    with mock.patch.dict(maintenance.os.environ, GITHUB_SHA=head):
                        git.return_value.returncode = 0
                        maintenance.valid(plan, phase)
                        git.assert_called_once_with(
                            ["git", "merge-base", "--is-ancestor", SHA, head], timeout=30
                        )
                        for code in (1, 128):
                            git.return_value.returncode = code
                            with self.assertRaises(SystemExit):
                                maintenance.valid(plan, phase)
                    git.reset_mock()
            with mock.patch.dict(maintenance.os.environ, GITHUB_SHA=head):
                for phase in ("close", "replay", "promote", "boundary", "published"):
                    with self.assertRaises(SystemExit):
                        maintenance.valid(plan, phase)
                for invalid in ({"main": "HEAD"}, {"sha": head}):
                    with self.assertRaises(SystemExit):
                        maintenance.valid({**plan, **invalid}, "open")
                git.assert_not_called()

    def test_uat_stages_against_revision_settings_including_ingress(self):
        import sys

        with mock.patch.object(sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]):
            import maintenance_revisions as revisions

        name = revisions.API
        baseline = f"{name}-baseline-7"
        ingress = "run.googleapis.com/ingress"
        image = f"gcr.io/hushh-pda-uat/{name}@{DIGEST}"
        template = {
            "metadata": {"name": baseline, "annotations": {}},
            "spec": {"containers": [{"image": image, "env": [
                {"name": "HUSHH_DEPLOY_SHA", "value": "old"},
                {"name": "HUSHH_DEPLOY_RUN_ID", "value": "6"},
            ]}]},
        }
        service = {
            "metadata": {"annotations": {}, "generation": 2},
            "spec": {"template": template},
            "status": {
                "observedGeneration": 2,
                "latestReadyRevisionName": "notice",
                "latestCreatedRevisionName": baseline,
                "traffic": [{"revisionName": "notice", "percent": 100}],
            },
        }
        revision = copy.deepcopy(template)
        revision["metadata"].update(
            annotations={ingress: "all"}, labels={"account-deletion-contract": "v201"}
        )
        revision["spec"]["containers"][0]["name"] = f"{name}-1"
        revision["status"] = {"imageDigest": image}
        expected = copy.deepcopy(revision)
        env = expected["spec"]["containers"][0]["env"]
        env[0]["value"], env[1]["value"] = SHA, "7"
        plan = {
            "run": "7", "sha": SHA, "templates": {name: "saved"},
            "settings": {name: revisions.settings(service, expected, "7")},
            "tags": {name: {}}, "notices": {name: "notice"}, "rehearsal_images": {name: image},
        }
        with (
            mock.patch.object(revisions, "SERVICES", {name: "api"}),
            mock.patch.object(revisions, "service", return_value=service),
            mock.patch.object(revisions, "application", return_value=revision),
            mock.patch.object(revisions, "replace_with_retry", side_effect=RuntimeError("stage")) as write,
        ):
            with mock.patch.dict(revision["metadata"]["annotations"], {ingress: "internal"}):
                with self.assertRaisesRegex(SystemExit, "UAT settings drift"):
                    revisions.stage_rehearsal(plan)
            write.assert_not_called()
            with self.assertRaisesRegex(RuntimeError, "stage"):
                revisions.stage_rehearsal(plan)
            staged = write.call_args.args[1]
            self.assertEqual(staged["spec"]["containers"][0]["env"], env)
            self.assertNotIn("name", staged["spec"]["containers"][0])
            self.assertNotIn(ingress, staged["metadata"]["annotations"])

            plan.update(
                api="notice",
                stage=None,
                image=f"gcr.io/hushh-pda-uat/notice@{DIGEST}",
                notice_account="notice@hushh-pda-uat.iam.gserviceaccount.com",
            )
            template["spec"]["serviceAccountName"] = "app"
            revision["spec"]["serviceAccountName"] = "app"
            labels = revision["metadata"]["labels"]
            labels.update(
                {"deploy-sha": "b" * 40, "github-run-id": "6", "maintenance-base": "7"}
            )
            with mock.patch.object(revisions.cfg, "current", revisions.cfg.UAT):
                with mock.patch.dict(labels, {"account-deletion-contract": "v200"}):
                    with self.assertRaisesRegex(SystemExit, "cleanup contract"):
                        revisions.prepare(plan)
                originals = revisions.prepare(plan)
                self.assertEqual(
                    originals[name][1]["metadata"]["labels"],
                    {
                        "deploy-sha": "b" * 40,
                        "account-deletion-contract": "v201",
                    },
                )

    def test_maintenance_proves_tagged_notices_and_recovers_unrouted_templates(self):
        self._exercise_maintenance(staged=False)

    def test_maintenance_restores_only_the_reviewed_stage_or_serving_baseline(self):
        self._exercise_maintenance(staged=True)

    def _exercise_maintenance(self, *, staged):
        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import maintenance_revisions as r
            import maintenance_checks as checks

        target = r.cfg.PRODUCTION if staged else r.cfg.UAT
        registry = f"gcr.io/{target.project}"
        plan = {
            "run": "7",
            "sha": SHA,
            "stage": None,
            "settings": {},
            "rehearsal_images": {},
            "image": f"{registry}/notice@{DIGEST}",
            "notice_account": f"notice@{target.project}.iam.gserviceaccount.com",
        }
        services, revisions, probes = {}, {}, []
        fail = unready = None
        probe_status = 503

        def replace(current, template, active, tags):
            name = current["metadata"]["name"]
            latest = template["metadata"]["name"]
            routed = latest in (active, *tags.values())
            generation = current["metadata"]["generation"] + 1
            rows = [{"revisionName": active, "percent": 100}]
            host = target.hashed.replace(r.API, name)
            rows.extend(
                {"revisionName": rev, "tag": tag, "url": f"https://{tag}---{host}"}
                for tag, rev in tags.items()
            )
            services[name] = {
                "metadata": {"name": name, "generation": generation, "annotations": {}},
                "spec": {"template": copy.deepcopy(template)},
                "status": {
                    "traffic": rows,
                    "observedGeneration": generation,
                    "latestCreatedRevisionName": latest,
                    "latestReadyRevisionName": latest
                    if routed
                    else current["status"]["latestReadyRevisionName"],
                },
            }
            rev = copy.deepcopy(template)
            rev["metadata"]["labels"]["serving.knative.dev/service"] = name
            rev["status"] = {
                "imageDigest": rev["spec"]["containers"][0]["image"],
                "conditions": [
                    {
                        "type": "Ready",
                        "status": "True",
                        "reason": "Active" if routed else "Retired",
                    }
                ],
            }
            revisions[latest] = rev
            if latest == unready:
                rev["status"]["conditions"][0]["status"] = "False"
            if latest == fail:
                raise TimeoutError("lost replace response")

        def connect(host, timeout):
            name = next(n for n in r.SERVICES if f"---{n}-" in host)
            self.assertEqual(
                r.routes(services[name]), r.desired(plan, name, "prepared")
            )
            probes.append(host)
            web = name == r.WEB_SERVICE
            detail = {"code": "MAINTENANCE", "message": checks.NOTICE}
            response = mock.Mock(status=probe_status, reason="Service Unavailable")
            response.getheader.side_effect = {
                "Retry-After": "60",
                "Cache-Control": "no-store",
                "Content-Type": "text/html" if web else "application/json",
            }.get
            response.read.return_value = (
                checks.NOTICE.encode()
                if web
                else json.dumps({**detail, "detail": detail}).encode()
            )
            conn = mock.Mock()
            conn.getresponse.return_value = response
            return conn

        for name, key in r.SERVICES.items():
            active = plan[key] = name + "-app"
            image = plan["rehearsal_images"][name] = f"{registry}/{name}@{DIGEST}"
            template = {
                "metadata": {
                    "name": active,
                    "annotations": {},
                    "labels": {"deploy-sha": SHA, "account-deletion-contract": "v201"},
                },
                "spec": {
                    "serviceAccountName": f"{name}-runtime@{target.project}.iam.gserviceaccount.com",
                    "containers": [{"image": image}],
                },
            }
            replace(
                {"metadata": {"name": name, "generation": 0}},
                template,
                active,
                {"prior": active},
            )
            plan["settings"][name] = r.settings(services[name], revisions[active], "7")

        with (
            mock.patch.object(r.cfg, "current", target),
            mock.patch.object(
                r, "service", side_effect=lambda n: copy.deepcopy(services[n])
            ),
            mock.patch.object(r, "cloud", side_effect=lambda *args: revisions[args[3]]),
            mock.patch.object(r, "replace", side_effect=replace),
            mock.patch.object(
                checks.http.client, "HTTPSConnection", side_effect=connect
            ),
        ):
            if staged:
                stages = {name: f"{name}-stage" for name in r.SERVICES}
                plan.update(stage=stages[r.API], sha="c" * 40)
                for name, key in r.SERVICES.items():
                    stage = copy.deepcopy(services[name]["spec"]["template"])
                    stage["metadata"]["name"] = stages[name]
                    stage["metadata"]["labels"]["deploy-sha"] = plan["sha"]
                    stage["spec"]["containers"][0]["image"] = (
                        f"{registry}/{name}@sha256:" + "d" * 64
                    )
                    replace(services[name], stage, plan[key], {"stage": stages[name]})
                del services[r.WEB_SERVICE]["spec"]["template"]["metadata"]["name"]
                labels = revisions[stages[r.API]]["metadata"]["labels"]
                with mock.patch.dict(labels, {"deploy-sha": SHA}):
                    with self.assertRaisesRegex(SystemExit, "stage source"):
                        r.prepare(plan)
                with mock.patch.dict(labels, {"account-deletion-contract": "v200"}):
                    with self.assertRaisesRegex(SystemExit, "cleanup contract"):
                        r.prepare(plan)
                web = services[r.WEB_SERVICE]["status"]
                with mock.patch.dict(web, traffic=web["traffic"][:1]):
                    with self.assertRaisesRegex(SystemExit, "baseline source"):
                        r.prepare(plan)
                with mock.patch.dict(web, latestReadyRevisionName=plan["web"]):
                    with self.assertRaisesRegex(SystemExit, "pending deployment"):
                        r.prepare(plan)
                originals = r.prepare(plan)
                self.assertEqual(plan["templates"], stages)
                fail = plan["notices"][r.WEB_SERVICE]
                with self.assertRaises(TimeoutError):
                    r.reset_templates(plan, originals)
                r.verify(plan, "abort")
                for name in stages:
                    self.assertEqual(
                        services[name]["spec"]["template"]["spec"],
                        revisions[stages[name]]["spec"],
                    )
                recovered = revisions[f"{r.API}-baseline-7"]
                for sha in (SHA, "e" * 40):
                    with mock.patch.dict(
                        recovered["metadata"]["labels"], {"deploy-sha": sha}
                    ):
                        with self.assertRaisesRegex(SystemExit, "baseline source"):
                            r.prepare(dict(plan))
                with mock.patch.dict(recovered["spec"], timeoutSeconds=31):
                    with self.assertRaisesRegex(SystemExit, "baseline source"):
                        r.prepare(dict(plan))

                moved = f"{r.API}-next-stage"
                next_stage = copy.deepcopy(revisions[stages[r.API]])
                next_stage["metadata"]["name"] = moved
                next_stage["metadata"]["labels"]["deploy-sha"] = "f" * 40
                revisions[moved] = next_stage
                tag = next(
                    row
                    for row in services[r.API]["status"]["traffic"]
                    if row.get("tag") == "stage"
                )
                with mock.patch.dict(tag, revisionName=moved):
                    with self.assertRaisesRegex(SystemExit, "baseline source"):
                        r.prepare(dict(plan, stage=moved, sha="f" * 40))

                fail = None
                plan["run"] = "8"
                originals = r.prepare(plan)
                self.assertEqual(
                    plan["templates"], {name: f"{name}-baseline-7" for name in stages}
                )
                r.reset_templates(plan, originals)
                r.abortable(plan)
                for name in stages:
                    template = services[name]["spec"]["template"]
                    self.assertEqual(template["spec"], revisions[stages[name]]["spec"])
                    self.assertEqual(
                        template["metadata"]["labels"]["deploy-sha"], plan["sha"]
                    )
                return

            with mock.patch.dict(services[r.API]["status"], observedGeneration=0):
                with self.assertRaisesRegex(SystemExit, "pending deployment"):
                    r.prepare(plan)
            with mock.patch.dict(
                services[r.API]["spec"]["template"]["spec"], timeoutSeconds=30
            ):
                with self.assertRaisesRegex(SystemExit, "does not match"):
                    r.prepare(plan)
            originals = r.prepare(plan)
            fail = plan["notices"][r.WEB_SERVICE]
            with self.assertRaises(TimeoutError):
                r.reset_templates(plan, originals)
            for name, key in r.SERVICES.items():
                self.assertEqual(
                    r.routes(services[name]), r.desired(plan, name, "abort")
                )
                self.assertEqual(
                    services[name]["spec"]["template"]["spec"],
                    revisions[plan[key]]["spec"],
                )
            fail = None
            with mock.patch.dict(
                revisions[f"{r.API}-baseline-7"]["metadata"]["labels"],
                {"maintenance-base": ""},
            ):
                with self.assertRaisesRegex(SystemExit, "baseline source"):
                    r.prepare(dict(plan))
            plan["run"] = "70"
            probe_status = 404
            with mock.patch.object(checks.time, "sleep"):
                with self.assertRaisesRegex(SystemExit, "did not serve"):
                    r.reset_templates(plan, r.prepare(plan))
            r.verify(plan, "abort")
            probe_status = 503
            for run, mode in (("8", "abort"), ("9", "open")):
                plan["run"] = run
                probes.clear()
                originals = r.prepare(plan)
                r.reset_templates(plan, originals)
                self.assertEqual(len(set(probes)), 2)
                r.abortable(plan)
                with self.assertRaisesRegex(SystemExit, "notice tag collision"):
                    r.prepare(dict(plan))
                if mode == "open":
                    r.switch(plan, "closed")
                    r.stage_rehearsal(plan)
                r.switch(plan, mode)
                r.verify(plan, mode)
                for name in r.SERVICES:
                    active, tags = r.routes(services[name])
                    self.assertNotIn(plan["notices"][name], (active, *tags.values()))
                    self.assertEqual(set(tags), {"prior"})

            plan.update(run="71", api=plan["candidate_api"], web=plan["candidate_web"])
            unready = f"{r.API}-baseline-71"
            with self.assertRaisesRegex(
                SystemExit, "recovery failed for consent-protocol"
            ):
                r.reset_templates(plan, r.prepare(plan))

    def test_uat_inventory_requires_both_live_queues(self):
        import sys

        with mock.patch.object(sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]):
            import production_maintenance as maintenance

        queues = ["direct-call-voip", "hussh-sandbox-schedules"]
        self.assertEqual(maintenance.cfg.UAT.queues, set(queues))
        rows = [{"name": f"queues/{name}", "state": "RUNNING"} for name in queues]
        plan = {"jobs": [], "queues": queues}
        with mock.patch.object(maintenance, "cloud", side_effect=[[], rows, [], rows]):
            maintenance.inventory(plan)
            with self.assertRaisesRegex(SystemExit, "inventory drift"):
                maintenance.inventory({**plan, "queues": queues[1:]})

    def test_outside_clients_block_preparation_closure_and_drain(self):
        with mock.patch.object(sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]):
            import maintenance_revisions as revisions
            import production_maintenance as engine
        from scripts.ops import maintenance_drain as drain

        target = engine.cfg.UAT
        outside = "outside@example.test"
        now = 1_800_000_000
        database = f"{target.project}:{target.instance}"

        def connect(principal, stamp="2027-01-15T07:59:00Z", instance=database):
            return {
                "logName": f"projects/{target.project}/logs/cloudaudit.googleapis.com%2Factivity",
                "resource": {"type": "cloudsql_database", "labels": {"database_id": instance}},
                "timestamp": stamp,
                "protoPayload": {
                    "methodName": "cloudsql.instances.connect",
                    "authenticationInfo": {"principalEmail": principal},
                    "requestMetadata": {"callerIp": "192.0.2.1", "callerSuppliedUserAgent": "private-agent"},
                },
            }

        runtime = connect(target.runtime_account)
        other = connect(outside)
        deployer = connect(target.deployer_account)
        cleared = {"principal": outside, "cleared_at": now - 60}
        window = dict(
            main=SHA, sha=SHA, expires=now + 3600, drain_seconds=3900, api="api", web="web",
            jobs=sorted(target.jobs), queues=sorted(target.queues), image=DIGEST,
            notice_account="notice", settings={}, cleared_clients=[cleared],
        )
        env = dict(
            GITHUB_RUN_ID="123", GITHUB_RUN_ATTEMPT="1", GITHUB_SHA=SHA, APPLICATION_SHA=SHA,
            RUNNER_TEMP=".", MAINTENANCE_BUCKET=target.bucket, MAINTENANCE_ENVIRONMENT="uat",
            PRIOR_API="api", PRIOR_WEB="web", ACTIVE="false", STAGED="false",
            PREVIOUS_ACTIVE="false", FENCE="false", WINDOW=json.dumps(window),
        )
        window["templates"] = revisions.SERVICES.copy()
        window["tags"] = dict.fromkeys(revisions.SERVICES, {})
        pending = None

        def service(name):
            rev = revisions.SERVICES[name]
            return {
                "metadata": {"generation": 2},
                "status": {
                    "observedGeneration": 1 if pending == "generation" else 2,
                    "conditions": [{"type": "Ready", "status": "Unknown" if pending == "status" else "True"}],
                    "latestCreatedRevisionName": rev, "latestReadyRevisionName": rev,
                    "traffic": [{"revisionName": rev, "percent": 100}],
                },
            }

        with (
            mock.patch.object(engine.cfg, "current", target),
            mock.patch.object(engine.time, "time", return_value=now),
            mock.patch.object(revisions, "service", side_effect=service),
            mock.patch.object(engine, "cloud") as read,
        ):
            read.return_value = [runtime, other, connect(target.maintenance_account), deployer]
            engine.check_clients(window)
            query = read.call_args.args
            self.assertIn(f'resource.labels.database_id="{database}"', query[2])
            self.assertIn("AND (NOT protoPayload.status.code:* OR protoPayload.status.code=0)", query[2])
            self.assertIn("--freshness=90m", query)
            self.assertIn("--limit=1000", query)
            for pending in ("generation", "status"):
                with self.assertRaisesRegex(SystemExit, "pending deployment"):
                    engine.check_clients(window)
            pending = None
            for case, rows in enumerate((
                [], None, {}, [other], [runtime] * 1000, [runtime, {}],
                [runtime, connect("")], [runtime, connect(outside, "bad")],
                [runtime, dict(other, logName="wrong")], [runtime, connect(outside, instance="other")],
                [runtime, connect(outside, "2027-01-15T07:59:00.000000001Z")],
            )):
                read.return_value = rows
                with self.subTest(audit_case=case), self.assertRaises(SystemExit):
                    engine.check_clients(window)
            read.return_value = [runtime, other]
            for stamp in ("2027-01-15T07:59:00Z", now - 59.5):
                engine.check_clients(dict(window, cleared_clients=[dict(cleared, cleared_at=stamp)]))
            # Denied connect retries (status.code > 0) must not block after revocation,
            # while granted connects (missing status, OK message, or code=0) still count,
            # and malformed status payloads fail closed.
            denied_recent = connect(outside, "2027-01-15T08:00:00Z")
            denied_recent["protoPayload"]["status"] = {"code": 7, "message": "NOT_AUTHORIZED"}
            denied_anon = {
                "logName": runtime["logName"],
                "resource": runtime["resource"],
                "timestamp": "2027-01-15T08:00:00Z",
                "protoPayload": {"methodName": "cloudsql.instances.connect", "status": {"code": 16}},
            }
            read.return_value = [runtime, other, denied_recent, denied_anon]
            engine.check_clients(window)
            for granted_status in ({}, {"message": "OK"}, {"code": 0}):
                granted_recent = connect(outside, "2027-01-15T08:00:00Z")
                granted_recent["protoPayload"]["status"] = granted_status
                read.return_value = [runtime, granted_recent]
                with self.subTest(granted_status=granted_status), self.assertRaisesRegex(SystemExit, "Outside database client"):
                    engine.check_clients(window)
            for bad_status in ("bad", {"code": "7"}, {"code": True}, {"code": -1}):
                malformed = connect(outside, "2027-01-15T08:00:00Z")
                malformed["protoPayload"]["status"] = bad_status
                read.return_value = [runtime, malformed]
                with self.subTest(bad_status=bad_status), self.assertRaisesRegex(SystemExit, "audit status"):
                    engine.check_clients(window)
            for failure in (OSError(), ValueError()):
                read.side_effect = failure
                with self.assertRaisesRegex(SystemExit, "audit unavailable"):
                    engine.check_clients(window)
            read.side_effect = None
            read.return_value = [runtime]
            for case, invalid in enumerate((
                None, {}, [cleared, cleared], [dict(cleared, extra=True)],
                [dict(cleared, principal="*@example.test")], [dict(cleared, principal=target.deployer_account)],
                [dict(cleared, cleared_at=now + 1)], [dict(cleared, cleared_at=now - 5401)],
                [dict(cleared, cleared_at="2027-01-15T07:59:00")],
            )):
                with self.subTest(clearance_case=case), self.assertRaises(SystemExit):
                    engine.check_clients(dict(window, cleared_clients=invalid))

            def filtered(*args):
                return [
                    row for row in events
                    if f'resource.labels.database_id="{row["resource"]["labels"]["database_id"]}"' in args[2]
                ]

            events = [runtime, connect(outside, instance="elsewhere"), other]
            read.side_effect = filtered
            with (
                _release_version_fixture("26.12.19"),
                mock.patch.dict("os.environ", env, clear=True),
                mock.patch.multiple(engine, **dict.fromkeys((
                    "unlocked", "inventory", "configure_hosts", "maintenance_database",
                    "preflight_database", "preflight_monitoring", "preflight_tasks", "restore_audit",
                    "review", "backup", "record", "start_watch", "snapshot_instances",
                ), mock.DEFAULT)) as ops,
                mock.patch.multiple(revisions, **dict.fromkeys((
                    "prepare", "probe_tags", "application", "reset_templates", "verify_prepared", "switch",
                ), mock.DEFAULT)) as controls,
            ):
                def approve(plan, phase, *_):
                    self.assertEqual(plan["cleared_clients"], [cleared])
                    if phase == "drained":
                        events.append(connect(outside, "2027-01-15T07:59:45Z"))

                ops["review"].side_effect = approve
                for warm_count in (1, 0):
                    ops["backup"].reset_mock()
                    with self.subTest(warm_backups=warm_count), self.assertRaises(SystemExit) as blocked:
                        engine.main("close")
                    self.assertEqual(
                        str(blocked.exception), f"Outside database client: {outside} 2027-01-15T07:59:45Z"
                    )
                    self.assertEqual(ops["backup"].call_count, warm_count)
                    controls["switch"].assert_not_called()

        for wait, argument, clears_at, expected in (
            (drain.drain, window, None, 1440),
            (drain.drain, window, 900, 960),
            (drain.idle_database, 3900, None, 1200),
            (drain.idle_database, 3900, 900, 960),
        ):
            clock = 0

            def advance(seconds):
                nonlocal clock
                clock += seconds

            def clients(sql, timeout):
                self.assertNotIn("pg_terminate_backend", sql)
                if sql == drain.CLIENTS:
                    return "0" if clears_at is not None and clock >= clears_at else "3"
                self.assertIn("idle in transaction", sql)
                return "3|2|1"

            def stopped(*_):
                self.assertIs(wait, drain.drain)
                return clock >= max(240, clears_at or 0)

            with (
                self.subTest(phase=wait.__name__, clears_at=clears_at),
                mock.patch.object(drain.time, "monotonic", side_effect=lambda: clock),
                mock.patch.object(drain.time, "sleep", side_effect=advance),
                mock.patch.object(drain, "_psql", side_effect=clients),
                mock.patch.object(drain, "_instances", side_effect=stopped),
            ):
                if clears_at is not None:
                    wait(argument)
                else:
                    with self.assertRaisesRegex(
                        SystemExit,
                        "^database clients remain after the application stopped: 2 idle, 1 in transaction$",
                    ):
                        wait(argument)
                self.assertEqual(clock, expected)

    def test_vault_watch_tolerates_cold_stage_copy_only_while_switching(self):
        # Guards reopening Production: a hidden copy's 75 to 86 second cold start must not reclose it.
        from scripts.ops import maintenance_checks as checks

        for state, cold, unsafe, passes in (
            ((), 90, False, True),
            (("closed", "opening"), 90, False, True),
            (("closed",), 90, False, False),
            ((), 300, False, False),
            ((), 0, True, False),
        ):
            clock = 0

            def advance(seconds):
                nonlocal clock
                clock += seconds

            with self.subTest(state=state, cold=cold, unsafe=unsafe), tempfile.TemporaryDirectory() as root:
                directory = Path(root)
                for name in state:
                    (directory / name).touch()

                def vault_round(deadline, **_):
                    if unsafe:
                        raise SystemExit("Unsafe vault response during maintenance")
                    if clock >= cold + 20:
                        (directory / "stop").touch()
                    if 10 <= clock < 10 + cold:
                        advance(10)
                        return False
                    return True

                with (
                    mock.patch.object(checks.time, "monotonic", side_effect=lambda: clock),
                    mock.patch.object(checks.time, "sleep", side_effect=advance),
                    mock.patch.object(checks, "vault_round", side_effect=vault_round),
                ):
                    if passes:
                        checks.watch_vault(directory)
                    else:
                        with self.assertRaises(SystemExit):
                            checks.watch_vault(directory)
                self.assertEqual((directory / "done").exists(), passes)
                self.assertEqual((directory / "failed").exists(), not passes)

    def test_maintenance_drain_monitoring_filter_uses_one_of_not_mixed_or(self):
        # Guards Cloud Monitoring v3 timeSeries filter syntax during the 26.12.19 drain.
        from urllib.parse import parse_qs, urlparse
        from scripts.ops import maintenance_drain as drain

        captured = {}

        class _Resp:
            status = 200
            def read(self):
                return b'{"timeSeries": []}'

        class _Conn:
            def __init__(self, host, timeout=None):
                captured["host"] = host
            def request(self, method, path, headers=None):
                captured["path"] = path
            def getresponse(self):
                return _Resp()
            def close(self):
                pass

        with (
            mock.patch.object(drain.subprocess, "check_output", return_value="tok\n"),
            mock.patch.object(drain.http.client, "HTTPSConnection", _Conn),
        ):
            drain.preflight_monitoring()

        flt = parse_qs(urlparse(captured["path"]).query)["filter"][0]
        self.assertIn('resource.labels.service_name=one_of("consent-protocol","hushh-webapp")', flt)
        self.assertNotIn(" OR ", flt)

    def test_maintenance_drain_requires_late_metrics_and_sanitizes_failures(self):
        from scripts.ops import maintenance_drain as drain

        plan = {"api": "a", "web": "w", "tags": {}, "notices": {}, "run": "1"}
        with (
            mock.patch.object(drain, "_samples") as samples,
            mock.patch.object(drain.time, "time", return_value=1000) as now,
            mock.patch.object(drain.time, "monotonic", return_value=100),
        ):
            for missing in ({}, {"a": {}}, {"w": {}}):
                samples.return_value = missing
                with self.subTest(missing=missing), self.assertRaises(SystemExit):
                    drain.snapshot_instances(plan)

            api = {"active": [1060], "idle": [1060]}
            samples.return_value = {"a": api, "w": {"active": [1060], "idle": [1060]}}
            drain.snapshot_instances(plan)
            plan["closed_at"] = 1010
            now.return_value = 1249
            with self.subTest("lag"):
                self.assertFalse(drain._instances(plan, 200, 0))
            api["running"] = 1120
            now.return_value = 1250
            self.assertFalse(drain._instances(plan, 200, 0))
            api["active"].append(1190)
            self.assertFalse(drain._instances(plan, 200, 0))
            api["idle"].append(1190)
            self.assertTrue(drain._instances(plan, 200, 0))

        with (
            mock.patch.object(
                drain.subprocess, "check_output", return_value="fake-token"
            ),
            mock.patch.object(drain.http.client, "HTTPSConnection") as connect,
        ):
            response = connect.return_value.getresponse.return_value
            response.status = 400
            response.read.return_value = (
                b"Bad\r\nfilter\xff\x00 Authorization: Bearer fake-token"
            )
            with self.assertRaisesRegex(ValueError, "400.*Bad.*filter") as error:
                drain.preflight_monitoring()
            response.read.assert_called_once_with(300)
            message = str(error.exception)
            self.assertTrue(message.isascii() and message.isprintable())
            self.assertNotIn("fake-token", message)
            self.assertNotIn("Authorization", message)

    def test_maintenance_activation_retry_binds_cleanup_and_recovery(self):
        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import maintenance_revisions as revisions
            import production_maintenance as engine

        target = engine.cfg.UAT
        cleanup = target.cleanup
        bucket = target.bucket
        plan = {
            "bucket": bucket,
            "project": target.project,
            "run": "7",
            "sha": SHA,
            "candidate_api": "api",
            "candidate_web": "web",
            "tags": {engine.API: {}},
            "notices": {name: name + "-notice-7" for name in revisions.SERVICES},
            "image": f"gcr.io/{target.project}/notice@{DIGEST}",
            "notice_account": f"notice@{target.project}.iam.gserviceaccount.com",
            "fence": "true",
            "jobs": [cleanup, "other"],
            "queues": ["q"],
            "prior": {
                "jobs/" + cleanup: "ENABLED",
                "jobs/other": "PAUSED",
                "queues/q": "RUNNING",
            },
        }
        objects = {"replaying": json.dumps(plan)}
        states = {cleanup: "PAUSED", "other": "PAUSED", "q": "PAUSED"}

        def cloud(group, kind, action, *args):
            if action == "list":
                return [{"name": n, "state": states[n]} for n in plan[kind]]
            self.assertEqual((group, action, args[0]), ("tasks", "resume", "q"))
            states["q"] = "RUNNING"

        def record(value, phase):
            key = "7/" + phase
            self.assertNotIn(key, objects)
            objects[key] = json.dumps(value)

        def activate(command, **kwargs):
            parser = ROOT / "deploy/account-deletion/release_target.py"
            with mock.patch.object(sys, "argv", command[1:]):
                args = engine.runpy.run_path(str(parser))["parse_arguments"]()
            self.assertTrue(args.resume_paused_scheduler)
            self.assertEqual(args.maintenance_notice, plan["notices"][engine.API])
            if not args.activation_retry:
                self.assertEqual(states[cleanup], "PAUSED")
                states[cleanup] = "ENABLED"
                raise RuntimeError("after fence removal")
            states[cleanup] = "ENABLED"
            (
                Path(directory) / "maintenance-account-deletion-activation.json"
            ).write_text('{"status":"activated"}')

        with (
            tempfile.TemporaryDirectory() as directory,
            mock.patch.dict(
                engine.os.environ,
                RUNNER_TEMP=directory,
                GITHUB_RUN_ID="8",
                MAINTENANCE_RUN="7",
                MAINTENANCE_BUCKET=bucket,
                PROTOCOL_PYTHON="python",
                ACCOUNT_DELETION_SCHEDULER_SERVICE_ACCOUNT_ID="account-deletion-cleanup",
            ),
            mock.patch.object(engine.cfg, "current", target),
            mock.patch.object(engine.cfg, "check_runner"),
            mock.patch.multiple(
                engine,
                valid=mock.DEFAULT,
                review=mock.DEFAULT,
                verify_unrestored=mock.DEFAULT,
                poll_open=mock.DEFAULT,
                poll_closed=mock.DEFAULT,
                verify_overdue=mock.DEFAULT,
            ) as checks,
            mock.patch.object(engine, "read", side_effect=lambda _, key: objects[key]),
            mock.patch.object(
                engine, "candidate_receipt", side_effect=lambda lock: lock
            ),
            mock.patch.object(engine, "record", side_effect=record),
            mock.patch.object(engine, "cloud", side_effect=cloud),
            mock.patch.object(engine, "paused_queue") as paused,
            mock.patch.object(
                engine.subprocess,
                "check_output",
                side_effect=lambda *_a, **_k: "\n".join(
                    engine.prefix(bucket) + key for key in objects
                ),
            ),
            mock.patch.object(engine.subprocess, "run", side_effect=activate) as called,
            mock.patch.object(revisions, "verify"),
            mock.patch.object(revisions, "switch") as switch,
            mock.patch.object(revisions, "revision") as ready,
        ):
            paused.side_effect = lambda p, *a, **k: p.setdefault(
                "_pending_delivery", {"q": ["since", ["id"]]}
            )
            with self.assertRaisesRegex(RuntimeError, "after fence"):
                engine.main("resume")
            self.assertIn("7/activating", objects)
            self.assertNotIn("7/resuming", objects)
            def _unready(name, _target):
                if name == engine.WEB_SERVICE:
                    raise SystemExit("unready web notice")

            ready.side_effect = _unready
            with mock.patch.object(engine.time, "sleep"):
                with self.assertRaisesRegex(SystemExit, "unready web"):
                    engine.main("refence")
            switch.assert_not_called()
            ready.side_effect = None

            def cloud_with_pause(group, kind, action, *args):
                if action == "list":
                    return [{"name": n, "state": states[n]} for n in plan[kind]]
                if action == "pause":
                    states[args[0]] = "PAUSED"
                    return
                self.assertEqual((group, action, args[0]), ("tasks", "resume", "q"))
                states["q"] = "RUNNING"

            with mock.patch.object(engine, "cloud", side_effect=cloud_with_pause):
                engine.main("refence")
            self.assertEqual(states[cleanup], "PAUSED")
            self.assertEqual(
                ready.call_args_list[-2:],
                [mock.call(k, v) for k, v in plan["notices"].items()],
            )
            switch.assert_called_once_with(plan, "closed")
            for name, state in (("other", "ENABLED"), ("q", "RUNNING")):
                with (
                    mock.patch.dict(states, {name: state}),
                    self.assertRaises(SystemExit),
                ):
                    engine.main("resume")
            with (
                mock.patch.dict(objects, {"7/activating": "{}"}),
                self.assertRaises(SystemExit),
            ):
                engine.main("resume")
            self.assertEqual(called.call_count, 1)
            paused.side_effect = None
            engine.main("resume")
            self.assertIn("7/resumed", objects)
            self.assertEqual(states["q"], "RUNNING")
            self.assertEqual(
                checks["verify_overdue"].call_args.args[0]["_pending_delivery"]["q"][1],
                ["id"],
            )

    def test_maintenance_requires_a_live_matching_application_database(self):
        from scripts.ops import maintenance_drain as drain

        for target in drain.cfg.TARGETS.values():
            with self.subTest(target=target.name), mock.patch.object(drain.cfg, "current", target):
                binding = {"run.googleapis.com/cloudsql-instances": target.connection}
                revision = {"metadata": {"annotations": binding}}
                table = '["public.account_deletion_tombstones", 0]'
                with mock.patch.object(drain, "_psql", side_effect=[target.database, table, "1"]):
                    drain.preflight_database({}, revision)
                for answers in (["wrong"], [target.database, ""], [target.database, '["public.other", 1]'],
                                [target.database, table, "0"]):
                    with mock.patch.object(drain, "_psql", side_effect=answers), self.assertRaises(SystemExit):
                        drain.preflight_database({}, revision)
                binding["run.googleapis.com/cloudsql-instances"] = "wrong"
                with mock.patch.object(drain, "_psql", side_effect=AssertionError), self.assertRaises(SystemExit):
                    drain.preflight_database({}, revision)

    def test_later_backup_does_not_hide_a_restore(self):
        from scripts.ops import maintenance_backup as backup

        plan = {"warm": {"operation": "warm"}, "locked_at": 10,
                "closed_backup": {"id": "42", "operation": "closed", "completed_at": "1970-01-01T00:00:08Z"}}
        restore = dict(name="restore", operationType="RESTORE_VOLUME", status="DONE",
                       insertTime="1970-01-01T00:00:11Z", startTime="1970-01-01T00:00:12Z",
                       endTime="1970-01-01T00:00:14Z", targetId=backup.cfg.current.instance, targetProject=backup.cfg.current.project)
        rows = [dict(name=name, operationType="BACKUP_VOLUME") for name in ("automatic", "closed", "warm")]
        rows.insert(1, restore)
        context = {"backupRunId": "42", "instanceId": backup.cfg.current.instance}
        entry = {"logName": f"projects/{backup.cfg.current.project}/logs/cloudaudit.googleapis.com%2Factivity",
                 "operation": {"id": "restore", "first": True},
                 "protoPayload": {"methodName": "cloudsql.instances.restoreBackup",
                                  "request": {"body": {"restoreBackupContext": context}}}}

        def operations(*args):
            if args[:2] == ("operations", "list"):
                self.assertEqual(args[2:], (f"--instance={backup.cfg.current.instance}",))
                return rows
            return restore

        with mock.patch.object(backup, "verify_backup"), mock.patch.object(
            backup, "_sql", side_effect=operations
        ), mock.patch.object(backup.subprocess, "check_output", side_effect=lambda *a, **kw: json.dumps([entry])):
            with self.assertRaises(SystemExit):
                backup.verify_unrestored(plan)
            backup.verify_restore(plan, "restore")
            context["backupRunId"] = "41"
            with self.assertRaises(SystemExit):
                backup.verify_restore(plan, "restore")
            rows.clear()
            with self.assertRaises(SystemExit):
                backup.verify_unrestored(plan)

    def test_snapshot_binds_ready_100_percent_serving_revisions_and_redacts_env(self):
        source = documents()
        with mock.patch.object(
            verify, "_read_gcloud_json", side_effect=lambda resource, name: read_document(source, resource, name)
        ):
            snapshot = verify.capture_snapshot()

        self.assertEqual(
            [row["service"] for row in snapshot["services"]],
            ["consent-protocol", "hushh-webapp"],
        )
        for row in snapshot["services"]:
            with self.subTest(service=row["service"]):
                self.assertEqual(row["serving_revision"], f"{row['service']}-serving1")
                self.assertEqual(row["traffic_percent"], 100)
                self.assertTrue(row["ready"])
                self.assertEqual(row["image_digest"], DIGEST)
                self.assertEqual(row["app_source_sha"], SHA)
                self.assertEqual(
                    row["non_serving_candidate_revision"],
                    f"{row['service']}-candidate2",
                )
        self.assertNotIn("secret-fixture-value", json.dumps(snapshot))
        self.assertTrue(
            all(
                len(row["configuration_fingerprint"]) == 64
                for row in snapshot["services"]
            )
        )

    def test_cloud_run_reads_use_fixed_describe_commands_only(self):
        source = documents()
        calls = []

        def run(command, **kwargs):
            calls.append((command, kwargs))
            self.assertEqual(command[0:2], ["gcloud", "run"])
            resource, name = command[2], command[4]
            self.assertEqual(command[3], "describe")
            return SimpleNamespace(
                returncode=0,
                stdout=json.dumps(source[(resource, name)]),
                stderr="",
            )

        with mock.patch.object(verify.subprocess, "run", side_effect=run):
            verify.capture_snapshot()

        self.assertEqual(len(calls), 4)
        for command, kwargs in calls:
            self.assertEqual(
                command[5:],
                [
                    "--project=hushh-pda",
                    "--region=us-central1",
                    "--format=json",
                    "--quiet",
                ],
            )
            self.assertEqual(
                kwargs,
                {"check": False, "capture_output": True, "text": True, "timeout": 30},
            )
            self.assertIn(command[2], {"services", "revisions"})

    def test_unqualified_traffic_readiness_provenance_or_digest_fails_closed(self):
        defects = (
            "multiple_traffic_targets",
            "revision_not_ready",
            "source_mismatch",
            "invalid_digest",
        )
        for defect in defects:
            with self.subTest(defect=defect):
                source = documents()
                service = "consent-protocol"
                service_payload = source[("services", service)]
                revision = "consent-protocol-serving1"
                revision_payload = source[("revisions", revision)]
                if defect == "multiple_traffic_targets":
                    service_payload["status"]["traffic"] = [
                        {"revisionName": revision, "percent": 50},
                        {"revisionName": "consent-protocol-other1", "percent": 50},
                    ]
                elif defect == "revision_not_ready":
                    revision_payload["status"]["conditions"][0]["status"] = "False"
                elif defect == "source_mismatch":
                    revision_payload["metadata"]["labels"]["deploy-sha"] = "c" * 40
                else:
                    revision_payload["status"]["imageDigest"] = "mutable:latest"
                with mock.patch.object(
                    verify,
                    "_read_gcloud_json",
                    side_effect=lambda resource, name: read_document(source, resource, name),
                ):
                    with self.assertRaises(verify.VerificationError):
                        verify.capture_snapshot()

    def test_failed_cloud_read_does_not_echo_provider_output(self):
        secret = "provider-output-must-not-escape"
        result = SimpleNamespace(returncode=1, stdout=secret, stderr=secret)
        with mock.patch.object(verify.subprocess, "run", return_value=result):
            with self.assertRaises(verify.VerificationError) as raised:
                verify._read_gcloud_json("services", "consent-protocol")
        self.assertNotIn(secret, str(raised.exception))

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output, summary = root / "snapshot.json", root / "summary.md"
            stdout, stderr = StringIO(), StringIO()
            with (
                mock.patch.object(verify.subprocess, "run", return_value=result),
                mock.patch.dict("os.environ", {"GITHUB_STEP_SUMMARY": str(summary)}),
                redirect_stdout(stdout),
                redirect_stderr(stderr),
            ):
                self.assertEqual(
                    verify.main(["capture", "--output", str(output)]), 1
                )
            self.assertFalse(output.exists())
            rendered = stdout.getvalue() + stderr.getvalue() + summary.read_text()
            self.assertNotIn(secret, rendered)
            self.assertIn("cloud_run_read_failed", rendered)

    def test_maintenance_cannot_replay_or_reenable_drive(self):
        inputs = {
            **verify_inputs("maintenance_261219"),
            "scope": "all",
            "drive_live_mode": "disable",
            "run_predeploy_backup_job": "true",
            "traffic_posture": "live",
            "promote_dark_train": "true",
        }
        with mock.patch.dict("os.environ", GITHUB_RUN_ATTEMPT="1"):
            self.assertEqual(validate_dispatch(inputs), "deploy")
            for operation in ("maintenance_open", "maintenance_restored", "maintenance_abort", "maintenance_resume", "maintenance_refence"):
                self.assertEqual(validate_dispatch(verify_inputs(operation)), operation)
                with self.assertRaises(verify.VerificationError):
                    validate_dispatch({**inputs,"operation":operation})
            with self.assertRaises(verify.VerificationError):
                validate_dispatch(inputs, hold_active=True)
            for change in (
                {"drive_live_mode": "preserve"},
                {"drive_live_mode": "enable"},
                {"scope": "backend"},
                {"phone_phase": "activate"},
                {"restoration_validation_run": "1"},
                {"emergency_source_ref": "hotfix"},
                {"run_predeploy_backup_job": "false"},
            ):
                with self.assertRaises(verify.VerificationError):
                    validate_dispatch({**inputs, **change})
        with mock.patch.dict("os.environ", GITHUB_RUN_ATTEMPT="2"):
            with self.assertRaises(verify.VerificationError):
                validate_dispatch(inputs)

    def test_dispatch_accepts_only_exact_default_verify_or_deploy_inputs(self):
        self.assertEqual(
            validate_dispatch(verify_inputs("verify_current")),
            "verify_current",
        )
        self.assertEqual(
            validate_dispatch(verify_inputs("deploy")), "deploy"
        )
        legacy = verify_inputs("deploy")
        del legacy["operation"]
        self.assertEqual(validate_dispatch(legacy), "deploy")

        mutations = {
            "emergency_source_ref": "incident/one",
            "emergency_reason": "incident",
            "main_approval_sha": SHA,
            "restoration_validation_run": "123",
            "restoration_activation_run_id": "123",
            "restoration_activation_attempt": "1",
            "scope": "all",
            "run_predeploy_backup_job": "true",
            "enable_one_email_kyc": "true",
            "drive_live_mode": "enable",
            "backend_image_source": "promote-from-uat",
            "phone_rollback_sha": SHA,
            "phone_phase": "worker",
            "phone_worker_stage_run_id": "123",
            "phone_activation_run_id": "123",
            "phone_schema_origin_run_id": "123",
            "phone_schema_origin_attempt": "1",
            "nearby_check_in_cohort": "account-1",
            "traffic_posture": "live",
            "promote_dark_train": "true",
        }
        for field, value in mutations.items():
            with self.subTest(field=field):
                inputs = verify_inputs("verify_current")
                inputs[field] = value
                with self.assertRaises(verify.VerificationError):
                    validate_dispatch(inputs)

        invalid_contexts = (
            {"event_name": "push"},
            {"ref": "refs/heads/feature"},
            {"repository": "other/repository"},
        )
        for changes in invalid_contexts:
            with self.subTest(context=changes):
                with self.assertRaises(verify.VerificationError):
                    validate_dispatch(verify_inputs("verify_current"), **changes)

        for operation, sha in (("unknown", ""), ("verify_current", SHA), ("deploy", "bad")):
            with self.subTest(operation=operation, sha=sha):
                inputs = verify_inputs(operation)
                inputs["sha"] = sha
                with self.assertRaises(verify.VerificationError):
                    validate_dispatch(inputs)
        unknown = verify_inputs("verify_current") | {"unexpected": "true"}
        with self.assertRaises(verify.VerificationError):
            validate_dispatch(unknown)

    def test_dark_stage_posture_defaults_and_missing_hold_fail_closed(self):
        # Missing hold file must fail closed on deploy.
        with self.assertRaisesRegex(verify.VerificationError, "dark_stage_hold_missing"):
            verify.validate_dispatch(
                verify_inputs("deploy"),
                event_name="workflow_dispatch",
                ref="refs/heads/main",
                repository=REPOSITORY,
                hold_path=Path("/nonexistent/production-dark-stage-hold.json"),
            )

        # Hold file without explicit boolean "active" must fail closed.
        with tempfile.TemporaryDirectory() as directory:
            bad_hold = Path(directory) / "hold.json"
            bad_hold.write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(verify.VerificationError, "dark_stage_hold_invalid"):
                verify.load_dark_stage_hold(bad_hold)

        # Empty/omitted traffic_posture defaults fail-closed to stage_dark.
        omitted_posture = verify_inputs("deploy")
        omitted_posture["traffic_posture"] = ""
        self.assertEqual(validate_dispatch(omitted_posture, hold_active=True), "deploy")

        # Non-emergency live deploy with promote_dark_train=false fails closed even when hold is inactive.
        live_without_promote = verify_inputs("deploy")
        live_without_promote["traffic_posture"] = "live"
        live_without_promote["promote_dark_train"] = "false"
        with self.assertRaisesRegex(verify.VerificationError, "dark_stage_promotion_required"):
            validate_dispatch(live_without_promote, hold_active=False)

        # Explicit promote_dark_train=true succeeds only when hold is inactive.
        live_with_promote = {**live_without_promote, "promote_dark_train": "true"}
        self.assertEqual(validate_dispatch(live_with_promote, hold_active=False), "deploy")
        with self.assertRaisesRegex(verify.VerificationError, "dark_stage_hold_active"):
            validate_dispatch(live_with_promote, hold_active=True)

        # Isolated emergency hotfix stays admitted for live posture with promote_dark_train=false.
        emergency = {
            **live_without_promote,
            "emergency_source_ref": "hotfix/live-recovery",
            "emergency_reason": "INC-202 isolated emergency hotfix",
        }
        self.assertEqual(validate_dispatch(emergency, hold_active=True), "deploy")
        self.assertEqual(validate_dispatch(emergency, hold_active=False), "deploy")

    def test_compare_blocks_serving_drift_and_failed_public_health(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = documents()
            with mock.patch.object(
                verify,
                "_read_gcloud_json",
                side_effect=lambda resource, name: read_document(source, resource, name),
            ):
                before = verify.capture_snapshot()
            after = copy.deepcopy(before)
            before_path, after_path = root / "before.json", root / "after.json"
            before_path.write_text(json.dumps(before))
            after_path.write_text(json.dumps(after))
            summary = root / "summary.md"
            with mock.patch.dict("os.environ", {"GITHUB_STEP_SUMMARY": str(summary)}):
                with redirect_stdout(StringIO()), redirect_stderr(StringIO()):
                    self.assertEqual(
                        verify.main([
                            "compare", "--before", str(before_path), "--after", str(after_path),
                            "--backend-health", "success", "--frontend-health", "success",
                        ]),
                        0,
                    )
                    after["services"][0]["serving_revision"] = "consent-protocol-newer1"
                    after_path.write_text(json.dumps(after))
                    self.assertEqual(
                        verify.main([
                            "compare", "--before", str(before_path), "--after", str(after_path),
                            "--backend-health", "success", "--frontend-health", "success",
                        ]),
                        1,
                    )
                    after_path.write_text(json.dumps(before))
                    self.assertEqual(
                        verify.main([
                            "compare", "--before", str(before_path), "--after", str(after_path),
                            "--backend-health", "failed", "--frontend-health", "success",
                        ]),
                        1,
                    )
            report = summary.read_text()
            self.assertIn("Verifier workflow SHA (not application SHA)", report)
            self.assertIn("Application source SHA", report)


    def test_automatic_reclose_does_not_fail_on_notice_describe_error(self):
        # Guards emergency automatic reclose independence in promote/open/reopen_old.
        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import maintenance_revisions as revisions
            import production_maintenance as engine

        plan = {
            "notices": {
                engine.API: "consent-protocol-notice-7",
                engine.WEB_SERVICE: "hushh-webapp-notice-7",
            },
            "run": "7",
            "tags": {engine.API: {}, engine.WEB_SERVICE: {}},
            "api": "a",
            "web": "w",
        }
        moved = []

        def fake_svc(name):
            return {
                "metadata": {"name": name, "resourceVersion": "1"},
                "spec": {"template": {}},
                "status": {"traffic": []},
            }

        with (
            mock.patch.object(revisions, "service", side_effect=fake_svc),
            mock.patch.object(
                revisions, "revision", side_effect=RuntimeError("describe down")
            ),
            mock.patch.object(
                revisions,
                "replace",
                side_effect=lambda _c, _t, active, _tags: moved.append(active),
            ),
            mock.patch.object(revisions, "verify"),
            mock.patch.object(engine, "poll_closed"),
        ):
            engine.reclose(plan)
        self.assertEqual(
            moved, ["consent-protocol-notice-7", "hushh-webapp-notice-7"]
        )

    def test_refence_open_resume_recovery_after_activating_and_resuming(self):
        # Guards refence -> open (with new queue task) -> resume after activating and after resuming.
        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import maintenance_revisions as revisions
            import production_maintenance as engine

        target = engine.cfg.UAT
        cleanup = target.cleanup
        bucket = target.bucket
        plan = {
            "bucket": bucket,
            "project": target.project,
            "run": "7",
            "sha": SHA,
            "api": "old-api",
            "web": "old-web",
            "candidate_api": "cand-api",
            "candidate_web": "cand-web",
            "images": {
                engine.API: f"gcr.io/{target.project}/{engine.API}@{DIGEST}",
                engine.WEB_SERVICE: f"gcr.io/{target.project}/{engine.WEB_SERVICE}@{DIGEST}",
            },
            "tags": {engine.API: {}, engine.WEB_SERVICE: {}},
            "notices": {name: name + "-notice-7" for name in revisions.SERVICES},
            "image": f"gcr.io/{target.project}/notice@{DIGEST}",
            "notice_account": f"notice@{target.project}.iam.gserviceaccount.com",
            "fence": "true",
            "jobs": [cleanup, "other"],
            "queues": ["q"],
            "prior": {
                "jobs/" + cleanup: "ENABLED",
                "jobs/other": "PAUSED",
                "queues/q": "RUNNING",
            },
            "queue_counts": {
                "q": {
                    "queued": 0,
                    "running": 0,
                    "fingerprint": "old-fp",
                    "since": "2026-12-31T00:00:00+00:00",
                    "schedules": {},
                }
            },
        }
        objects = {"replaying": json.dumps(plan), "7/activating": json.dumps(plan)}
        states = {cleanup: "ENABLED", "other": "PAUSED", "q": "RUNNING"}
        act_calls = []

        def cloud(group, kind, action, *args):
            if action == "list":
                return [{"name": n, "state": states[n]} for n in plan[kind]]
            if action == "describe" and args[0] == cleanup:
                return {"name": cleanup, "state": states[cleanup]}
            if action == "pause":
                states[args[0]] = "PAUSED"
                return
            if action == "resume":
                states[args[0]] = "RUNNING" if kind == "queues" else "ENABLED"
                return
            raise AssertionError(
                f"unexpected cloud call: {group} {kind} {action} {args}"
            )

        def record(value, phase):
            key = "7/" + phase
            self.assertNotIn(key, objects, f"must not overwrite receipt {key}")
            objects[key] = json.dumps(value)

        def run_act(command, **kwargs):
            act_calls.append(command)
            self.assertIn("--activation-retry", command)
            states[cleanup] = "ENABLED"
            (
                Path(directory) / "maintenance-account-deletion-activation.json"
            ).write_text('{"status":"activated"}')

        with (
            tempfile.TemporaryDirectory() as directory,
            mock.patch.dict(
                engine.os.environ,
                RUNNER_TEMP=directory,
                GITHUB_RUN_ID="9",
                MAINTENANCE_RUN="7",
                MAINTENANCE_BUCKET=bucket,
                PROTOCOL_PYTHON="python",
                ACCOUNT_DELETION_SCHEDULER_SERVICE_ACCOUNT_ID="account-deletion-cleanup",
            ),
            mock.patch.object(engine.cfg, "current", target),
            mock.patch.object(engine.cfg, "check_runner"),
            mock.patch.multiple(
                engine,
                valid=mock.DEFAULT,
                review=mock.DEFAULT,
                verify_unrestored=mock.DEFAULT,
                poll_open=mock.DEFAULT,
                poll_closed=mock.DEFAULT,
                verify_overdue=mock.DEFAULT,
                private_probe=mock.DEFAULT,
                start_watch=mock.DEFAULT,
                check_watch=mock.DEFAULT,
            ),
            mock.patch.object(engine, "read", side_effect=lambda _, key: objects[key]),
            mock.patch.object(
                engine, "candidate_receipt", side_effect=lambda lock: dict(plan)
            ),
            mock.patch.object(engine, "candidate_images", return_value=plan["images"]),
            mock.patch.object(engine, "record", side_effect=record),
            mock.patch.object(engine, "cloud", side_effect=cloud),
            mock.patch.object(engine, "paused_queue") as paused_q,
            mock.patch.object(
                engine.subprocess,
                "check_output",
                side_effect=lambda *_a, **_k: "\n".join(
                    engine.prefix(bucket) + key for key in objects
                ),
            ),
            mock.patch.object(engine.subprocess, "run", side_effect=run_act),
            mock.patch.object(revisions, "verify"),
            mock.patch.object(revisions, "switch"),
            mock.patch.object(revisions, "revision"),
            mock.patch.object(revisions, "ensure_probe"),
        ):
            watch = Path(directory) / "maintenance-vault"
            watch.mkdir()
            engine.main("refence")
            self.assertEqual(
                states, {cleanup: "PAUSED", "other": "PAUSED", "q": "PAUSED"}
            )
            self.assertIn("7/refenced-9", objects)
            paused_q.side_effect = AssertionError(
                "open after refence must not call fingerprint paused_queue"
            )
            (watch / "switching").touch()
            engine.main("open")
            self.assertIn("7/open-9", objects)
            paused_q.side_effect = lambda p, *a, **k: p.setdefault(
                "_pending_delivery", {"q": ["since", ["new-task"]]}
            )
            engine.main("resume")
            self.assertEqual(len(act_calls), 1)
            self.assertIn("7/resuming", objects)
            self.assertIn("7/resumed", objects)
            del objects["7/resumed"]
            engine.os.environ["GITHUB_RUN_ID"] = "10"
            engine.main("refence")
            self.assertEqual(
                states, {cleanup: "PAUSED", "other": "PAUSED", "q": "PAUSED"}
            )
            (watch / "switching").touch()
            paused_q.side_effect = AssertionError(
                "open after refence must not call fingerprint paused_queue"
            )
            engine.main("open")
            paused_q.side_effect = None
            engine.main("resume")
            self.assertEqual(len(act_calls), 2)
            self.assertEqual(states[cleanup], "ENABLED")
            self.assertEqual(states["q"], "RUNNING")
            self.assertIn("7/resumed", objects)

    def test_resume_keeps_drive_jobs_paused_only_when_the_release_turned_drive_off(self):
        # Guards account deletion cleanup: it must resume without waking Drive jobs on an old worker.
        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import maintenance_revisions as revisions
            import production_maintenance as engine

        target = engine.cfg.PRODUCTION
        cleanup, bucket = target.cleanup, "maintenance-state"
        plan = {
            "bucket": bucket, "project": target.project, "run": "7", "sha": SHA,
            "candidate_api": "cand-api", "candidate_web": "cand-web",
            "notices": {name: name + "-notice-7" for name in revisions.SERVICES},
            "image": "image", "notice_account": "account", "fence": "true",
            "jobs": sorted(target.jobs), "queues": ["q"],
            "tags": {engine.API: {}, engine.WEB_SERVICE: {}},
            "prior": {**{"jobs/" + n: "ENABLED" for n in target.jobs}, "queues/q": "RUNNING"},
        }

        def resume(value, before=None):
            objects = {"replaying": json.dumps(plan)}
            states = {**dict.fromkeys(target.jobs, "PAUSED"), "q": "PAUSED", **(before or {})}

            def cloud(group, kind, action, *args):
                if action == "list":
                    return [{"name": n, "state": states[n]} for n in plan[kind]]
                self.assertEqual(action, "resume")
                states[args[0]] = "RUNNING" if kind == "queues" else "ENABLED"

            def activate(command, **_kwargs):
                states[cleanup] = "ENABLED"
                (Path(directory) / "maintenance-account-deletion-activation.json").write_text(
                    '{"status":"activated"}'
                )

            env = [] if value is None else [{"name": "DRIVE_WORK_DRAIN_ENABLED", "value": value}]
            with (
                tempfile.TemporaryDirectory() as directory,
                mock.patch.dict(
                    engine.os.environ, RUNNER_TEMP=directory, GITHUB_RUN_ID="8",
                    MAINTENANCE_RUN="7", MAINTENANCE_BUCKET=bucket, PROTOCOL_PYTHON="python",
                    ACCOUNT_DELETION_SCHEDULER_SERVICE_ACCOUNT_ID="account-deletion-cleanup",
                ),
                mock.patch.object(engine.cfg, "current", target),
                mock.patch.object(engine.cfg, "check_runner"),
                mock.patch.multiple(
                    engine, valid=mock.DEFAULT, review=mock.DEFAULT, poll_open=mock.DEFAULT,
                    verify_unrestored=mock.DEFAULT, verify_overdue=mock.DEFAULT,
                    paused_queue=mock.DEFAULT,
                ),
                mock.patch.object(engine, "retarget_drive") as retarget,
                mock.patch.object(engine, "read", side_effect=lambda _, key: objects[key]),
                mock.patch.object(engine, "candidate_receipt", side_effect=lambda lock: lock),
                mock.patch.object(
                    engine, "record",
                    side_effect=lambda v, phase: objects.update({"7/" + phase: json.dumps(v)}),
                ),
                mock.patch.object(engine, "cloud", side_effect=cloud),
                mock.patch.object(
                    engine.subprocess, "check_output",
                    side_effect=lambda *_a, **_k: "\n".join(engine.prefix(bucket) + k for k in objects),
                ),
                mock.patch.object(engine.subprocess, "run", side_effect=activate) as activated,
                mock.patch.object(revisions, "verify"),
                mock.patch.object(
                    revisions, "revision", return_value={"spec": {"containers": [{"env": env}]}}
                ),
            ):
                try:
                    engine.main("resume")
                except SystemExit:
                    self.assertNotIn("7/resumed", objects)
                    return None, states, activated.call_count
            self.assertEqual(json.loads(objects["7/resumed"])["prior"], plan["prior"])
            return retarget.call_count, states, activated.call_count

        calls, states, _ = resume("false")
        self.assertEqual(calls, 0)
        self.assertEqual({n for n in target.jobs if states[n] == "PAUSED"}, set(target.drive))
        self.assertEqual((states[cleanup], states["q"]), ("ENABLED", "RUNNING"))
        calls, states, _ = resume("true")
        self.assertEqual(calls, 1)
        self.assertNotIn("PAUSED", states.values())
        for value, before in ((None, None), ("", None), ("false", {"drive-work-sharing-prod": "ENABLED"})):
            self.assertEqual(resume(value, before)[::2], (None, 0))

    def test_uat_open_passes_reviewed_public_passkey_config_without_secret_manager(self):
        import sys

        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import maintenance_checks as checks
            import maintenance_target as cfg

        with (
            mock.patch.object(checks, "_vault_open", return_value=True),
            mock.patch.object(checks, "_probe", return_value=True),
            mock.patch.object(checks.subprocess, "run") as run,
        ):
            run.return_value = mock.Mock(returncode=0)
            with mock.patch.object(cfg, "current", cfg.UAT):
                checks.configure_hosts(())
                self.assertTrue(checks._open(checks.time.monotonic() + 60))
                uat_cmd = run.call_args[0][0]
                self.assertNotIn("--project", uat_cmd)
                self.assertIn("--ios-app-id", uat_cmd)
                self.assertIn("WVDK9JW99C.com.hushh.app", uat_cmd)
                self.assertIn("--android-package", uat_cmd)
                self.assertIn("com.hussh.app", uat_cmd)
                self.assertIn("--android-cert-fingerprints", uat_cmd)
            run.reset_mock()
            with mock.patch.object(cfg, "current", cfg.PRODUCTION):
                checks.configure_hosts(("stage",))
                self.assertTrue(checks._open(checks.time.monotonic() + 60))
                prod_cmd = run.call_args[0][0]
                self.assertIn("--project", prod_cmd)
                self.assertIn("hushh-pda", prod_cmd)
                self.assertNotIn("--ios-app-id", prod_cmd)

    def test_uat_recovery_admits_ops_only_descendant_engine_sha_while_production_stays_strict(
        self,
    ):
        import sys

        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import production_maintenance as maintenance

        next_sha = "b" * 40
        plan = {"main": SHA, "sha": SHA, "expires": maintenance.time.time() + 600}
        env = {
            "GITHUB_RUN_ATTEMPT": "1",
            "APPLICATION_SHA": next_sha,
            "GITHUB_SHA": SHA,
        }
        with mock.patch.dict(maintenance.os.environ, env):
            with mock.patch.object(maintenance.cfg, "current", maintenance.cfg.PRODUCTION):
                with self.assertRaisesRegex(SystemExit, "source or attempt"):
                    maintenance.valid(plan, "open")
            with mock.patch.object(maintenance.cfg, "current", maintenance.cfg.UAT):
                for phase in ("close", "replay", "promote"):
                    with self.assertRaisesRegex(SystemExit, "source or attempt"):
                        maintenance.valid(plan, phase)
                with mock.patch.object(maintenance.subprocess, "run") as git:
                    git.side_effect = [
                        mock.Mock(returncode=0),
                        mock.Mock(
                            returncode=0,
                            stdout="scripts/ops/maintenance_checks.py\nscripts/ci/test_production_verification.py\n",
                        ),
                    ]
                    maintenance.valid(plan, "open")
                    git.side_effect = [
                        mock.Mock(returncode=0),
                        mock.Mock(
                            returncode=0,
                            stdout="consent-protocol/server.py\n",
                        ),
                    ]
                    with self.assertRaisesRegex(SystemExit, "source ancestry"):
                        maintenance.valid(plan, "open")
                    git.side_effect = [
                        mock.Mock(returncode=1),
                        mock.Mock(
                            returncode=0,
                            stdout="scripts/ops/maintenance_checks.py\n",
                        ),
                    ]
                    with self.assertRaisesRegex(SystemExit, "source ancestry"):
                        maintenance.valid(plan, "open")

    def test_uat_recovery_rejects_moving_app_file_into_scripts_ops(self):
        import os
        import subprocess as sp
        import sys
        import tempfile

        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import production_maintenance as maintenance

        with tempfile.TemporaryDirectory() as tmp:
            def run_git(*args):
                return sp.run(
                    ["git", *args],
                    cwd=tmp,
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()

            run_git("init", "-q")
            run_git("config", "user.email", "test@example.com")
            run_git("config", "user.name", "Test")
            app_dir = Path(tmp) / "consent-protocol"
            ops_dir = Path(tmp) / "scripts" / "ops"
            app_dir.mkdir(parents=True)
            ops_dir.mkdir(parents=True)
            (app_dir / "moved.py").write_text("VALUE = 1\n" * 20, encoding="utf-8")
            run_git("add", ".")
            run_git("commit", "-q", "-m", "base")
            base_sha = run_git("rev-parse", "HEAD")

            run_git("mv", "consent-protocol/moved.py", "scripts/ops/moved.py")
            run_git("commit", "-q", "-m", "move app file into scripts/ops")
            next_sha = run_git("rev-parse", "HEAD")

            plan = {"main": base_sha, "sha": base_sha, "expires": maintenance.time.time() + 600}
            env = {
                "GITHUB_RUN_ATTEMPT": "1",
                "APPLICATION_SHA": next_sha,
                "GITHUB_SHA": base_sha,
            }
            orig_cwd = os.getcwd()
            try:
                os.chdir(tmp)
                with mock.patch.dict(maintenance.os.environ, env):
                    with mock.patch.object(maintenance.cfg, "current", maintenance.cfg.UAT):
                        with self.assertRaisesRegex(SystemExit, "source ancestry"):
                            maintenance.valid(plan, "open")
            finally:
                os.chdir(orig_cwd)

    def test_overdue_task_delivery_uses_cloud_tasks_attempt_response_log_schema(self):
        import hashlib
        import sys

        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import maintenance_tasks as tasks
            import production_maintenance as maintenance

        task_name = "projects/hushh-pda-uat/locations/us-central1/queues/hussh-sandbox-schedules/tasks/drill3-health-probe-53033114699"
        due_key = hashlib.sha256(b"drill3-health-probe-53033114699").hexdigest()
        real_row = {
            "jsonPayload": {
                "@type": "type.googleapis.com/google.cloud.tasks.logging.v1.TaskActivityLog",
                "attemptResponseLog": {
                    "dispatchCount": "1",
                    "responseCount": "1",
                    "status": "OK",
                },
                "task": task_name,
            }
        }
        failed_row = {
            "jsonPayload": {
                "@type": "type.googleapis.com/google.cloud.tasks.logging.v1.TaskActivityLog",
                "attemptResponseLog": {
                    "dispatchCount": "1",
                    "responseCount": "1",
                    "status": "UNAVAILABLE",
                },
                "task": task_name,
            }
        }

        queries = []

        def fake_cloud(*args):
            if args[:2] == ("logging", "read"):
                queries.append(args[2])
                return [failed_row, real_row]
            if args[:2] == ("tasks", "list"):
                return []
            raise AssertionError(f"unexpected cloud call: {args}")

        plan = {
            "_pending_delivery": {
                "hussh-sandbox-schedules": ["2026-12-31T20:41:04+00:00", [due_key]]
            }
        }
        with mock.patch.object(maintenance, "cloud", side_effect=fake_cloud):
            tasks.verify_overdue(plan)
        self.assertEqual(plan["overdue_delivered"], {"hussh-sandbox-schedules": 1})
        self.assertNotIn("_pending_delivery", plan)
        self.assertEqual(len(queries), 1)
        self.assertIn("jsonPayload.attemptResponseLog:*", queries[0])
        self.assertNotIn("jsonPayload.attemptResponse:*", queries[0])

        def duplicate_ok_cloud(*args):
            if args[:2] == ("logging", "read"):
                return [real_row, real_row]
            if args[:2] == ("tasks", "list"):
                return []
            if args[:3] == ("tasks", "queues", "pause"):
                return {}
            raise AssertionError(f"unexpected cloud call: {args}")

        dup_plan = {
            "_pending_delivery": {
                "hussh-sandbox-schedules": ["2026-12-31T20:41:04+00:00", [due_key]]
            }
        }
        with mock.patch.object(maintenance, "cloud", side_effect=duplicate_ok_cloud):
            with self.assertRaisesRegex(
                SystemExit, "repeated successful overdue task delivery"
            ):
                tasks.verify_overdue(dup_plan)

    def test_production_target_pins_jobs_queues_and_supports_preflight_and_continue(self):
        import json
        import os
        import sys
        import tempfile

        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import maintenance_target as cfg
            import production_maintenance as maintenance

        self.assertEqual(
            cfg.PRODUCTION.jobs,
            frozenset(
                {
                    "drive-work-drain-prod",
                    "drive-work-suggestions-prod",
                    "drive-work-sharing-prod",
                    "account-deletion-cleanup-production",
                    "protected-configuration-health",
                    "gmail-personal-information-request-monitor-production",
                }
            ),
        )
        self.assertEqual(cfg.PRODUCTION.queues, frozenset({"hussh-sandbox-schedules"}))

        # Validate dispatch routing: maintenance_preflight -> maintenance-control,
        # while maintenance_continue shares the exact same deploy-job live contract as maintenance_261219.
        valid_defaults = {
            **verify.VERIFY_DEFAULTS,
            "sha": SHA,
        }
        live_maintenance = {
            **valid_defaults,
            "scope": "all",
            "run_predeploy_backup_job": "true",
            "traffic_posture": "live",
            "promote_dark_train": "true",
            "drive_live_mode": "disable",
        }
        with tempfile.TemporaryDirectory() as hold_dir:
            clear_hold = Path(hold_dir) / "hold.json"
            clear_hold.write_text('{"active": false}\n', encoding="utf-8")
            active_hold = Path(hold_dir) / "active-hold.json"
            active_hold.write_text('{"active": true}\n', encoding="utf-8")
            with mock.patch.dict(os.environ, {"GITHUB_RUN_ATTEMPT": "1"}):
                self.assertEqual(
                    verify.validate_dispatch(
                        {**valid_defaults, "operation": "maintenance_preflight"},
                        event_name="workflow_dispatch",
                        ref="refs/heads/main",
                        repository=verify.REPOSITORY,
                    ),
                    "maintenance_preflight",
                )
                self.assertEqual(
                    verify.validate_dispatch(
                        {**live_maintenance, "operation": "maintenance_continue"},
                        event_name="workflow_dispatch",
                        ref="refs/heads/main",
                        repository=verify.REPOSITORY,
                        hold_path=clear_hold,
                    ),
                    "deploy",
                )
                with self.assertRaisesRegex(verify.VerificationError, "dark_stage_hold_active"):
                    verify.validate_dispatch(
                        {**live_maintenance, "operation": "maintenance_continue"},
                        event_name="workflow_dispatch",
                        ref="refs/heads/main",
                        repository=verify.REPOSITORY,
                        hold_path=active_hold,
                    )
                with self.assertRaisesRegex(verify.VerificationError, "maintenance_dispatch_invalid"):
                    verify.validate_dispatch(
                        {**valid_defaults, "operation": "maintenance_continue"},
                        event_name="workflow_dispatch",
                        ref="refs/heads/main",
                        repository=verify.REPOSITORY,
                        hold_path=clear_hold,
                    )

        # Verify preflight runs strictly read-only with zero mutations, pauses, or backups.
        window = {
            "main": SHA,
            "sha": SHA,
            "expires": maintenance.time.time() + 3600,
            "drain_seconds": 3900,
            "api": "consent-protocol-00001-abc",
            "web": "hushh-webapp-00001-abc",
            "stage": "consent-protocol-00002-stg",
            "jobs": sorted(cfg.PRODUCTION.jobs),
            "queues": sorted(cfg.PRODUCTION.queues),
            "image": "gcr.io/hushh-pda/maintenance-responder@" + "sha256:" + "a" * 64,
            "notice_account": "maintenance-notice-prod@hushh-pda.iam.gserviceaccount.com",
            "settings": {
                "consent-protocol": "1" * 64,
                "hushh-webapp": "2" * 64,
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            env = {
                "GITHUB_RUN_ID": "99001",
                "GITHUB_RUN_ATTEMPT": "1",
                "GITHUB_SHA": SHA,
                "APPLICATION_SHA": SHA,
                "MAINTENANCE_BUCKET": "hushh-pda-maintenance-state",
                "MAINTENANCE_ENVIRONMENT": "production",
                "RUNNER_TEMP": tmp,
                "WINDOW": json.dumps(window),
                "PRIOR_API": window["api"],
                "PRIOR_WEB": window["web"],
                "PREVIOUS_ACTIVE": "false",
                "ACTIVE": "false",
                "STAGED": "false",
                "FENCE": "true",
            }
            with (
                _release_version_fixture("26.12.19"),
                mock.patch.object(cfg, "current", cfg.PRODUCTION),
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(maintenance, "unlocked") as unlocked,
                mock.patch.object(maintenance, "inventory") as inv,
                mock.patch.object(maintenance, "maintenance_database") as mdb,
                mock.patch.object(maintenance, "preflight_database") as pf_db,
                mock.patch.object(maintenance, "preflight_monitoring") as pf_mon,
                mock.patch.object(maintenance, "preflight_tasks") as pf_tasks,
                mock.patch.object(maintenance, "restore_audit") as r_audit,
                mock.patch.object(maintenance, "check_clients") as chk_cli,
                mock.patch.object(maintenance, "backup") as mk_backup,
                mock.patch.object(maintenance, "review") as mk_review,
                mock.patch.object(maintenance, "record") as mk_record,
                mock.patch("maintenance_revisions.prepare") as rev_prep,
                mock.patch("maintenance_revisions.probe_tags", return_value=("stage",)) as rev_tags,
                mock.patch("maintenance_revisions.reset_templates") as rev_reset,
                mock.patch("maintenance_revisions.application", return_value={"metadata": {"annotations": {}}}),
            ):
                mdb.return_value.__enter__.return_value = {}
                maintenance.main("preflight")
                unlocked.assert_called_once()
                inv.assert_called_once()
                rev_prep.assert_called_once()
                rev_tags.assert_called_once()
                pf_db.assert_called_once()
                pf_mon.assert_called_once()
                pf_tasks.assert_called_once()
                r_audit.assert_called_once()
                chk_cli.assert_called_once()
                mk_backup.assert_not_called()
                mk_review.assert_not_called()
                mk_record.assert_not_called()
                rev_reset.assert_not_called()

            with (
                _release_version_fixture("27.1.1"),
                mock.patch.object(cfg, "current", cfg.PRODUCTION),
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(maintenance, "unlocked"),
                self.assertRaisesRegex(SystemExit, "Maintenance blocked: release version"),
            ):
                maintenance.main("preflight")

            # Real read-only prepare + check_clients when deployer SA appears in 24h audit log
            # (reproduces UAT run 53076913972 KeyError: 'templates').
            def fake_prepare(plan_obj):
                plan_obj["tags"] = {"consent-protocol": {"stage": window["stage"]}, "hushh-webapp": {}}
                plan_obj["templates"] = {"consent-protocol": window["api"], "hushh-webapp": window["web"]}
                plan_obj["notices"] = {
                    "consent-protocol": "consent-protocol-notice-99001",
                    "hushh-webapp": "hushh-webapp-notice-99001",
                }
                return {}

            ready_services = {
                "consent-protocol": {
                    "metadata": {"name": "consent-protocol", "generation": 5},
                    "spec": {"template": {"metadata": {"name": window["api"]}}},
                    "status": {
                        "observedGeneration": 5,
                        "latestCreatedRevisionName": window["api"],
                        "latestReadyRevisionName": window["api"],
                        "conditions": [{"type": "Ready", "status": "True"}],
                        "traffic": [
                            {"revisionName": window["api"], "percent": 100},
                            {"revisionName": window["stage"], "tag": "stage"},
                        ],
                    },
                },
                "hushh-webapp": {
                    "metadata": {"name": "hushh-webapp", "generation": 3},
                    "spec": {"template": {"metadata": {"name": window["web"]}}},
                    "status": {
                        "observedGeneration": 3,
                        "latestCreatedRevisionName": window["web"],
                        "latestReadyRevisionName": window["web"],
                        "conditions": [{"type": "Ready", "status": "True"}],
                        "traffic": [{"revisionName": window["web"], "percent": 100}],
                    },
                },
            }
            now_iso = maintenance.time.strftime("%Y-%m-%dT%H:%M:%SZ", maintenance.time.gmtime())
            deployer_audit = [
                {
                    "logName": f"projects/{cfg.PRODUCTION.project}/logs/cloudaudit.googleapis.com%2Factivity",
                    "timestamp": now_iso,
                    "resource": {
                        "type": "cloudsql_database",
                        "labels": {
                            "database_id": f"{cfg.PRODUCTION.project}:{cfg.PRODUCTION.instance}",
                        },
                    },
                    "protoPayload": {
                        "methodName": "cloudsql.instances.connect",
                        "authenticationInfo": {"principalEmail": principal},
                    },
                }
                for principal in (cfg.PRODUCTION.runtime_account, cfg.PRODUCTION.deployer_account)
            ]
            with (
                _release_version_fixture("26.12.19"),
                mock.patch.object(cfg, "current", cfg.PRODUCTION),
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(maintenance, "unlocked"),
                mock.patch.object(maintenance, "inventory"),
                mock.patch.object(maintenance, "maintenance_database") as mdb2,
                mock.patch.object(maintenance, "preflight_database"),
                mock.patch.object(maintenance, "preflight_monitoring"),
                mock.patch.object(maintenance, "preflight_tasks"),
                mock.patch.object(maintenance, "restore_audit"),
                mock.patch.object(maintenance, "cloud", return_value=deployer_audit),
                mock.patch("maintenance_revisions.prepare", side_effect=fake_prepare) as rev_prep2,
                mock.patch("maintenance_revisions.service", side_effect=lambda name: ready_services[name]),
                mock.patch("maintenance_revisions.reset_templates") as rev_reset2,
                mock.patch("maintenance_revisions.application", return_value={"metadata": {"annotations": {}}}),
            ):
                mdb2.return_value.__enter__.return_value = {}
                maintenance.main("preflight")
                rev_prep2.assert_called_once()
                rev_reset2.assert_not_called()

        # Verify continue_plan reads only the two pinned digests and continue recovers cleanly.
        locked_plan = {
            **window,
            "run": "77001",
            "bucket": "hushh-pda-maintenance-state",
            "project": "hushh-pda",
            "fence": "true",
            "previous_drive_active": "false",
            "notices": {
                "consent-protocol": "consent-protocol-notice-77001",
                "hushh-webapp": "hushh-webapp-notice-77001",
            },
            "tags": {"consent-protocol": {}, "hushh-webapp": {}},
            "continue_spec": {
                "api_image": "gcr.io/hushh-pda/consent-protocol@sha256:" + "b" * 64,
                "web_image": "gcr.io/hushh-pda/hushh-webapp@sha256:" + "c" * 64,
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "maintenance-vault").mkdir(parents=True, exist_ok=True)
            spec_out = Path(tmp) / "continue-spec.json"
            cont_env = {
                "GITHUB_RUN_ID": "77099",
                "GITHUB_RUN_ATTEMPT": "1",
                "GITHUB_SHA": SHA,
                "APPLICATION_SHA": SHA,
                "MAINTENANCE_RUN": "77001",
                "MAINTENANCE_BUCKET": "hushh-pda-maintenance-state",
                "MAINTENANCE_ENVIRONMENT": "production",
                "RUNNER_TEMP": tmp,
                "CONTINUE_SPEC_OUT": str(spec_out),
            }
            with (
                mock.patch.object(cfg, "current", cfg.PRODUCTION),
                mock.patch.dict(os.environ, cont_env, clear=False),
                mock.patch.object(maintenance, "read", return_value=json.dumps(locked_plan)),
                mock.patch.object(maintenance, "verify_unrestored") as vunr,
                mock.patch.object(maintenance, "configure_hosts"),
                mock.patch("maintenance_revisions.probe_tags", return_value=()),
                mock.patch.object(
                    maintenance.subprocess,
                    "check_output",
                    return_value="gs://hushh-pda-maintenance-state/maintenance/26.12.19/77001/closed\n",
                ),
            ):
                maintenance.main("continue_plan")
                loaded = json.loads(spec_out.read_text())
                self.assertEqual(loaded["run"], "77001")
                self.assertEqual(loaded["api"], window["api"])
                self.assertEqual(loaded["web"], window["web"])
                self.assertEqual(loaded["api_image"], locked_plan["continue_spec"]["api_image"])
                self.assertEqual(loaded["web_image"], locked_plan["continue_spec"]["web_image"])
                vunr.assert_called_once()

            with (
                mock.patch.object(cfg, "current", cfg.PRODUCTION),
                mock.patch.dict(os.environ, cont_env, clear=False),
                mock.patch.object(maintenance, "read", return_value=json.dumps(locked_plan)),
                mock.patch.object(maintenance, "verify_unrestored") as vunr,
                mock.patch.object(maintenance, "configure_hosts"),
                mock.patch.object(maintenance, "inventory") as inv,
                mock.patch.object(maintenance, "review") as rev,
                mock.patch.object(maintenance, "poll_closed") as pclosed,
                mock.patch.object(maintenance, "maintenance_database") as mdb,
                mock.patch.object(maintenance, "idle_database") as idledb,
                mock.patch.object(maintenance, "start_watch") as swatch,
                mock.patch.object(maintenance, "check_watch"),
                mock.patch.object(maintenance, "backup") as mk_backup,
                mock.patch.object(maintenance, "record") as mk_record,
                mock.patch("maintenance_revisions.verify") as rver,
                mock.patch("maintenance_revisions.find_leftovers", return_value=[]),
                mock.patch("maintenance_revisions.retire_leftovers") as rretire,
                mock.patch("maintenance_revisions.probe_tags", return_value=()),
                mock.patch.object(
                    maintenance.subprocess,
                    "check_output",
                    return_value="gs://hushh-pda-maintenance-state/maintenance/26.12.19/77001/closed\n",
                ),
            ):
                mdb.return_value.__enter__.return_value = {"PGHOST": "127.0.0.1"}
                maintenance.main("continue")
                vunr.assert_called()
                rev.assert_called_once_with(
                    locked_plan,
                    "continue",
                    "consent-protocol-notice-77001",
                    "hushh-webapp-notice-77001",
                )
                rver.assert_called_with(locked_plan, "closed", probe=False, allow_candidate_tag=True)
                rretire.assert_not_called()
                pclosed.assert_called_once()
                idledb.assert_called_once_with(3900)
                swatch.assert_called_once()
                mk_backup.assert_not_called()
                mk_record.assert_not_called()

            # Must refuse continue once candidate receipt exists (forces maintenance_open instead).
            with (
                mock.patch.object(cfg, "current", cfg.PRODUCTION),
                mock.patch.dict(os.environ, cont_env, clear=False),
                mock.patch.object(maintenance, "read", return_value=json.dumps(locked_plan)),
                mock.patch.object(maintenance, "verify_unrestored"),
                mock.patch.object(maintenance, "configure_hosts"),
                mock.patch("maintenance_revisions.probe_tags", return_value=()),
                mock.patch.object(
                    maintenance.subprocess,
                    "check_output",
                    return_value="gs://hushh-pda-maintenance-state/maintenance/26.12.19/77001/candidate\n",
                ),
            ):
                with self.assertRaisesRegex(SystemExit, "candidate already exists"):
                    maintenance.main("continue")

    def test_real_verify_and_ensure_probe_handle_post_failure_routes_and_reject_drift(self):
        import json
        import os
        import sys
        import tempfile

        with mock.patch.object(
            sys, "path", [str(SOURCE.parents[1] / "ops"), *sys.path]
        ):
            import maintenance_revisions as revisions
            import maintenance_target as cfg
            import production_maintenance as maintenance

        base_plan = {
            "run": "88001",
            "bucket": "hushh-pda-maintenance-state",
            "project": "hushh-pda",
            "sha": SHA,
            "main": SHA,
            "drain_seconds": 3900,
            "api": "consent-protocol-00001-old",
            "web": "hushh-webapp-00001-old",
            "stage": "consent-protocol-00002-stg",
            "fence": "false",
            "previous_drive_active": "false",
            "jobs": sorted(cfg.PRODUCTION.jobs),
            "queues": sorted(cfg.PRODUCTION.queues),
            "image": "gcr.io/hushh-pda/maintenance-responder@" + DIGEST,
            "notice_account": "maintenance-notice-prod@hushh-pda.iam.gserviceaccount.com",
            "notices": {
                "consent-protocol": "consent-protocol-notice-88001",
                "hushh-webapp": "hushh-webapp-notice-88001",
            },
            "tags": {
                "consent-protocol": {"stage": "consent-protocol-00002-stg"},
                "hushh-webapp": {"stage": "hushh-webapp-00002-stg"},
            },
        }

        def make_rev(svc, name, *, sha=SHA, run="88001"):
            return {
                "metadata": {
                    "name": name,
                    "labels": {
                        "serving.knative.dev/service": svc,
                        "deploy-sha": sha,
                        "github-run-id": run,
                    },
                },
                "spec": {
                    "serviceAccountName": f"{svc}-runtime@hushh-pda.iam.gserviceaccount.com"
                },
                "status": {
                    "imageDigest": f"gcr.io/hushh-pda/{svc}@{DIGEST}",
                    "conditions": [{"type": "Ready", "status": "True"}],
                },
            }

        def make_svc(svc, traffic, latest):
            return {
                "metadata": {"name": svc, "resourceVersion": "42"},
                "spec": {"template": {"metadata": {"name": latest}}},
                "status": {"latestCreatedRevisionName": latest, "traffic": traffic},
            }

        # 1. Failure after migration: notices only, no candidate tag yet.
        # 2. Failure after backend deploy: API already carries account-deletion-88001 at 0% on rev1.
        # 3. Failure after frontend deploy: API has account-deletion-88001 on rev1, web has unrouted rev1.
        scenarios = {
            "after_migration": (
                [
                    {"revisionName": "consent-protocol-notice-88001", "percent": 100},
                    {"revisionName": "consent-protocol-notice-88001", "percent": 0, "tag": "stage"},
                ],
                "consent-protocol-baseline-88001",
                "hushh-webapp-baseline-88001",
                False,
            ),
            "after_backend_deploy": (
                [
                    {"revisionName": "consent-protocol-notice-88001", "percent": 100},
                    {"revisionName": "consent-protocol-notice-88001", "percent": 0, "tag": "stage"},
                    {
                        "revisionName": "consent-protocol-00010-attempt1",
                        "percent": 0,
                        "tag": "account-deletion-88001",
                    },
                ],
                "consent-protocol-00010-attempt1",
                "hushh-webapp-baseline-88001",
                True,
            ),
            "after_frontend_deploy": (
                [
                    {"revisionName": "consent-protocol-notice-88001", "percent": 100},
                    {"revisionName": "consent-protocol-notice-88001", "percent": 0, "tag": "stage"},
                    {
                        "revisionName": "consent-protocol-00010-attempt1",
                        "percent": 0,
                        "tag": "account-deletion-88001",
                    },
                ],
                "consent-protocol-00010-attempt1",
                "hushh-webapp-00010-attempt1",
                True,
            ),
        }

        for label, (api_traffic, api_latest, web_latest, has_prior_tag) in scenarios.items():
            with self.subTest(scenario=label):
                web_traffic = [
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 100},
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 0, "tag": "stage"},
                ]
                state = {
                    "consent-protocol": make_svc("consent-protocol", list(api_traffic), api_latest),
                    "hushh-webapp": make_svc("hushh-webapp", list(web_traffic), web_latest),
                }
                rev_map = {
                    ("consent-protocol", "consent-protocol-00010-attempt1"): make_rev(
                        "consent-protocol", "consent-protocol-00010-attempt1"
                    ),
                    ("consent-protocol", "consent-protocol-00011-attempt2"): make_rev(
                        "consent-protocol", "consent-protocol-00011-attempt2"
                    ),
                }
                moved = []

                def fake_replace(current, _template, active, tags):
                    svc_name = current["metadata"]["name"]
                    moved.append((svc_name, active, dict(tags)))
                    rows = [{"revisionName": active, "percent": 100}]
                    rows.extend({"tag": k, "revisionName": v, "percent": 0} for k, v in tags.items())
                    state[svc_name] = make_svc(svc_name, rows, "consent-protocol-00011-attempt2")

                with (
                    mock.patch.object(cfg, "current", cfg.PRODUCTION),
                    mock.patch.object(revisions, "service", side_effect=lambda name: state[name]),
                    mock.patch.object(revisions, "revision", side_effect=lambda s, r: rev_map[(s, r)]),
                    mock.patch.object(revisions, "replace_with_retry", side_effect=fake_replace),
                ):
                    if has_prior_tag:
                        with self.assertRaisesRegex(SystemExit, "traffic or tag drift"):
                            revisions.verify(base_plan, "closed", probe=False, allow_candidate_tag=False)
                    # Real verify accepts the exact locked post-failure route state.
                    revisions.verify(base_plan, "closed", probe=False, allow_candidate_tag=True)
                    # Real ensure_probe attaches or moves account-deletion-88001 to attempt 2.
                    plan_with_new = {
                        **base_plan,
                        "candidate_api": "consent-protocol-00011-attempt2",
                    }
                    revisions.ensure_probe(plan_with_new)
                    self.assertEqual(len(moved), 1)
                    self.assertEqual(
                        moved[0][2]["account-deletion-88001"],
                        "consent-protocol-00011-attempt2",
                    )

        # Negative controls: wrong SHA, wrong run ID, unexpected API tag, web tag, or non-zero traffic MUST fail closed.
        bad_cases = [
            (
                "wrong_sha",
                [
                    {"revisionName": "consent-protocol-notice-88001", "percent": 100},
                    {"revisionName": "consent-protocol-notice-88001", "percent": 0, "tag": "stage"},
                    {"revisionName": "consent-protocol-badsha", "percent": 0, "tag": "account-deletion-88001"},
                ],
                [
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 100},
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 0, "tag": "stage"},
                ],
                {("consent-protocol", "consent-protocol-badsha"): make_rev("consent-protocol", "consent-protocol-badsha", sha="0" * 40)},
            ),
            (
                "wrong_run",
                [
                    {"revisionName": "consent-protocol-notice-88001", "percent": 100},
                    {"revisionName": "consent-protocol-notice-88001", "percent": 0, "tag": "stage"},
                    {"revisionName": "consent-protocol-badrun", "percent": 0, "tag": "account-deletion-88001"},
                ],
                [
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 100},
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 0, "tag": "stage"},
                ],
                {("consent-protocol", "consent-protocol-badrun"): make_rev("consent-protocol", "consent-protocol-badrun", run="99999")},
            ),
            (
                "unexpected_api_tag",
                [
                    {"revisionName": "consent-protocol-notice-88001", "percent": 100},
                    {"revisionName": "consent-protocol-notice-88001", "percent": 0, "tag": "stage"},
                    {"revisionName": "consent-protocol-00010-attempt1", "percent": 0, "tag": "rogue-tag"},
                ],
                [
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 100},
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 0, "tag": "stage"},
                ],
                {("consent-protocol", "consent-protocol-00010-attempt1"): make_rev("consent-protocol", "consent-protocol-00010-attempt1")},
            ),
            (
                "extra_web_tag",
                [
                    {"revisionName": "consent-protocol-notice-88001", "percent": 100},
                    {"revisionName": "consent-protocol-notice-88001", "percent": 0, "tag": "stage"},
                ],
                [
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 100},
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 0, "tag": "stage"},
                    {"revisionName": "hushh-webapp-00010-attempt1", "percent": 0, "tag": "account-deletion-88001"},
                ],
                {},
            ),
            (
                "nonzero_candidate_traffic",
                [
                    {"revisionName": "consent-protocol-notice-88001", "percent": 90},
                    {"revisionName": "consent-protocol-00010-attempt1", "percent": 10, "tag": "account-deletion-88001"},
                    {"revisionName": "consent-protocol-notice-88001", "percent": 0, "tag": "stage"},
                ],
                [
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 100},
                    {"revisionName": "hushh-webapp-notice-88001", "percent": 0, "tag": "stage"},
                ],
                {("consent-protocol", "consent-protocol-00010-attempt1"): make_rev("consent-protocol", "consent-protocol-00010-attempt1")},
            ),
        ]
        for case_name, api_t, web_t, revs in bad_cases:
            with self.subTest(bad_case=case_name):
                state = {
                    "consent-protocol": make_svc("consent-protocol", api_t, "consent-protocol-00010-attempt1"),
                    "hushh-webapp": make_svc("hushh-webapp", web_t, "hushh-webapp-baseline-88001"),
                }
                with (
                    mock.patch.object(cfg, "current", cfg.PRODUCTION),
                    mock.patch.object(revisions, "service", side_effect=lambda name: state[name]),
                    mock.patch.object(revisions, "revision", side_effect=lambda s, r: revs[(s, r)]),
                ):
                    with self.assertRaises(SystemExit):
                        revisions.verify(base_plan, "closed", probe=False, allow_candidate_tag=True)
                    with self.assertRaises(SystemExit):
                        revisions.ensure_probe({**base_plan, "candidate_api": "consent-protocol-00011-attempt2"})

        # Verify UAT stop_after=staged persists rehearsal_images so post-tag retry rehearsal works.
        uat_window = {
            "main": SHA,
            "sha": SHA,
            "expires": maintenance.time.time() + 3600,
            "drain_seconds": 600,
            "api": "consent-protocol-00001-uat",
            "web": "hushh-webapp-00001-uat",
            "jobs": sorted(cfg.UAT.jobs),
            "queues": sorted(cfg.UAT.queues),
            "image": "gcr.io/hushh-pda-uat/maintenance-responder@" + DIGEST,
            "notice_account": "maintenance-notice-uat@hushh-pda-uat.iam.gserviceaccount.com",
            "settings": {"consent-protocol": "1" * 64, "hushh-webapp": "2" * 64},
            "candidate_images": {
                "consent-protocol": "gcr.io/hushh-pda-uat/consent-protocol@" + DIGEST,
                "hushh-webapp": "gcr.io/hushh-pda-uat/hushh-webapp@" + DIGEST,
            },
        }
        recorded = {}
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "maintenance-vault").mkdir(parents=True, exist_ok=True)
            uat_env = {
                "GITHUB_RUN_ID": "89001",
                "GITHUB_RUN_ATTEMPT": "1",
                "GITHUB_SHA": SHA,
                "APPLICATION_SHA": SHA,
                "MAINTENANCE_BUCKET": cfg.UAT.bucket,
                "MAINTENANCE_ENVIRONMENT": "uat",
                "RUNNER_TEMP": tmp,
                "WINDOW": json.dumps(uat_window),
                "PRIOR_API": uat_window["api"],
                "PRIOR_WEB": uat_window["web"],
                "PREVIOUS_ACTIVE": "false",
                "ACTIVE": "false",
                "STAGED": "false",
                "FENCE": "true",
                "STOP_AFTER": "staged",
            }
            with (
                _release_version_fixture("26.12.19"),
                mock.patch.object(cfg, "current", cfg.UAT),
                mock.patch.dict(os.environ, uat_env, clear=False),
                mock.patch.multiple(
                    maintenance,
                    unlocked=mock.DEFAULT,
                    inventory=mock.DEFAULT,
                    maintenance_database=mock.MagicMock(),
                    preflight_database=mock.DEFAULT,
                    preflight_monitoring=mock.DEFAULT,
                    preflight_tasks=mock.DEFAULT,
                    restore_audit=mock.DEFAULT,
                    check_clients=mock.DEFAULT,
                    review=mock.DEFAULT,
                    backup=mock.MagicMock(return_value={"id": "b1"}),
                    record=mock.MagicMock(
                        side_effect=lambda p, ph: recorded.setdefault(ph, dict(p))
                    ),
                    start_watch=mock.DEFAULT,
                    snapshot_instances=mock.DEFAULT,
                    valid=mock.DEFAULT,
                    poll_closed=mock.DEFAULT,
                    check_watch=mock.DEFAULT,
                ),
                mock.patch.multiple(
                    revisions,
                    prepare=mock.MagicMock(return_value={}),
                    probe_tags=mock.MagicMock(return_value=()),
                    application=mock.MagicMock(return_value={"metadata": {"annotations": {}}}),
                    reset_templates=mock.DEFAULT,
                    verify_prepared=mock.DEFAULT,
                    switch=mock.DEFAULT,
                    verify=mock.DEFAULT,
                ),
            ):
                maintenance.maintenance_database.return_value.__enter__.return_value = {}
                maintenance.main("close")
                self.assertEqual(recorded["closed"]["rehearsal_images"], uat_window["candidate_images"])

    def test_end_to_end_real_scripts_against_shared_fake_cloud_run_state(self):
        import importlib.util
        import json
        import os
        import sys
        import tempfile

        root = SOURCE.parents[2]
        with mock.patch.object(
            sys,
            "path",
            [str(root / "scripts/ops"), str(root / "deploy/phone"), str(root / "scripts/ci"), *sys.path],
        ):
            import maintenance_revisions as revisions
            import maintenance_target as cfg
            import production_maintenance as maintenance
            import revision_qualification as phone_qual

            cap_spec = importlib.util.spec_from_file_location(
                "runtime_capacity_budget_e2e", root / "scripts/ci/runtime-capacity-budget.py"
            )
            assert cap_spec and cap_spec.loader
            cap = importlib.util.module_from_spec(cap_spec)
            cap_spec.loader.exec_module(cap)

        old_sha = "8ad5c7d4e86d38f8876633a4213a88c0e4abba63"
        rb_sha = "7" * 40
        new_main = "9" * 40
        old_img = "gcr.io/hushh-pda/consent-protocol@sha256:" + "1" * 64
        rb_img = "gcr.io/hushh-pda/consent-protocol@sha256:" + "2" * 64
        cand_img = "gcr.io/hushh-pda/consent-protocol@sha256:" + "3" * 64
        web_img = "gcr.io/hushh-pda/hushh-webapp@sha256:" + "4" * 64
        notice_img = "gcr.io/hushh-pda/maintenance-responder@sha256:" + "5" * 64
        run_id = "88100"
        notice_api = f"consent-protocol-notice-{run_id}"
        notice_web = f"hushh-webapp-notice-{run_id}"
        old_api = "consent-protocol-00001-old"
        old_web = "hushh-webapp-00001-old"
        stage_api = "consent-protocol-00002-stg"
        stage_web = "hushh-webapp-00002-stg"
        cand1_api = "consent-protocol-00010-c1"
        cand2_api = "consent-protocol-00011-c2"
        rb_rev_name = "consent-protocol-00009-rb"
        db_conn = "hushh-pda:us-central1:hushh-vault-db"
        cap_settings = json.loads((root / "config/runtime-capacity.json").read_text())["environments"][
            "production"
        ]["services"]["consent-protocol"]

        def app_rev(svc, name, *, sha, img, run, source="deploy-production", created="2026-12-31T00:00:00Z"):
            env = [
                {"name": "HUSHH_DEPLOY_ENV", "value": "production"},
                {"name": "ENVIRONMENT", "value": "production"},
                {"name": "GOOGLE_CLOUD_PROJECT", "value": "hushh-pda"},
                {"name": "HUSHH_DEPLOY_SOURCE", "value": source},
                {"name": "HUSHH_DEPLOY_SHA", "value": sha},
                {"name": "HUSHH_DEPLOY_RUN_ID", "value": run},
                {"name": "DB_POOL_MAX_SIZE", "value": "4"},
                {"name": "DB_SQLALCHEMY_POOL_SIZE", "value": "3"},
                {"name": "DB_SQLALCHEMY_MAX_OVERFLOW", "value": "0"},
                {"name": "WEB_CONCURRENCY", "value": "2"},
                {"name": "ACCOUNT_GENERATION_ADMISSION_ENABLED", "value": "false"},
            ]
            if source == "deploy-production-phone-rollback":
                env.extend(
                    [
                        {"name": "AUTH_PHONE_RECOVERY_ENABLED", "value": "false"},
                        {"name": "WORKOS_SSO_ENABLED", "value": "false"},
                    ]
                )
            return {
                "metadata": {
                    "name": name,
                    "creationTimestamp": created,
                    "labels": {
                        "serving.knative.dev/service": svc,
                        "deploy-env": "production",
                        "deploy-source": source,
                        "deploy-sha": sha,
                        "github-run-id": run,
                        "account-deletion-contract": "v201",
                    },
                    "annotations": {
                        "autoscaling.knative.dev/maxScale": "10",
                        "run.googleapis.com/cloudsql-instances": db_conn,
                    },
                },
                "spec": {
                    "serviceAccountName": f"{svc}-runtime@hushh-pda.iam.gserviceaccount.com",
                    "containers": [{"image": img, "env": env}],
                },
                "status": {
                    "imageDigest": img,
                    "conditions": [{"type": "Ready", "status": "True"}],
                },
            }

        def notice_rev(svc, name):
            return {
                "metadata": {
                    "name": name,
                    "creationTimestamp": "2026-12-31T01:00:00Z",
                    "labels": {
                        "serving.knative.dev/service": svc,
                        "maintenance-notice": run_id,
                    },
                    "annotations": {
                        "autoscaling.knative.dev/minScale": "2",
                        "autoscaling.knative.dev/maxScale": "10",
                    },
                },
                "spec": {
                    "serviceAccountName": "maintenance-notice-prod@hushh-pda.iam.gserviceaccount.com",
                    "containerConcurrency": 32,
                    "timeoutSeconds": 30,
                    "containers": [
                        {
                            "image": notice_img,
                            "env": [{"name": "MAINTENANCE_TARGET", "value": "production"}],
                            "ports": [{"containerPort": 8080}],
                            "resources": {"limits": {"cpu": "1", "memory": "512Mi"}},
                        }
                    ],
                },
                "status": {
                    "imageDigest": notice_img,
                    "conditions": [{"type": "Ready", "status": "True"}],
                },
            }

        for rb_mode in ("existing", "replacement"):
            with self.subTest(rollback_mode=rb_mode):
                revs = {
                    old_api: app_rev("consent-protocol", old_api, sha=old_sha, img=old_img, run="50001"),
                    stage_api: app_rev("consent-protocol", stage_api, sha=SHA, img=cand_img, run="50002"),
                    notice_api: notice_rev("consent-protocol", notice_api),
                    old_web: app_rev("hushh-webapp", old_web, sha=old_sha, img=web_img, run="50001"),
                    stage_web: app_rev("hushh-webapp", stage_web, sha=SHA, img=web_img, run="50002"),
                    notice_web: notice_rev("hushh-webapp", notice_web),
                }
                services = {
                    "consent-protocol": {
                        "metadata": {"name": "consent-protocol", "resourceVersion": "1"},
                        "spec": {
                            "template": {"metadata": {"name": old_api}},
                            "traffic": [
                                {"revisionName": old_api, "percent": 100},
                                {"revisionName": stage_api, "percent": 0, "tag": "stage"},
                            ],
                        },
                        "status": {
                            "url": "https://consent-protocol-rpphvsc3tq-uc.a.run.app",
                            "latestCreatedRevisionName": old_api,
                            "latestReadyRevisionName": old_api,
                            "traffic": [
                                {"revisionName": old_api, "percent": 100},
                                {"revisionName": stage_api, "percent": 0, "tag": "stage"},
                            ],
                        },
                    },
                    "hushh-webapp": {
                        "metadata": {"name": "hushh-webapp", "resourceVersion": "1"},
                        "spec": {
                            "template": {"metadata": {"name": old_web}},
                            "traffic": [
                                {"revisionName": old_web, "percent": 100},
                                {"revisionName": stage_web, "percent": 0, "tag": "stage"},
                            ],
                        },
                        "status": {
                            "url": "https://hushh-webapp-rpphvsc3tq-uc.a.run.app",
                            "latestCreatedRevisionName": old_web,
                            "latestReadyRevisionName": old_web,
                            "traffic": [
                                {"revisionName": old_web, "percent": 100},
                                {"revisionName": stage_web, "percent": 0, "tag": "stage"},
                            ],
                        },
                    },
                }

                def fake_cloud_doc(kind, name):
                    return services[name] if kind == "services" else revs[name]

                def fake_replace(current, _template, active, tags):
                    svc_name = current["metadata"]["name"]
                    rows = [{"revisionName": active, "percent": 100}]
                    rows.extend({"tag": k, "revisionName": v, "percent": 0} for k, v in tags.items())
                    services[svc_name]["spec"]["traffic"] = list(rows)
                    services[svc_name]["status"]["traffic"] = list(rows)

                plan = {
                    "run": run_id,
                    "bucket": "hushh-pda-maintenance-state",
                    "project": "hushh-pda",
                    "main": SHA,
                    "sha": SHA,
                    "drain_seconds": 3900,
                    "api": old_api,
                    "web": old_web,
                    "stage": stage_api,
                    "fence": "true",
                    "previous_drive_active": "false",
                    "jobs": sorted(cfg.PRODUCTION.jobs),
                    "queues": sorted(cfg.PRODUCTION.queues),
                    "image": notice_img,
                    "notice_account": "maintenance-notice-prod@hushh-pda.iam.gserviceaccount.com",
                    "notices": {"consent-protocol": notice_api, "hushh-webapp": notice_web},
                    "tags": {
                        "consent-protocol": {"stage": stage_api},
                        "hushh-webapp": {"stage": stage_web},
                    },
                    "continue_spec": {
                        "api_image": cand_img,
                        "web_image": web_img,
                        **(
                            {"phone_rollback": {"sha": rb_sha, "image": rb_img}}
                            if rb_mode == "replacement"
                            else {}
                        ),
                    },
                }

                def api_revs():
                    return [r for k, r in revs.items() if k.startswith("consent-protocol-")]

                # Phase 1: Open (26.12.5 serving 100%) - capacity & inspect_existing pass strictly.
                rows_open = cap.service_budget(
                    "consent-protocol", cap_settings, services["consent-protocol"], api_revs(), db_conn
                )
                self.assertTrue(any(r["name"] == old_api and r["connections"] > 0 for r in rows_open))

                fake_resp = mock.MagicMock()
                fake_resp.__enter__.return_value.status = 200
                with (
                    mock.patch.object(phone_qual, "cloud_document", side_effect=fake_cloud_doc),
                    mock.patch.object(phone_qual, "build_opener", return_value=mock.MagicMock(open=mock.MagicMock(return_value=fake_resp))),
                ):
                    open_phone = phone_qual.inspect_existing(
                        revision_name=old_api, sha=old_sha, image=old_img, run_id="50001", source="deploy-production"
                    )
                    self.assertEqual(open_phone["health"], "passed")

                # Phase 2: Closed by notice (notice_api serves 100%).
                fake_replace(services["consent-protocol"], None, notice_api, {"stage": notice_api})
                fake_replace(services["hushh-webapp"], None, notice_web, {"stage": notice_web})

                # Without maintenance flags, both capacity and inspect_existing MUST fail closed.
                with self.assertRaisesRegex(cap.BudgetError, "maintenance route is unsafe"):
                    cap.service_budget(
                        "consent-protocol", cap_settings, services["consent-protocol"], api_revs(), db_conn
                    )
                with mock.patch.object(phone_qual, "cloud_document", side_effect=fake_cloud_doc):
                    with self.assertRaisesRegex(ValueError, "phone_rollback_existing_must_solely_serve_traffic"):
                        phone_qual.inspect_existing(
                            revision_name=old_api, sha=old_sha, image=old_img, run_id="50001", source="deploy-production"
                        )

                # Phase 3: After backend deploy (attempt 1 creates cand1_api + account-deletion-<run>
                # and in replacement mode also rb_rev_name + phone-rollback-<run>).
                revs[cand1_api] = app_rev("consent-protocol", cand1_api, sha=SHA, img=cand_img, run=run_id)
                api_tags_after_deploy = {"stage": notice_api, f"account-deletion-{run_id}": cand1_api}
                if rb_mode == "replacement":
                    revs[rb_rev_name] = app_rev(
                        "consent-protocol",
                        rb_rev_name,
                        sha=rb_sha,
                        img=rb_img,
                        run=run_id,
                        source="deploy-production-phone-rollback",
                    )
                    api_tags_after_deploy[f"phone-rollback-{run_id}"] = rb_rev_name
                fake_replace(services["consent-protocol"], None, notice_api, api_tags_after_deploy)
                services["consent-protocol"]["status"]["latestCreatedRevisionName"] = cand1_api
                services["consent-protocol"]["status"]["latestReadyRevisionName"] = cand1_api

                # First attempt post-deploy checks MUST pass with notice serving!
                with (
                    mock.patch.object(cfg, "current", cfg.PRODUCTION),
                    mock.patch.object(revisions, "service", side_effect=lambda name: services[name]),
                    mock.patch.object(revisions, "revision", side_effect=lambda _s, r: revs[r]),
                    mock.patch.object(revisions, "replace_with_retry", side_effect=fake_replace),
                    mock.patch.object(phone_qual, "cloud_document", side_effect=fake_cloud_doc),
                ):
                    # Boundary verify passes with account-deletion-<run> (and phone-rollback-<run> in replacement mode).
                    revisions.verify({**plan, "candidate_api": cand1_api}, "closed")
                    # Post-close inspect_existing passes ONLY with matching locked notice & image.
                    closed_phone = phone_qual.inspect_existing(
                        revision_name=old_api,
                        sha=old_sha,
                        image=old_img,
                        run_id="50001",
                        source="deploy-production",
                        maintenance_notice=(notice_api, notice_img),
                    )
                    self.assertEqual(closed_phone["health"], "maintenance_closed")
                    with self.assertRaisesRegex(ValueError, "phone_rollback_maintenance_notice_unqualified"):
                        phone_qual.inspect_existing(
                            revision_name=old_api,
                            sha=old_sha,
                            image=old_img,
                            run_id="50001",
                            source="deploy-production",
                            maintenance_notice=(notice_api, "gcr.io/hushh-pda/maintenance-responder@sha256:" + "0" * 64),
                        )

                    # Phase 4: Simulate post-backend-deploy failure -> maintenance_continue retry (with moved Main!).
                    # 4a. Capacity passes with locked notice and STILL counts old_api, cand1_api, and rb_rev_name.
                    rows_cont = cap.service_budget(
                        "consent-protocol",
                        cap_settings,
                        services["consent-protocol"],
                        api_revs(),
                        db_conn,
                        maintenance_continue_notice=(notice_api, notice_img),
                    )
                    counted = {r["name"]: r["connections"] for r in rows_cont}
                    self.assertEqual(counted[notice_api], 0)
                    self.assertGreater(counted[old_api], 0)
                    self.assertGreater(counted[cand1_api], 0)
                    if rb_mode == "replacement":
                        self.assertGreater(counted[rb_rev_name], 0)

                    # 4b. Continue verify accepts the locked post-deploy tags.
                    revisions.verify(plan, "closed", probe=False, allow_candidate_tag=True)

                    # 4c. Retry deploys cand2_api and ensure_probe moves account-deletion-<run> cleanly
                    # while preserving valid phone-rollback-<run>.
                    revs[cand2_api] = app_rev("consent-protocol", cand2_api, sha=SHA, img=cand_img, run=run_id)
                    revisions.ensure_probe({**plan, "candidate_api": cand2_api})
                    _, tags_now = revisions.routes(services["consent-protocol"])
                    self.assertEqual(tags_now[f"account-deletion-{run_id}"], cand2_api)
                    if rb_mode == "replacement":
                        self.assertEqual(tags_now[f"phone-rollback-{run_id}"], rb_rev_name)

                    # 4d. Open drops temporary account-deletion and phone-rollback tags, keeping stage.
                    open_active, open_tags = revisions.desired(
                        {**plan, "candidate_api": cand2_api, "candidate_web": old_web},
                        "consent-protocol",
                        "open",
                    )
                    self.assertEqual(open_active, cand2_api)
                    self.assertEqual(open_tags, {"stage": stage_api})

                    # 4e. valid() allows moved Main across EVERY maintenance_continue phase when diff is engine-only,
                    # and fails closed on app-code changes.
                    cont_env = {
                        "GITHUB_RUN_ATTEMPT": "1",
                        "GITHUB_SHA": new_main,
                        "APPLICATION_SHA": SHA,
                        "MAINTENANCE_CONTINUE": "true",
                    }
                    with mock.patch.dict(os.environ, cont_env):
                        for ph in ("continue_plan", "continue", "boundary", "promote", "opened", "published", "reclose"):
                            with mock.patch.object(maintenance.subprocess, "run") as git:
                                git.side_effect = [
                                    mock.Mock(returncode=0),
                                    mock.Mock(
                                        returncode=0,
                                        stdout="scripts/ops/maintenance_revisions.py\ndeploy/phone/plan.py\n",
                                    ),
                                ]
                                maintenance.valid(plan, ph)
                        with mock.patch.object(maintenance.subprocess, "run") as git:
                            git.side_effect = [
                                mock.Mock(returncode=0),
                                mock.Mock(returncode=0, stdout="consent-protocol/server.py\n"),
                            ]
                            with self.assertRaisesRegex(SystemExit, "source ancestry"):
                                maintenance.valid(plan, "promote")

                    # 4f. After a refence, promote switches open_inventory to "states" (matching open).
                    seen_inv = []
                    with (
                        tempfile.TemporaryDirectory() as tmp,
                        mock.patch.dict(
                            os.environ,
                            {
                                "GITHUB_RUN_ID": "88199",
                                "GITHUB_RUN_ATTEMPT": "1",
                                "GITHUB_SHA": SHA,
                                "APPLICATION_SHA": SHA,
                                "MAINTENANCE_RUN": run_id,
                                "MAINTENANCE_CONTINUE": "true",
                                "MAINTENANCE_BUCKET": plan["bucket"],
                                "MAINTENANCE_ENVIRONMENT": "production",
                                "RUNNER_TEMP": tmp,
                                "CANDIDATE_API": cand2_api,
                                "CANDIDATE_WEB": old_web,
                            },
                            clear=False,
                        ),
                        mock.patch.multiple(
                            maintenance,
                            read=mock.MagicMock(return_value=json.dumps(plan)),
                            record=mock.DEFAULT,
                            verify_unrestored=mock.DEFAULT,
                            configure_hosts=mock.DEFAULT,
                            inventory=mock.MagicMock(side_effect=lambda _p, mode: seen_inv.append(mode)),
                            review=mock.DEFAULT,
                            poll_open=mock.DEFAULT,
                            private_probe=mock.DEFAULT,
                            check_watch=mock.DEFAULT,
                            candidate_images=mock.MagicMock(
                                return_value={"consent-protocol": cand_img, "hushh-webapp": web_img}
                            ),
                        ),
                        mock.patch.object(
                            maintenance.subprocess,
                            "check_output",
                            return_value=f"gs://{plan['bucket']}/maintenance/26.12.19/{run_id}/refenced-88150\n",
                        ),
                    ):
                        wdir = Path(tmp) / "maintenance-vault"
                        wdir.mkdir(parents=True, exist_ok=True)
                        (wdir / "switching").touch()
                        maintenance.main("promote")
                        self.assertEqual(seen_inv, ["states"])

    def test_retry_locked_rollback_reuse_capacity_360_leftover_retirement_and_restored(self):
        import importlib.util
        import json
        import os
        import subprocess
        import sys
        import tempfile

        root = SOURCE.parents[2]
        with mock.patch.object(
            sys,
            "path",
            [str(root / "scripts/ops"), str(root / "deploy/phone"), str(root / "scripts/ci"), *sys.path],
        ):
            import maintenance_revisions as revisions
            import maintenance_target as cfg
            import plan as phone_plan
            import production_maintenance as maintenance
            import replacement_image

            cap_spec = importlib.util.spec_from_file_location(
                "runtime_capacity_budget_360", root / "scripts/ci/runtime-capacity-budget.py"
            )
            assert cap_spec and cap_spec.loader
            cap = importlib.util.module_from_spec(cap_spec)
            cap_spec.loader.exec_module(cap)

        old_sha = "8ad5c7d4e86d38f8876633a4213a88c0e4abba63"
        rb_sha = "7" * 40
        old_img = "gcr.io/hushh-pda/consent-protocol@sha256:" + "1" * 64
        rb_img = "gcr.io/hushh-pda/consent-protocol@sha256:" + "2" * 64
        rebuilt_rb_img = "gcr.io/hushh-pda/consent-protocol@sha256:" + "f" * 64
        cand_img = "gcr.io/hushh-pda/consent-protocol@sha256:" + "3" * 64
        web_img = "gcr.io/hushh-pda/hushh-webapp@sha256:" + "4" * 64
        notice_img = "gcr.io/hushh-pda/maintenance-responder@sha256:" + "5" * 64
        run_id = "99100"
        notice_api = f"consent-protocol-notice-{run_id}"
        notice_web = f"hushh-webapp-notice-{run_id}"
        old_api = "consent-protocol-00461-cat"
        prior_dark_rb = "consent-protocol-00498-zos"
        stage_api = "consent-protocol-00499-ver"
        base_api = f"consent-protocol-baseline-{run_id}"
        old_web = "hushh-webapp-00461-cat"
        stage_web = "hushh-webapp-00499-ver"
        base_web = f"hushh-webapp-baseline-{run_id}"
        db_conn = "hushh-pda:us-central1:hushh-vault-db"
        profile = json.loads((root / "config/runtime-capacity.json").read_text())

        # 1. plan.py prepare with --locked-fallback-sha/image reuses locked digest with ZERO Cloud Build
        #    and fails closed on mismatched SHA or incomplete args.
        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            cur_json = tdir / "current.json"
            cur_json.write_text(
                json.dumps(
                    {
                        "metadata": {
                            "name": old_api,
                            "labels": {
                                "deploy-sha": old_sha,
                                "deploy-source": "deploy-production",
                                "github-run-id": "50178836579",
                            },
                        },
                        "status": {"imageDigest": old_img},
                    }
                )
            )
            out_json = tdir / "plan.json"
            gh_out = tdir / "gh.out"
            args = SimpleNamespace(
                run_id=run_id,
                primary_sha=SHA,
                enable_recovery="true",
                current_json=cur_json,
                fallback_sha=rb_sha,
                fallback_qualification="main",
                release_tools=tdir,
                output=out_json,
                github_output=gh_out,
                operational_only=False,
                emergency_receipt=None,
                maintenance_notice=notice_api,
                maintenance_notice_image=notice_img,
                locked_fallback_sha=rb_sha,
                locked_fallback_image=rb_img,
            )

            def fake_consumers(src, primary, **_kw):
                if src == old_sha:
                    raise ValueError("phone_rollback_consumer_change_unqualified")
                return {"checked": True, "source": src, "primary": primary}

            def fake_run(cmd, **_kw):
                if cmd[:4] == ["docker", "buildx", "imagetools", "inspect"]:
                    return b'{"schemaVersion":2}'
                if "resolve-cloud-run-image.py" in " ".join(cmd):
                    return (rb_img + "\n").encode()
                raise AssertionError(f"unexpected command: {cmd}")

            with (
                mock.patch.object(phone_plan, "_source_supported", return_value=True),
                mock.patch.object(phone_plan, "same_backend", return_value=True),
                mock.patch.object(phone_plan, "_readers_qualified", return_value=True),
                mock.patch.object(phone_plan, "qualify_consumers", side_effect=fake_consumers),
                mock.patch.object(
                    phone_plan,
                    "_existing",
                    return_value={
                        "mode": "existing",
                        "source": old_sha,
                        "image": old_img,
                        "revision": old_api,
                        "health": "maintenance_closed",
                    },
                ),
                mock.patch.object(
                    phone_plan,
                    "qualify_replacement_image",
                    side_effect=AssertionError("Cloud Build must NOT run during locked retry"),
                ),
                mock.patch.object(
                    replacement_image,
                    "recheck_main_source",
                    return_value={"sha": rb_sha, "verified": True},
                ) as recheck,
                mock.patch.object(replacement_image.qualify_image, "run", side_effect=fake_run),
                mock.patch.object(
                    replacement_image.qualify_image,
                    "qualify",
                    return_value={"status": "passed", "image": rb_img},
                ) as probe,
            ):
                built = phone_plan.prepare(args)
                self.assertEqual(built["mode"], "cold")
                self.assertEqual(built["source"], rb_sha)
                self.assertEqual(built["image"], rb_img)
                self.assertTrue(built["locked_reuse"])
                self.assertEqual(recheck.call_count, 2)
                probe.assert_called_once_with(rb_sha, rb_img)

                bad_sha = SimpleNamespace(**{**vars(args), "fallback_sha": "8" * 40})
                with self.assertRaisesRegex(ValueError, "phone_rollback_locked_fallback_mismatch"):
                    phone_plan.prepare(bad_sha)
                half_arg = SimpleNamespace(**{**vars(args), "locked_fallback_image": ""})
                with self.assertRaisesRegex(ValueError, "phone_rollback_locked_fallback_incomplete"):
                    phone_plan.prepare(half_arg)

        # 2. Full real evaluate() against Production's 360 cap + leftover retirement +
        #    rebuilt digest refusal + restored after failed backend deploy.
        def prod_rev(
            svc,
            name,
            *,
            sha,
            img,
            run,
            max_scale=10,
            source="deploy-production",
            maint_base=None,
            created="2026-12-30T15:52:00Z",
        ):
            labels = {
                "serving.knative.dev/service": svc,
                "deploy-env": "production",
                "deploy-sha": sha,
                "account-deletion-contract": "v201",
            }
            if source:
                labels["deploy-source"] = source
            if run:
                labels["github-run-id"] = run
            if maint_base:
                labels["maintenance-base"] = maint_base
            return {
                "metadata": {
                    "name": name,
                    "creationTimestamp": created,
                    "labels": labels,
                    "annotations": {
                        "autoscaling.knative.dev/maxScale": str(max_scale),
                        "run.googleapis.com/cloudsql-instances": db_conn,
                    },
                },
                "spec": {
                    "serviceAccountName": f"{svc}-runtime@hushh-pda.iam.gserviceaccount.com",
                    "containers": [
                        {
                            "name": svc,
                            "image": img,
                            "env": [
                                {"name": "DB_POOL_MIN_SIZE", "value": "1"},
                                {"name": "DB_POOL_MAX_SIZE", "value": "4"},
                                {"name": "DB_SQLALCHEMY_POOL_SIZE", "value": "3"},
                                {"name": "DB_SQLALCHEMY_MAX_OVERFLOW", "value": "0"},
                                {"name": "WEB_CONCURRENCY", "value": "1"},
                            ],
                        }
                    ],
                },
                "status": {
                    "imageDigest": img,
                    "conditions": [{"type": "Ready", "status": "True"}],
                },
            }

        def worker_rev(name, created):
            return {
                "metadata": {
                    "name": name,
                    "creationTimestamp": created,
                    "annotations": {
                        "autoscaling.knative.dev/maxScale": "2",
                        "run.googleapis.com/cloudsql-instances": db_conn,
                    },
                },
                "spec": {
                    "serviceAccountName": "consent-protocol-runtime@hushh-pda.iam.gserviceaccount.com",
                    "containers": [
                        {
                            "name": "drive-worker",
                            "image": old_img,
                            "env": [
                                {"name": "DB_POOL_MIN_SIZE", "value": "1"},
                                {"name": "DB_POOL_MAX_SIZE", "value": "2"},
                                {"name": "DB_SQLALCHEMY_POOL_SIZE", "value": "1"},
                                {"name": "DB_SQLALCHEMY_MAX_OVERFLOW", "value": "0"},
                                {"name": "WEB_CONCURRENCY", "value": "1"},
                            ],
                        }
                    ],
                },
                "status": {
                    "imageDigest": old_img,
                    "conditions": [{"type": "Ready", "status": "True"}],
                },
            }

        def notice_doc(svc, name):
            return {
                "metadata": {
                    "name": name,
                    "creationTimestamp": "2026-12-31T01:00:00Z",
                    "labels": {
                        "serving.knative.dev/service": svc,
                        "maintenance-notice": run_id,
                    },
                    "annotations": {
                        "autoscaling.knative.dev/minScale": "2",
                        "autoscaling.knative.dev/maxScale": "10",
                    },
                },
                "spec": {
                    "serviceAccountName": "maintenance-notice-prod@hushh-pda.iam.gserviceaccount.com",
                    "containerConcurrency": 32,
                    "timeoutSeconds": 30,
                    "containers": [
                        {
                            "image": notice_img,
                            "env": [{"name": "MAINTENANCE_TARGET", "value": "production"}],
                            "ports": [{"containerPort": 8080}],
                            "resources": {"limits": {"cpu": "1", "memory": "512Mi"}},
                        }
                    ],
                },
                "status": {
                    "imageDigest": notice_img,
                    "conditions": [{"type": "Ready", "status": "True"}],
                },
            }

        genai_job = {
            "metadata": {"name": "consent-protocol-genai-readiness"},
            "spec": {
                "template": {
                    "metadata": {"annotations": {}},
                    "spec": {
                        "taskCount": 1,
                        "parallelism": 1,
                        "template": {"spec": {"containers": [{"env": []}]}},
                    },
                }
            },
        }
        worker_service = {
            "metadata": {"name": "consent-protocol-drive-worker"},
            "status": {
                "latestReadyRevisionName": "consent-protocol-drive-worker-00028-xof",
                "traffic": [
                    {"revisionName": "consent-protocol-drive-worker-00025-luw", "percent": 100}
                ],
            },
        }
        worker_revs = [
            worker_rev("consent-protocol-drive-worker-00025-luw", "2026-12-17T00:00:00Z"),
            worker_rev("consent-protocol-drive-worker-00028-xof", "2026-12-30T00:00:00Z"),
        ]

        revs = {
            old_api: prod_rev("consent-protocol", old_api, sha=old_sha, img=old_img, run="50178", max_scale=10, created="2026-12-17T23:31:49Z"),
            prior_dark_rb: prod_rev("consent-protocol", prior_dark_rb, sha="0" * 40, img=old_img, run="52780", max_scale=2, source="deploy-production-phone-rollback", created="2026-12-30T15:50:20Z"),
            stage_api: prod_rev("consent-protocol", stage_api, sha=SHA, img=cand_img, run="52780", max_scale=2, created="2026-12-30T15:52:00Z"),
            old_web: prod_rev("hushh-webapp", old_web, sha=old_sha, img=web_img, run="50178", max_scale=10),
            stage_web: prod_rev("hushh-webapp", stage_web, sha=SHA, img=web_img, run="52780", max_scale=2),
        }
        services = {
            "consent-protocol": {
                "metadata": {"name": "consent-protocol", "resourceVersion": "1", "generation": 1},
                "spec": {
                    "template": {"metadata": {"name": stage_api}},
                    "traffic": [
                        {"revisionName": old_api, "percent": 100},
                        {"revisionName": stage_api, "percent": 0, "tag": "stage"},
                    ],
                },
                "status": {
                    "observedGeneration": 1,
                    "latestCreatedRevisionName": stage_api,
                    "latestReadyRevisionName": stage_api,
                    "traffic": [
                        {"revisionName": old_api, "percent": 100},
                        {"revisionName": stage_api, "percent": 0, "tag": "stage"},
                    ],
                },
            },
            "hushh-webapp": {
                "metadata": {"name": "hushh-webapp", "resourceVersion": "1", "generation": 1},
                "spec": {
                    "template": {"metadata": {"name": stage_web}},
                    "traffic": [
                        {"revisionName": old_web, "percent": 100},
                        {"revisionName": stage_web, "percent": 0, "tag": "stage"},
                    ],
                },
                "status": {
                    "observedGeneration": 1,
                    "latestCreatedRevisionName": stage_web,
                    "latestReadyRevisionName": stage_web,
                    "traffic": [
                        {"revisionName": old_web, "percent": 100},
                        {"revisionName": stage_web, "percent": 0, "tag": "stage"},
                    ],
                },
            },
        }

        def eval_capacity(*, continue_notice=None):
            inv = {
                "database_max_connections": 400,
                "services": {
                    "consent-protocol": {
                        "service": services["consent-protocol"],
                        "revisions": [r for k, r in revs.items() if k.startswith("consent-protocol-")],
                    },
                    "consent-protocol-drive-worker": {
                        "service": worker_service,
                        "revisions": worker_revs,
                    },
                },
                "jobs": {"consent-protocol-genai-readiness": genai_job},
            }
            return cap.evaluate(
                profile,
                "production",
                inv,
                additional_candidate_services=("consent-protocol",),
                maintenance_continue_notice=continue_notice,
            )

        # First attempt (before close): 312 <= 360 -> admitted.
        first_res = eval_capacity()
        self.assertTrue(first_res["admitted"])
        self.assertEqual(first_res["projected_connections"], 312)

        # Simulate close: adds notice (0) + baseline (14, cloned from stage).
        revs[notice_api] = notice_doc("consent-protocol", notice_api)
        revs[notice_web] = notice_doc("hushh-webapp", notice_web)
        revs[base_api] = prod_rev(
            "consent-protocol", base_api, sha=SHA, img=cand_img, run="", source="", max_scale=2, maint_base=run_id
        )
        revs[base_web] = prod_rev(
            "hushh-webapp", base_web, sha=SHA, img=web_img, run="", source="", max_scale=2, maint_base=run_id
        )
        for svc, notice, base in (
            ("consent-protocol", notice_api, base_api),
            ("hushh-webapp", notice_web, base_web),
        ):
            rows = [
                {"revisionName": notice, "percent": 100},
                {"revisionName": notice, "percent": 0, "tag": "stage"},
            ]
            services[svc]["spec"]["template"] = {"metadata": {"name": base}}
            services[svc]["spec"]["traffic"] = list(rows)
            services[svc]["status"]["traffic"] = list(rows)
            services[svc]["status"]["latestCreatedRevisionName"] = base
            services[svc]["status"]["latestReadyRevisionName"] = base

        plan = {
            "run": run_id,
            "bucket": "hushh-pda-maintenance-state",
            "project": "hushh-pda",
            "main": SHA,
            "sha": SHA,
            "drain_seconds": 3900,
            "api": old_api,
            "web": old_web,
            "stage": stage_api,
            "fence": "true",
            "previous_drive_active": "false",
            "jobs": sorted(cfg.PRODUCTION.jobs),
            "queues": sorted(cfg.PRODUCTION.queues),
            "image": notice_img,
            "notice_account": "maintenance-notice-prod@hushh-pda.iam.gserviceaccount.com",
            "notices": {"consent-protocol": notice_api, "hushh-webapp": notice_web},
            "tags": {
                "consent-protocol": {"stage": stage_api},
                "hushh-webapp": {"stage": stage_web},
            },
            "templates": {"consent-protocol": stage_api, "hushh-webapp": stage_web},
            "closed_backup": {"id": "b-closed-1"},
            "table_counts": {"public.account_deletion_tombstones": 0},
            "continue_spec": {
                "api_image": cand_img,
                "web_image": web_img,
                "phone_rollback": {"sha": rb_sha, "image": rb_img},
            },
        }

        # Retry after failed migration (no backend leftovers): 326 <= 360 -> admitted.
        mig_res = eval_capacity(continue_notice=(notice_api, notice_img))
        self.assertTrue(mig_res["admitted"])
        self.assertEqual(mig_res["projected_connections"], 326)

        deleted_revs = []

        def fake_cloud(*args):
            if args[:3] == ("run", "revisions", "list"):
                svc = args[3].split("=", 1)[1]
                return [r for k, r in revs.items() if k.startswith(svc + "-")]
            raise AssertionError(f"unexpected cloud call: {args}")

        def fake_replace(current, template, active, tags):
            svc_name = current["metadata"]["name"]
            rows = [{"revisionName": active, "percent": 100}]
            rows.extend({"tag": k, "revisionName": v, "percent": 0} for k, v in tags.items())
            tname = (template.get("metadata") or {}).get("name")
            if tname and tname not in revs:
                revs[tname] = {
                    "metadata": {
                        "name": tname,
                        "creationTimestamp": "2026-12-31T02:00:00Z",
                        "labels": {
                            "serving.knative.dev/service": svc_name,
                            **dict((template.get("metadata") or {}).get("labels") or {}),
                        },
                        "annotations": dict((template.get("metadata") or {}).get("annotations") or {}),
                    },
                    "spec": copy.deepcopy(template["spec"]),
                    "status": {
                        "imageDigest": template["spec"]["containers"][0]["image"],
                        "conditions": [{"type": "Ready", "status": "True"}],
                    },
                }
            if tname:
                services[svc_name]["status"]["latestCreatedRevisionName"] = tname
                services[svc_name]["status"]["latestReadyRevisionName"] = tname
            services[svc_name]["spec"]["template"] = copy.deepcopy(template)
            services[svc_name]["spec"]["traffic"] = list(rows)
            services[svc_name]["status"]["traffic"] = list(rows)
            gen = services[svc_name]["metadata"]["generation"] + 1
            services[svc_name]["metadata"]["generation"] = gen
            services[svc_name]["status"]["observedGeneration"] = gen

        def fake_delete(cmd, **_kw):
            self.assertEqual(cmd[:4], ["gcloud", "run", "revisions", "delete"])
            target_rev = cmd[4]
            # Enforce real Cloud Run invariant: cannot delete latestCreated/Ready or routed/tagged revision!
            for sdoc in services.values():
                st = sdoc["status"]
                if target_rev in {st.get("latestCreatedRevisionName"), st.get("latestReadyRevisionName")}:
                    raise subprocess.CalledProcessError(1, cmd, stderr="Latest revision cannot be deleted")
                if any(r.get("revisionName") == target_rev for r in st.get("traffic", [])):
                    raise subprocess.CalledProcessError(1, cmd, stderr="Revision still referenced by traffic")
            deleted_revs.append(target_rev)
            revs.pop(target_rev)

        def stage_attempt_leftovers(attempt_label, rb_digest=rb_img):
            c_name = f"consent-protocol-0050{attempt_label}-cand"
            r_name = f"consent-protocol-0050{attempt_label}-rb"
            revs[c_name] = prod_rev(
                "consent-protocol", c_name, sha=SHA, img=cand_img, run=run_id, max_scale=10
            )
            revs[r_name] = prod_rev(
                "consent-protocol",
                r_name,
                sha=rb_sha,
                img=rb_digest,
                run=run_id,
                max_scale=10,
                source="deploy-production-phone-rollback",
            )
            rows = [
                {"revisionName": notice_api, "percent": 100},
                {"revisionName": notice_api, "percent": 0, "tag": "stage"},
                {"revisionName": c_name, "percent": 0, "tag": f"account-deletion-{run_id}"},
                {"revisionName": r_name, "percent": 0, "tag": f"phone-rollback-{run_id}"},
            ]
            services["consent-protocol"]["spec"]["template"] = {"metadata": {"name": r_name}}
            services["consent-protocol"]["spec"]["traffic"] = list(rows)
            services["consent-protocol"]["status"]["traffic"] = list(rows)
            services["consent-protocol"]["status"]["latestCreatedRevisionName"] = r_name
            services["consent-protocol"]["status"]["latestReadyRevisionName"] = r_name
            return c_name, r_name

        with (
            mock.patch.object(cfg, "current", cfg.PRODUCTION),
            mock.patch.object(revisions, "service", side_effect=lambda name: services[name]),
            mock.patch.object(revisions, "revision", side_effect=lambda _s, r: revs[r]),
            mock.patch.object(revisions, "cloud", side_effect=fake_cloud),
            mock.patch.object(revisions, "replace_with_retry", side_effect=fake_replace),
            mock.patch.object(revisions.subprocess, "run", side_effect=fake_delete),
        ):
            # Rebuilt rollback digest MUST be refused by verify().
            c_bad, r_bad = stage_attempt_leftovers("0", rb_digest=rebuilt_rb_img)
            with self.assertRaisesRegex(SystemExit, "traffic or tag drift"):
                revisions.verify(plan, "closed", probe=False, allow_candidate_tag=True)
            with self.assertRaisesRegex(SystemExit, "traffic or tag drift"):
                revisions.verify({**plan, "candidate_api": c_bad}, "closed")
            revs.pop(c_bad)
            revs.pop(r_bad)

            # Attempt 1 fails after backend + rollback deploy (both 70 connections, rb is latestCreated).
            c1, r1 = stage_attempt_leftovers("1")
            before_cleanup = eval_capacity(continue_notice=(notice_api, notice_img))
            self.assertFalse(before_cleanup["admitted"])
            self.assertEqual(before_cleanup["projected_connections"], 466)

            # Retry 1 through real maintenance.main("continue"):
            # - Without approval, ZERO revisions are deleted and latest stays untouched.
            # - With approval naming exact leftovers (c1, r1), only c1 & r1 are retired
            #   (never 26.12.5, stage, notice, or baseline) and capacity drops 466 -> 340 <= 360.
            with tempfile.TemporaryDirectory() as ctmp:
                (Path(ctmp) / "maintenance-vault").mkdir(parents=True, exist_ok=True)
                cont_env = {
                    "GITHUB_RUN_ID": "99101",
                    "GITHUB_RUN_ATTEMPT": "1",
                    "GITHUB_SHA": SHA,
                    "APPLICATION_SHA": SHA,
                    "MAINTENANCE_RUN": run_id,
                    "MAINTENANCE_BUCKET": plan["bucket"],
                    "MAINTENANCE_ENVIRONMENT": "production",
                    "RUNNER_TEMP": ctmp,
                }
                with (
                    mock.patch.dict(os.environ, cont_env, clear=False),
                    mock.patch.object(cfg, "check_runner"),
                    mock.patch.multiple(
                        maintenance,
                        read=mock.MagicMock(return_value=json.dumps(plan)),
                        valid=mock.DEFAULT,
                        verify_unrestored=mock.DEFAULT,
                        configure_hosts=mock.DEFAULT,
                        inventory=mock.DEFAULT,
                        poll_closed=mock.DEFAULT,
                        idle_database=mock.DEFAULT,
                        start_watch=mock.DEFAULT,
                        check_watch=mock.DEFAULT,
                        maintenance_database=mock.MagicMock(),
                    ),
                    mock.patch.object(
                        maintenance.subprocess,
                        "check_output",
                        return_value=f"gs://{plan['bucket']}/maintenance/26.12.19/{run_id}/closed\n",
                    ),
                ):
                    maintenance.maintenance_database.return_value.__enter__.return_value = {}
                    with mock.patch.object(
                        maintenance, "review", side_effect=SystemExit("Missing operator evidence")
                    ):
                        with self.assertRaisesRegex(SystemExit, "Missing operator evidence"):
                            maintenance.main("continue")
                    self.assertEqual(deleted_revs, [])
                    self.assertIn(c1, revs)
                    self.assertIn(r1, revs)
                    with mock.patch.object(maintenance, "review") as review_call:
                        maintenance.main("continue")
                    review_call.assert_called_once_with(
                        plan, "continue", notice_api, notice_web, c1, r1
                    )
            self.assertEqual(deleted_revs, [c1, r1])
            self.assertIn(old_api, revs)
            self.assertIn(stage_api, revs)
            self.assertIn(notice_api, revs)
            self.assertIn(base_api, revs)
            self.assertEqual(
                services["consent-protocol"]["status"]["latestCreatedRevisionName"],
                f"consent-protocol-baseline-{run_id}-99101",
            )
            after_cleanup1 = eval_capacity(continue_notice=(notice_api, notice_img))
            self.assertTrue(after_cleanup1["admitted"])
            self.assertEqual(after_cleanup1["projected_connections"], 340)

            # Retry 2 after Retry 1 also fails after backend + rollback deploy:
            # Also cover a failed copy with NO status.imageDigest (only digest-pinned spec.containers[0].image),
            # while verifying a mutable tag (:latest) without status.imageDigest is NEVER matched.
            c2, r2 = stage_attempt_leftovers("2")
            c2_no_status = "consent-protocol-00502-nostatus"
            revs[c2_no_status] = prod_rev(
                "consent-protocol", c2_no_status, sha=SHA, img=cand_img, run=run_id, max_scale=10
            )
            revs[c2_no_status]["status"].pop("imageDigest")
            c2_mutable = "consent-protocol-00502-mutable"
            revs[c2_mutable] = prod_rev(
                "consent-protocol",
                c2_mutable,
                sha=SHA,
                img="gcr.io/hushh-pda/consent-protocol:latest",
                run=run_id,
                max_scale=10,
            )
            revs[c2_mutable]["status"].pop("imageDigest")
            with mock.patch.dict(os.environ, {"GITHUB_RUN_ID": "99102"}):
                found2 = revisions.find_leftovers(plan)
                self.assertEqual(
                    found2,
                    [
                        ("consent-protocol", c2),
                        ("consent-protocol", c2_no_status),
                        ("consent-protocol", r2),
                        ("consent-protocol", f"consent-protocol-baseline-{run_id}-99101"),
                    ],
                )
                revisions.retire_leftovers(plan, found2)
            self.assertNotIn(c2_no_status, revs)
            self.assertIn(c2_mutable, revs)
            revs.pop(c2_mutable)
            after_cleanup2 = eval_capacity(continue_notice=(notice_api, notice_img))
            self.assertTrue(after_cleanup2["admitted"])
            self.assertEqual(after_cleanup2["projected_connections"], 340)

            # 3. restored after a failed backend deploy accepts verified temporary tags and reopens old cleanly.
            stage_attempt_leftovers("3")
            with (
                tempfile.TemporaryDirectory() as tmp,
                mock.patch.dict(
                    os.environ,
                    {
                        "GITHUB_RUN_ID": "99103",
                        "GITHUB_RUN_ATTEMPT": "1",
                        "GITHUB_SHA": SHA,
                        "APPLICATION_SHA": SHA,
                        "MAINTENANCE_RUN": run_id,
                        "MAINTENANCE_BUCKET": plan["bucket"],
                        "MAINTENANCE_ENVIRONMENT": "production",
                        "RESTORE_OPERATION": "op-restore-1",
                        "RUNNER_TEMP": tmp,
                    },
                    clear=False,
                ),
                mock.patch.object(cfg, "check_runner"),
                mock.patch.multiple(
                    maintenance,
                    read=mock.MagicMock(return_value=json.dumps(plan)),
                    valid=mock.DEFAULT,
                    verify_restore=mock.DEFAULT,
                    start_watch=mock.DEFAULT,
                    check_watch=mock.DEFAULT,
                    inventory=mock.DEFAULT,
                    drain=mock.DEFAULT,
                    idle_database=mock.DEFAULT,
                    count_tables=mock.MagicMock(return_value=plan["table_counts"]),
                    review=mock.DEFAULT,
                    record=mock.DEFAULT,
                    configure_hosts=mock.DEFAULT,
                    poll_open=mock.DEFAULT,
                    poll_vault_open=mock.DEFAULT,
                    verify_overdue=mock.DEFAULT,
                ),
            ):
                wdir = Path(tmp) / "maintenance-vault"
                wdir.mkdir(parents=True, exist_ok=True)
                (wdir / "switching").touch()
                maintenance.main("restored")
                api_active, api_tags = revisions.routes(services["consent-protocol"])
                self.assertEqual(api_active, old_api)
                self.assertEqual(api_tags, {"stage": stage_api})

    def test_checked_in_261219_hold_enforces_interlock_and_cleared_27_1_1_live_promote(self):
        hold = verify.load_dark_stage_hold()
        self.assertIs(hold["active"], False)
        self.assertEqual(hold["train"], "26.12.19")
        self.assertEqual(
            hold["live_baseline_sha"], verify.SANDBOX_RECONCILE_261219_SHA
        )
        self.assertIn("promote_dark_train=true", hold["guidance"])
        self.assertIn("traffic_posture=live", hold["guidance"])

        # An active hold admits stage_dark and blocks both live+false and live+true.
        stage_inputs = verify_inputs("deploy")
        self.assertEqual(
            validate_dispatch(stage_inputs, hold_active=True),
            "deploy",
        )
        for promote in ("false", "true"):
            with self.subTest(active_hold_live_promote=promote):
                live_inputs = {
                    **stage_inputs,
                    "traffic_posture": "live",
                    "promote_dark_train": promote,
                }
                with self.assertRaisesRegex(
                    verify.VerificationError, "dark_stage_hold_active"
                ):
                    validate_dispatch(live_inputs, hold_active=True)

        # Checked-in cleared hold (active=false) for cleared 27.1.1 live cutover:
        # stage_dark and live+promote_dark_train=true are ACCEPTED;
        # live+promote_dark_train=false is REJECTED.
        self.assertEqual(
            verify.validate_dispatch(
                stage_inputs,
                event_name="workflow_dispatch",
                ref="refs/heads/main",
                repository=REPOSITORY,
            ),
            "deploy",
        )
        cleared_live_2711 = {
            **stage_inputs,
            "traffic_posture": "live",
            "promote_dark_train": "true",
        }
        self.assertEqual(
            verify.validate_dispatch(
                cleared_live_2711,
                event_name="workflow_dispatch",
                ref="refs/heads/main",
                repository=REPOSITORY,
            ),
            "deploy",
        )
        cleared_live_missing_promote = {
            **stage_inputs,
            "traffic_posture": "live",
            "promote_dark_train": "false",
        }
        with redirect_stderr(StringIO()):
            with self.assertRaisesRegex(
                verify.VerificationError, "dark_stage_promotion_required"
            ):
                verify.validate_dispatch(
                    cleared_live_missing_promote,
                    event_name="workflow_dispatch",
                    ref="refs/heads/main",
                    repository=REPOSITORY,
                )

    def test_reconcile_sandbox_261219_dispatch_boundary_and_preflight(self):
        pinned_sha = verify.SANDBOX_RECONCILE_261219_SHA
        valid_inputs = {
            **verify_inputs("reconcile_sandbox_261219"),
            "sha": pinned_sha,
        }
        self.assertEqual(
            validate_dispatch(valid_inputs, hold_active=True),
            "reconcile_sandbox_261219",
        )
        self.assertEqual(
            validate_dispatch(valid_inputs, hold_active=False),
            "reconcile_sandbox_261219",
        )

        # Reject non-main ref, non-dispatch event, untrusted repo, wrong/missing SHA, or mutated defaults.
        for bad_context in (
            {"event_name": "push"},
            {"ref": "refs/heads/dev"},
            {"repository": "other/repo"},
        ):
            with self.subTest(bad_context=bad_context):
                with self.assertRaises(verify.VerificationError):
                    validate_dispatch(valid_inputs, **bad_context)

        for bad_sha in ("", SHA, "deadbeef"):
            with self.subTest(bad_sha=bad_sha):
                with self.assertRaisesRegex(
                    verify.VerificationError, "sandbox_reconcile_sha_invalid"
                ):
                    validate_dispatch({**valid_inputs, "sha": bad_sha})

        for field, value in (
            ("scope", "all"),
            ("traffic_posture", "live"),
            ("promote_dark_train", "true"),
            ("drive_live_mode", "disable"),
            ("emergency_source_ref", "hotfix/test"),
            ("run_predeploy_backup_job", "true"),
        ):
            with self.subTest(mutated_field=field):
                with self.assertRaisesRegex(
                    verify.VerificationError, "sandbox_reconcile_inputs_invalid"
                ):
                    validate_dispatch({**valid_inputs, field: value})

        with self.assertRaisesRegex(
            verify.VerificationError, "sandbox_reconcile_inputs_invalid"
        ):
            validate_dispatch(valid_inputs | {"unexpected": "1"})

        # Preflight verifier requires live consent-protocol deploy-sha == a654071b
        # AND exact Artifact Registry pod tag resolving to the pinned digest.
        source = documents()
        rev = source[("revisions", "consent-protocol-serving1")]
        rev["metadata"]["labels"]["deploy-sha"] = pinned_sha
        for entry in rev["spec"]["containers"][0]["env"]:
            if entry["name"] == "HUSHH_DEPLOY_SHA":
                entry["value"] = pinned_sha

        pod_ref = (
            f"{verify.SANDBOX_RECONCILE_261219_POD_REPO}:"
            f"{verify.SANDBOX_RECONCILE_261219_POD_TAG}"
        )
        pinned_digest = verify.SANDBOX_RECONCILE_261219_POD_DIGEST

        def fake_run(command, **kwargs):
            if command[:3] == ["gcloud", "run", "services"]:
                return SimpleNamespace(
                    returncode=0,
                    stdout=json.dumps(source[("services", command[4])]),
                    stderr="",
                )
            if command[:3] == ["gcloud", "run", "revisions"]:
                return SimpleNamespace(
                    returncode=0,
                    stdout=json.dumps(source[("revisions", command[4])]),
                    stderr="",
                )
            self.assertEqual(
                command,
                [
                    "gcloud",
                    "artifacts",
                    "docker",
                    "images",
                    "describe",
                    pod_ref,
                    "--project=hushh-pda",
                    "--format=json",
                    "--quiet",
                ],
            )
            return SimpleNamespace(
                returncode=0,
                stdout=json.dumps({"image_summary": {"digest": pinned_digest}}),
                stderr="",
            )

        with tempfile.TemporaryDirectory() as directory:
            receipt_path = Path(directory) / "receipt.json"
            with (
                mock.patch.object(verify.subprocess, "run", side_effect=fake_run),
                redirect_stdout(StringIO()),
                redirect_stderr(StringIO()),
            ):
                rc = verify.main(
                    ["verify-sandbox-261219", "--output", str(receipt_path)]
                )
            self.assertEqual(rc, 0)
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            self.assertEqual(receipt["operation"], "reconcile_sandbox_261219")
            self.assertEqual(receipt["live_backend_sha"], pinned_sha)
            self.assertEqual(receipt["pod_image_digest"], pinned_digest)
            self.assertEqual(
                receipt["pod_image_tag"], verify.SANDBOX_RECONCILE_261219_POD_TAG
            )

        # Missing Artifact Registry image fails closed without echoing provider stderr.
        secret = "ar-stderr-must-not-leak"
        with mock.patch.object(
            verify,
            "_read_gcloud_json",
            side_effect=lambda resource, name: read_document(source, resource, name),
        ), mock.patch.object(
            verify.subprocess,
            "run",
            return_value=SimpleNamespace(returncode=1, stdout=secret, stderr=secret),
        ):
            with self.assertRaisesRegex(
                verify.VerificationError, "sandbox_reconcile_pod_image_missing"
            ) as raised:
                verify.verify_sandbox_reconcile_261219()
            self.assertNotIn(secret, str(raised.exception))

        # Wrong pod digest fails closed.
        with mock.patch.object(
            verify,
            "_read_gcloud_json",
            side_effect=lambda resource, name: read_document(source, resource, name),
        ), mock.patch.object(
            verify.subprocess,
            "run",
            return_value=SimpleNamespace(
                returncode=0,
                stdout=json.dumps({"image_summary": {"digest": "sha256:" + "0" * 64}}),
                stderr="",
            ),
        ):
            with self.assertRaisesRegex(
                verify.VerificationError, "sandbox_reconcile_pod_digest_mismatch"
            ):
                verify.verify_sandbox_reconcile_261219()

        # Live API SHA mismatch fails closed before even inspecting Artifact Registry.
        rev["metadata"]["labels"]["deploy-sha"] = SHA
        for entry in rev["spec"]["containers"][0]["env"]:
            if entry["name"] == "HUSHH_DEPLOY_SHA":
                entry["value"] = SHA
        with mock.patch.object(
            verify,
            "_read_gcloud_json",
            side_effect=lambda resource, name: read_document(source, resource, name),
        ), mock.patch.object(verify.subprocess, "run") as ar_run:
            with self.assertRaisesRegex(
                verify.VerificationError, "sandbox_reconcile_live_api_sha_mismatch"
            ):
                verify.verify_sandbox_reconcile_261219()
            ar_run.assert_not_called()

    def test_service_revision_accepts_live_tag_only_traffic_row_without_percent_and_rejects_bad_percent(
        self,
    ):
        pinned_sha = verify.SANDBOX_RECONCILE_261219_SHA
        source = documents()
        # Exact live Cloud Run consent-protocol traffic shape: stage tag row omits "percent".
        api_rev = "consent-protocol-00515-vax"
        source[("services", "consent-protocol")]["status"]["traffic"] = [
            {
                "revisionName": "consent-protocol-00503-rap",
                "tag": "stage",
                "url": "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
            },
            {
                "percent": 100,
                "revisionName": api_rev,
            },
        ]
        rev_doc = copy.deepcopy(source.pop(("revisions", "consent-protocol-serving1")))
        rev_doc["metadata"]["name"] = api_rev
        rev_doc["metadata"]["labels"]["deploy-sha"] = pinned_sha
        for entry in rev_doc["spec"]["containers"][0]["env"]:
            if entry["name"] == "HUSHH_DEPLOY_SHA":
                entry["value"] = pinned_sha
        source[("revisions", api_rev)] = rev_doc

        # Both verify_current (capture_snapshot) AND verify_sandbox_reconcile_261219 pass.
        with mock.patch.object(
            verify,
            "_read_gcloud_json",
            side_effect=lambda resource, name: read_document(source, resource, name),
        ):
            snapshot = verify.capture_snapshot()
            self.assertEqual(snapshot["services"][0]["serving_revision"], api_rev)
            self.assertEqual(snapshot["services"][0]["traffic_percent"], 100)

            with mock.patch.object(
                verify,
                "_read_artifact_image_digest",
                return_value=verify.SANDBOX_RECONCILE_261219_POD_DIGEST,
            ):
                receipt = verify.verify_sandbox_reconcile_261219()
            self.assertEqual(receipt["live_backend_revision"], api_rev)
            self.assertEqual(receipt["live_backend_sha"], pinned_sha)

        # Explicit non-int / bool / None / out-of-range "percent" values still fail closed.
        for bad_percent in (None, True, False, "0", "100", -1, 101):
            with self.subTest(bad_percent=bad_percent):
                bad_service = copy.deepcopy(source[("services", "consent-protocol")])
                bad_service["status"]["traffic"][0]["percent"] = bad_percent
                with self.assertRaisesRegex(
                    verify.VerificationError, "serving_traffic_invalid"
                ):
                    verify._service_revision("consent-protocol", bad_service)

        # All tag-only rows (no 100% active revision) still fail closed.
        no_active = copy.deepcopy(source[("services", "consent-protocol")])
        no_active["status"]["traffic"] = [
            {
                "revisionName": "consent-protocol-00503-rap",
                "tag": "stage",
                "url": "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
            }
        ]
        with self.assertRaisesRegex(
            verify.VerificationError, "serving_traffic_not_exclusive"
        ):
            verify._service_revision("consent-protocol", no_active)

    def _sandbox_cluster_fixtures(
        self,
        *,
        pod_digest: str,
        edge_digest: str,
        edge_revision: str,
        dynamic_discovery: bool,
        sentinel_replicas: int,
        sentinel_ready: int | None = None,
        sentinel_updated: int | None = None,
        sentinel_available: int | None = None,
        include_hpa: bool = True,
        include_pdb: bool = False,
        include_discovery_annotation: bool = True,
        standby_pod_digests: tuple[str, ...] | None = None,
        standby_pod_image_ids: tuple[str, ...] | None = None,
        claimed_pod_digests: tuple[str, ...] = (),
        template_env: list[dict[str, object]] | None = None,
        template_spot: bool = False,
        template_spot_toleration: bool = False,
        template_memory: str = "6Gi",
    ):
        repo = verify.SANDBOX_RECONCILE_261219_POD_REPO
        pod_image = f"{repo}@{pod_digest}"
        edge_image = f"{repo}@{edge_digest}"
        if sentinel_ready is None:
            sentinel_ready = sentinel_replicas
        if sentinel_updated is None:
            sentinel_updated = sentinel_replicas
        if sentinel_available is None:
            sentinel_available = sentinel_ready
        if standby_pod_digests is None:
            standby_pod_digests = (pod_digest, pod_digest)

        edge_env = [
            {"name": "HUSHH_DEPLOY_ENV", "value": "production"},
            {"name": "HUSSH_SANDBOX_POOL", "value": "hussh-one-warm-pool"},
            {
                "name": "HUSSH_EDGE_ADMIN_TOKEN",
                "valueFrom": {
                    "secretKeyRef": {"name": "sandbox-edge-admin-token", "key": "latest"}
                },
            },
        ]
        if dynamic_discovery:
            edge_env.extend(
                [
                    {"name": "HUSSH_SENTINEL_DYNAMIC_DISCOVERY", "value": "1"},
                    {
                        "name": "HUSSH_SENTINEL_EXPECTED_REPLICAS",
                        "value": str(sentinel_replicas),
                    },
                ]
            )
        edge_service = {
            "metadata": {
                "name": "sandbox-edge-gateway",
                "uid": "svc-edge-1",
                "generation": 12,
            },
            "status": {
                "url": "https://sandbox-edge-gateway-rpphvsc3tq-uc.a.run.app",
                "latestReadyRevisionName": edge_revision,
                "latestCreatedRevisionName": edge_revision,
                "traffic": [
                    {"percent": 100, "revisionName": edge_revision},
                    {
                        "revisionName": "sandbox-edge-gateway-dark-53092292654-1",
                        "tag": "dark-53092292654-1",
                        "url": "https://dark-53092292654-1---sandbox-edge-gateway-rpphvsc3tq-uc.a.run.app",
                    },
                ],
            },
        }
        edge_rev = {
            "metadata": {
                "name": edge_revision,
                "uid": "rev-edge-1",
                "labels": {"serving.knative.dev/service": "sandbox-edge-gateway"},
            },
            "spec": {
                "serviceAccountName": "hussh-sandbox-edge-prod@hushh-pda.iam.gserviceaccount.com",
                "containers": [
                    {
                        "name": "edge",
                        "image": edge_image,
                        "resources": {"limits": {"cpu": "2", "memory": "2Gi"}},
                        "env": edge_env,
                    }
                ],
            },
            "status": {
                "conditions": [{"type": "Ready", "status": "True"}],
                "imageDigest": edge_image,
            },
        }
        pods: list[dict] = []
        for idx, digest in enumerate(standby_pod_digests):
            img = f"{repo}@{digest}"
            image_id = (
                standby_pod_image_ids[idx]
                if standby_pod_image_ids is not None
                else img
            )
            pods.append(
                {
                    "metadata": {
                        "name": f"hussh-one-warm-pool-standby-{idx}",
                        "labels": {
                            "app": "hussh-one-sandbox",
                            "hussh.ai/pool": "hussh-one-sandbox-v1",
                            "agents.x-k8s.io/warm-pool-sandbox": "7f5019da",
                        },
                    },
                    "spec": {"containers": [{"name": "sandbox", "image": img}]},
                    "status": {
                        "phase": "Running",
                        "conditions": [{"type": "Ready", "status": "True"}],
                        "containerStatuses": [
                            {"name": "sandbox", "ready": True, "imageID": image_id}
                        ],
                    },
                }
            )
        # Include an unrelated dark-stage warm pod to prove pool filtering ignores it.
        pods.append(
            {
                "metadata": {
                    "name": "dark-stage-standby-0",
                    "labels": {
                        "app": "hussh-one-sandbox",
                        "hussh.ai/pool": "pod-dark-53092292654-1",
                        "agents.x-k8s.io/warm-pool-sandbox": "50b0ce36",
                    },
                },
                "spec": {
                    "containers": [
                        {"name": "sandbox", "image": f"{repo}@sha256:" + "9" * 64}
                    ]
                },
                "status": {
                    "phase": "Running",
                    "conditions": [{"type": "Ready", "status": "True"}],
                    "containerStatuses": [
                        {
                            "name": "sandbox",
                            "ready": True,
                            "imageID": f"{repo}@sha256:" + "9" * 64,
                        }
                    ],
                },
            }
        )
        for idx, digest in enumerate(claimed_pod_digests):
            img = f"{repo}@{digest}"
            pods.append(
                {
                    "metadata": {
                        "name": f"private-owner-pod-secret-name-{idx}",
                        "labels": {
                            "app": "hussh-one-sandbox",
                            "hussh.ai/pool": "hussh-one-sandbox-v1",
                            "agents.x-k8s.io/claim-uid": f"claim-owner-secret-uid-{idx}",
                            "sandbox.users.io/billing-space": f"ha1_owner_billing_{idx}",
                        },
                    },
                    "spec": {"containers": [{"name": "sandbox", "image": img}]},
                    "status": {
                        "phase": "Running",
                        "conditions": [{"type": "Ready", "status": "True"}],
                        "containerStatuses": [
                            {"name": "sandbox", "ready": True, "imageID": img}
                        ],
                    },
                }
            )

        svc_annotations = {"cloud.google.com/neg": '{"ingress":true}'}
        if include_discovery_annotation:
            svc_annotations["hussh.ai/sentinel-discovery-replicas"] = str(
                sentinel_replicas
            )

        template_pod_spec: dict[str, object] = {
            "containers": [
                {
                    "name": "sandbox",
                    "image": pod_image,
                    "resources": {
                        "requests": {"cpu": "2000m", "memory": template_memory},
                        "limits": {"cpu": "2000m", "memory": template_memory},
                    },
                    "env": (
                        list(template_env)
                        if template_env is not None
                        else [
                            {"name": "HUSSH_POD_MODE", "value": "1"},
                            {"name": "HUSSH_SANDBOX_PROFILE", "value": "virgin_pool_v1"},
                        ]
                    ),
                }
            ]
        }
        if template_spot:
            template_pod_spec["nodeSelector"] = {"cloud.google.com/gke-spot": "true"}
        if template_spot_toleration:
            template_pod_spec["tolerations"] = [
                {
                    "key": "cloud.google.com/gke-spot",
                    "operator": "Equal",
                    "value": "true",
                    "effect": "NoSchedule",
                }
            ]

        k8s = {
            verify.K8S_SANDBOX_TEMPLATE_PATH: {
                "apiVersion": "extensions.agents.x-k8s.io/v1beta1",
                "kind": "SandboxTemplate",
                "metadata": {
                    "name": "hussh-one-sandbox-v1",
                    "namespace": "hussh-agents",
                    "generation": 4,
                },
                "spec": {
                    "podTemplate": {
                        "spec": template_pod_spec,
                    }
                },
            },
            verify.K8S_SANDBOX_WARM_POOL_PATH: {
                "apiVersion": "extensions.agents.x-k8s.io/v1beta1",
                "kind": "SandboxWarmPool",
                "metadata": {
                    "name": "hussh-one-warm-pool",
                    "namespace": "hussh-agents",
                    "generation": 21,
                },
                "spec": {
                    "replicas": 2,
                    "sandboxTemplateRef": {"name": "hussh-one-sandbox-v1"},
                },
                "status": {
                    "observedGeneration": 21,
                    "replicas": len(standby_pod_digests),
                    "readyReplicas": len(standby_pod_digests),
                    "selector": "agents.x-k8s.io/warm-pool-sandbox=7f5019da",
                },
            },
            verify.K8S_AGENTS_PODS_PATH: {"items": pods},
            verify.K8S_SENTINEL_DEPLOYMENT_PATH: {
                "apiVersion": "apps/v1",
                "kind": "Deployment",
                "metadata": {
                    "name": "sentinel-egress-proxy",
                    "namespace": "hussh-sandbox-system",
                    "generation": 29,
                },
                "spec": {
                    "replicas": sentinel_replicas,
                    "template": {
                        "spec": {
                            "containers": [
                                {
                                    "name": "sentinel",
                                    "image": pod_image,
                                    "resources": {
                                        "requests": {"cpu": "500m", "memory": "1Gi"},
                                        "limits": {"cpu": "1", "memory": "1Gi"},
                                    },
                                }
                            ]
                        }
                    },
                },
                "status": {
                    "observedGeneration": 29,
                    "replicas": sentinel_replicas,
                    "readyReplicas": sentinel_ready,
                    "updatedReplicas": sentinel_updated,
                    "availableReplicas": sentinel_available,
                },
            },
            verify.K8S_SENTINEL_SERVICE_PATH: {
                "apiVersion": "v1",
                "kind": "Service",
                "metadata": {
                    "name": "sentinel-egress-proxy",
                    "namespace": "hussh-sandbox-system",
                    "annotations": svc_annotations,
                },
                "spec": {"clusterIP": "34.118.227.191"},
            },
            verify.K8S_SENTINEL_HPA_PATH: (
                {
                    "apiVersion": "autoscaling/v2",
                    "kind": "HorizontalPodAutoscaler",
                    "metadata": {
                        "name": "sentinel-egress-proxy",
                        "namespace": "hussh-sandbox-system",
                    },
                    "spec": {"minReplicas": 3, "maxReplicas": 12},
                }
                if include_hpa
                else None
            ),
            verify.K8S_SENTINEL_PDB_PATH: (
                {
                    "apiVersion": "policy/v1",
                    "kind": "PodDisruptionBudget",
                    "metadata": {
                        "name": "sentinel-egress-proxy",
                        "namespace": "hussh-sandbox-system",
                    },
                    "spec": {"minAvailable": 2},
                }
                if include_pdb
                else None
            ),
        }
        cloud_run = {
            ("services", "sandbox-edge-gateway"): edge_service,
            ("revisions", edge_revision): edge_rev,
        }
        return k8s, cloud_run

    def test_verify_sandbox_261219_after_proves_convergence_blocks_silent_skip_and_counts_claimed_agents(
        self,
    ):
        pod_261219 = verify.SANDBOX_RECONCILE_261219_POD_DIGEST
        edge_261219 = verify.SANDBOX_RECONCILE_261219_EDGE_DIGEST
        pod_26125 = verify.SANDBOX_ROLLBACK_26125_POD_DIGEST
        edge_26125 = verify.SANDBOX_ROLLBACK_26125_EDGE_DIGEST

        # 1. Converged 26.12.19 state with 1 claimed agent on 26.12.5 + 1 on 26.12.19 passes and leaks zero owner IDs.
        k8s, cloud_run = self._sandbox_cluster_fixtures(
            pod_digest=pod_261219,
            edge_digest=edge_261219,
            edge_revision="sandbox-edge-gateway-00050-abc",
            dynamic_discovery=True,
            sentinel_replicas=3,
            claimed_pod_digests=(pod_26125, pod_261219),
        )
        with tempfile.TemporaryDirectory() as tmp:
            receipt_path = Path(tmp) / "after.json"
            summary_path = Path(tmp) / "summary.md"
            stdout, stderr = StringIO(), StringIO()
            with (
                mock.patch.object(
                    verify,
                    "_gke_cluster_connection",
                    return_value=("192.0.2.1", "PEM", "tok"),
                ),
                mock.patch.object(
                    verify,
                    "_read_k8s_json",
                    side_effect=lambda _c, path, **_kw: k8s[path],
                ),
                mock.patch.object(
                    verify,
                    "_read_sandbox_edge_gcloud_json",
                    side_effect=lambda res, name: cloud_run[(res, name)],
                ),
                mock.patch.dict(
                    "os.environ", {"GITHUB_STEP_SUMMARY": str(summary_path)}
                ),
                redirect_stdout(stdout),
                redirect_stderr(stderr),
            ):
                rc = verify.main(
                    [
                        "verify-sandbox-261219-after",
                        "--timeout-seconds",
                        "0",
                        "--output",
                        str(receipt_path),
                    ]
                )
            self.assertEqual(rc, 0, stderr.getvalue())
            receipt_text = receipt_path.read_text(encoding="utf-8")
            receipt = json.loads(receipt_text)
            self.assertEqual(
                receipt["sandbox_edge_gateway"]["image_digest"], edge_261219
            )
            self.assertEqual(receipt["sandbox_template"]["image_digest"], pod_261219)
            self.assertEqual(receipt["sentinel_deployment"]["ready_replicas"], 3)
            self.assertEqual(
                receipt["warm_pool"]["ready_standby_pods_on_target_image"], 2
            )
            self.assertEqual(
                receipt["claimed_agents"],
                {"running_total": 2, "on_target_image": 1, "on_prior_image": 1},
            )
            combined = stdout.getvalue() + summary_path.read_text(encoding="utf-8") + receipt_text
            self.assertIn(
                "claimed_agents_on_prior_image=1 (claimed pods keep their image until sleep/wake)",
                combined,
            )
            for forbidden_pii in (
                "private-owner-pod-secret-name",
                "claim-owner-secret-uid",
                "ha1_owner_billing",
            ):
                self.assertNotIn(forbidden_pii, combined)

        # 2. Bounded polling succeeds once standby warm pool finishes recreating onto 26.12.19.
        k8s_warming, cloud_run_warming = self._sandbox_cluster_fixtures(
            pod_digest=pod_261219,
            edge_digest=edge_261219,
            edge_revision="sandbox-edge-gateway-00050-abc",
            dynamic_discovery=True,
            sentinel_replicas=3,
            standby_pod_digests=(pod_261219, pod_26125),
        )
        attempts = {"count": 0}

        def evolving_k8s(_c, path, **_kw):
            if path == verify.K8S_AGENTS_PODS_PATH:
                attempts["count"] += 1
                if attempts["count"] >= 2:
                    return k8s[path]
            return k8s_warming[path]

        with (
            mock.patch.object(
                verify, "_gke_cluster_connection", return_value=("192.0.2.1", "PEM", "tok")
            ),
            mock.patch.object(verify, "_read_k8s_json", side_effect=evolving_k8s),
            mock.patch.object(
                verify,
                "_read_sandbox_edge_gcloud_json",
                side_effect=lambda res, name: cloud_run_warming[(res, name)],
            ),
            mock.patch.object(verify.time, "sleep") as sleep_mock,
        ):
            polled = verify.verify_sandbox_261219_after(
                timeout_seconds=30, interval_seconds=5
            )
        self.assertEqual(attempts["count"], 2)
        sleep_mock.assert_called_once()
        self.assertEqual(polled["warm_pool"]["ready_standby_pods_on_target_image"], 2)

        # 3. Silent-skip / partial-rollout defects MUST fail closed (never exit 0).
        negative_cases = [
            (
                "silent_skip_all_26125",
                dict(
                    pod_digest=pod_26125,
                    edge_digest=edge_26125,
                    edge_revision=verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION,
                    dynamic_discovery=False,
                    sentinel_replicas=2,
                ),
                "sandbox_edge_image_mismatch",
            ),
            (
                "edge_missing_discovery",
                dict(
                    pod_digest=pod_261219,
                    edge_digest=edge_261219,
                    edge_revision="sandbox-edge-gateway-00050-abc",
                    dynamic_discovery=False,
                    sentinel_replicas=3,
                ),
                "sandbox_edge_sentinel_discovery_mismatch",
            ),
            (
                "sentinel_only_2_ready",
                dict(
                    pod_digest=pod_261219,
                    edge_digest=edge_261219,
                    edge_revision="sandbox-edge-gateway-00050-abc",
                    dynamic_discovery=True,
                    sentinel_replicas=3,
                    sentinel_ready=2,
                ),
                "sentinel_replicas_not_ready",
            ),
            (
                "warm_pool_still_on_old_image",
                dict(
                    pod_digest=pod_261219,
                    edge_digest=edge_261219,
                    edge_revision="sandbox-edge-gateway-00050-abc",
                    dynamic_discovery=True,
                    sentinel_replicas=3,
                    standby_pod_digests=(pod_26125, pod_26125),
                ),
                "warm_pool_standby_pods_not_ready",
            ),
        ]
        for label, kwargs, expected_code in negative_cases:
            with self.subTest(defect=label):
                bad_k8s, bad_cr = self._sandbox_cluster_fixtures(**kwargs)
                with (
                    mock.patch.object(
                        verify,
                        "_gke_cluster_connection",
                        return_value=("192.0.2.1", "PEM", "tok"),
                    ),
                    mock.patch.object(
                        verify,
                        "_read_k8s_json",
                        side_effect=lambda _c, path, **_kw: bad_k8s[path],
                    ),
                    mock.patch.object(
                        verify,
                        "_read_sandbox_edge_gcloud_json",
                        side_effect=lambda res, name: bad_cr[(res, name)],
                    ),
                ):
                    with self.assertRaisesRegex(verify.VerificationError, expected_code):
                        verify.verify_sandbox_261219_after(
                            timeout_seconds=0, interval_seconds=1
                        )

    def test_verify_sandbox_261219_after_accepts_equivalent_amd64_child_digest_and_fails_closed(
        self,
    ):
        repo = verify.SANDBOX_RECONCILE_261219_POD_REPO
        pod_261219 = verify.SANDBOX_RECONCILE_261219_POD_DIGEST
        amd64_child = verify.SANDBOX_RECONCILE_261219_EDGE_DIGEST
        cached_dark_index = "sha256:57a313612b34" + "a" * 52
        mismatched_index = "sha256:999999999999" + "b" * 52
        other_amd64_child = "sha256:111111111111" + "c" * 52
        unresolvable_index = "sha256:222222222222" + "d" * 52
        attestation_only_index = "sha256:333333333333" + "e" * 52
        ambiguous_amd64_index = "sha256:444444444444" + "f" * 52

        def _oci_index(child_digest: str) -> tuple[dict[str, object], str]:
            return (
                {
                    "schemaVersion": 2,
                    "mediaType": "application/vnd.oci.image.index.v1+json",
                    "manifests": [
                        {
                            "mediaType": "application/vnd.oci.image.manifest.v1+json",
                            "digest": child_digest,
                            "platform": {"architecture": "amd64", "os": "linux"},
                        },
                        {
                            "mediaType": "application/vnd.oci.image.manifest.v1+json",
                            "digest": "sha256:" + "9" * 64,
                            "platform": {"architecture": "unknown", "os": "unknown"},
                            "annotations": {
                                "vnd.docker.reference.type": "attestation-manifest"
                            },
                        },
                    ],
                },
                "application/vnd.oci.image.index.v1+json",
            )

        manifests: dict[str, tuple[dict[str, object], str]] = {
            pod_261219: _oci_index(amd64_child),
            cached_dark_index: _oci_index(amd64_child),
            mismatched_index: _oci_index(other_amd64_child),
            attestation_only_index: (
                {
                    "schemaVersion": 2,
                    "mediaType": "application/vnd.oci.image.index.v1+json",
                    "manifests": [
                        {
                            "mediaType": "application/vnd.oci.image.manifest.v1+json",
                            "digest": amd64_child,
                            "platform": {"architecture": "amd64", "os": "linux"},
                            "annotations": {
                                "vnd.docker.reference.type": "attestation-manifest"
                            },
                        }
                    ],
                },
                "application/vnd.oci.image.index.v1+json",
            ),
            ambiguous_amd64_index: (
                {
                    "schemaVersion": 2,
                    "mediaType": "application/vnd.oci.image.index.v1+json",
                    "manifests": [
                        {
                            "mediaType": "application/vnd.oci.image.manifest.v1+json",
                            "digest": amd64_child,
                            "platform": {"architecture": "amd64", "os": "linux"},
                        },
                        {
                            "mediaType": "application/vnd.oci.image.manifest.v1+json",
                            "digest": other_amd64_child,
                            "platform": {"architecture": "amd64", "os": "linux"},
                        },
                    ],
                },
                "application/vnd.oci.image.index.v1+json",
            ),
        }

        def fake_fetch(manifest_repo: str, digest: str, *, token: str):
            self.assertEqual(manifest_repo, repo)
            self.assertEqual(token, "tok")
            if digest in manifests:
                return manifests[digest]
            raise verify.VerificationError("artifact_manifest_unavailable")

        # (a) Cached node reporting prior dark-stage index 57a313612b34 resolving to the
        # exact same linux/amd64 child digest 5e822d186950 as target a00e45ef8bd2 passes.
        k8s_cached, cr_cached = self._sandbox_cluster_fixtures(
            pod_digest=pod_261219,
            edge_digest=amd64_child,
            edge_revision="sandbox-edge-gateway-00050-abc",
            dynamic_discovery=True,
            sentinel_replicas=3,
            standby_pod_digests=(pod_261219, pod_261219),
            standby_pod_image_ids=(
                f"{repo}@{pod_261219}",
                f"docker-pullable://{repo}@{cached_dark_index}",
            ),
        )
        with (
            mock.patch.object(
                verify,
                "_gke_cluster_connection",
                return_value=("192.0.2.1", "PEM", "tok"),
            ),
            mock.patch.object(
                verify,
                "_read_k8s_json",
                side_effect=lambda _c, path, **_kw: k8s_cached[path],
            ),
            mock.patch.object(
                verify,
                "_read_sandbox_edge_gcloud_json",
                side_effect=lambda res, name: cr_cached[(res, name)],
            ),
            mock.patch.object(
                verify,
                "_fetch_artifact_manifest_json",
                side_effect=fake_fetch,
            ) as fetch_mock,
        ):
            receipt = verify.verify_sandbox_261219_after(
                timeout_seconds=0, interval_seconds=1
            )
        self.assertEqual(receipt["warm_pool"]["ready_standby_pods_on_target_image"], 2)
        self.assertEqual(fetch_mock.call_count, 2)

        # (b) Direct linux/amd64 child digest 5e822d186950 passes both via
        # verify_sandbox_261219_after and dynamically without pre-listing it in allowed_edge_digests.
        k8s_direct, cr_direct = self._sandbox_cluster_fixtures(
            pod_digest=pod_261219,
            edge_digest=pod_261219,
            edge_revision="sandbox-edge-gateway-00050-abc",
            dynamic_discovery=True,
            sentinel_replicas=3,
            standby_pod_digests=(pod_261219, pod_261219),
            standby_pod_image_ids=(
                f"docker-pullable://{repo}@{amd64_child}",
                f"{repo}@{amd64_child}",
            ),
        )
        with (
            mock.patch.object(
                verify,
                "_gke_cluster_connection",
                return_value=("192.0.2.1", "PEM", "tok"),
            ),
            mock.patch.object(
                verify,
                "_read_k8s_json",
                side_effect=lambda _c, path, **_kw: k8s_direct[path],
            ),
            mock.patch.object(
                verify,
                "_read_sandbox_edge_gcloud_json",
                side_effect=lambda res, name: cr_direct[(res, name)],
            ),
            mock.patch.object(
                verify,
                "_fetch_artifact_manifest_json",
                side_effect=fake_fetch,
            ) as direct_fetch_mock,
        ):
            direct_receipt = verify.verify_sandbox_261219_after(
                timeout_seconds=0, interval_seconds=1
            )
            self.assertEqual(
                direct_receipt["warm_pool"]["ready_standby_pods_on_target_image"], 2
            )
            eval_receipt, eval_failures = verify._evaluate_sandbox_posture(
                ("192.0.2.1", "PEM", "tok"),
                operation=verify.SANDBOX_RECONCILE_261219_OPERATION,
                expected_pod_digest=pod_261219,
                allowed_edge_digests=frozenset({pod_261219}),
                expected_edge_revision=None,
                expected_dynamic_discovery=True,
                min_sentinel_replicas=3,
                exact_sentinel_spec_replicas=None,
                require_no_hpa=False,
                require_no_discovery_annotation=False,
                require_no_template_image_tag=False,
                min_warm_standby_ready=2,
            )
        self.assertEqual(eval_failures, [])
        self.assertEqual(
            eval_receipt["warm_pool"]["ready_standby_pods_on_target_image"], 2
        )
        # Resolved expected_pod_digest once and reused cache across both pods.
        self.assertEqual(direct_fetch_mock.call_count, 1)

        # (c) Mismatched amd64 child digest, failed resolution, malformed/ambiguous index,
        # or unapproved imageID repository MUST fail closed.
        fail_cases = (
            ("mismatched_amd64_child", f"{repo}@{mismatched_index}", fake_fetch),
            ("different_direct_child", f"{repo}@{other_amd64_child}", fake_fetch),
            ("observed_resolution_failed", f"{repo}@{unresolvable_index}", fake_fetch),
            (
                "expected_resolution_failed",
                f"{repo}@{cached_dark_index}",
                mock.Mock(
                    side_effect=verify.VerificationError(
                        "artifact_manifest_unavailable"
                    )
                ),
            ),
            ("attestation_only_index", f"{repo}@{attestation_only_index}", fake_fetch),
            ("ambiguous_amd64_index", f"{repo}@{ambiguous_amd64_index}", fake_fetch),
            (
                "unapproved_repo_in_image_id",
                f"us-central1-docker.pkg.dev/other-proj/repo/img@{amd64_child}",
                fake_fetch,
            ),
        )
        for label, bad_image_id, fetcher in fail_cases:
            with self.subTest(case=label):
                bad_k8s, bad_cr = self._sandbox_cluster_fixtures(
                    pod_digest=pod_261219,
                    edge_digest=amd64_child,
                    edge_revision="sandbox-edge-gateway-00050-abc",
                    dynamic_discovery=True,
                    sentinel_replicas=3,
                    standby_pod_digests=(pod_261219, pod_261219),
                    standby_pod_image_ids=(f"{repo}@{pod_261219}", bad_image_id),
                )
                with (
                    mock.patch.object(
                        verify,
                        "_gke_cluster_connection",
                        return_value=("192.0.2.1", "PEM", "tok"),
                    ),
                    mock.patch.object(
                        verify,
                        "_read_k8s_json",
                        side_effect=lambda _c, path, **_kw: bad_k8s[path],
                    ),
                    mock.patch.object(
                        verify,
                        "_read_sandbox_edge_gcloud_json",
                        side_effect=lambda res, name: bad_cr[(res, name)],
                    ),
                    mock.patch.object(
                        verify,
                        "_fetch_artifact_manifest_json",
                        side_effect=fetcher,
                    ),
                ):
                    with self.assertRaisesRegex(
                        verify.VerificationError, "warm_pool_standby_pods_not_ready"
                    ):
                        verify.verify_sandbox_261219_after(
                            timeout_seconds=0, interval_seconds=1
                        )

    def test_fetch_artifact_manifest_json_enforces_allowlist_and_sha256_integrity(self):
        import hashlib
        import urllib.error

        repo = verify.SANDBOX_RECONCILE_261219_POD_REPO
        raw_manifest = json.dumps(
            {
                "schemaVersion": 2,
                "mediaType": "application/vnd.oci.image.index.v1+json",
                "manifests": [
                    {
                        "mediaType": "application/vnd.oci.image.manifest.v1+json",
                        "digest": verify.SANDBOX_RECONCILE_261219_EDGE_DIGEST,
                        "platform": {"architecture": "amd64", "os": "linux"},
                    }
                ],
            }
        ).encode("utf-8")
        exact_digest = f"sha256:{hashlib.sha256(raw_manifest).hexdigest()}"

        class _FakeResponse:
            def __init__(self, body: bytes, content_type: str):
                self._body = body
                self.headers = {"Content-Type": content_type}

            def read(self) -> bytes:
                return self._body

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

        with mock.patch.object(
            verify.urllib.request,
            "urlopen",
            return_value=_FakeResponse(
                raw_manifest, "application/vnd.oci.image.index.v1+json; charset=utf-8"
            ),
        ) as open_mock:
            payload, content_type = verify._fetch_artifact_manifest_json(
                repo, exact_digest, token="secret-tok"
            )
        self.assertEqual(content_type, "application/vnd.oci.image.index.v1+json")
        self.assertEqual(
            verify._extract_amd64_child_manifest_digest(
                exact_digest, payload, content_type
            ),
            verify.SANDBOX_RECONCILE_261219_EDGE_DIGEST,
        )
        req = open_mock.call_args.args[0]
        self.assertEqual(
            req.full_url,
            f"https://us-central1-docker.pkg.dev/v2/hushh-pda/one-pod-release/consent-protocol-pod/manifests/{exact_digest}",
        )
        self.assertEqual(req.get_header("Authorization"), "Bearer secret-tok")

        # Tampered manifest body must fail closed on SHA256 mismatch.
        with mock.patch.object(
            verify.urllib.request,
            "urlopen",
            return_value=_FakeResponse(
                b'{"schemaVersion":2}', "application/vnd.oci.image.index.v1+json"
            ),
        ):
            with self.assertRaisesRegex(
                verify.VerificationError, "artifact_manifest_digest_mismatch"
            ):
                verify._fetch_artifact_manifest_json(
                    repo, exact_digest, token="secret-tok"
                )

        # Unapproved repository and invalid digest must fail closed before network I/O.
        with self.assertRaisesRegex(
            verify.VerificationError, "unapproved_artifact_image"
        ):
            verify._fetch_artifact_manifest_json(
                "us-central1-docker.pkg.dev/other/repo/img",
                exact_digest,
                token="secret-tok",
            )
        with self.assertRaisesRegex(
            verify.VerificationError, "artifact_image_digest_invalid"
        ):
            verify._fetch_artifact_manifest_json(repo, "sha256:bad", token="secret-tok")

        # Network/HTTP failure must raise artifact_manifest_unavailable.
        with mock.patch.object(
            verify.urllib.request,
            "urlopen",
            side_effect=urllib.error.URLError("offline"),
        ):
            with self.assertRaisesRegex(
                verify.VerificationError, "artifact_manifest_unavailable"
            ):
                verify._fetch_artifact_manifest_json(
                    repo, exact_digest, token="secret-tok"
                )

    def test_snapshot_sandbox_261219_allowlist_only_blocks_all_public_repo_leaks(
        self,
    ):
        import re

        k8s, cloud_run = self._sandbox_cluster_fixtures(
            pod_digest=verify.SANDBOX_ROLLBACK_26125_POD_DIGEST,
            edge_digest=verify.SANDBOX_ROLLBACK_26125_EDGE_DIGEST,
            edge_revision=verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION,
            dynamic_discovery=False,
            sentinel_replicas=2,
            include_hpa=False,
            include_pdb=False,
            include_discovery_annotation=False,
            template_spot=True,
            template_memory="4Gi",
        )
        # Plant realistic Production infrastructure, network, cert, email, URL, and secret canaries.
        pem_cert = (
            "-----BEGIN CERTIFICATE-----\n"
            "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA1234567890abcdef\n"
            "-----END CERTIFICATE-----"
        )
        b64_cert = "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSUJJamFOQmdrcWhraUc5dzBC"
        canaries = [
            "10.128.0.5",
            "34.120.1.2",
            "34.118.227.191",
            "https://34.120.1.2",
            "https://sandbox-edge-gateway-rpphvsc3tq-uc.a.run.app",
            "https://dark-53092292654-1---sandbox-edge-gateway-rpphvsc3tq-uc.a.run.app",
            "http://sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local:8080",
            "us-central1-docker.pkg.dev",
            "hussh-sandbox-edge-prod@hushh-pda.iam.gserviceaccount.com",
            "hussh-sandbox-task-worker@hushh-pda.iam.gserviceaccount.com",
            "consent-protocol-runtime@hushh-pda.iam.gserviceaccount.com",
            "api.openai.com,generativelanguage.googleapis.com",
            "BEGIN CERTIFICATE",
            b64_cert,
            "CANARY_SECRET_VALUE_1",
            "CANARY_TOKEN_VALUE_2",
            "CANARY_KEY_VALUE_3",
            "CANARY_PASSWORD_VALUE_4",
            "canary-k8s-secret-ref-name",
            "canary-envfrom-secret",
            "canary-last-applied-secret",
            "canary-annotation-secret",
            "canary-volume-secret",
            "canary-managed-fields",
        ]
        k8s[verify.K8S_SANDBOX_TEMPLATE_PATH]["metadata"]["annotations"] = {
            "kubectl.kubernetes.io/last-applied-configuration": '{"secret":"canary-last-applied-secret","ip":"10.128.0.5"}',
            "example.io/auth-header": "canary-annotation-secret",
            "cluster-autoscaler.kubernetes.io/safe-to-evict": "false",
        }
        k8s[verify.K8S_SANDBOX_TEMPLATE_PATH]["metadata"]["managedFields"] = [
            {"manager": "canary-managed-fields"}
        ]
        k8s[verify.K8S_SANDBOX_TEMPLATE_PATH]["spec"]["podTemplate"]["spec"]["hostAliases"] = [
            {"ip": "10.128.0.5", "hostnames": ["sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local"]}
        ]
        k8s[verify.K8S_SANDBOX_TEMPLATE_PATH]["spec"]["podTemplate"]["spec"]["volumes"] = [
            {"name": "secret-vol", "secret": {"secretName": "canary-volume-secret"}},
            {"name": "runtime-tmp", "emptyDir": {"medium": "Memory"}},
        ]
        k8s[verify.K8S_SANDBOX_TEMPLATE_PATH]["spec"]["podTemplate"]["spec"]["containers"][
            0
        ]["env"] = [
            {"name": "HUSSH_POD_MODE", "value": "1"},
            {"name": "HTTP_PROXY", "value": "http://10.128.0.5:3128"},
            {"name": "HUSSH_SANDBOX_PROFILE", "value": "virgin_pool_v1"},
            {"name": "GOOGLE_WEB_OAUTH_CLIENT_ID", "valueFrom": {"secretKeyRef": {"name": "canary-k8s-secret-ref-name", "key": "id"}}},
        ]
        k8s[verify.K8S_SENTINEL_DEPLOYMENT_PATH]["spec"]["template"]["spec"]["containers"][
            0
        ]["envFrom"] = [{"secretRef": {"name": "canary-envfrom-secret"}}]
        k8s[verify.K8S_SENTINEL_DEPLOYMENT_PATH]["spec"]["template"]["spec"]["containers"][
            0
        ]["env"] = [
            {"name": "ENVIRONMENT", "value": "production"},
            {"name": "SENTINEL_SYSTEM_ALLOW_HOSTS", "value": "api.openai.com,generativelanguage.googleapis.com"},
            {"name": "API_SECRET", "value": "CANARY_SECRET_VALUE_1"},
            {"name": "CONTROL_TOKEN", "value": "CANARY_TOKEN_VALUE_2"},
            {"name": "HMAC_KEY", "value": "CANARY_KEY_VALUE_3"},
            {"name": "DB_PASSWORD", "value": "CANARY_PASSWORD_VALUE_4"},
            {
                "name": "PLAID_CLIENT_ID",
                "valueFrom": {
                    "secretKeyRef": {"name": "canary-k8s-secret-ref-name", "key": "id"}
                },
            },
        ]
        edge_rev = cloud_run[("revisions", verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION)]
        edge_rev["spec"]["containers"][0]["env"].extend(
            [
                {"name": "HUSSH_K8S_API_SERVER", "value": "https://34.120.1.2"},
                {"name": "HUSSH_K8S_CA_CERT_B64", "value": b64_cert},
                {"name": "HUSSH_K8S_CA_PEM", "value": pem_cert},
                {
                    "name": "HUSSH_SANDBOX_TASK_WORKER_EMAIL",
                    "value": "hussh-sandbox-task-worker@hushh-pda.iam.gserviceaccount.com",
                },
                {
                    "name": "HUSHH_SCHEDULER_CALLER_EMAILS",
                    "value": "consent-protocol-runtime@hushh-pda.iam.gserviceaccount.com",
                },
                {
                    "name": "SENTINEL_MODEL_GATEWAY_URL",
                    "value": "http://sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local:8080",
                },
                {
                    "name": "HUSSH_SANDBOX_EDGE_PUBLIC_URL",
                    "value": "https://sandbox-edge-gateway-rpphvsc3tq-uc.a.run.app",
                },
                {"name": "CORS_ALLOWED_ORIGINS", "value": "https://one.hussh.si,https://api.hushh.ai"},
            ]
        )

        read_paths: list[str] = []

        def fake_k8s(_c, path, *, allow_not_found=False):
            read_paths.append(path)
            return k8s[path]

        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "pre-reconcile.json"
            with (
                mock.patch.object(
                    verify,
                    "_gke_cluster_connection",
                    return_value=("34.120.1.2", pem_cert, "tok"),
                ),
                mock.patch.object(verify, "_read_k8s_json", side_effect=fake_k8s),
                mock.patch.object(
                    verify,
                    "_read_sandbox_edge_gcloud_json",
                    side_effect=lambda res, name: cloud_run[(res, name)],
                ),
                redirect_stdout(StringIO()),
            ):
                rc = verify.main(["snapshot-sandbox-261219", "--output", str(out_path)])
            self.assertEqual(rc, 0)
            raw = out_path.read_text(encoding="utf-8")
            snapshot = json.loads(raw)

        # Zero reads of Secret, SandboxClaim, or Pod objects.
        for path in read_paths:
            self.assertNotIn("secrets", path)
            self.assertNotIn("sandboxclaims", path)
            self.assertNotIn("/pods", path)

        # Strict public-repo regex leak guard over serialized artifact JSON.
        leak_regexes = {
            "ipv4": re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b"),
            "url": re.compile(r"https?://", re.IGNORECASE),
            "pkg_or_run_host": re.compile(
                r"\.(?:pkg\.dev|run\.app|gserviceaccount\.com|svc\.cluster\.local|googleapis\.com)\b",
                re.IGNORECASE,
            ),
            "email_or_at": re.compile(r"@"),
            "certificate": re.compile(
                r"BEGIN\s+(?:[A-Z ]+)?(?:CERTIFICATE|PRIVATE KEY|PUBLIC KEY)|LS0tLS1|\bMII[A-Za-z0-9+/]{24,}",
                re.IGNORECASE,
            ),
        }
        for label, pattern in leak_regexes.items():
            self.assertIsNone(
                pattern.search(raw),
                f"Public-repo snapshot leaked {label}: {pattern.search(raw)}",
            )
        for canary in canaries:
            self.assertNotIn(canary, raw)

        # Verify allowlisted fields are accurately captured.
        self.assertTrue(snapshot["allowlist_only"])
        self.assertEqual(
            snapshot["sandbox_edge_gateway"]["revision_name"],
            verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION,
        )
        self.assertEqual(
            snapshot["sandbox_edge_gateway"]["image_digest"],
            verify.SANDBOX_ROLLBACK_26125_EDGE_DIGEST,
        )
        self.assertEqual(
            snapshot["sandbox_edge_gateway"]["resources"],
            {"cpu": "2", "memory": "2Gi"},
        )
        self.assertEqual(
            snapshot["sandbox_edge_gateway"]["traffic"],
            [
                {
                    "revision_name": verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION,
                    "percent": 100,
                    "tag_present": False,
                },
                {
                    "revision_name": "sandbox-edge-gateway-dark-53092292654-1",
                    "percent": 0,
                    "tag_present": True,
                    "tag": "dark-53092292654-1",
                },
            ],
        )
        self.assertIn("HUSSH_K8S_API_SERVER", snapshot["sandbox_edge_gateway"]["env_names"])
        self.assertIn("HUSSH_K8S_CA_CERT_B64", snapshot["sandbox_edge_gateway"]["env_names"])
        self.assertEqual(
            snapshot["sandbox_template"],
            {
                "image_digest": verify.SANDBOX_ROLLBACK_26125_POD_DIGEST,
                "resources": {"cpu": "2000m", "memory": "4Gi"},
                "resource_requests": {"cpu": "2000m", "memory": "4Gi"},
                "spot": True,
                "env_names": [
                    "GOOGLE_WEB_OAUTH_CLIENT_ID",
                    "HTTP_PROXY",
                    "HUSSH_POD_MODE",
                    "HUSSH_SANDBOX_PROFILE",
                ],
            },
        )
        self.assertEqual(
            snapshot["sandbox_warm_pool"],
            {"replicas": 2, "ready_replicas": 2},
        )
        self.assertEqual(
            snapshot["sentinel_deployment"],
            {
                "image_digest": verify.SANDBOX_ROLLBACK_26125_POD_DIGEST,
                "replicas": 2,
                "ready_replicas": 2,
                "updated_replicas": 2,
                "available_replicas": 2,
                "resources": {"cpu": "1", "memory": "1Gi"},
                "resource_requests": {"cpu": "500m", "memory": "1Gi"},
                "spot": False,
                "env_names": [
                    "API_SECRET",
                    "CONTROL_TOKEN",
                    "DB_PASSWORD",
                    "ENVIRONMENT",
                    "HMAC_KEY",
                    "PLAID_CLIENT_ID",
                    "SENTINEL_SYSTEM_ALLOW_HOSTS",
                ],
            },
        )
        self.assertEqual(
            snapshot["sentinel_posture"],
            {
                "has_hpa": False,
                "has_pdb": False,
                "has_discovery_annotation": False,
                "hpa_min_replicas": None,
                "hpa_max_replicas": None,
                "pdb_min_available": None,
            },
        )

        # Spot detection also recognizes tolerations and non-Spot standard machines + HPA/PDB/annotation true.
        k8s_std, _ = self._sandbox_cluster_fixtures(
            pod_digest=verify.SANDBOX_RECONCILE_261219_POD_DIGEST,
            edge_digest=verify.SANDBOX_RECONCILE_261219_EDGE_DIGEST,
            edge_revision="sandbox-edge-gateway-00050-abc",
            dynamic_discovery=True,
            sentinel_replicas=3,
            include_hpa=True,
            include_pdb=True,
            include_discovery_annotation=True,
            template_spot=False,
            template_spot_toleration=False,
            template_memory="6Gi",
        )
        self.assertFalse(
            verify._allowlisted_sandbox_template_summary(
                k8s_std[verify.K8S_SANDBOX_TEMPLATE_PATH]
            )["spot"]
        )
        self.assertEqual(
            verify._allowlisted_sentinel_posture_summary(
                sentinel_service=k8s_std[verify.K8S_SENTINEL_SERVICE_PATH],
                sentinel_hpa=k8s_std[verify.K8S_SENTINEL_HPA_PATH],
                sentinel_pdb=k8s_std[verify.K8S_SENTINEL_PDB_PATH],
            ),
            {
                "has_hpa": True,
                "has_pdb": True,
                "has_discovery_annotation": True,
                "hpa_min_replicas": 3,
                "hpa_max_replicas": 12,
                "pdb_min_available": 2,
            },
        )
        k8s_tol, _ = self._sandbox_cluster_fixtures(
            pod_digest=verify.SANDBOX_RECONCILE_261219_POD_DIGEST,
            edge_digest=verify.SANDBOX_RECONCILE_261219_EDGE_DIGEST,
            edge_revision="sandbox-edge-gateway-00050-abc",
            dynamic_discovery=True,
            sentinel_replicas=3,
            template_spot=False,
            template_spot_toleration=True,
        )
        self.assertTrue(
            verify._allowlisted_sandbox_template_summary(
                k8s_tol[verify.K8S_SANDBOX_TEMPLATE_PATH]
            )["spot"]
        )

        # Defense-in-depth leak guard fails closed on any IP, URL, email, or certificate.
        for leak_name, dirty_payload in (
            ("ipv4", {"x": "10.128.0.5"}),
            ("url", {"x": "https://example.invalid/path"}),
            ("pkg_dev", {"x": "us-central1-docker.pkg.dev/hushh-pda/img"}),
            ("email", {"x": "sa@hushh-pda.iam.gserviceaccount.com"}),
            ("pem", {"x": pem_cert}),
            ("b64_cert", {"x": b64_cert}),
        ):
            with self.subTest(defense_in_depth=leak_name):
                with self.assertRaisesRegex(
                    verify.VerificationError, "sandbox_snapshot_leak_detected"
                ):
                    verify._assert_sandbox_snapshot_leak_free(dirty_payload)

        # Allowlist boundary rejects Secret and SandboxClaim reads & processing.
        for forbidden_path in (
            "/api/v1/namespaces/hussh-sandbox-system/secrets",
            "/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/hussh-agents/sandboxclaims",
        ):
            with self.assertRaisesRegex(
                verify.VerificationError, "unapproved_k8s_resource"
            ):
                verify._read_k8s_json(("192.0.2.1", "PEM", "tok"), forbidden_path)
        for forbidden_kind in ("Secret", "SandboxClaim"):
            with self.assertRaisesRegex(
                verify.VerificationError, "forbidden_snapshot_kind"
            ):
                verify._assert_allowed_snapshot_resource(
                    {"kind": forbidden_kind, "metadata": {}}
                )

    def test_rollback_sandbox_261219_dispatch_before_after_and_workflow_isolation(self):
        pinned_sha = verify.SANDBOX_RECONCILE_261219_SHA
        valid_inputs = {
            **verify_inputs("rollback_sandbox_261219"),
            "sha": pinned_sha,
        }
        self.assertEqual(
            validate_dispatch(valid_inputs, hold_active=True),
            "rollback_sandbox_261219",
        )
        self.assertEqual(
            validate_dispatch(valid_inputs, hold_active=False),
            "rollback_sandbox_261219",
        )
        for bad_context in (
            {"event_name": "push"},
            {"ref": "refs/heads/dev"},
            {"repository": "other/repo"},
        ):
            with self.subTest(bad_context=bad_context):
                with self.assertRaises(verify.VerificationError):
                    validate_dispatch(valid_inputs, **bad_context)
        for bad_sha in ("", SHA, "deadbeef"):
            with self.subTest(bad_sha=bad_sha):
                with self.assertRaisesRegex(
                    verify.VerificationError, "sandbox_rollback_sha_invalid"
                ):
                    validate_dispatch({**valid_inputs, "sha": bad_sha})
        for field, value in (
            ("scope", "all"),
            ("traffic_posture", "live"),
            ("promote_dark_train", "true"),
        ):
            with self.subTest(mutated=field):
                with self.assertRaisesRegex(
                    verify.VerificationError, "sandbox_rollback_inputs_invalid"
                ):
                    validate_dispatch({**valid_inputs, field: value})

        # Pre-rollback verification passes on pinned 00044-tfq (2e963f22) + AR a854d4bc, and blocks drift.
        k8s_rb, cr_rb = self._sandbox_cluster_fixtures(
            pod_digest=verify.SANDBOX_ROLLBACK_26125_POD_DIGEST,
            edge_digest=verify.SANDBOX_ROLLBACK_26125_EDGE_DIGEST,
            edge_revision=verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION,
            dynamic_discovery=False,
            sentinel_replicas=2,
            include_hpa=False,
            include_discovery_annotation=False,
        )
        with (
            mock.patch.object(
                verify,
                "_read_sandbox_edge_gcloud_json",
                side_effect=lambda res, name: cr_rb[(res, name)],
            ),
            mock.patch.object(
                verify,
                "_read_artifact_image_digest",
                return_value=verify.SANDBOX_ROLLBACK_26125_POD_DIGEST,
            ),
        ):
            before = verify.verify_sandbox_261219_rollback_before()
        self.assertEqual(
            before["rollback_edge_revision"],
            verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION,
        )
        self.assertFalse(before["rollback_edge_sentinel_dynamic_discovery"])

        # Wrong image on 00044-tfq MUST fail pre-rollback check before traffic shift.
        bad_rev = copy.deepcopy(
            cr_rb[("revisions", verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION)]
        )
        bad_rev["status"]["imageDigest"] = (
            f"{verify.SANDBOX_RECONCILE_261219_POD_REPO}@sha256:" + "0" * 64
        )
        with mock.patch.object(
            verify, "_read_sandbox_edge_gcloud_json", return_value=bad_rev
        ):
            with self.assertRaisesRegex(
                verify.VerificationError, "sandbox_rollback_edge_image_mismatch"
            ):
                verify.verify_sandbox_261219_rollback_before()

        # Post-rollback verification passes on clean 26.12.5 posture and rejects lingering HPA or annotation.
        with (
            mock.patch.object(
                verify,
                "_gke_cluster_connection",
                return_value=("192.0.2.1", "PEM", "tok"),
            ),
            mock.patch.object(
                verify,
                "_read_k8s_json",
                side_effect=lambda _c, path, **_kw: k8s_rb[path],
            ),
            mock.patch.object(
                verify,
                "_read_sandbox_edge_gcloud_json",
                side_effect=lambda res, name: cr_rb[(res, name)],
            ),
        ):
            after_rb = verify.verify_sandbox_261219_rollback_after(
                timeout_seconds=0, interval_seconds=1
            )
        self.assertEqual(
            after_rb["sandbox_edge_gateway"]["serving_revision"],
            verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION,
        )
        self.assertEqual(after_rb["sentinel_deployment"]["ready_replicas"], 2)
        self.assertFalse(after_rb["sandbox_template"]["has_pod_image_tag_env"])

        for label, extra, expected_err in (
            ("hpa_left_behind", {"include_hpa": True}, "sentinel_hpa_still_present"),
            (
                "discovery_annotation_left_behind",
                {"include_discovery_annotation": True},
                "sentinel_discovery_annotation_still_present",
            ),
            (
                "gateway_not_00044",
                {"edge_revision": "sandbox-edge-gateway-00050-abc"},
                "sandbox_edge_revision_mismatch",
            ),
            (
                "template_image_tag_left_behind_value",
                {
                    "template_env": [
                        {"name": "HUSSH_POD_MODE", "value": "1"},
                        {
                            "name": "HUSSH_POD_IMAGE_TAG",
                            "value": verify.SANDBOX_RECONCILE_261219_POD_TAG,
                        },
                    ]
                },
                "sandbox_template_image_tag_present",
            ),
            (
                "template_image_tag_left_behind_empty_or_ref",
                {
                    "template_env": [
                        {"name": "HUSSH_POD_IMAGE_TAG"},
                    ]
                },
                "sandbox_template_image_tag_present",
            ),
        ):
            with self.subTest(rollback_defect=label):
                bad_k8s, bad_cr = self._sandbox_cluster_fixtures(
                    pod_digest=verify.SANDBOX_ROLLBACK_26125_POD_DIGEST,
                    edge_digest=verify.SANDBOX_ROLLBACK_26125_EDGE_DIGEST,
                    edge_revision=extra.get(
                        "edge_revision", verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION
                    ),
                    dynamic_discovery=False,
                    sentinel_replicas=2,
                    include_hpa=extra.get("include_hpa", False),
                    include_discovery_annotation=extra.get(
                        "include_discovery_annotation", False
                    ),
                    template_env=extra.get("template_env"),
                )
                with (
                    mock.patch.object(
                        verify,
                        "_gke_cluster_connection",
                        return_value=("192.0.2.1", "PEM", "tok"),
                    ),
                    mock.patch.object(
                        verify,
                        "_read_k8s_json",
                        side_effect=lambda _c, path, **_kw: bad_k8s[path],
                    ),
                    mock.patch.object(
                        verify,
                        "_read_sandbox_edge_gcloud_json",
                        side_effect=lambda res, name: bad_cr[(res, name)],
                    ),
                ):
                    with self.assertRaisesRegex(verify.VerificationError, expected_err):
                        verify.verify_sandbox_261219_rollback_after(
                            timeout_seconds=0, interval_seconds=1
                        )

    def test_reconcile_sandbox_261219_workflow_job_isolation_and_pinning(self):
        import re

        workflow = (ROOT / ".github/workflows/deploy-production.yml").read_text(
            encoding="utf-8"
        )
        input_source = workflow.split("    inputs:\n", 1)[1].split(
            "\npermissions:", 1
        )[0]
        self.assertIn("- reconcile_sandbox_261219", input_source)
        self.assertIn("- rollback_sandbox_261219", input_source)

        jobs_section = workflow.split("jobs:\n", 1)[1]

        def job_block(job_id: str) -> str:
            match = re.search(
                rf"^  {re.escape(job_id)}:\n(.*?)(?=^  [a-zA-Z0-9_-]+:\n|\Z)",
                jobs_section,
                flags=re.MULTILINE | re.DOTALL,
            )
            self.assertIsNotNone(match, f"workflow job missing: {job_id}")
            return match.group(0)

        security = job_block("deployment-security")
        self.assertIn(
            "needs.validate-dispatch.outputs.operation == 'reconcile_sandbox_261219'",
            security,
        )
        self.assertIn(
            "needs.validate-dispatch.outputs.operation == 'rollback_sandbox_261219'",
            security,
        )

        rcc = job_block("release-control-center")
        self.assertIn("- reconcile-sandbox-261219", rcc)
        self.assertIn("- rollback-sandbox-261219", rcc)

        job = job_block("reconcile-sandbox-261219")
        for required in (
            "needs: [validate-dispatch, deployment-security]",
            "environment: production",
            "needs.validate-dispatch.outputs.operation == 'reconcile_sandbox_261219'",
            f"inputs.sha == '{verify.SANDBOX_RECONCILE_261219_SHA}'",
            "id: dispatch-authority",
            "production_emergency.py dispatch",
            '--actor "$GITHUB_ACTOR"',
            '--actor "$GITHUB_TRIGGERING_ACTOR"',
            "verify-current-production.py verify-sandbox-261219",
            "snapshot-sandbox-261219",
            "prod-sandbox-261219-pre-reconcile-${{ github.run_id }}-${{ github.run_attempt }}",
            f"ref: {verify.SANDBOX_RECONCILE_261219_SHA}",
            "path: pinned-261219",
            "working-directory: pinned-261219",
            'test -s "$GOOGLE_APPLICATION_CREDENTIALS"',
            f'HUSSH_EXPECTED_POD_TAG="{verify.SANDBOX_RECONCILE_261219_POD_TAG}"',
            "bash scripts/deploy/reconcile-sandbox-cluster.sh",
            "verify-sandbox-261219-after",
            "--timeout-seconds 600",
        ):
            self.assertIn(required, job)

        # Must run preflight + pre-reconcile snapshot BEFORE checking out pinned app commit & reconciling,
        # and post-reconcile proof AFTER reconciling.
        self.assertLess(
            job.index("verify-current-production.py verify-sandbox-261219"),
            job.index("snapshot-sandbox-261219"),
        )
        self.assertLess(
            job.index("snapshot-sandbox-261219"),
            job.index(f"ref: {verify.SANDBOX_RECONCILE_261219_SHA}"),
        )
        self.assertLess(
            job.index(f"ref: {verify.SANDBOX_RECONCILE_261219_SHA}"),
            job.index("bash scripts/deploy/reconcile-sandbox-cluster.sh"),
        )
        self.assertLess(
            job.index("bash scripts/deploy/reconcile-sandbox-cluster.sh"),
            job.index("verify-sandbox-261219-after"),
        )

        # Rollback job pinning, ordering, and isolation.
        rollback_job = job_block("rollback-sandbox-261219")
        for required in (
            "needs: [validate-dispatch, deployment-security]",
            "environment: production",
            "needs.validate-dispatch.outputs.operation == 'rollback_sandbox_261219'",
            f"inputs.sha == '{verify.SANDBOX_RECONCILE_261219_SHA}'",
            "id: dispatch-authority",
            "production_emergency.py dispatch",
            '--actor "$GITHUB_ACTOR"',
            '--actor "$GITHUB_TRIGGERING_ACTOR"',
            "snapshot-sandbox-261219",
            "verify-sandbox-261219-rollback-before",
            verify.SANDBOX_ROLLBACK_26125_EDGE_REVISION,
            verify.SANDBOX_ROLLBACK_26125_POD_DIGEST,
            "HUSSH_POD_IMAGE_TAG",
            '"op": "remove"',
            "delete horizontalpodautoscaler sentinel-egress-proxy",
            "hussh.ai/sentinel-discovery-replicas",
            "verify-sandbox-261219-rollback-after",
            "--timeout-seconds 600",
        ):
            self.assertIn(required, rollback_job)
        self.assertLess(
            rollback_job.index("verify-sandbox-261219-rollback-before"),
            rollback_job.index("update-traffic sandbox-edge-gateway"),
        )
        self.assertLess(
            rollback_job.index("update-traffic sandbox-edge-gateway"),
            rollback_job.index("verify-sandbox-261219-rollback-after"),
        )

        # Exercise the exact inline Python JSON-patch generator from rollback-sandbox-261219
        # for both present (26.12.19 template) and absent (idempotent rerun) HUSSH_POD_IMAGE_TAG.
        import subprocess as _subprocess
        import textwrap as _textwrap

        patch_match = re.search(
            r"get sandboxtemplate hussh-one-sandbox-v1 -o json \| python3 -c '\n(.*?)\n\s+' \"\$\{ROLLBACK_POD_IMAGE\}\"",
            rollback_job,
            flags=re.DOTALL,
        )
        self.assertIsNotNone(patch_match, "rollback template JSON-patch script missing")
        patch_script = _textwrap.dedent(patch_match.group(1))
        rollback_image = (
            f"{verify.SANDBOX_RECONCILE_261219_POD_REPO}"
            f"@{verify.SANDBOX_ROLLBACK_26125_POD_DIGEST}"
        )
        tpl_with_tag = {
            "spec": {
                "podTemplate": {
                    "spec": {
                        "containers": [
                            {
                                "name": "sandbox",
                                "image": f"{verify.SANDBOX_RECONCILE_261219_POD_REPO}@{verify.SANDBOX_RECONCILE_261219_POD_DIGEST}",
                                "resources": {"limits": {"cpu": "2000m", "memory": "6Gi"}},
                                "env": [
                                    {"name": "HUSSH_POD_MODE", "value": "1"},
                                    {
                                        "name": "HUSSH_POD_IMAGE_TAG",
                                        "value": verify.SANDBOX_RECONCILE_261219_POD_TAG,
                                    },
                                    {"name": "ONE_MAIL_ENABLED", "value": "true"},
                                ],
                            }
                        ]
                    }
                }
            }
        }
        proc_with = _subprocess.run(
            [sys.executable, "-c", patch_script, rollback_image],
            input=json.dumps(tpl_with_tag),
            text=True,
            capture_output=True,
            check=True,
        )
        self.assertEqual(
            json.loads(proc_with.stdout),
            [
                {
                    "op": "replace",
                    "path": "/spec/podTemplate/spec/containers/0/image",
                    "value": rollback_image,
                },
                {
                    "op": "test",
                    "path": "/spec/podTemplate/spec/containers/0/env/1/name",
                    "value": "HUSSH_POD_IMAGE_TAG",
                },
                {
                    "op": "remove",
                    "path": "/spec/podTemplate/spec/containers/0/env/1",
                },
            ],
        )
        tpl_without_tag = copy.deepcopy(tpl_with_tag)
        tpl_without_tag["spec"]["podTemplate"]["spec"]["containers"][0]["env"] = [
            {"name": "HUSSH_POD_MODE", "value": "1"},
            {"name": "ONE_MAIL_ENABLED", "value": "true"},
        ]
        proc_without = _subprocess.run(
            [sys.executable, "-c", patch_script, rollback_image],
            input=json.dumps(tpl_without_tag),
            text=True,
            capture_output=True,
            check=True,
        )
        self.assertEqual(
            json.loads(proc_without.stdout),
            [
                {
                    "op": "replace",
                    "path": "/spec/podTemplate/spec/containers/0/image",
                    "value": rollback_image,
                }
            ],
        )

        # Neither sandbox job may touch API deploy, web deploy, DB migrations, or maintenance scripts.
        for candidate in (job, rollback_job):
            for forbidden in (
                "backend.cloudbuild.yaml",
                "frontend.cloudbuild.yaml",
                "db/migrate.py",
                "cloud-sql-proxy",
                "production_maintenance.py",
                "gcloud scheduler",
                "activate_release.py",
            ):
                self.assertNotIn(forbidden, candidate)

        # Existing deploy, verify, fence, and maintenance jobs remain gated away from both sandbox ops.
        for other_job in (
            "verify-current-production",
            "deploy",
            "stage-drive-worker",
            "complete-phone-activation",
            "complete-restoration-activation",
            "reconcile-fence-49081022416",
            "maintenance-control",
        ):
            block = job_block(other_job)
            job_if = next(
                line for line in block.splitlines() if line.startswith("    if:")
            )
            self.assertNotIn("reconcile_sandbox_261219", job_if)
            self.assertNotIn("rollback_sandbox_261219", job_if)


if __name__ == "__main__":
    unittest.main()
