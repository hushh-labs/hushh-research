"""Offline comparison only. No release workflow or remote operation is invoked."""

import importlib.util
import json
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("review_dark_lifecycle.py")
SPEC = importlib.util.spec_from_file_location("dark_review", SCRIPT)
review = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(review)

CANDIDATE = "a" * 40
ROLLBACK = "b" * 40
MODE = "100644"
BLOB = (MODE, "blob", "1" * 40)
EXPECTED = "2ad931c462cb52d832f88128aed5f86eb50df873e2a53981b975d6209bf95215"


@pytest.fixture(scope="module")
def policy():
    return review.trusted_policy()


TREE = "c" * 40


@pytest.fixture
def mapping(monkeypatch):
    responses = {
        ("rev-parse", "--is-shallow-repository"): "false",
        ("cat-file", "-t", CANDIDATE): "commit",
        ("cat-file", "-t", ROLLBACK): "commit",
        ("show", "-s", "--format=%P", ROLLBACK): "d" * 40 + " " + CANDIDATE,
        ("merge-base", ROLLBACK, "origin/main"): ROLLBACK,
        ("merge-base", CANDIDATE, ROLLBACK): CANDIDATE,
        ("rev-parse", CANDIDATE + "^{tree}"): TREE,
        ("rev-parse", ROLLBACK + "^{tree}"): TREE,
    }

    def resolve(*args, **kwargs):
        return (responses[args] + "\n").encode()

    monkeypatch.setattr(review, "git", resolve)
    return responses


@pytest.fixture
def sources(mapping, policy, monkeypatch):
    gate, floor, consumers = policy
    paths = (
        review.required_files(gate, consumers)
        | set(review.TRIP_GUARDS)
        | {
            review.MIGRATIONS + "489_one_location_circle_trip_duration_720h.sql",
            review.MIGRATIONS
            + "rollback/489_one_location_circle_trip_duration_720h.rollback.sql",
            review.MIGRATIONS + "491_feed_attention.sql",
            "deploy/account-deletion/production-restoration.json",
            "deploy/phone/plan.py",
        }
    )
    files = {ref: dict.fromkeys(paths, BLOB) for ref in (*review.PINNED, CANDIDATE)}
    content = {BLOB[2]: b"source", "2" * 40: b"changed"}
    hashes = {oid: review.digest(raw) for oid, raw in content.items()}
    selected = review.select(files[CANDIDATE], gate, consumers)
    expected = review.fingerprint(review.manifest(selected, hashes))
    monkeypatch.setattr(review, "EXPECTED", expected)
    monkeypatch.setattr(review, "PINNED", dict.fromkeys(review.PINNED, expected))
    monkeypatch.setattr(
        review, "TRIP_GUARDS", dict.fromkeys(review.TRIP_GUARDS, hashes[BLOB[2]])
    )
    monkeypatch.setattr(review, "tree", files.__getitem__)
    monkeypatch.setattr(review, "blobs", lambda ids: {key: content[key] for key in ids})
    monkeypatch.setattr(review, "migrations", lambda *args: {})
    monkeypatch.setitem(floor, "supports_current_contract", lambda ref, **kw: True)
    monkeypatch.setattr(review, "trusted_policy", lambda: policy)
    return files


def test_exact_application_and_approval(sources):
    proof = review.verify(CANDIDATE, ROLLBACK)
    assert proof["application_sha"] == CANDIDATE
    assert proof["main_approval_sha"] == ROLLBACK
    assert proof["application_tree"] == TREE
    assert proof["status"] == "review_required"
    assert set(proof["reference_manifests"]) == set(sources)
    assert "eligible" not in proof


@pytest.mark.parametrize(
    "fault",
    [
        "shallow",
        "not_commit",
        "not_main",
        "different_tree",
        "wrong_order",
        "octopus",
        "single",
    ],
)
def test_invalid_mapping(mapping, fault):
    if fault == "shallow":
        mapping["rev-parse", "--is-shallow-repository"] = "true"
    elif fault == "not_commit":
        mapping["cat-file", "-t", ROLLBACK] = "tag"
    elif fault == "not_main":
        mapping["merge-base", ROLLBACK, "origin/main"] = "d" * 40
    elif fault == "different_tree":
        mapping["rev-parse", ROLLBACK + "^{tree}"] = "d" * 40
    else:
        mapping["show", "-s", "--format=%P", ROLLBACK] = {
            "wrong_order": CANDIDATE + " " + "d" * 40,
            "octopus": "d" * 40 + " " + CANDIDATE + " " + "e" * 40,
            "single": CANDIDATE,
        }[fault]
    with pytest.raises(review.ReviewError):
        review.verify(CANDIDATE, ROLLBACK)


