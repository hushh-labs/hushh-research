#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Select the backend tests a pull request can affect.

Reads the changed-file list, builds the reverse dependency graph of
consent-protocol from source (imports anywhere in a file, dotted string
targets such as monkeypatch paths, and files read by path or by directory
scan), and prints the manifest entries to run. Nothing is imported or
executed. Any input the graph cannot explain selects the whole manifest.

The merge queue runs the whole manifest on the combined code, so this decides
only how early a failure is seen, never whether it can land.

Usage: backend_test_selection.py --event E --base-ref B --changed-files FILE
       [--base-manifest FILE] [--database-lane true|false]
The changed-files input is the one database_lane_selection.py takes. Prints
one JSON object: mode (all|selected|none), reason, parallel, database.
With --database-lane it prints GITHUB_OUTPUT lines for ci.yml instead.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import subprocess
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from fnmatch import fnmatchcase
from functools import cached_property
from pathlib import Path, PurePosixPath
from typing import Callable, Iterable, Sequence

sys.path.insert(0, str(Path(__file__).resolve().parent))
from database_lane_selection import (  # noqa: E402
    ALWAYS_FILES,
    DATABASE_TEST,
    MANIFEST,
    PROTOCOL,
    REPO_ROOT,
    parse_changed,
)

CONFTEST = f"{PROTOCOL}/tests/conftest.py"
# Inputs of the whole run. A change here can alter any test.
GLOBAL_FILES = ALWAYS_FILES | {
    f"{PROTOCOL}/requirements.txt",
    f"{PROTOCOL}/requirements-dev.txt",
    f"{PROTOCOL}/tests/helpers/isolated_postgres.py",
    ".github/workflows/ci.yml",
    "config/ci-governance.json",
    "scripts/ci/backend_test_selection.py",
    "scripts/ci/database_lane_selection.py",
    "scripts/ci/orchestrate.sh",
    "scripts/ci/protocol-check.sh",
    "scripts/ci/validation-results.sh",
}
GLOBAL_PREFIXES = (f"{PROTOCOL}/scripts/ci/", f"{PROTOCOL}/.github/")
MIGRATIONS = f"{PROTOCOL}/db/migrations/"
# A changed file here that no source mentions is unexplained, so it selects all.
BACKEND_PREFIXES = (f"{PROTOCOL}/", "packages/hushh-mcp/", "deploy/plg/")
PROSE = {".md", ".txt", ".rst"}
# A non-test helper under tests/ reaching more of the manifest than this is
# shared infrastructure, not a dependency of particular tests.
WIDE_HELPER_SHARE = 0.10
# Dependency hops from a changed file to a test. Unbounded, the app's import
# cycles make almost any change reach nine tests in ten, which narrows nothing.
# Two hops plus route inventories would have caught 159 of 167 failed test jobs
# replayed from 21 November to 17 December 2026, for a median 12% of the files.
DEPTH = 2
# Above either size one runner is slower than the sharded full run.
MAX_PARALLEL = 400
MAX_DATABASE = 60

_DOTTED = re.compile(r"^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+(:[A-Za-z_]\w*)?$")
_RELATIVE = re.compile(r"^\.+[A-Za-z_]\w*(\.\w+)*$")
_EMBEDDED_IMPORT = re.compile(r"^\s*(?:from|import)\s+([A-Za-z_][\w.]*)", re.MULTILINE)
_PATH = re.compile(r"^[\w.@\[\]()-]+(/[\w.@\[\]()-]+)*$")
_SCANS = {"rglob", "glob", "iterdir", "walk", "listdir", "scandir", "iglob"}
_SEARCH_COMMANDS = {"grep", "rg", "ls-files"}
_SCRIPT = re.compile(r"(?:^|/)(?:scripts|deploy)/.*\.(?:py|sh)$")


@dataclass(frozen=True)
class Facts:
    """What one Python file mentions. Position independent, so cacheable by content."""

    imports: tuple[tuple[int, str, tuple[str, ...]], ...] = ()
    dotted: frozenset[str] = frozenset()
    paths: frozenset[str] = frozenset()
    globs: frozenset[str] = frozenset()
    reexports: tuple[tuple[str, int, str], ...] = ()
    session: tuple[tuple[int, str, tuple[str, ...]], ...] = ()
    surface: bool = False  # enumerates the routes of a composed application


