# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Select and revalidate one phone-aware rollback target before promotion."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

import qualify_image
from consumer_compatibility import qualify_consumers
from emergency_admission import (
    published_production_tag_shas,
    validate_emergency_receipt,
)
from operational_reference import current as _operational
from operational_reference import revalidate as _verify_operational
from production_receipt import qualify_release
from replacement_image import (
    qualify_locked_replacement_image,
    qualify_replacement_image,
    recheck_main_source,
    same_backend,
)
from revision_qualification import (
    PROJECT,
    REGION,
    SERVICE,
    cloud_document,
    inspect_cold,
    inspect_existing,
)
from workos_history import is_maintenance_notice

ROOT = Path(__file__).resolve().parents[2]


def _source_supported(sha: str, *, emergency_sha: str | None = None) -> bool:
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        return False
    if subprocess.run(
        ["git", "merge-base", "--is-ancestor", sha, "origin/main"],
        capture_output=True,
        timeout=30,
        check=False,
    ).returncode and not (
        (emergency_sha is not None and sha == emergency_sha)
        or sha in published_production_tag_shas(ROOT)
    ):  # noqa: S603
        return False
    return (
        subprocess.run(
            [
                "python3",
                "deploy/account-deletion/activate_release.py",
                "--qualify-rollback-source",
                sha,
            ],
            capture_output=True,
            timeout=30,
            check=False,
        ).returncode
        == 0
    )  # noqa: S603


def _outputs(path: Path, **values: str) -> None:
    if any("\n" in value or "\r" in value for value in values.values()):
        raise ValueError("phone_rollback_output_invalid")
    with path.open("a") as output:
        output.writelines(f"{key}={value}\n" for key, value in values.items())


def _maintenance_notice(args) -> tuple[str, str] | None:
    notice = str(getattr(args, "maintenance_notice", "") or "").strip()
    image = str(getattr(args, "maintenance_notice_image", "") or "").strip()
    if not notice and not image:
        return None
    if not notice or not image:
        raise ValueError("phone_rollback_maintenance_notice_incomplete")
    return (notice, image)


def _locked_fallback(args) -> tuple[str, str] | None:
    sha = str(getattr(args, "locked_fallback_sha", "") or "").strip()
    image = str(getattr(args, "locked_fallback_image", "") or "").strip()
    if not sha and not image:
        return None
    if not sha or not image:
        raise ValueError("phone_rollback_locked_fallback_incomplete")
    if (
        getattr(args, "fallback_qualification", "uat") != "main"
        or args.fallback_sha != sha
    ):
        raise ValueError("phone_rollback_locked_fallback_mismatch")
    return (sha, image)


def _call_existing(
    revision: dict,
    directory: Path,
    maintenance_notice: tuple[str, str] | None,
) -> dict | None:
    if maintenance_notice is None:
        return _existing(revision, directory)
    return _existing(revision, directory, maintenance_notice=maintenance_notice)


def _existing(
    revision: dict,
    directory: Path,
    *,
    maintenance_notice: tuple[str, str] | None = None,
) -> dict | None:
    labels = (revision.get("metadata") or {}).get("labels") or {}
    sha = str(labels.get("deploy-sha") or "")
    if not _source_supported(sha):
        return None
    name = revision["metadata"]["name"]
    image = (revision.get("status") or {}).get("imageDigest")
    if (revision.get("spec") or {}).get(
        "serviceAccountName"
    ) != f"{SERVICE}-runtime@{PROJECT}.iam.gserviceaccount.com":
        raise ValueError("phone_rollback_existing_runtime_identity_invalid")
    production = qualify_release(
        run_id=labels.get("github-run-id", ""), sha=sha, revision=name
    )
    inspected = inspect_existing(
        revision_name=name,
        sha=sha,
        image=image,
        run_id=labels.get("github-run-id", ""),
        source=labels.get("deploy-source", ""),
        maintenance_notice=maintenance_notice,
    )
    qualify_image.run(
        [
            "python3",
            "scripts/ci/verify-cloudrun-revision-provenance.py",
            "--project",
            PROJECT,
            "--region",
            REGION,
            "--service",
            SERVICE,
            "--expected-env",
            "production",
            "--expected-source",
            labels["deploy-source"],
            "--expected-sha",
            sha,
            "--expected-run-id",
            labels["github-run-id"],
            "--candidate-revision",
            name,
            "--expected-image-reference",
            image,
            "--report-path",
            str(directory / "phone-rollback-existing-provenance.json"),
        ]
    )
    return {
        "mode": "existing",
        "revision": name,
        "source": sha,
        "image": image,
        "probe": qualify_image.qualify(sha, image),
        "production": production,
        "runtime": inspected,
    }