@pytest.mark.parametrize("ref", [review.PUBLIC, review.HELD, CANDIDATE])
def test_no_retained_or_same_approval(mapping, ref):
    mapping["cat-file", "-t", ref] = "commit"
    with pytest.raises(review.ReviewError, match="independent_rollback_required"):
        review.verify(CANDIDATE, ref)


@pytest.mark.parametrize("side", [review.PUBLIC, review.HELD, CANDIDATE])
@pytest.mark.parametrize(
    "path",
    [
        review.WRITER,
        review.MANIFEST,
        review.CLASSIFIER,
        review.FLOOR,
        review.DB + "migrate.py",
        review.DB + "migration_authority.py",
        review.DB + "contracts/prod_core_schema.json",
        review.MIGRATIONS + "489_one_location_circle_trip_duration_720h.sql",
        review.MIGRATIONS
        + "rollback/489_one_location_circle_trip_duration_720h.rollback.sql",
        review.MIGRATIONS + "491_feed_attention.sql",
        review.MIGRATIONS + "495_unreviewed.sql",
        review.PROTOCOL + "api/routes/account.py",
        review.PROTOCOL + "config/account-deletion-authority.json",
        review.SERVICES + "account_deletion_extra.py",
        "deploy/account-deletion/production-restoration.json",
        "deploy/account-deletion/verify_release_boundary.sql",
        "deploy/phone/plan.py",
    ],
)
def test_unapproved_change_rejected(sources, side, path):
    sources[side][path] = (MODE, "blob", "2" * 40)
    with pytest.raises(review.ReviewError):
        review.verify(CANDIDATE, ROLLBACK)


@pytest.mark.parametrize("mode", ["120000", "100755", "160000", None])
def test_mode_or_deletion_is_drift(sources, mode):
    path = review.DB + "migration_authority.py"
    if mode:
        sources[CANDIDATE][path] = (mode, "blob", BLOB[2])
    else:
        del sources[CANDIDATE][path]
    with pytest.raises(review.ReviewError):
        review.verify(CANDIDATE, ROLLBACK)


@pytest.mark.parametrize(
    "ref", ["HEAD", "4b0575166b3", "-h", "a" * 39, "A" * 40, "a" * 40 + "\n"]
)
def test_requires_exact_immutable_ref(ref):
    with pytest.raises(review.ReviewError, match="invalid_commit"):
        review.tree(ref)


@pytest.mark.parametrize("kind", ["missing", "truncated", "wrong_type", "trailing"])
def test_missing_or_invalid_blobs_do_not_verify(monkeypatch, kind):
    response = {
        "missing": b"id missing\n",
        "truncated": b"id blob 5\na\n",
        "wrong_type": b"id tree 1\na\n",
        "trailing": b"id blob 1\na\nmore",
    }[kind]
    monkeypatch.setattr(review, "git", lambda *args, **kwargs: response)
    with pytest.raises(ValueError):
        review.blobs({"id"})


@pytest.mark.parametrize(
    "kind",
    ["unknown_lane", "missing_source", "missing_rollback", "orphan", "duplicate"],
)
def test_migration_closure(kind):
    files = {
        review.MANIFEST: (MODE, "id"),
        review.MIGRATIONS + "x": BLOB,
        review.MIGRATIONS + "rollback/x": BLOB,
    }
    doc = {
        "ordered_migrations": ["x"],
        "environment_overlays": {"uat": []},
        "rollback_migrations": {
            "x": "rollback/x",
            review.ORPHAN + ".sql": "rollback/" + review.ORPHAN + ".rollback.sql",
        },
    }
    if kind == "unknown_lane":
        doc["environment_overlays"]["new"] = []
    if kind == "missing_source":
        del files[review.MIGRATIONS + "x"]
    if kind == "missing_rollback":
        del files[review.MIGRATIONS + "rollback/x"]
    if kind == "orphan":
        doc["rollback_migrations"]["future"] = "rollback/future"
    if kind == "duplicate":
        doc["environment_overlays"]["uat"] = ["x"]
    with pytest.raises(review.ReviewError):
        review.migrations(files, {"id": json.dumps(doc)})


