"""Local-only contracts for production worker evidence and retired resources."""

import importlib
from pathlib import Path
from unittest.mock import MagicMock

import pytest


@pytest.fixture
def preflight(monkeypatch):
    root = Path(__file__).resolve().parents[2]
    monkeypatch.syspath_prepend(str(root / "deploy/drive"))
    return importlib.import_module("worker_retirement_preflight")


def test_inventory_requires_read_only_complete_aggregate(preflight):
    connection = MagicMock(readonly=True)
    cursor = connection.cursor.return_value.__enter__.return_value
    rows = [(table, int(table == "drive_request_payment_refunds")) for table in preflight.WORK]
    cursor.fetchall.return_value = rows
    assert preflight.outstanding(connection)["drive_request_payment_refunds"] == 1
    for invalid in (rows[:-1], rows + rows[:1], [(rows[0][0], False), *rows[1:]]):
        cursor.fetchall.return_value = invalid
        with pytest.raises(ValueError, match="incomplete"):
            preflight.outstanding(connection)
    connection.readonly = False
    with pytest.raises(ValueError, match="read-only"):
        preflight.outstanding(connection)


def test_paused_worker_requires_exact_jobs_and_both_scaling_floors(preflight, monkeypatch):
    origin = "https://consent-protocol-drive-worker-abc.a.run.app"
    worker = {
        "metadata": {"name": preflight.staged_worker.SERVICE},
        "spec": {"template": {"metadata": {}}},
        "status": {"url": origin},
    }
    scheduler = preflight.scheduler
    names = set(scheduler.JOB_STAGES)
    monkeypatch.setattr(preflight.staged_worker, "service", lambda: worker)
    monkeypatch.setattr(scheduler, "_job_names", lambda: names)
    monkeypatch.setattr(scheduler, "_describe", lambda name: name)
    job = {"state": "PAUSED", "uri": origin + scheduler.DRAIN_PATH}
    monkeypatch.setattr(scheduler, "_normalize", lambda *args, **kwargs: job)
    assert preflight.hibernated()
    for metadata in (worker["metadata"], worker["spec"]["template"]["metadata"]):
        metadata["annotations"] = {"run.googleapis.com/minScale": "1"}
        assert not preflight.hibernated()
        metadata.pop("annotations")
    job["state"] = "ENABLED"
    assert not preflight.hibernated()
    job["state"] = "PAUSED"
    names.add("drive-work-unreviewed")
    assert not preflight.hibernated()
    names.clear()
    assert not preflight.hibernated()


def test_no_inventory_can_claim_replacement_or_reviewer_access(preflight, monkeypatch):
    docs = preflight.documents
    monkeypatch.setattr(docs, "read_inventory", lambda *_: dict.fromkeys(preflight.WORK, 0))
    monkeypatch.setattr(
        docs, "_previous_sources", lambda _: (dict.fromkeys(docs.SERVICES, {"sha": "a" * 40}), None)
    )
    monkeypatch.setattr(docs, "background_reader_supported", lambda _: True)
    monkeypatch.setattr(preflight, "hibernated", lambda: True)
    monkeypatch.setattr(preflight, "release_clear", lambda: True)
    assert preflight.report()["unverified"] == [
        "replacement_drain",
        "reviewer_access",
        "new_work_fenced",
    ]


@pytest.mark.parametrize("suffix", ["", "_prod"])
def test_rollback_refuses_to_recreate_missing_job(preflight, monkeypatch, suffix):
    module = importlib.import_module("work_drain_scheduler_snapshot" + suffix)
    monkeypatch.setattr(module, "_snapshot", lambda _: {next(iter(module.JOB_STAGES)): {}})
    monkeypatch.setattr(module, "_validate_snapshot", lambda *args, **kwargs: None)
    monkeypatch.setattr(module, "_job_names", set)
    monkeypatch.setattr(module, "_gcloud", lambda *args: pytest.fail("unexpected mutation"))
    with pytest.raises(module.SchedulerStateError, match="disappeared"):
        module.restore(Path("unused"), worker_origin=None)


@pytest.mark.parametrize("pending, exit_code", [(0, 0), (1, 1), (None, 2)])
def test_database_only_never_consults_release_or_cloud_run(
    preflight, monkeypatch, capsys, pending, exit_code
):
    def inventory(project, inspect):
        assert project == "hushh-pda" and inspect is preflight.outstanding
        if pending is None:
            raise ValueError("private provider message")
        return dict.fromkeys(preflight.WORK, pending)

    monkeypatch.setattr(preflight.sys, "argv", ["preflight", "--database-only"])
    monkeypatch.setattr(preflight.documents, "read_inventory", inventory)
    monkeypatch.setattr(preflight, "report", lambda: pytest.fail("unexpected release lookup"))
    assert preflight.main() == exit_code
    captured = capsys.readouterr()
    assert "private provider message" not in captured.err
    assert ("outstanding" in captured.out) == (pending is not None)


def test_release_clear_refuses_anchor_and_requires_lease_reconciliation(preflight, monkeypatch):
    import sys

    authority = MagicMock(spec=["assert_no_pending_mutations"])
    control = MagicMock()
    control.authority.return_value = authority
    proof = MagicMock(REPOSITORY="hushh-labs/hushh-research")
    monkeypatch.setitem(sys.modules, "production_backend_successor_control", control)
    monkeypatch.setitem(sys.modules, "production_backend_successor_proof", proof)
    monkeypatch.setattr(sys, "path", sys.path.copy())
    control.record_anchor.return_value = {"revision": "retained"}
    assert not preflight.release_clear()
    authority.assert_no_pending_mutations.assert_not_called()
    control.record_anchor.return_value = None
    authority.assert_no_pending_mutations.side_effect = ValueError("lease unresolved")
    with pytest.raises(ValueError, match="lease unresolved"):
        preflight.release_clear()
    authority.assert_no_pending_mutations.side_effect = None
    assert preflight.release_clear()
