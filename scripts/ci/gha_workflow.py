#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Read GitHub Actions workflows and evaluate their expressions.

The Cloud Build compute mirror runs the exact job definitions in
``.github/workflows/ci.yml``. Both the GitHub coordinator (which lanes run) and
the Cloud Build lane runner (which env, which steps) evaluate the workflow's own
``if:``, ``env:`` and ``run:`` expressions with this module, so there is one
source of truth for lane selection and job environment: the workflow file.

Only the expression subset GitHub documents is supported. Anything else raises
``ExpressionError`` so an unsupported construct fails closed instead of being
silently evaluated differently from GitHub.
"""

# Commands and URLs below are fixed CI tool invocations and https endpoints.
# ruff: noqa: S603, S310
from __future__ import annotations

import json
import math
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any, Callable, Mapping

TEMPLATE = re.compile(r"\$\{\{(.*?)\}\}", re.S)


class ExpressionError(ValueError):
    """An expression uses syntax or a function this evaluator does not model."""


def load_yaml(path: Path) -> Any:
    """Load YAML with anchors resolved, via PyYAML or the runner image's yq."""
    try:
        import yaml  # type: ignore[import-untyped]
    except ImportError:
        yq = shutil.which("yq")
        if not yq:
            raise RuntimeError("Reading workflows needs PyYAML or yq") from None
        out = subprocess.run(
            [yq, "-o=json", "explode(.)", str(path)], check=True, capture_output=True, text=True
        ).stdout
        return json.loads(out)
    with path.open(encoding="utf-8") as handle:
        return yaml.safe_load(handle)


# --------------------------------------------------------------------------
# Tokenizer
# --------------------------------------------------------------------------
_TOKEN = re.compile(
    r"""
    (?P<ws>\s+)
  | (?P<str>'(?:[^']|'')*')
  | (?P<num>-?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))
  | (?P<op>&&|\|\||==|!=|<=|>=|<|>|!|\(|\)|\[|\]|\.|,|\*)
  | (?P<ident>[A-Za-z_][A-Za-z0-9_-]*)
""",
    re.X,
)


def _tokenize(text: str) -> list[tuple[str, str]]:
    tokens: list[tuple[str, str]] = []
    pos = 0
    while pos < len(text):
        match = _TOKEN.match(text, pos)
        if not match:
            raise ExpressionError(f"Unexpected character at {pos}: {text[pos : pos + 20]!r}")
        pos = match.end()
        kind = match.lastgroup or ""
        if kind != "ws":
            tokens.append((kind, match.group()))
    return tokens


# --------------------------------------------------------------------------
# Value semantics (https://docs.github.com/actions/learn-github-actions/expressions)
# --------------------------------------------------------------------------
def truthy(value: Any) -> bool:
    if value is None or value is False:
        return False
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return not (value == 0 or (isinstance(value, float) and math.isnan(value)))
    if isinstance(value, str):
        return value != ""
    return True


def _to_number(value: Any) -> float:
    if value is None:
        return 0.0
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        text = value.strip()
        if text == "":
            return 0.0
        try:
            return float(int(text, 16)) if text.lower().startswith("0x") else float(text)
        except ValueError:
            return math.nan
    return math.nan


def _equal(left: Any, right: Any) -> bool:
    if isinstance(left, str) and isinstance(right, str):
        return left.casefold() == right.casefold()
    if isinstance(left, (dict, list)) or isinstance(right, (dict, list)):
        return left is right
    if type(left) is type(right):
        return left == right
    return _to_number(left) == _to_number(right)


def stringify(value: Any) -> str:
    if value is None:
        return ""
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, (dict, list)):
        return json.dumps(value, indent=2)
    return str(value)


def _index(container: Any, key: Any) -> Any:
    if isinstance(container, Mapping):
        if not isinstance(key, str):
            return None
        for name, value in container.items():
            if isinstance(name, str) and name.casefold() == key.casefold():
                return value
        return None
    if isinstance(container, list):
        number = _to_number(key)
        if math.isnan(number) or not number.is_integer():
            return None
        position = int(number)
        return container[position] if 0 <= position < len(container) else None
    return None


# --------------------------------------------------------------------------
# Parser / evaluator
# --------------------------------------------------------------------------
StatusFn = Callable[[], bool]


