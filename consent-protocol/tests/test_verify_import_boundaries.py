# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contract tests for consent-protocol/scripts/verify_import_boundaries.py."""

from __future__ import annotations

from pathlib import Path

import pytest

from scripts.verify_import_boundaries import find_violations, main

CONNECTOR = "hushh_mcp/integrations/demo/connector.py"


def _write_connector(root: Path, source: str) -> None:
    path = root / CONNECTOR
    path.parent.mkdir(parents=True)
    path.write_text(source, encoding="utf-8")


def test_real_repo_passes() -> None:
    assert main() == 0


@pytest.mark.parametrize(
    ("source", "module"),
    [
        ("import hushh_mcp.one_adk.runtime\n", "hushh_mcp.one_adk.runtime"),
        ("from hushh_mcp.one_adk.runtime import helper\n", "hushh_mcp.one_adk.runtime"),
        ("from hushh_mcp import hushh_adk\n", "hushh_mcp.hushh_adk"),
        ("from ...one_adk import runtime\n", "hushh_mcp.one_adk"),
        ("def f():\n    from ... import one_adk\n", "hushh_mcp.one_adk"),
    ],
)
def test_rejects_harness_import(tmp_path: Path, source: str, module: str) -> None:
    _write_connector(tmp_path, source)
    assert [(path, name) for path, _, name in find_violations(tmp_path)] == [(CONNECTOR, module)]


@pytest.mark.parametrize(
    "source",
    [
        "from hushh_mcp.types import UserID\n",
        "from . import helper\n",
        "from hushh_mcp.one_adk_contracts import Port\n",
    ],
)
def test_accepts_other_imports(tmp_path: Path, source: str) -> None:
    _write_connector(tmp_path, source)
    assert find_violations(tmp_path) == []
