"""Pin revision traffic and every tagged route on both production services."""

import copy
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path

import maintenance_target as cfg
from maintenance_checks import probe_notice
from production_maintenance import API, REGION, WEB_SERVICE, cloud, require

SERVICES = {API: "api", WEB_SERVICE: "web"}


def service(name):
    return cloud("run", "services", "describe", name, REGION)


def revision(name, target):
    result = cloud("run", "revisions", "describe", target, REGION)
    require(
        result["metadata"]["labels"]["serving.knative.dev/service"] == name
        and result["metadata"]["name"] == target
        and any(
            c["type"] == "Ready" and c["status"] == "True"
            for c in result["status"]["conditions"]
        ),
        "wrong or unready revision",
    )
    runtime = result["spec"]["serviceAccountName"]
    require(runtime.endswith(f"@{cfg.current.project}.iam.gserviceaccount.com") and cfg.current.image(result["status"]["imageDigest"]), "foreign revision")
    return result


def application(name, target):
    result = revision(name, target)
    if cfg.current.app_registry:
        require(
            result["status"]["imageDigest"].startswith(f"{cfg.current.app_registry}/{name}@")
            and result["spec"]["serviceAccountName"] == f"{name}-runtime@{cfg.current.project}.iam.gserviceaccount.com",
            "unreviewed application image or identity",
        )
    return result


def routes(current):
    rows = current["status"]["traffic"]
    active = [r["revisionName"] for r in rows if r.get("percent", 0)]
    tags = {r["tag"]: r["revisionName"] for r in rows if r.get("tag")}
    require(
        len(active) == 1
        and sum(r.get("percent", 0) for r in rows) == 100
        and len(tags) == sum(bool(r.get("tag")) for r in rows),
        "ambiguous traffic or tags",
    )
    return active[0], tags


def replace(current, template, active, tags):
    metadata = current["metadata"]
    require(metadata.get("resourceVersion"), "missing service version")
    traffic = [{"revisionName": active, "percent": 100}]
    traffic.extend({"tag": tag, "revisionName": target} for tag, target in tags.items())
    body = {
        "apiVersion": "serving.knative.dev/v1",
        "kind": "Service",
        "metadata": {
            k: metadata[k]
            for k in ("name", "namespace", "resourceVersion", "annotations", "labels")
            if k in metadata
        },
        "spec": {**current["spec"], "template": template, "traffic": traffic},
    }
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "service.json"
        path.write_text(json.dumps(body))
        subprocess.run(
            [
                "gcloud",
                "run",
                "services",
                "replace",
                str(path),
                REGION,
                f"--project={cfg.current.project}",
                "--quiet",
            ],
            check=True,
            capture_output=True,
            timeout=300,
        )


def replace_with_retry(current, template, active, tags):
    for attempt in range(4):
        try:
            replace(current, template, active, tags)
            return
        except subprocess.CalledProcessError as exc:
            diagnostic = f"{exc} {exc.stderr} {exc.output}"
            if attempt == 3 or not re.search(
                r"\b409\b|conflict|aborted|resourceVersion|modified since|"
                r"concurrent update|has been modified|operation is already in progress",
                diagnostic,
                re.IGNORECASE,
            ):
                raise
            time.sleep(2**attempt)
            fresh = service(current["metadata"]["name"])
            require(
                fresh["spec"] == current["spec"] and routes(fresh) == routes(current),
                "deployment changed during revision update",
            )
            current = fresh


def pinned_spec(rev):
    spec = copy.deepcopy(rev["spec"])
    (container,) = spec["containers"]
    digest = rev["status"]["imageDigest"]
    require(
        re.fullmatch(r"[a-z0-9._/-]+@sha256:[0-9a-f]{64}", digest)
        and ("@" not in container["image"] or container["image"] == digest),
        "revision image digest mismatch",
    )
    container["image"] = digest
    return spec