class Evaluator:
    """Evaluate one expression against a context mapping."""

    def __init__(
        self,
        context: Mapping[str, Any],
        *,
        status: Mapping[str, StatusFn] | None = None,
        hash_files: Callable[..., str] | None = None,
    ) -> None:
        self.context = context
        self.status = dict(status or {})
        self.hash_files = hash_files

    def evaluate(self, text: str) -> Any:
        self._tokens = _tokenize(text)
        self._pos = 0
        value = self._or()
        if self._pos != len(self._tokens):
            raise ExpressionError(f"Trailing tokens in {text!r}")
        return value

    # Grammar: or -> and ('||' and)* ; and -> cmp ('&&' cmp)* ; cmp -> unary (op unary)?
    def _peek(self) -> tuple[str, str] | None:
        return self._tokens[self._pos] if self._pos < len(self._tokens) else None

    def _take(self, value: str | None = None) -> tuple[str, str]:
        token = self._peek()
        if token is None or (value is not None and token[1] != value):
            raise ExpressionError(f"Expected {value!r}, found {token!r}")
        self._pos += 1
        return token

    def _or(self) -> Any:
        left = self._and()
        while self._peek() == ("op", "||"):
            self._take()
            right = self._and()
            left = left if truthy(left) else right
        return left

    def _and(self) -> Any:
        left = self._cmp()
        while self._peek() == ("op", "&&"):
            self._take()
            right = self._cmp()
            left = right if truthy(left) else left
        return left

    def _cmp(self) -> Any:
        left = self._unary()
        token = self._peek()
        if token and token[0] == "op" and token[1] in {"==", "!=", "<", "<=", ">", ">="}:
            self._take()
            right = self._unary()
            op = token[1]
            if op == "==":
                return _equal(left, right)
            if op == "!=":
                return not _equal(left, right)
            a, b = _to_number(left), _to_number(right)
            if isinstance(left, str) and isinstance(right, str):
                a, b = left.casefold(), right.casefold()  # type: ignore[assignment]
            return {"<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b}[op]
        return left

    def _unary(self) -> Any:
        if self._peek() == ("op", "!"):
            self._take()
            return not truthy(self._unary())
        return self._postfix(self._primary())

    def _primary(self) -> Any:
        kind, text = self._take()
        if kind == "str":
            return text[1:-1].replace("''", "'")
        if kind == "num":
            return _to_number(text)
        if kind == "op" and text == "(":
            value = self._or()
            self._take(")")
            return value
        if kind != "ident":
            raise ExpressionError(f"Unexpected token {text!r}")
        if text in {"true", "false"}:
            return text == "true"
        if text == "null":
            return None
        if self._peek() == ("op", "("):
            return self._call(text)
        return _index(self.context, text)

    def _postfix(self, value: Any) -> Any:
        while True:
            token = self._peek()
            if token == ("op", "."):
                self._take()
                kind, name = self._take()
                if kind != "ident":
                    raise ExpressionError(f"Bad property name {name!r}")
                value = _index(value, name)
            elif token == ("op", "["):
                self._take()
                key = self._or()
                self._take("]")
                value = _index(value, key)
            else:
                return value

    def _call(self, name: str) -> Any:
        self._take("(")
        args: list[Any] = []
        if self._peek() != ("op", ")"):
            args.append(self._or())
            while self._peek() == ("op", ","):
                self._take()
                args.append(self._or())
        self._take(")")
        lowered = name.lower()
        if lowered in {"success", "failure", "always", "cancelled"}:
            if lowered not in self.status:
                raise ExpressionError(f"{name}() is not available here")
            return self.status[lowered]()
        if lowered == "format":
            template = stringify(args[0])
            rest = [stringify(arg) for arg in args[1:]]
            return re.sub(r"\{(\d+)\}", lambda m: rest[int(m.group(1))], template)
        if lowered == "fromjson":
            return json.loads(stringify(args[0]))
        if lowered == "tojson":
            return json.dumps(args[0], indent=2)
        if lowered == "contains":
            haystack, needle = args
            if isinstance(haystack, list):
                return any(_equal(item, needle) for item in haystack)
            return stringify(needle).casefold() in stringify(haystack).casefold()
        if lowered == "startswith":
            return stringify(args[0]).casefold().startswith(stringify(args[1]).casefold())
        if lowered == "endswith":
            return stringify(args[0]).casefold().endswith(stringify(args[1]).casefold())
        if lowered == "join":
            separator = stringify(args[1]) if len(args) > 1 else ","
            items = args[0] if isinstance(args[0], list) else [args[0]]
            return separator.join(stringify(item) for item in items)
        if lowered == "hashfiles" and self.hash_files is not None:
            return self.hash_files(*[stringify(arg) for arg in args])
        raise ExpressionError(f"Unsupported function {name}()")


def evaluate(expression: Any, context: Mapping[str, Any], **kwargs: Any) -> Any:
    """Evaluate an ``if:``-style value: a bare expression or one ``${{ }}`` wrapper."""
    if isinstance(expression, bool) or expression is None:
        return expression
    text = str(expression).strip()
    whole = re.fullmatch(r"\$\{\{(.*)\}\}", text, re.S)
    if whole and "${{" not in whole.group(1):
        text = whole.group(1)
    return Evaluator(context, **kwargs).evaluate(text)


def render(value: Any, context: Mapping[str, Any], **kwargs: Any) -> str:
    """Render a string that may contain ``${{ }}`` templates, as GitHub does."""
    if not isinstance(value, str):
        return stringify(value)
    whole = re.fullmatch(r"\s*\$\{\{(.*?)\}\}\s*", value, re.S)
    if whole:
        return stringify(Evaluator(context, **kwargs).evaluate(whole.group(1)))
    return TEMPLATE.sub(
        lambda m: stringify(Evaluator(context, **kwargs).evaluate(m.group(1))), value
    )


def render_value(value: Any, context: Mapping[str, Any], **kwargs: Any) -> Any:
    """Render keeping non-string results (used for ``with:`` inputs and matrices)."""
    if isinstance(value, str):
        whole = re.fullmatch(r"\s*\$\{\{(.*?)\}\}\s*", value, re.S)
        if whole:
            return Evaluator(context, **kwargs).evaluate(whole.group(1))
        return render(value, context, **kwargs)
    return value


def references(node: Any) -> set[str]:
    """Return every expression text inside a workflow node (for static checks)."""
    found: set[str] = set()
    if isinstance(node, str):
        found.update(match.group(1).strip() for match in TEMPLATE.finditer(node))
    elif isinstance(node, Mapping):
        for value in node.values():
            found |= references(value)
    elif isinstance(node, list):
        for value in node:
            found |= references(value)
    return found