def _mentions(text: str) -> set[str]:
    words = (word.strip("./") for word in re.split(r"[\s\"'`=:,;<>(){}$]+", text) if "/" in word)
    return {word for word in words if _PATH.match(word)}


def extract_shell(source: str) -> Facts:
    """Paths a shell script names, and the modules its inline Python imports."""
    return Facts(
        imports=tuple((0, name, ()) for name in _EMBEDDED_IMPORT.findall(source)),
        paths=frozenset(_mentions(source)),
        globs=frozenset({"*"} if re.search(r"\b(?:grep -r|rg|find|git ls-files)\b", source) else ()),
    )


def extract_file(path: str, source: str) -> Facts:
    return extract(source) if path.endswith(".py") else extract_shell(source)


def _constant(node: ast.AST) -> str | None:
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def _joined(node: ast.AST) -> tuple[str, bool]:
    """Constant tail of a path expression, and whether it is fully understood."""
    text = _constant(node)
    if text is not None:
        return text.strip("/"), True
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        left, _ = _joined(node.left)
        right, known = _joined(node.right)
        if not right:
            return "", False
        return (f"{left}/{right}" if left and known else right), known
    if isinstance(node, ast.Call):
        name = node.func.attr if isinstance(node.func, ast.Attribute) else getattr(node.func, "id", "")
        if name in {"Path", "PurePath", "PurePosixPath", "join", "joinpath"}:
            tail = ""
            for arg in node.args:
                part, known = _joined(arg)
                tail = f"{tail}/{part}" if tail and part and known else part
            if name == "joinpath" and isinstance(node.func, ast.Attribute):
                base, _ = _joined(node.func.value)
                tail = f"{base}/{tail}" if base and tail else tail
            return tail, bool(tail)
    return "", False


def _imports(nodes: Iterable[ast.AST]) -> list[tuple[int, str, tuple[str, ...]]]:
    found = []
    for node in nodes:
        if isinstance(node, ast.ImportFrom):
            found.append((node.level, node.module or "", tuple(a.name for a in node.names)))
        elif isinstance(node, ast.Import):
            found.extend((0, alias.name, ()) for alias in node.names)
    return found


def _autouse(node: ast.AST) -> bool:
    return isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and (
        node.name.startswith("pytest_")
        or any(
            isinstance(decorator, ast.Call)
            and any(k.arg == "autouse" and getattr(k.value, "value", False) is True for k in decorator.keywords)
            for decorator in node.decorator_list
        )
    )


def extract(source: str) -> Facts:
    """Parse one file. Raises SyntaxError or ValueError when it cannot be read."""
    tree = ast.parse(source)
    nodes = list(ast.walk(tree))
    dotted: set[str] = set()
    paths: set[str] = set()
    globs: set[str] = set()
    embedded: list[tuple[int, str, tuple[str, ...]]] = []
    surface = False
    joined: set[int] = set()  # parts already counted in an enclosing path expression
    for node in nodes:  # breadth first, so the whole expression precedes its parts
        if isinstance(node, ast.Attribute) and node.attr in {"routes", "openapi"}:
            surface = True
        if isinstance(node, (ast.BinOp, ast.Call)):
            tail, _ = _joined(node)
            if tail and id(node) not in joined and _PATH.match(tail):
                paths.add(tail)
            if tail or id(node) in joined:
                parts = [node.left, node.right] if isinstance(node, ast.BinOp) else node.args
                joined.update(map(id, parts))
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in _SCANS:
                pattern = _constant(node.args[0]) if node.args else None
                if node.func.attr in {"rglob", "glob", "iglob"}:
                    globs.add(pattern.rsplit("/", 1)[-1] if pattern else "*")
                elif getattr(node.func.value, "id", "") != "ast":
                    globs.add("*")
            continue
        text = _constant(node)
        if not text or len(text) < 3 or id(node) in joined:
            continue
        if text in _SEARCH_COMMANDS:
            globs.add("*")
        if _DOTTED.match(text):
            dotted.add(text.split(":", 1)[0])
        if _RELATIVE.match(text):
            dotted.add(text)
        if len(text) < 300 and _PATH.match(text.removeprefix("./").strip("/")):
            paths.add(text.removeprefix("./").strip("/"))
        elif "/" in text or "import " in text:
            embedded.extend((0, name, ()) for name in _EMBEDDED_IMPORT.findall(text))
            if len(text) < 2000:
                paths.update(_mentions(text))
    reexports = tuple(
        (alias.asname or alias.name, node.level, f"{node.module or ''}|{alias.name}")
        for node in tree.body
        if isinstance(node, ast.ImportFrom)
        for alias in node.names
    )
    session_nodes = [n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom))]
    session_targets: list[tuple[int, str, tuple[str, ...]]] = []
    for function in filter(_autouse, tree.body):
        session_nodes.extend(ast.walk(function))
        session_targets.extend(
            (0, text, ()) for text in map(_constant, ast.walk(function)) if text and _DOTTED.match(text)
        )
    return Facts(
        tuple(_imports(nodes) + embedded), frozenset(dotted), frozenset(paths), frozenset(globs),
        reexports, tuple(_imports(session_nodes) + session_targets), surface,
    )