def settings(current, rev, run):
    """Bind every application setting, independent of image digest and run number."""
    spec = copy.deepcopy(rev["spec"])
    (container,) = spec["containers"]
    container.pop("image")
    for item in container.get("env", []):
        if item["name"] == "HUSHH_DEPLOY_RUN_ID":
            require(item["value"] == run, "application run mismatch")
            item["value"] = "<run>"
        if item["name"] == "BACKEND_RUNTIME_CONFIG_JSON":
            ref = item["valueFrom"]["secretKeyRef"]
            require(
                ref["name"] == cfg.current.runtime_ref.format(run=run),
                "runtime reference",
            )
            ref["name"] = cfg.current.runtime_ref.format(run="<run>")
    annotations = {
        k: v
        for k, v in rev["metadata"]["annotations"].items()
        if not k.startswith("serving.knative.dev/")
        and k
        not in {
            "run.googleapis.com/operation-id",
            "run.googleapis.com/client-name",
            "run.googleapis.com/client-version",
        }
    }
    scaling = {
        k: v
        for k, v in current["metadata"]["annotations"].items()
        if k
        in {
            "run.googleapis.com/minScale",
            "run.googleapis.com/maxScale",
            "run.googleapis.com/scalingMode",
            "run.googleapis.com/manualInstanceCount",
        }
    }
    return hashlib.sha256(
        json.dumps([spec, annotations, scaling], sort_keys=True).encode()
    ).hexdigest()


def check_deployment(current, expected, active, tags, reason):
    status = current["status"]
    generation = current["metadata"].get("generation")
    require(
        generation is not None
        and generation == status.get("observedGeneration")
        and status["latestCreatedRevisionName"] == expected
        and (
            expected not in (active, *tags.values())
            or status["latestReadyRevisionName"] == expected
        )
        and routes(current) == (active, tags),
        reason,
    )


def notice_tag(plan):
    tag = "notice-" + plan["run"]
    require(re.fullmatch(r"notice-[0-9]{1,56}", tag), "invalid notice tag")
    return tag


def template_labels(name, rev, plan):
    labels = rev["metadata"]["labels"]
    require(
        re.fullmatch("[0-9a-f]{40}", labels.get("deploy-sha", "")),
        "missing template source",
    )
    if name == API:
        require(
            labels.get("account-deletion-contract") == "v201",
            "missing cleanup contract",
        )
    require(
        rev["spec"]["serviceAccountName"] != plan["notice_account"], "notice identity"
    )
    return {
        k: labels[k] for k in ("deploy-sha", "account-deletion-contract") if k in labels
    }


