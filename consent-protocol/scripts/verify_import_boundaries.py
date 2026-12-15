#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Enforce backend connector-to-harness import boundaries.

Connectors under ``hushh_mcp/pod_connectors/`` and ``hushh_mcp/integrations/``
must remain thin pluggable adapters and must not import ``hushh_mcp.one_adk``
or ``hushh_mcp.hushh_adk`` internals.
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path

CONSENT_PROTOCOL_ROOT = Path(__file__).resolve().parents[1]

CONNECTOR_ROOTS = (
    "hushh_mcp/pod_connectors",
    "hushh_mcp/integrations",
)

FORBIDDEN_PREFIXES = (
    "hushh_mcp.one_adk",
    "hushh_mcp.hushh_adk",
)


def _is_forbidden(module: str) -> bool:
    return any(module == prefix or module.startswith(f"{prefix}.") for prefix in FORBIDDEN_PREFIXES)


def _imported_modules(node: ast.AST, package: tuple[str, ...]) -> list[str]:
    """Return candidate absolute module names, resolving relative imports."""
    if isinstance(node, ast.Import):
        return [alias.name for alias in node.names]
    if isinstance(node, ast.ImportFrom):
        parent = package[: len(package) - node.level + 1] if node.level else ()
        base = ".".join((*parent, *([node.module] if node.module else [])))
        # ``from hushh_mcp import one_adk`` names the module in the alias.
        return [base, *(f"{base}.{alias.name}" for alias in node.names)]
    return []


def find_violations(root: Path = CONSENT_PROTOCOL_ROOT) -> list[tuple[str, int, str]]:
    """Return forbidden (rel_path, lineno, module) imports under connector roots."""
    findings: list[tuple[str, int, str]] = []
    for rel_dir in CONNECTOR_ROOTS:
        for py_file in sorted((root / rel_dir).rglob("*.py")):
            rel_path = py_file.relative_to(root)
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(rel_path))
            for node in ast.walk(tree):
                modules = _imported_modules(node, rel_path.parent.parts)
                forbidden = next((name for name in modules if _is_forbidden(name)), None)
                if forbidden:
                    findings.append((rel_path.as_posix(), node.lineno, forbidden))
    return findings


def main() -> int:
    missing = [name for name in CONNECTOR_ROOTS if not (CONSENT_PROTOCOL_ROOT / name).is_dir()]
    if missing:
        print(f"Connector roots not found, update CONNECTOR_ROOTS: {missing}", file=sys.stderr)
        return 1

    violations = find_violations()
    if violations:
        print("Connector import boundary violations found:", file=sys.stderr)
        for rel_path, lineno, module in violations:
            print(f"  - {rel_path}:{lineno} imports {module}", file=sys.stderr)
        print(
            "Fix: pass capabilities through shared service or port contracts instead of "
            "importing hushh_mcp.one_adk or hushh_mcp.hushh_adk.",
            file=sys.stderr,
        )
        return 1

    print("Connector import boundaries passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