@dataclass
class Graph:
    """Reverse dependencies over one snapshot of the repository."""

    files: frozenset[str]
    facts: dict[str, Facts]
    tests: tuple[str, ...]
    importers: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))

    def __post_init__(self) -> None:
        self._by_name: dict[str, list[str]] = defaultdict(list)
        scripts: dict[str, list[str]] = defaultdict(list)
        for path in self.files:
            if path.endswith(".py"):
                self._by_name[PurePosixPath(path).stem].append(path)
            if _SCRIPT.search(path):
                scripts[path.rsplit("/", 1)[-1]].append(path)
        for path, facts in self.facts.items():
            for target in self.targets(path, facts.imports):
                self._edge(path, target)
            for name in facts.dotted:
                target = self._dotted(path, name)
                if target:
                    self._edge(path, target)
            # Naming a script means running it, so its own inputs count too.
            for mention in facts.paths:
                for script in scripts.get(mention.rsplit("/", 1)[-1], ()):
                    if script == mention or script.endswith(f"/{mention}"):
                        self._edge(path, script)

    def _edge(self, importer: str, target: str) -> None:
        if importer != target:
            self.importers[target].add(importer)

    def _module(self, parts: Sequence[str], root: str = PROTOCOL) -> str | None:
        stem = "/".join((root, *parts)) if parts else root
        for candidate in (f"{stem}.py", f"{stem}/__init__.py"):
            if candidate in self.files:
                return candidate
        return None

    def _longest(self, parts: Sequence[str]) -> tuple[str, int] | None:
        for depth in range(len(parts), 0, -1):
            found = self._module(parts[:depth])
            if found:
                return found, depth
        return None

    def _dotted(self, path: str, name: str) -> str | None:
        if name.startswith("."):
            level = len(name) - len(name.lstrip("."))
            base = self._package(path, level)
            return self._module([*base, *name.lstrip(".").split(".")]) if base is not None else None
        found = self._longest(name.split("."))
        # A bare package match proves nothing ("data.items" is not data/).
        return found[0] if found and found[1] > 1 else None

    @staticmethod
    def _package(path: str, level: int) -> list[str] | None:
        if not path.startswith(f"{PROTOCOL}/"):
            return None
        parents = path.split("/")[1:-1]
        return parents[: len(parents) - (level - 1)] if level <= len(parents) + 1 else None

    def _reexport(self, package: str, name: str, seen: int = 0) -> str | None:
        """Follow `from .impl import Name` in a package to the defining module."""
        for public, level, origin in self.facts.get(package, Facts()).reexports:
            if public != name or seen > 4:
                continue
            module, original = origin.split("|")
            base = self._package(package, level) if level else []
            if base is None:
                return None
            parts = [*base, *(module.split(".") if module else [])]
            target = self._module([*parts, original]) or self._module(parts)
            if target and target.endswith("/__init__.py") and target != package:
                return self._reexport(target, original, seen + 1) or target
            return target
        return None

    def targets(self, path: str, imports: Iterable[tuple[int, str, tuple[str, ...]]]) -> set[str]:
        found: set[str] = set()
        for level, module, names in imports:
            parts = module.split(".") if module else []
            if level:
                base = self._package(path, level)
                if base is None:
                    continue
                parts = [*base, *parts]
            hit = self._longest(parts) if parts else None
            if hit is None:
                # sys.path edits make sibling and script modules importable by bare name.
                if not level and parts:
                    found.update(p for p in self._by_name.get(parts[-1], ()) if len(self._by_name[parts[-1]]) <= 3)
                continue
            found.add(hit[0])
            if hit[1] == len(parts):
                for name in names:
                    target = self._module([*parts, name])
                    if target is None and hit[0].endswith("/__init__.py"):
                        target = self._reexport(hit[0], name)
                    if target:
                        found.add(target)
        return found

    @cached_property
    def session_modules(self) -> frozenset[str]:
        """Modules conftest.py loads for every test."""
        facts = self.facts.get(CONFTEST)
        return frozenset(self.targets(CONFTEST, facts.session)) if facts else frozenset()

    @cached_property
    def _path_index(self) -> dict[str, list[tuple[str, str]]]:
        index: dict[str, list[tuple[str, str]]] = defaultdict(list)
        for path, facts in self.facts.items():
            for mention in facts.paths:
                index[mention.rsplit("/", 1)[-1]].append((mention.lstrip("./"), path))
        return index

    def readers(self, changed: str) -> set[str]:
        """Files that name the changed file, or scan a directory holding it."""
        found = {
            reader for mention, reader in self._path_index.get(changed.rsplit("/", 1)[-1], ())
            if changed == mention or changed.endswith(f"/{mention}")
        }
        name = changed.rsplit("/", 1)[-1]
        scanners = {p for p, f in self.facts.items() if any(fnmatchcase(name, g) for g in f.globs)}
        named: set[str] = set()
        for parent in PurePosixPath(changed).parents:
            directory = str(parent)
            for mention, reader in self._path_index.get(parent.name, ()):
                if reader in scanners and (directory == mention or directory.endswith(f"/{mention}")):
                    # The bare backend root next to a narrower directory is only a base path.
                    if mention != PROTOCOL or not any(
                        other != PROTOCOL and self._is_directory(other) for other in self.facts[reader].paths
                    ):
                        named.add(reader)
        found |= named
        for reader in scanners - named:
            # No directory named: the scan starts at the file's own package, or
            # for a test at the backend root.
            if any(self._is_directory(m) for m in self.facts[reader].paths):
                continue
            start = f"{PROTOCOL}/" if "/tests/" in reader else reader.rsplit("/", 1)[0] + "/"
            if changed.startswith(start):
                found.add(reader)
        found.discard(changed)
        return found

    @cached_property
    def _directories(self) -> frozenset[str]:
        return frozenset(str(p) for path in self.files for p in PurePosixPath(path).parents)

    @cached_property
    def _directory_names(self) -> dict[str, list[str]]:
        names: dict[str, list[str]] = defaultdict(list)
        for directory in self._directories:
            names[directory.rsplit("/", 1)[-1]].append(directory)
        return names

    def _is_directory(self, mention: str) -> bool:
        return any(
            directory == mention or directory.endswith(f"/{mention}")
            for directory in self._directory_names.get(mention.rsplit("/", 1)[-1], ())
        )

    def distances(self, changed: str, depth: int | None = None) -> dict[str, int]:
        """Hops from the changed file to everything that depends on it.

        Reading a file depends on its text only, so reads count on the first
        hop; later hops follow imports and script runs.
        """
        reached = {changed: 0}
        frontier = [changed]
        hops = 0
        while frontier and (depth is None or hops < depth):
            hops += 1
            following = []
            for path in frontier:
                users = set(self.importers.get(path, ()))
                if hops == 1:
                    users |= self.readers(path)
                for user in users:
                    if user not in reached:
                        reached[user] = hops
                        following.append(user)
            frontier = following
        return reached