def prepare(plan):
    require(
        cfg.current.image(plan["image"])
        and re.fullmatch(
            rf"[a-z0-9-]+@{cfg.current.project}\.iam\.gserviceaccount\.com", plan["notice_account"]
        )
        and all(re.fullmatch("[0-9a-f]{64}", plan["settings"][s]) for s in SERVICES),
        "unreviewed notice or application settings",
    )
    plan.update(notices={}, tags={}, templates={})
    originals = {}
    for name, key in SERVICES.items():
        current = service(name)
        active, tags = routes(current)
        require(active == plan[key], "baseline drift")
        if name == API:
            require(tags.get("stage") == plan["stage"], "stage drift")
        stage = application(name, tags["stage"]) if "stage" in tags else None
        if stage is not None:
            require(
                stage["metadata"]["labels"]["deploy-sha"] == plan["sha"], "stage source"
            )
        require(notice_tag(plan) not in tags, "notice tag collision")
        original = copy.deepcopy(current["spec"]["template"])
        latest = current["status"]["latestCreatedRevisionName"]
        expected = original["metadata"].get("name") or latest
        check_deployment(current, expected, active, tags, "pending deployment")
        prior = application(name, active)
        prior_labels = template_labels(name, prior, plan)
        if latest == active:
            newest, labels = prior, prior_labels
        elif stage is not None and latest == tags["stage"]:
            newest = stage
            labels = template_labels(name, newest, plan)
        else:
            newest = application(name, latest)
            labels = template_labels(name, newest, plan)
        accepted = pinned_spec(newest)
        if latest not in (active, tags.get("stage")):
            run = newest["metadata"]["labels"].get("maintenance-base", "")
            require(
                re.fullmatch("[0-9]+", run)
                and latest == f"{name}-baseline-{run}"
                and (
                    (labels == prior_labels and accepted == pinned_spec(prior))
                    or (
                        stage is not None
                        and labels == template_labels(name, stage, plan)
                        and accepted == pinned_spec(stage)
                    )
                ),
                "unrecognized baseline source",
            )
        original["metadata"]["labels"] = labels.copy()
        require(len(original["spec"]["containers"]) == 1, "multiple app containers")
        (container,) = original["spec"]["containers"]
        source = newest["spec"]["containers"][0]
        require(
            container["image"]
            in (
                source["image"],
                newest["status"]["imageDigest"],
                newest["metadata"]["annotations"].get("client.knative.dev/user-image"),
            ),
            "template image or revision drift",
        )
        container["image"] = newest["status"]["imageDigest"]
        if "name" not in container:
            # Cloud Run assigns a name to the revision's single unnamed container.
            accepted["containers"][0].pop("name", None)
        require(
            original["spec"] == accepted and container["image"] != plan["image"],
            "template does not match accepted application",
        )
        plan["tags"][name] = tags
        plan["templates"][name] = latest
        plan["notices"][name] = f"{name}-notice-{plan['run']}"
        originals[name] = (current, original)
    return originals


def restore_template(plan, name, current, original, active, tags):
    reset = f"{name}-baseline-{plan['run']}"
    original["metadata"]["name"] = reset
    original["metadata"]["labels"]["maintenance-base"] = plan["run"]
    replace_with_retry(current, original, active, tags)
    verify_baseline(plan, name, service(name), active, tags)


def verify_baseline(plan, name, restored, active, tags):
    reset = f"{name}-baseline-{plan['run']}"
    check_deployment(restored, reset, active, tags, "template restore drift")
    baseline = application(name, reset)
    source = application(name, plan["templates"][name])
    require(
        pinned_spec(baseline) == pinned_spec(source)
        and template_labels(name, baseline, plan)
        == template_labels(name, source, plan),
        "template restore drift",
    )


def reset_templates(plan, originals):
    tag = notice_tag(plan)
    attempted = []
    try:
        for name, (current, original) in originals.items():
            notice = plan["notices"][name]
            notice_env = [{"name": "MAINTENANCE_TARGET", "value": cfg.current.name}]
            template = {
                "metadata": {
                    "name": notice,
                    "labels": {"maintenance-notice": plan["run"]},
                    "annotations": {
                        "autoscaling.knative.dev/minScale": "2",
                        "autoscaling.knative.dev/maxScale": "10",
                    },
                },
                "spec": {
                    "serviceAccountName": plan["notice_account"],
                    "containerConcurrency": 32,
                    "timeoutSeconds": 30,
                    "containers": [
                        {
                            "image": plan["image"],
                            "env": notice_env,
                            "ports": [{"containerPort": 8080}],
                            "resources": {"limits": {"cpu": "1", "memory": "512Mi"}},
                        }
                    ],
                },
            }
            active, tags = desired(plan, name, "prepared")
            attempted.append(name)
            replace_with_retry(current, template, active, tags)
            updated = service(name)
            check_deployment(updated, notice, active, tags, "notice deployment drift")
            restore_template(plan, name, updated, original, active, tags)
            rev = revision(name, notice)
            spec = rev["spec"]
            (container,) = spec["containers"]
            require(
                rev["status"]["imageDigest"] == plan["image"]
                and spec["serviceAccountName"] == plan["notice_account"]
                and spec["containerConcurrency"] == 32
                and rev["metadata"]["annotations"]["autoscaling.knative.dev/minScale"]
                == "2"
                and not spec.get("volumes")
                and container.get("env") == notice_env
                and not any(
                    container.get(k) for k in ("command", "args", "volumeMounts")
                ),
                "notice configuration",
            )
        verify_prepared(plan)
    except BaseException:
        failed = []
        for name in attempted:
            try:
                current = service(name)
                template = current["spec"]["template"]
                active, tags = routes(current)
                notice = plan["notices"][name]
                tagged = tags.get(tag) == notice
                if tagged:
                    del tags[tag]
                installed = (
                    template["metadata"].get("name")
                    or current["status"]["latestCreatedRevisionName"]
                )
                if installed == notice:
                    restore_template(
                        plan, name, current, originals[name][1], active, tags
                    )
                    continue
                if tagged:
                    replace_with_retry(current, template, active, tags)
                    current = service(name)
                if installed == f"{name}-baseline-{plan['run']}":
                    verify_baseline(plan, name, current, active, tags)
                require(routes(current) == (active, tags), "notice cleanup drift")
            except (Exception, SystemExit):
                failed.append(name)
        require(not failed, "template or tag recovery failed for " + ", ".join(failed))
        raise