def _independent(sha: str, tools: Path, directory: Path) -> dict:
    if not _source_supported(sha):
        raise ValueError("phone_rollback_requires_a_main_phone425_source")
    accepted = directory / "phone-rollback-predecessor-acceptance.json"
    qualify_image.run(
        [
            "python3",
            str(tools / "verify-predecessor-acceptance.py"),
            "require",
            "--environment",
            "uat",
            "--scope",
            "backend",
            "--sha",
            sha,
            "--output",
            str(accepted),
        ],
        timeout=240,
    )
    receipt = json.loads(accepted.read_text())
    if (receipt.get("status"), receipt.get("environment"), receipt.get("sha")) != (
        "accepted",
        "uat",
        sha,
    ):
        raise ValueError("phone_rollback_predecessor_identity_invalid")
    source_image = receipt["services"]["backend"]["image_reference"]
    if not re.fullmatch(
        r"gcr\.io/hushh-pda-uat/consent-protocol@sha256:[0-9a-f]{64}", source_image
    ):
        raise ValueError("phone_rollback_predecessor_image_invalid")
    tag = f"gcr.io/{PROJECT}/{SERVICE}:phone-rollback-{sha}"
    qualify_image.run(
        ["gcloud", "container", "images", "add-tag", "--quiet", source_image, tag]
    )
    digest = (
        qualify_image.run(
            [
                "gcloud",
                "container",
                "images",
                "describe",
                tag,
                f"--project={PROJECT}",
                "--format=value(image_summary.digest)",
            ]
        )
        .decode()
        .strip()
    )
    if digest != source_image.split("@", 1)[1]:
        raise ValueError("phone_rollback_copied_digest_mismatch")
    image = f"gcr.io/{PROJECT}/{SERVICE}@{digest}"
    return {
        "mode": "cold",
        "source": sha,
        "image": image,
        "probe": qualify_image.qualify(sha, image),
        "predecessor": receipt,
    }


def _readers_qualified(*, emergency_sha: str | None = None) -> bool:
    revisions = json.loads(
        qualify_image.run(
            [
                "gcloud",
                "run",
                "revisions",
                "list",
                f"--project={PROJECT}",
                f"--region={REGION}",
                f"--service={SERVICE}",
                "--format=json",
            ]
        )
    )
    # A maintenance notice reads no account data and has no application source.
    readers = [
        row
        for row in revisions
        if not is_maintenance_notice(row, project=PROJECT, service=SERVICE, live=True)
    ]
    return bool(readers) and all(
        _source_supported(
            row.get("metadata", {}).get("labels", {}).get("deploy-sha", ""),
            emergency_sha=emergency_sha,
        )
        for row in readers
    )