def build(files: Iterable[str], read: Callable[[str], str], extra: Iterable[str] = (),
          extractor: Callable[[str, str], Facts] = extract_file) -> Graph:
    """Graph over tracked files; `extra` adds deleted paths so their users still match."""
    tracked = frozenset(files)
    manifest = [line.strip() for line in read(MANIFEST).splitlines()]
    tests = tuple(line for line in manifest if line and not line.startswith("#"))
    if not tests:
        raise ValueError("backend test manifest is empty")
    missing = [test for test in tests if f"{PROTOCOL}/{test}" not in tracked]
    if missing:
        raise ValueError(f"manifest names a missing file {missing[0]}")
    facts = {
        p: extractor(p, read(p)) for p in tracked
        if (p.startswith(f"{PROTOCOL}/") and p.endswith(".py")) or (_SCRIPT.search(p) and "/skills/" not in p)
    }
    return Graph(tracked | frozenset(extra), facts, tests)


@dataclass(frozen=True)
class Selection:
    mode: str
    reason: str
    parallel: tuple[str, ...]
    database: tuple[str, ...]


def _selection(mode: str, reason: str, tests: Iterable[str]) -> Selection:
    chosen = tuple(tests)
    return Selection(
        mode, reason,
        tuple(t for t in chosen if not DATABASE_TEST.search(t)),
        tuple(t for t in chosen if DATABASE_TEST.search(t)),
    )


