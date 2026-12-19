# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contract tests for Linux memory fallbacks in pod_resource_snapshot."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from hushh_mcp.services import pod_resource_snapshot as resources


def _patch_linux_paths(monkeypatch: pytest.MonkeyPatch, cgroup_dir, proc_status) -> None:
    monkeypatch.setattr(resources, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(resources, "_CGROUP", cgroup_dir)
    monkeypatch.setattr(resources, "_PROC_SELF_STATUS", proc_status)


def test_current_memory_mb_prefers_cgroup_v2_over_fallbacks(tmp_path, monkeypatch):
    cgroup_dir = tmp_path / "cgroup"
    cgroup_dir.mkdir()
    (cgroup_dir / "memory.current").write_text(str(512 * 1024 * 1024))
    v1_dir = cgroup_dir / "memory"
    v1_dir.mkdir()
    (v1_dir / "memory.usage_in_bytes").write_text(str(256 * 1024 * 1024))
    proc_status = tmp_path / "proc_status"
    proc_status.write_text("Name:\tpython3\nVmRSS:\t  131072 kB\n")
    _patch_linux_paths(monkeypatch, cgroup_dir, proc_status)

    assert resources.current_memory_mb() == 512
    assert resources.resource_snapshot()["memory"]["currentBytes"] == 512 * 1024 * 1024


def test_current_memory_mb_falls_back_to_cgroup_v1_when_v2_missing(tmp_path, monkeypatch):
    cgroup_dir = tmp_path / "cgroup"
    v1_dir = cgroup_dir / "memory"
    v1_dir.mkdir(parents=True)
    (v1_dir / "memory.usage_in_bytes").write_text(str(384 * 1024 * 1024))
    proc_status = tmp_path / "proc_status"
    proc_status.write_text("Name:\tpython3\nVmRSS:\t  131072 kB\n")
    _patch_linux_paths(monkeypatch, cgroup_dir, proc_status)

    assert resources.current_memory_mb() == 384
    assert resources.resource_snapshot()["memory"]["currentBytes"] == 384 * 1024 * 1024


def test_current_memory_mb_falls_back_to_proc_vmrss_when_cgroups_missing(tmp_path, monkeypatch):
    """Cloud Run gVisor containers omit cgroup v2/v1 files; VmRSS provides MiB."""
    cgroup_dir = tmp_path / "missing_cgroup"
    proc_status = tmp_path / "proc_status"
    proc_status.write_text(
        "Name:\tgunicorn\nState:\tS (sleeping)\nVmPeak:\t  900000 kB\nVmRSS:\t  262144 kB\n"
    )
    _patch_linux_paths(monkeypatch, cgroup_dir, proc_status)

    assert resources.current_memory_mb() == 256
    snapshot = resources.resource_snapshot()
    assert snapshot["memory"]["currentBytes"] == 262144 * 1024
    assert snapshot["status"] == "partial"


def test_current_memory_mb_returns_none_when_all_sources_missing_or_malformed(
    tmp_path, monkeypatch
):
    cgroup_dir = tmp_path / "cgroup"
    cgroup_dir.mkdir()
    (cgroup_dir / "memory.current").write_text("not-a-number")
    proc_status = tmp_path / "proc_status"
    proc_status.write_text("Name:\tpython3\nVmRSS:\t  9999 MB\n")
    _patch_linux_paths(monkeypatch, cgroup_dir, proc_status)

    assert resources.current_memory_mb() is None
    assert resources.resource_snapshot()["memory"]["currentBytes"] is None


@pytest.mark.parametrize("platform", ["darwin", "win32"])
def test_current_memory_mb_is_none_off_linux_without_reading_files(monkeypatch, platform):
    monkeypatch.setattr(resources, "sys", SimpleNamespace(platform=platform))
    monkeypatch.setattr(resources, "_read", lambda _: pytest.fail("off-Linux cgroup read"))
    monkeypatch.setattr(
        resources, "_read_proc_vmrss_bytes", lambda: pytest.fail("off-Linux /proc read")
    )

    assert resources.current_memory_mb() is None
    assert resources.resource_snapshot()["status"] == "unavailable"