def verify_prepared(plan):
    tag = notice_tag(plan)
    for name in SERVICES:
        current = service(name)
        active, tags = desired(plan, name, "prepared")
        verify_baseline(plan, name, current, active, tags)
        row = next(r for r in current["status"]["traffic"] if r.get("tag") == tag)
        probe_notice(name, tag, row["url"])


def probe_tags(plan):
    tags = plan["tags"][API]
    return sorted(tag for tag in tags if tag == "stage" or not cfg.current.require_stage)


def desired(plan, name, mode):
    tags = plan["tags"][name]
    key = SERVICES[name]
    if mode == "prepared":
        return plan[key], {**tags, notice_tag(plan): plan["notices"][name]}
    if mode == "abort":
        return plan[key], tags
    if mode == "open":
        candidate = plan["candidate_" + key]
        return candidate, {k: v if k == "stage" else candidate for k, v in tags.items()
                           if k == "stage" or not cfg.current.require_stage}
    require(mode == "closed", "unknown traffic mode")
    notice = plan["notices"][name]
    return notice, dict.fromkeys(tags, notice)


def abortable(plan):
    for name in SERVICES:
        active, tags = routes(service(name))
        require(
            (active, tags)
            in (
                desired(plan, name, "closed"),
                desired(plan, name, "abort"),
                desired(plan, name, "prepared"),
            ),
            "refuse to overwrite unrelated traffic",
        )


def switch(plan, mode):
    failed = []
    for name in SERVICES:
        active, tags = desired(plan, name, mode)
        if mode != "closed":
            current = service(name)
            replace_with_retry(current, current["spec"]["template"], active, tags)
            continue
        # Read again after ambiguous writes so retries carry a fresh resourceVersion.
        for attempt in range(4):
            try:
                current = service(name)
                replace(current, current["spec"]["template"], active, tags)
                break
            except (
                OSError,
                subprocess.SubprocessError,
                KeyError,
                ValueError,
                SystemExit,
            ):
                if attempt == 3:
                    failed.append(name)
                else:
                    time.sleep(2**attempt)
    require(not failed, "could not close " + ", ".join(failed))


def _valid_candidate_probe_revision(plan, target):
    rev = application(API, target)
    labels = rev["metadata"]["labels"]
    return (
        labels.get("deploy-sha") == plan["sha"]
        and labels.get("github-run-id") == plan["run"]
    )


def _valid_phone_rollback_revision(plan, target):
    rb = (plan.get("continue_spec") or {}).get("phone_rollback")
    if not isinstance(rb, dict):
        return False
    rev = application(API, target)
    labels = rev["metadata"]["labels"]
    return (
        labels.get("deploy-source") == "deploy-production-phone-rollback"
        and labels.get("deploy-sha") == rb.get("sha")
        and labels.get("github-run-id") == plan["run"]
        and rev["status"]["imageDigest"] == rb.get("image")
    )