def global_input(graph: Graph, changed: Sequence[str]) -> str | None:
    """Why this change needs the whole manifest, or None."""
    total = len(graph.tests)
    entries = {f"{PROTOCOL}/{test}" for test in graph.tests}
    for path in changed:
        if path in GLOBAL_FILES or path.startswith(GLOBAL_PREFIXES) or path.endswith("/conftest.py"):
            return f"shared test input {path}"
        if path in graph.session_modules:
            return f"module loaded for every test {path}"
        if path.startswith(f"{PROTOCOL}/tests/") and path not in entries and path.endswith(".py"):
            if len(entries & graph.distances(path).keys()) > total * WIDE_HELPER_SHARE:
                return f"widely shared test helper {path}"
    return None


def choose(graph: Graph, changed: Sequence[str], depth: int | None = DEPTH) -> Selection:
    """Pick the manifest entries within `depth` hops of any changed file."""
    everything = global_input(graph, changed)
    if everything:
        return _selection("all", everything, graph.tests)
    entries = {f"{PROTOCOL}/{test}": test for test in graph.tests}
    chosen: set[str] = set()
    for path in changed:
        reached = graph.distances(path, depth)
        chosen.update(entries[p] for p in reached if p in entries)
        # A route inventory covers the whole composed app, however deep the change.
        chosen.update(entries[p] for p in graph.distances(path) if p in entries and graph.facts[p].surface)
        if path.startswith(MIGRATIONS):
            chosen.update(test for test in graph.tests if DATABASE_TEST.search(test))
        elif (len(reached) == 1 and path.startswith(BACKEND_PREFIXES) and path not in entries
              and PurePosixPath(path).suffix not in PROSE | {".py"}):
            return _selection("all", f"no known reader of {path}", graph.tests)
    if not chosen:
        return _selection("none", "no manifest test depends on the change", ())
    return _selection(
        "selected", f"{len(chosen)} of {len(graph.tests)} manifest files depend on the change",
        (test for test in graph.tests if test in chosen),
    )


def tracked_files(root: Path) -> list[str]:
    command = ["git", "-C", str(root), "ls-files", "-z"]
    output = subprocess.run(command, check=True, capture_output=True).stdout  # noqa: S603
    return [path for path in output.decode("utf-8").split("\0") if path and (root / path).is_file()]


def whole_manifest(root: Path, reason: str) -> Selection:
    lines = (root / MANIFEST).read_text(encoding="utf-8").splitlines()
    return _selection("all", reason, (x.strip() for x in lines if x.strip() and not x.lstrip().startswith("#")))


def read_base_manifest(path: str | None) -> str | None:
    try:
        return Path(path).read_bytes().decode("utf-8") if path else None
    except (OSError, UnicodeDecodeError):
        return None


