"""Compare local Git sources for the recorded dark train. No release authority.

Supply the application as --candidate and its Main approval as --rollback.
A zero exit means the *source comparison* reproduced. Operational proof, review
and an independent release decision remain outstanding in every case.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import io
import json
import os
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PUBLIC = "4b0575166b3e00fbfb2ed9a052d59b34afd08fbd"
HELD = "4e137cbf61ffa12f2b181bcbc4f5c357ce84e5d7"
APPROVAL = "scripts/ci/promotion_approval.py"
APPROVAL_DIGEST = "f27deae37c500f57e0215b00321825e5a36e8cb6395d19fde98f1fa7801ace68"
EXPECTED = "2ad931c462cb52d832f88128aed5f86eb50df873e2a53981b975d6209bf95215"
PROTOCOL = "consent-protocol/"
DB = PROTOCOL + "db/"
MIGRATIONS = DB + "migrations/"
MANIFEST = DB + "release_migration_manifest.json"
SERVICES = PROTOCOL + "hushh_mcp/services/"
WRITER = SERVICES + "one_location_circle_service.py"
CLASSIFIER = "scripts/ci/account-deletion-fence-decision.py"
FLOOR = "deploy/account-deletion/release_source.py"
CONSUMERS = "deploy/phone/consumer_compatibility.py"
TOOLS = {
    CLASSIFIER: "8f61906be79db6d7f978032d563693ec6df38df6d28526f5b52bd30ab3ae58dd",
    FLOOR: "d7c871fd06f09821bb44725ffb60c0029866c6cee4c9100d195fdcae7be6920d",
    CONSUMERS: "a7045cad34111c3ad1b5330a518c0f9d4f0a9e157454a58d74ddba31a922a507",
}
# Reviewed on the curated Main baseline ba29e04b17. Keep these separate from the original
# manifest so the same historical manifests can still be reproduced.
TRIP_GUARDS = {
    WRITER: "715134a0db4f9bf6e897bb0289d015efc07bfcae85690a8afe10c48b6b4906e2",
    SERVICES
    + "location_chat_plans.py": "75ef01b93699e1085ce700623d0545e742eb6454268eac8272a66409ce71e8b3",
    SERVICES
    + "one_location_agent_service.py": "c0b66ecb4a442ea96130d69d621ceaeabadfca99a1c6ed297736919acba401f0",
}
# A canonical manifest digest covers every path, file mode and blob SHA-256.
PINNED = {
    PUBLIC: "876a773f97cc77ac08bd4b970c082b004b97d98ce73527b045b27ac77c05773f",
    HELD: "74ae3ad5bf20dfbb81bbfa3c6b8d69300f26cc72cafc82023066befe90e0c1db",
}
ORPHAN = "227_gmail_personal_information_request_incremental_backfill"
REQUIRED = [
    "Governed review of the exact combined tree, Dev and UAT qualification, Main approval and smoke",
    "Fresh service and revision identities, immutable image provenance, rollback reader probes and recheck",
    "Settled recovery, zero temporary fences, permanent tombstones, identity guards and provider contract v2",
    "Backup and PITR, read-only ledger visibility and actual schema effects of 486/487/488/492/494",
    "489 held, validated 24-hour constraint and extended trips disabled until all writers are compatible",
    "Public-only cleanup delivery, no additional workers, protected readers, isolated Edge and retained capacity",
    "Zero public traffic to candidates and independent before/after routing evidence",
]


class ReviewError(ValueError):
    """A fixed, content-free reason for inconclusive review."""


def require(ok, reason):
    if not ok:
        raise ReviewError(reason)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def fingerprint(value):
    return digest(json.dumps(value, sort_keys=True, separators=(",", ":")).encode())


def git(*args, data=None):
    # Disable replacement objects, lazy object downloads and all Git transports.
    return subprocess.run(
        ["git", *args],
        cwd=ROOT,
        capture_output=True,
        input=data,
        check=True,
        timeout=60,
        env=dict(
            os.environ,
            GIT_NO_LAZY_FETCH="1",
            GIT_NO_REPLACE_OBJECTS="1",
            GIT_OPTIONAL_LOCKS="0",
            GIT_ALLOW_PROTOCOL="",
        ),
    ).stdout


def trusted_policy():
    # Execute only reviewed release-tool bytes, never code from an input commit.
    sources = {path: (ROOT / path).read_bytes() for path in TOOLS}
    require(
        all(digest(raw) == TOOLS[path] for path, raw in sources.items()),
        "authority_drift",
    )
    gate = {"__name__": "offline_policy"}
    floor = {"__name__": "offline_floor"}
    for path, namespace in ((CLASSIFIER, gate), (FLOOR, floor)):
        exec(compile(sources[path], path, "exec"), namespace)
    names = {
        node.targets[0].id: ast.literal_eval(node.value)
        for node in ast.parse(sources[CONSUMERS]).body
        if isinstance(node, ast.Assign)
        and isinstance(node.targets[0], ast.Name)
        and node.targets[0].id in {"UNCHANGED", "REVIEWED_EXCEPTIONS"}
    }
    consumers = {
        PROTOCOL + p for p in names["UNCHANGED"] + names["REVIEWED_EXCEPTIONS"]
    }
    return gate, floor, consumers


def require_commit(ref):
    require(
        isinstance(ref, str) and re.fullmatch("[0-9a-f]{40}", ref), "invalid_commit"
    )
    require(git("cat-file", "-t", ref) == b"commit\n", "commit_required")


def tree(ref):
    require_commit(ref)
    rows = {}
    for row in git("ls-tree", "-rz", ref).split(b"\0"):
        if not row:
            continue
        spec, name = row.decode().split("\t", 1)
        mode, kind, oid = spec.split()
        require(name not in rows, "duplicate_path")
        rows[name] = (mode, kind, oid)
    return rows


def required_files(gate, consumers):
    return (
        consumers
        | set(TOOLS)
        | gate["LIFECYCLE_FILES"]
        | {
            WRITER,
            PROTOCOL + ".dockerignore",
            SERVICES + "subagent_discovery_email_service.py",
            SERVICES + "one_lifecycle_reminder_service.py",
            SERVICES + "puppy_activation.py",
            "scripts/ops/db_migration_release_guard.py",
            "scripts/ops/generate_migration_release_manifest.py",
            gate["READ_ONLY_VERIFIER"],
            DB + "foundations/schema_migrations_v2.sql",
        }
    )


def select(rows, gate, consumers):
    prefixes = (
        DB,
        "deploy/phone/",
        "scripts/ci/production_restoration_",
        PROTOCOL + "api/utils/account_deletion_",
    )
    names = required_files(gate, consumers)
    require(names <= rows.keys(), "required_file_missing")
    selected = {}
    for name, (mode, kind, oid) in rows.items():
        if (
            name in names
            or name.startswith(prefixes)
            or gate["changes_lifecycle_boundary"](name)
        ):
            require(
                mode in ("100644", "100755") and kind == "blob", "invalid_file_mode"
            )
            selected[name] = (mode, oid)
    return selected


def blobs(ids):
    data = "".join(oid + "\n" for oid in sorted(ids)).encode()
    stream = io.BytesIO(git("cat-file", "--batch", data=data))
    result = {}
    for oid in sorted(ids):
        actual, kind, size = stream.readline().decode().split()
        require(actual == oid and kind == "blob", "missing_blob")
        raw = stream.read(int(size))
        require(len(raw) == int(size) and stream.read(1) == b"\n", "truncated_blob")
        result[oid] = raw
    require(not stream.read(), "unexpected_blob")
    return result


def manifest(files, hashes):
    return {path: (mode, hashes[oid]) for path, (mode, oid) in files.items()}


def migrations(files, content):
    doc = json.loads(content[files[MANIFEST][1]])
    lanes = doc["environment_overlays"]
    require(set(lanes) == {"uat"}, "unknown_overlay")
    selected = doc["ordered_migrations"] + lanes["uat"]
    require(
        len(selected) == len(set(selected))
        and all(MIGRATIONS + n in files for n in selected),
        "migration_inventory",
    )
    mapping = doc["rollback_migrations"]
    orphan = {k: v for k, v in mapping.items() if k not in selected}
    require(
        orphan == {ORPHAN + ".sql": "rollback/" + ORPHAN + ".rollback.sql"}
        and all(MIGRATIONS + n not in files for n in (*orphan, *orphan.values())),
        "unselected_rollback_drift",
    )
    require(
        all(MIGRATIONS + v in files for k, v in mapping.items() if k in selected),
        "rollback_inventory",
    )
    return {
        "production": len(doc["ordered_migrations"]),
        "uat_overlay": len(lanes["uat"]),
        "rollback_entries": len(mapping),
        "rollback_sha256": fingerprint(mapping),
        "unselected_missing_pair": ORPHAN,
    }


def approval(application, main):
    """Use the same exact-tree proof as promotion, restricted to this parent order."""
    require_commit(application)
    require_commit(main)
    require(
        application not in PINNED and main not in PINNED and application != main,
        "independent_rollback_required",
    )
    source = (ROOT / APPROVAL).read_bytes()
    require(digest(source) == APPROVAL_DIGEST, "authority_drift")
    policy = {"__name__": "offline_approval"}
    exec(compile(source, APPROVAL, "exec"), policy)

    def resolve(*args):
        return git(*args).decode("ascii").strip()

    parents = resolve("show", "-s", "--format=%P", main).split()
    require(
        len(parents) == 2 and parents[0] != application and parents[1] == application,
        "approval_parent_mismatch",
    )
    try:
        return policy["verify"](application, main, resolve=resolve)["application_tree"]
    except ValueError:
        raise ReviewError("approval_mismatch") from None


def verify(application_sha: str, main_approval_sha: str) -> dict:
    """Reproduce the source proof. The caller binds these IDs to release authority.

    Equal full Git trees bind all selected files, guards and backend inputs on
    both sides. Never inspect or execute application working-tree code.
    """
    require(
        git("rev-parse", "--is-shallow-repository") == b"false\n", "incomplete_history"
    )
    tree_id = approval(application_sha, main_approval_sha)
    gate, floor, consumers = trusted_policy()
    candidate = tree(application_sha)
    files = {ref: select(tree(ref), gate, consumers) for ref in PINNED}
    files[application_sha] = select(candidate, gate, consumers)
    ids = {oid for paths in files.values() for _, oid in paths.values()}
    for path in TRIP_GUARDS:
        require(
            path in candidate and candidate[path][:2] == ("100644", "blob"),
            "trip_guard_missing",
        )
        ids.add(candidate[path][2])
    content = blobs(ids)
    hashes = {oid: digest(raw) for oid, raw in content.items()}
    for path, expected in TRIP_GUARDS.items():
        require(hashes[candidate[path][2]] == expected, "trip_guard_drift")

    summary = {}
    for ref, expected in {**PINNED, application_sha: EXPECTED}.items():
        selected = files[ref]
        actual = fingerprint(manifest(selected, hashes))
        require(
            actual == expected,
            "historical_manifest_drift" if ref in PINNED else "candidate_drift",
        )
        require(
            floor["supports_current_contract"](
                ref, rollback=True, run=lambda argv: git(*argv[1:])
            ),
            "deletion_floor",
        )
        summary[ref] = {
            "file_count": len(selected),
            "sha256": actual,
            "migrations": migrations(selected, content),
        }

    # Expose only authenticated names from the three reviewed manifests.
    retained = []
    target = files[application_sha]
    for role, ref in (("public", PUBLIC), ("held", HELD)):
        previous = files[ref]
        changes = sorted(
            path
            for path in previous.keys() | target.keys()
            if previous.get(path) != target.get(path)
        )
        retained.append(
            {
                "role": role,
                "source": ref,
                "lifecycle_changes": [
                    p for p in changes if gate["changes_lifecycle_boundary"](p)
                ],
                "rollback_consumer_conflicts": sorted(consumers.intersection(changes)),
            }
        )
    return {
        "schema_version": 1,
        "kind": "offline-dark-lifecycle-review",
        "status": "review_required",
        "application_sha": application_sha,
        "main_approval_sha": main_approval_sha,
        "application_tree": tree_id,
        "closure_sha256": EXPECTED,
        "trip_guard_sha256": dict(TRIP_GUARDS),
        "tool_sha256": {**TOOLS, APPROVAL: APPROVAL_DIGEST},
        "reference_manifests": summary,
        "retained": retained,
        "required_independent_evidence": list(REQUIRED),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--rollback", required=True)
    args = parser.parse_args(argv)
    try:
        result = verify(args.candidate, args.rollback)
    except ReviewError as exc:
        result = {"status": "unverified", "reason": str(exc)}
    except (KeyError, ValueError, TypeError, OSError, subprocess.SubprocessError):
        result = {"status": "unverified", "reason": "missing_or_invalid_local_evidence"}
    print(json.dumps(result, sort_keys=True))
    return 0 if result["status"] == "review_required" else 1


if __name__ == "__main__":
    raise SystemExit(main())