def _dark_hold_continuity(
    emergency_sha: str | None, fallback_sha: str, primary_sha: str, *, mode: str
) -> dict | None:
    """Return verified dark-stage hold continuity context only for isolated live hotfixes."""
    if emergency_sha is None or emergency_sha != primary_sha or mode != "existing":
        return None
    hold_path = ROOT / "deploy" / "production-dark-stage-hold.json"
    if not hold_path.is_file():
        return None
    try:
        hold = json.loads(hold_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(hold, dict) or hold.get("active") is not True:
        return None
    baseline_sha = str(hold.get("live_baseline_sha") or "")
    train = str(hold.get("train") or "").strip()
    if (
        not train
        or not re.fullmatch(r"[0-9a-f]{40}", baseline_sha)
        or not re.fullmatch(r"[0-9a-f]{40}", fallback_sha)
    ):
        return None
    if fallback_sha != baseline_sha:
        if fallback_sha not in published_production_tag_shas(ROOT):
            return None
        if (
            subprocess.run(
                ["git", "merge-base", "--is-ancestor", baseline_sha, fallback_sha],
                cwd=ROOT,
                capture_output=True,
                timeout=30,
                check=False,
            ).returncode
            != 0
            or subprocess.run(
                ["git", "merge-base", "--is-ancestor", fallback_sha, emergency_sha],
                cwd=ROOT,
                capture_output=True,
                timeout=30,
                check=False,
            ).returncode
            != 0
        ):  # noqa: S603
            return None
    return {
        "train": train,
        "live_baseline_sha": fallback_sha,
        "emergency_sha": emergency_sha,
    }


def _qualify_plan_consumers(
    fallback_sha: str,
    primary_sha: str,
    *,
    emergency_sha: str | None,
    mode: str,
) -> dict:
    dark_hold = _dark_hold_continuity(
        emergency_sha, fallback_sha, primary_sha, mode=mode
    )
    if dark_hold is not None:
        return qualify_consumers(
            fallback_sha, primary_sha, dark_hold_emergency=dark_hold
        )
    return qualify_consumers(fallback_sha, primary_sha)


def prepare(args) -> dict:
    emergency_sha = validate_emergency_receipt(
        getattr(args, "emergency_receipt", None), root=ROOT
    )
    if not _source_supported(args.primary_sha, emergency_sha=emergency_sha):
        raise ValueError("phone_rollback_primary_lacks_current_admission")
    main_fallback = getattr(args, "fallback_qualification", "uat") == "main"
    if main_fallback and (
        args.fallback_sha == args.primary_sha
        or not _source_supported(args.fallback_sha)
        or not same_backend(args.fallback_sha, args.primary_sha)
    ):
        raise ValueError("phone_rollback_replacement_source_invalid")
    current = json.loads(args.current_json.read_text())
    labels = (current.get("metadata") or {}).get("labels") or {}
    # A cold rollback belongs to a failed run, never a healthy production receipt.
    # An explicit source may replace an incompatible baseline after independent proof.
    restage = args.fallback_sha and labels.get("deploy-source") == (
        "deploy-production-phone-rollback"
    )
    if getattr(args, "operational_only", False):
        if args.fallback_sha:
            raise ValueError("phone_rollback_operational_source_must_be_retained")
        chosen = _operational()
        if chosen is None:
            raise ValueError("phone_rollback_operational_reference_required")
    else:
        maintenance_notice = _maintenance_notice(args)
        locked_fallback = _locked_fallback(args)
        chosen = (
            None
            if restage
            else _call_existing(current, args.output.parent, maintenance_notice)
        )
        if chosen is None:
            chosen = _operational()
        if chosen is None:
            if locked_fallback is not None:
                chosen = qualify_locked_replacement_image(
                    locked_fallback[0],
                    locked_fallback[1],
                    args.release_tools,
                    args.output.parent,
                )
            elif main_fallback:
                chosen = qualify_replacement_image(
                    args.fallback_sha, args.release_tools, args.output.parent
                )
            else:
                chosen = _independent(
                    args.fallback_sha, args.release_tools, args.output.parent
                )
        elif args.fallback_sha:
            if chosen["mode"] != "existing" or not main_fallback:
                raise ValueError("phone_rollback_independent_source_unnecessary")
            try:
                qualify_consumers(chosen["source"], args.primary_sha)
            except ValueError as error:
                if str(error) != "phone_rollback_consumer_change_unqualified":
                    raise
            else:
                raise ValueError("phone_rollback_independent_source_unnecessary")
            replaced = {key: chosen[key] for key in ("source", "image", "revision")}
            if locked_fallback is not None:
                chosen = qualify_locked_replacement_image(
                    locked_fallback[0],
                    locked_fallback[1],
                    args.release_tools,
                    args.output.parent,
                )
            else:
                chosen = qualify_replacement_image(
                    args.fallback_sha, args.release_tools, args.output.parent
                )
            chosen["replacement_of"] = replaced
    if chosen["mode"] == "operational" and not _source_supported(chosen["source"]):
        raise ValueError("phone_rollback_operational_source_lacks_current_admission")
    if (
        chosen["mode"] in {"cold", "operational"}
        and chosen["source"] == args.primary_sha
    ):
        raise ValueError("phone_rollback_requires_independent_source")
    compatibility = _qualify_plan_consumers(
        chosen["source"],
        args.primary_sha,
        emergency_sha=emergency_sha,
        mode=chosen["mode"],
    )
    recovery_enabled = args.enable_recovery == "true" and _readers_qualified(
        emergency_sha=emergency_sha
    )
    plan = {
        "schema_version": 1,
        "run_id": args.run_id,
        "primary_sha": args.primary_sha,
        "consumer_compatibility": compatibility,
        "recovery_enabled": recovery_enabled,
        **chosen,
    }
    args.output.write_text(json.dumps(plan, indent=2, sort_keys=True) + "\n")
    _outputs(
        args.github_output,
        fallback_sha=plan["source"] if plan["mode"] == "cold" else "",
        fallback_image=plan["image"] if plan["mode"] == "cold" else "",
        recovery_enabled=str(recovery_enabled).lower(),
    )
    return plan


def verify(args) -> dict:
    emergency_sha = validate_emergency_receipt(
        getattr(args, "emergency_receipt", None), root=ROOT
    )
    plan = json.loads(args.plan.read_text())
    probe = plan.get("probe") or {}
    expected_probe = hashlib.sha256(
        (Path(__file__).parent / "reader_probe.py").read_bytes()
    ).hexdigest()
    if (
        plan.get("schema_version") != 1
        or plan.get("run_id") != args.run_id
        or plan.get("primary_sha") != args.primary_sha
        or not _source_supported(args.primary_sha, emergency_sha=emergency_sha)
        or not _source_supported(plan.get("source", ""))
        or probe.get("source") != plan.get("source")
        or probe.get("image") != plan.get("image")
        or probe.get("probe_sha256") != expected_probe
        or probe.get("phone_reader") != qualify_image.EXPECTED
        or probe.get("probe_generation_admission") is not False
        or plan.get("consumer_compatibility")
        != _qualify_plan_consumers(
            plan.get("source", ""),
            args.primary_sha,
            emergency_sha=emergency_sha,
            mode=str(plan.get("mode") or ""),
        )
        or type(plan.get("recovery_enabled")) is not bool
        or (
            plan.get("recovery_enabled") is True
            and not _readers_qualified(emergency_sha=emergency_sha)
        )
    ):
        raise ValueError("phone_rollback_preparation_evidence_mismatch")
    if (plan.get("predecessor") or {}).get("kind") == "main-qualified-source":
        if (
            plan["mode"] != "cold"
            or plan["source"] == args.primary_sha
            or not same_backend(plan["source"], args.primary_sha)
        ):
            raise ValueError("phone_rollback_replacement_source_invalid")
        recheck_main_source(
            plan["source"], args.release_tools, args.output.parent, plan["predecessor"]
        )
        if plan.get("replacement_of") is not None:
            replaced = plan["replacement_of"]
            previous = _call_existing(
                cloud_document("revisions", replaced["revision"]),
                args.output.parent,
                _maintenance_notice(args),
            )
            if previous is None or any(
                previous[key] != replaced[key] for key in replaced
            ):
                raise ValueError("phone_rollback_replaced_revision_changed")
    if plan["mode"] == "operational":
        qualified = _verify_operational(plan)
    elif plan["mode"] == "cold":
        qualified = inspect_cold(
            sha=plan["source"], image=plan["image"], run_id=args.run_id
        )
    elif plan["mode"] == "existing":
        checked = _call_existing(
            cloud_document("revisions", plan["revision"]),
            args.output.parent,
            _maintenance_notice(args),
        )
        if checked is None or any(
            checked[key] != plan[key] for key in ("source", "image", "revision")
        ):
            raise ValueError("phone_rollback_existing_revision_changed")
        qualified = {key: checked[key] for key in ("revision", "source", "image")}
    else:
        raise ValueError("phone_rollback_mode_invalid")
    result = {
        "schema_version": 1,
        "run_id": args.run_id,
        "qualification": "passed",
        "project": PROJECT,
        "region": REGION,
        **qualified,
        "probe": probe,
    }
    args.output.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    _outputs(args.github_output, revision=result["revision"])
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("prepare", "verify"))
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--primary-sha", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--github-output", type=Path, required=True)
    parser.add_argument("--current-json", type=Path)
    parser.add_argument("--fallback-sha", default="")
    parser.add_argument(
        "--fallback-qualification", choices=("uat", "main"), default="uat"
    )
    parser.add_argument("--enable-recovery", choices=("true", "false"), default="false")
    parser.add_argument("--release-tools", type=Path)
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--operational-only", action="store_true")
    parser.add_argument("--emergency-receipt", type=Path)
    parser.add_argument("--maintenance-notice", default="")
    parser.add_argument("--maintenance-notice-image", default="")
    parser.add_argument("--locked-fallback-sha", default="")
    parser.add_argument("--locked-fallback-image", default="")
    args = parser.parse_args()
    try:
        if not re.fullmatch(r"[1-9][0-9]*", args.run_id):
            raise ValueError("phone_rollback_run_identity_invalid")
        if not re.fullmatch(r"[0-9a-f]{40}", args.primary_sha):
            raise ValueError("phone_rollback_primary_identity_invalid")
        (prepare if args.command == "prepare" else verify)(args)
    except (
        ValueError,
        TypeError,
        KeyError,
        AttributeError,
        RuntimeError,
        OSError,
        subprocess.SubprocessError,
    ) as exc:
        print(f"Phone rollback qualification refused: {type(exc).__name__}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