def added_manifest_tests(
    base: str | None, head: str, *, changed: Sequence[str] | None = None, root: Path | None = None
) -> list[str] | None:
    """Strict raw-line test additions to the manifest, or None on any other edit."""
    if not base or not head or "\r" in base + head or base.endswith("\n") != head.endswith("\n"):
        return None
    before, after = base.removesuffix("\n").split("\n"), head.removesuffix("\n").split("\n")
    if not any(x.strip() and not x.lstrip().startswith("#") for x in before):
        return None
    idx, inserted = 0, []
    for line in after:
        if idx < len(before) and line == before[idx]:
            idx += 1
        else:
            inserted.append(line)
    if idx != len(before) or not inserted:
        return None
    before_set = {x.strip() for x in before}
    changed_set = None if changed is None else set(changed)
    tests_root = (root / PROTOCOL / "tests").resolve() if root is not None else None
    seen: set[str] = set()
    for line in inserted:
        p = PurePosixPath(line)
        if line != line.strip() or any(c.isspace() or c in "\\\x00" for c in line):
            return None
        if not line.startswith("tests/") or p.suffix != ".py" or ".." in p.parts:
            return None
        if p.as_posix() != line or line in before_set or line in seen:
            return None
        if changed_set is not None and f"{PROTOCOL}/{line}" not in changed_set:
            return None
        if root is not None and tests_root is not None:
            t = root / PROTOCOL / line
            if not t.is_file() or t.is_symlink() or not t.resolve().is_relative_to(tests_root):
                return None
        seen.add(line)
    return inserted


def lane_outputs(result: Selection, database_lane: str) -> dict[str, str]:
    """What ci.yml needs. `affected` runs the named files in one job per kind."""
    if result.mode == "all" or len(result.parallel) > MAX_PARALLEL or len(result.database) > MAX_DATABASE:
        return {"backend_tests": "all", "backend_test_files": "", "database": database_lane}
    database = result.database if database_lane != "false" else ()
    return {
        "backend_tests": "affected",
        "backend_test_files": " ".join((*result.parallel, *database)),
        "database": "true" if database else "false",
    }


def select(
    event: str,
    base_ref: str,
    changed: list[str] | None,
    root: Path = REPO_ROOT,
    base_manifest: str | None = None,
) -> Selection:
    if event != "pull_request":
        return whole_manifest(root, f"{event or 'unknown'} event always runs the whole manifest")
    if base_ref != "dev":
        return whole_manifest(root, f"pull requests to {base_ref or 'an unknown base'} run the whole manifest")
    if changed is None:
        return whole_manifest(root, "changed-file inventory unavailable or truncated")
    try:
        if MANIFEST in changed:
            head_manifest = (root / MANIFEST).read_bytes().decode("utf-8")
            added = added_manifest_tests(base_manifest, head_manifest, changed=changed, root=root)
            if added is not None:
                # A pure addition affects only the tests it names.
                changed = [p for p in changed if p != MANIFEST] + [f"{PROTOCOL}/{test}" for test in added]
        graph = build(tracked_files(root), lambda p: (root / p).read_text(encoding="utf-8"), changed)
        return choose(graph, changed)
    except (OSError, ValueError, SyntaxError, RecursionError, subprocess.SubprocessError) as error:
        return whole_manifest(root, f"dependency graph unavailable ({type(error).__name__}: {error})")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--event", required=True)
    parser.add_argument("--base-ref", default="")
    parser.add_argument("--changed-files", required=True, help="file holding the paths-filter JSON")
    parser.add_argument("--base-manifest", help="the manifest on the base commit, when it is known")
    parser.add_argument("--database-lane", choices=("true", "false"))
    args = parser.parse_args(argv)
    base_manifest = read_base_manifest(args.base_manifest)
    try:
        raw = Path(args.changed_files).read_text(encoding="utf-8")
    except OSError:
        raw = ""
    result = select(args.event, args.base_ref, parse_changed(raw), base_manifest=base_manifest)
    if args.database_lane:
        print("\n".join(f"{key}={value}" for key, value in lane_outputs(result, args.database_lane).items()))
    else:
        print(json.dumps({
            "mode": result.mode, "reason": result.reason,
            "parallel": result.parallel, "database": result.database,
        }))
    print(
        f"Backend tests: {result.mode}, {len(result.parallel)} parallel and "
        f"{len(result.database)} database files ({result.reason})", file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