def test_missing_history_never_echoes_diagnostics(monkeypatch, capsys):
    def unavailable(*args):
        raise subprocess.CalledProcessError(1, "sensitive-fixture")

    monkeypatch.setattr(review, "git", unavailable)
    assert review.main(["--candidate", CANDIDATE, "--rollback", ROLLBACK]) == 1
    output = capsys.readouterr()
    assert "sensitive-fixture" not in output.out + output.err
    assert json.loads(output.out)["status"] == "unverified"


def test_mismatched_policy_cannot_execute(monkeypatch):
    monkeypatch.setitem(review.TOOLS, review.CLASSIFIER, "wrong")
    with pytest.raises(review.ReviewError, match="authority_drift"):
        review.trusted_policy()


@pytest.mark.parametrize("path", review.TRIP_GUARDS)
@pytest.mark.parametrize("fault", ["missing", "mode", "hash"])
def test_trip_guard_drift(sources, path, fault):
    if fault == "missing":
        del sources[CANDIDATE][path]
    elif fault == "mode":
        sources[CANDIDATE][path] = ("100755", "blob", BLOB[2])
    else:
        sources[CANDIDATE][path] = (MODE, "blob", "2" * 40)
    with pytest.raises(review.ReviewError):
        review.verify(CANDIDATE, ROLLBACK)


def test_approval_policy_drift(mapping, monkeypatch):
    monkeypatch.setattr(review, "APPROVAL_DIGEST", "wrong")
    with pytest.raises(review.ReviewError, match="authority_drift"):
        review.verify(CANDIDATE, ROLLBACK)


@pytest.mark.parametrize("ref", [review.PUBLIC, review.HELD, CANDIDATE])
def test_floor_refused(sources, policy, monkeypatch, ref):
    monkeypatch.setitem(
        policy[1], "supports_current_contract", lambda sha, **kw: sha != ref
    )
    with pytest.raises(review.ReviewError, match="deletion_floor"):
        review.verify(CANDIDATE, ROLLBACK)


def test_real_pinned_history_with_simulated_main_merge(monkeypatch, capsys):
    # This fixture is optional in shallow or partial (blob:none) CI checkouts.
    # Runtime always refuses missing history.
    app = "ba29e04b17abe5686e26f9dd5c2adf791caca0bf"
    git = review.git
    try:
        for ref in (*review.PINNED, app):
            git("cat-file", "-e", ref)
            git("cat-file", "-e", f"{ref}:{review.MANIFEST}")
    except subprocess.CalledProcessError:
        pytest.skip("Offline historical fixture unavailable")
    if git("rev-parse", "--is-shallow-repository") != b"false\n":
        pytest.skip("Incomplete offline fixture")
    try:
        promisor = git("config", "--get-regexp", r"^remote\..*\.promisor$")
    except subprocess.CalledProcessError:
        promisor = b""
    if b"true" in promisor.lower():
        pytest.skip("Incomplete offline fixture")
    tree_id = git("rev-parse", app + "^{tree}")
    simulated = {
        ("cat-file", "-t", ROLLBACK): b"commit\n",
        ("show", "-s", "--format=%P", ROLLBACK): ("d" * 40 + " " + app).encode(),
        ("merge-base", ROLLBACK, "origin/main"): ROLLBACK.encode(),
        ("merge-base", app, ROLLBACK): app.encode(),
        ("rev-parse", ROLLBACK + "^{tree}"): tree_id,
    }

    def resolve(*args, **kw):
        if args in simulated:
            return simulated[args]
        return git(*args, **kw)

    monkeypatch.setattr(review, "git", resolve)
    assert review.main(["--candidate", app, "--rollback", ROLLBACK]) == 0
    proof = json.loads(capsys.readouterr().out)
    assert proof["status"] == "review_required"
    assert proof["closure_sha256"] == EXPECTED
    record = proof["reference_manifests"][app]
    assert record["file_count"] == 1147 and record["sha256"] == EXPECTED
    assert record["migrations"]["production"] == 421
    assert record["migrations"]["rollback_entries"] == 237
    assert record["migrations"]["uat_overlay"] == 7
    assert [len(row["lifecycle_changes"]) for row in proof["retained"]] == [20, 14]
    assert all(
        len(row["rollback_consumer_conflicts"]) == 4 for row in proof["retained"]
    )
    assert "eligible" not in proof