def verify(plan, mode, *, probe=True, allow_candidate_tag=False):
    for name in SERVICES:
        active, tags = desired(plan, name, mode)
        if probe and mode == "closed" and name == API and plan.get("candidate_api"):
            tags["account-deletion-" + plan["run"]] = plan["candidate_api"]
        live_active, live_tags = routes(service(name))
        if mode == "closed" and name == API and (probe or allow_candidate_tag):
            remaining = dict(live_tags)
            rb_tag = "phone-rollback-" + plan["run"]
            if rb_tag in remaining and rb_tag not in tags:
                require(
                    _valid_phone_rollback_revision(plan, remaining.pop(rb_tag)),
                    "traffic or tag drift",
                )
            if allow_candidate_tag and not plan.get("candidate_api"):
                probe_tag = "account-deletion-" + plan["run"]
                if probe_tag in remaining and probe_tag not in tags:
                    require(
                        _valid_candidate_probe_revision(plan, remaining.pop(probe_tag)),
                        "traffic or tag drift",
                    )
            require((live_active, remaining) == (active, tags), "traffic or tag drift")
            continue
        require((live_active, live_tags) == (active, tags), "traffic or tag drift")


def find_leftovers(plan):
    """Return sorted (service, revision) leftovers owned strictly by this locked run at 0% traffic."""
    run = plan["run"]
    attempt = os.environ.get("GITHUB_RUN_ID", "")
    spec = plan.get("continue_spec") or {}
    rehearsal = plan.get("rehearsal_images") or {}
    rb = spec.get("phone_rollback")
    leftovers = []
    for name, key in SERVICES.items():
        current = service(name)
        live_active, _ = routes(current)
        status = current.get("status") or {}
        live_latest = {
            status.get("latestCreatedRevisionName"),
            status.get("latestReadyRevisionName"),
        }
        protected = {
            live_active,
            plan[key],
            plan["notices"][name],
            f"{name}-baseline-{run}",
            *(plan.get("templates") or {}).get(name, "").split(),
            *plan["tags"][name].values(),
        }
        if attempt:
            protected.add(f"{name}-baseline-{run}-{attempt}")
        if plan.get("stage"):
            protected.add(plan["stage"])
        allowed = set()
        if spec.get(f"{key}_image"):
            allowed.add(("deploy-production", plan["sha"], spec[f"{key}_image"]))
        if rehearsal.get(name):
            allowed.add(("deploy-uat", plan["sha"], rehearsal[name]))
        if name == API and isinstance(rb, dict) and rb.get("sha") and rb.get("image"):
            allowed.add(("deploy-production-phone-rollback", rb["sha"], rb["image"]))
        rows = cloud("run", "revisions", "list", "--service=" + name, REGION) or []
        for row in rows:
            meta = row.get("metadata") or {}
            rev_name = meta.get("name", "")
            labels = meta.get("labels") or {}
            digest = (row.get("status") or {}).get("imageDigest")
            if not digest:
                containers = (row.get("spec") or {}).get("containers") or []
                image = containers[0].get("image") if len(containers) == 1 else None
                if isinstance(image, str) and "@sha256:" in image:
                    digest = image
            if (
                not rev_name
                or rev_name in protected
                or labels.get("serving.knative.dev/service") != name
            ):
                continue
            is_attempt_candidate = (
                labels.get("github-run-id") == run
                and (labels.get("deploy-source"), labels.get("deploy-sha"), digest) in allowed
            )
            is_prior_retry_reset = (
                labels.get("maintenance-base") == run
                and rev_name.startswith(f"{name}-baseline-{run}-")
                and rev_name not in live_latest
            )
            if is_attempt_candidate or is_prior_retry_reset:
                leftovers.append((name, rev_name))
    return sorted(leftovers)


