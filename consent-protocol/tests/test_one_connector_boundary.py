"""Private Pod connectors must not import One or shared ADK internals.

Run this file as a script to report indirect dependencies and route imports
separately. A static path (including lazy imports) does not imply a runtime call.
"""

from __future__ import annotations

import ast
import json
from collections import deque
from functools import cache
from importlib.util import resolve_name
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONNECTORS = ("hushh_mcp.pod_connectors", "hushh_mcp.integrations")


def _harnesses() -> tuple[str, str]:
    registry = json.loads((ROOT / "contracts/agents/product-agent-registry.v2.json").read_text())
    (one,) = (agent for agent in registry["agents"] if agent["id"] == "agent_one")
    module, _, _ = one["runtime"]["factory"].rpartition(".")
    assert (ROOT / Path(*module.split("."))).with_suffix(".py").is_file()
    harness = module.rpartition(".")[0]
    assert harness == "hushh_mcp.one_adk"
    shared = "hushh_mcp.hushh_adk"
    assert (ROOT / Path(*shared.split(".")) / "manifest.py").is_file()
    return harness, shared


def _inside(name: str, roots: tuple[str, ...]) -> bool:
    return any(name == root or name.startswith(root + ".") for root in roots)


def _modules(package: str) -> list[Path]:
    paths = sorted((ROOT / Path(*package.split("."))).rglob("*.py"))
    assert paths, f"No sources found for {package}"
    return paths


def _imports(tree: ast.Module, package: str):
    """Include function-local imports and imports via the parent package."""
    loaders = {"import_module", "__import__"}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module in {"importlib", "builtins"}:
            loaders.update(
                alias.asname for alias in node.names if alias.name in loaders and alias.asname
            )
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield node.lineno, alias.name
        elif isinstance(node, ast.ImportFrom):
            base = resolve_name("." * node.level + (node.module or ""), package)
            for alias in node.names:
                yield node.lineno, f"{base}.{alias.name}"
        elif isinstance(node, ast.Call) and node.args:
            name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
            arg = node.args[0]
            if name in loaders and isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                yield node.lineno, resolve_name(arg.value, package)


@cache
def _edges(path: Path) -> list[tuple[int, str]]:
    package = ".".join(path.relative_to(ROOT).parent.parts)
    return sorted(set(_imports(ast.parse(path.read_text(), filename=str(path)), package)))


def test_connectors_do_not_import_agent_harnesses():
    harnesses = _harnesses()
    violations = [
        f"{path.relative_to(ROOT)}:{line} -> {name}"
        for root in CONNECTORS
        for path in _modules(root)
        for line, name in _edges(path)
        if _inside(name, harnesses)
    ]
    assert not violations, "Move ADK tool composition into its harness:\n" + "\n".join(violations)


def test_import_forms_include_relative_aliases_and_lazy_imports():
    source = """
import hushh_mcp.hushh_adk.turn as runner
from .. import one_adk as harness
def load():
    from hushh_mcp.one_adk import request_secrets
    importlib.import_module('hushh_mcp.one_adk.agent_tree')
from hushh_mcp.one_adk_extra import unrelated
from importlib import import_module as load_module
load_module("hushh_mcp.hushh_adk.manifest")
"""
    harnesses = _harnesses()
    assert sorted(
        line
        for line, name in _imports(ast.parse(source), CONNECTORS[0])
        if _inside(name, harnesses)
    ) == [2, 3, 5, 6, 9]


def test_import_forms_from_a_nested_connector():
    source = """
from hushh_mcp import hushh_adk
from ...one_adk import runtime
def load():
    from ... import one_adk
from hushh_mcp.types import UserID
from . import helper
from hushh_mcp.one_adk_contracts import Port
"""
    names = _imports(ast.parse(source), f"{CONNECTORS[1]}.demo")
    assert sorted(line for line, name in names if _inside(name, _harnesses())) == [2, 3, 5]


def _report():
    """Report the shortest static path per connector, then each non-service route import."""
    harnesses = _harnesses()
    for root in CONNECTORS:
        for start in _modules(root):
            queue = deque([[start]])
            seen = {start}
            while queue:
                chain = queue.popleft()
                for line, name in _edges(chain[-1]):
                    if _inside(name, harnesses):
                        print(
                            " -> ".join(str(p.relative_to(ROOT)) for p in chain),
                            f":{line} -> {name}",
                        )
                        queue.clear()
                        break
                    if not _inside(name, ("hushh_mcp", "api")):
                        continue
                    target = ROOT / Path(*name.split("."))
                    if not target.with_suffix(".py").exists() and not target.is_dir():
                        target = target.parent
                    path = target / "__init__.py" if target.is_dir() else target.with_suffix(".py")
                    if path.is_file() and path not in seen:
                        queue.append([*chain, path])
                        seen.add(path)

    outside_services = set()
    harness_routes = set()
    for path in _modules("api.routes"):
        for line, name in _edges(path):
            if _inside(name, ("hushh_mcp",)) and not _inside(name, ("hushh_mcp.services",)):
                outside_services.add(path)
                if _inside(name, harnesses):
                    harness_routes.add(path)
                print(f"{path.relative_to(ROOT)}:{line} -> {name}")
    print(
        f"{len(outside_services)} route modules import non-service hushh_mcp code, including {len(harness_routes)} importing ADK internals."
    )


if __name__ == "__main__":
    _report()