def _reset_template_for_retirement(plan, name, current):
    """Advance spec.template off a leftover latestCreatedRevisionName before deletion."""
    run = plan["run"]
    attempt = os.environ["GITHUB_RUN_ID"]
    require(re.fullmatch(r"[1-9][0-9]*", attempt), "invalid retry run id")
    baseline = f"{name}-baseline-{run}"
    saved = application(name, plan["templates"][name])
    expected = copy.deepcopy(application(name, baseline))
    require(
        pinned_spec(expected) == pinned_spec(saved)
        and template_labels(name, expected, plan) == template_labels(name, saved, plan),
        "baseline template drift",
    )
    annotations = {
        k: v
        for k, v in expected["metadata"].get("annotations", {}).items()
        if not k.startswith("serving.knative.dev/")
        and k
        not in {
            "run.googleapis.com/operation-id",
            "run.googleapis.com/client-name",
            "run.googleapis.com/client-version",
        }
    }
    reset_name = f"{name}-baseline-{run}-{attempt}"
    labels = template_labels(name, expected, plan)
    labels["maintenance-base"] = run
    spec = copy.deepcopy(expected["spec"])
    spec["containers"][0]["image"] = expected["status"]["imageDigest"]
    template = {
        "metadata": {"name": reset_name, "annotations": annotations, "labels": labels},
        "spec": spec,
    }
    active, tags = desired(plan, name, "closed")
    replace_with_retry(current, template, active, tags)
    updated = service(name)
    check_deployment(updated, reset_name, active, tags, "retirement template reset drift")


def retire_leftovers(plan, approved):
    """Detach this run's temporary tags, advance latest off leftovers, and delete only approved leftovers."""
    current_leftovers = find_leftovers(plan)
    require(current_leftovers == approved, "leftover revision drift before retirement")
    if not approved:
        return
    for name in SERVICES:
        current = service(name)
        service_approved = {rev for svc, rev in approved if svc == name}
        status = current.get("status") or {}
        template_name = ((current.get("spec") or {}).get("template") or {}).get("metadata", {}).get("name")
        latest_names = {
            status.get("latestCreatedRevisionName"),
            status.get("latestReadyRevisionName"),
            template_name,
        }
        active, tags = desired(plan, name, "closed")
        if latest_names & service_approved:
            _reset_template_for_retirement(plan, name, current)
        elif routes(current) != (active, tags):
            replace_with_retry(current, current["spec"]["template"], active, tags)
    verify(plan, "closed", probe=False)
    for _, rev_name in approved:
        subprocess.run(
            [
                "gcloud",
                "run",
                "revisions",
                "delete",
                rev_name,
                REGION,
                f"--project={cfg.current.project}",
                "--quiet",
            ],
            check=True,
            timeout=90,
        )
    verify(plan, "closed", probe=False)
    require(find_leftovers(plan) == [], "leftover revisions still present after retirement")


def ensure_probe(plan):
    require(
        routes(service(WEB_SERVICE)) == desired(plan, WEB_SERVICE, "closed"),
        "web traffic or tag drift",
    )
    current = service(API)
    active, tags = desired(plan, API, "closed")
    probe = "account-deletion-" + plan["run"]
    rb_tag = "phone-rollback-" + plan["run"]
    require(probe not in tags and rb_tag not in tags, "probe tag collides with prior tag")
    live_active, live_tags = routes(current)
    extra_tags = {}
    remaining = dict(live_tags)
    if rb_tag in remaining:
        rb_target = remaining.pop(rb_tag)
        require(_valid_phone_rollback_revision(plan, rb_target), "API traffic or tag drift")
        extra_tags[rb_tag] = rb_target
    with_probe = {**tags, **extra_tags, probe: plan["candidate_api"]}
    if (live_active, live_tags) == (active, with_probe):
        pass
    elif (live_active, remaining) == (active, tags):
        replace_with_retry(current, current["spec"]["template"], active, with_probe)
    elif (
        live_active == active
        and probe in remaining
        and {k: v for k, v in remaining.items() if k != probe} == tags
        and _valid_candidate_probe_revision(plan, remaining[probe])
    ):
        replace_with_retry(current, current["spec"]["template"], active, with_probe)
    else:
        require(False, "API traffic or tag drift")
    verify(plan, "closed")


def verify_candidates(plan):
    for name, key in SERVICES.items():
        candidate = application(name, plan["candidate_" + key])
        labels = candidate["metadata"]["labels"]
        require(
            labels["deploy-sha"] == plan["sha"]
            and labels["github-run-id"] == plan["run"]
            and settings(service(name), candidate, plan["run"])
            == plan["settings"][name],
            "candidate source or runtime settings mismatch",
        )


def stage_rehearsal(plan):
    run = plan["run"]
    is_continue = os.environ.get("MAINTENANCE_CONTINUE") == "true"
    verify(plan, "closed", allow_candidate_tag=is_continue)
    for name, key in SERVICES.items():
        current = service(name)
        baseline = f"{name}-baseline-{run}"
        active, tags = desired(plan, name, "closed")
        live_active, live_tags = routes(current)
        saved = application(name, plan["templates"][name])
        expected = copy.deepcopy(application(name, baseline))
        require(pinned_spec(expected) == pinned_spec(saved), "UAT template drift")
        if is_continue:
            latest = current["status"]["latestCreatedRevisionName"]
            require(
                latest == baseline
                or latest.startswith(f"{name}-baseline-{run}-")
                or latest == f"{name}-rehearsal-{run}"
                or latest.startswith(f"{name}-rehearsal-{run}-"),
                "UAT baseline drift",
            )
            annotations = {
                k: v
                for k, v in expected["metadata"].get("annotations", {}).items()
                if not k.startswith("serving.knative.dev/")
                and k
                not in {
                    "run.googleapis.com/operation-id",
                    "run.googleapis.com/client-name",
                    "run.googleapis.com/client-version",
                }
            }
            template = {"metadata": {"annotations": annotations}, "spec": copy.deepcopy(expected["spec"])}
            candidate = f"{name}-rehearsal-{run}-{os.environ['GITHUB_RUN_ID']}"
            target_tags = live_tags
        else:
            check_deployment(current, baseline, active, tags, "UAT baseline drift")
            template = copy.deepcopy(current["spec"]["template"])
            require(template["metadata"]["name"] == baseline, "UAT template drift")
            candidate = f"{name}-rehearsal-{run}"
            target_tags = tags
        image = plan["rehearsal_images"][name]
        labels = {"deploy-sha": plan["sha"], "github-run-id": run,
                  "deploy-env": "uat", "deploy-source": "deploy-uat"}
        if name == API:
            require(saved["metadata"]["labels"].get("account-deletion-contract") == "v201",
                    "missing cleanup contract")
            labels["account-deletion-contract"] = "v201"
        template["metadata"].update(name=candidate, labels=labels)
        template["spec"]["containers"][0]["image"] = image
        for spec in (template["spec"], expected["spec"]):
            for item in spec["containers"][0].get("env", []):
                if item["name"] == "HUSHH_DEPLOY_RUN_ID":
                    item["value"] = run
                elif item["name"] == "HUSHH_DEPLOY_SHA":
                    item["value"] = plan["sha"]
        require(settings(current, expected, run) == plan["settings"][name], "UAT settings drift")
        replace_with_retry(current, template, active, target_tags)
        updated = service(name)
        check_deployment(updated, candidate, active, target_tags, "UAT candidate drift")
        require(
            application(name, candidate)["status"]["imageDigest"] == image,
            "UAT candidate drift",
        )
        plan["candidate_" + key] = candidate
    verify_candidates(plan)
    ensure_probe(plan)
