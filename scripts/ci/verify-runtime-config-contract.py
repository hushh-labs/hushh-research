#!/usr/bin/env python3
"""Enforce the canonical backend runtime env contract."""

from __future__ import annotations

import re
import ast
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

ALLOWED_LEGACY_PATHS = {
    # The safe-changes ledger documents legacy keys as named traps (R4, R11).
    "docs/operations/safe-changes-history.md",
    "scripts/ci/verify-runtime-config-contract.py",
    "scripts/env/bootstrap_profiles.sh",
    "scripts/ops/verify-env-secrets-parity.py",
    "scripts/ops/sync_backend_runtime_secrets.py",
}

ALLOWED_CANONICAL_RUNTIME_READ_PATHS = {
    "consent-protocol/hushh_mcp/runtime_settings.py",
    "hushh-webapp/lib/runtime/settings.ts",
}

FORBIDDEN_NAMES = (
    "SECRET_KEY",
    "VAULT_ENCRYPTION_KEY",
    "FRONTEND_URL",
    "FIREBASE_AUTH_SERVICE_ACCOUNT_JSON",
    "GMAIL_TOKEN_ENCRYPTION_KEY",
    "PLAID_TOKEN_ENCRYPTION_KEY",
    "KAI_VOICE_REALTIME_ENABLED",
    "KAI_VOICE_V1_ENABLED",
    "KAI_VOICE_V1_CANARY_PERCENT",
    "KAI_VOICE_V1_DISABLE_TOOL_EXECUTION",
    "FORCE_REALTIME_VOICE",
    "FAIL_FAST_VOICE",
    "DISABLE_VOICE_FALLBACKS",
    "OPENAI_VOICE_REALTIME_MODEL",
    "OPENAI_VOICE_STT_MODEL",
    "OPENAI_VOICE_STT_MODELS",
    "OPENAI_VOICE_INTENT_MODEL",
    "OPENAI_VOICE_INTENT_MODELS",
    "OPENAI_VOICE_TTS_MODEL",
    "OPENAI_VOICE_TTS_MODELS",
    "OPENAI_VOICE_TTS_DEFAULT_VOICE",
    "OPENAI_VOICE_TTS_FORMAT",
    "OPENAI_VOICE_TTS_PREFER_QUALITY",
    "VOICE_RUNTIME_CONFIG_JSON",
)

CANONICAL_HIGH_RISK_KEYS = (
    "APP_SIGNING_KEY",
    "VAULT_DATA_KEY",
    "APP_FRONTEND_ORIGIN",
    "FIREBASE_ADMIN_CREDENTIALS_JSON",
    "FIREBASE_SERVICE_ACCOUNT_JSON",
    "GMAIL_OAUTH_TOKEN_KEY",
    "GOOGLE_OAUTH_TOKEN_KEY",
    "PLAID_ACCESS_TOKEN_KEY",
    "BACKEND_RUNTIME_CONFIG_JSON",
)

FORBIDDEN_CANONICAL_SURFACE_NAMES = (
    "APP_RUNTIME_MODE",
    "RESOURCE_TARGET",
    "DB_RESOURCE_TARGET",
    "NEXT_PUBLIC_FRONTEND_URL",
    "NEXT_PUBLIC_AUTH_FIREBASE_API_KEY",
    "NEXT_PUBLIC_AUTH_FIREBASE_AUTH_DOMAIN",
    "NEXT_PUBLIC_AUTH_FIREBASE_PROJECT_ID",
    "NEXT_PUBLIC_AUTH_FIREBASE_APP_ID",
    "MCP_DEVELOPER_TOKEN",
    "FIREBASE_AUTH_VERIFIER_CREDENTIALS_JSON",
)

RUNTIME_SOURCE_PREFIXES = (
    "consent-protocol/api/",
    "consent-protocol/hushh_mcp/",
    "consent-protocol/mcp_modules/",
    "hushh-webapp/lib/",
    "hushh-webapp/app/",
)


def _tracked_files() -> list[Path]:
    result = subprocess.run(
        ["git", "ls-files", "-z"],
        cwd=REPO_ROOT,
        check=True,
        capture_output=True,
    )
    entries = [item for item in result.stdout.decode("utf-8").split("\0") if item]
    return [REPO_ROOT / item for item in entries]


def _pattern(name: str) -> re.Pattern[str]:
    return re.compile(rf"(?<![A-Z0-9_]){re.escape(name)}(?![A-Z0-9_])")


def _is_runtime_source(relative: str) -> bool:
    return relative.startswith(RUNTIME_SOURCE_PREFIXES)


def _has_direct_env_read(line: str) -> bool:
    return any(
        token in line
        for token in (
            "os.getenv(",
            "os.environ[",
            "process.env.",
            "process.env[",
        )
    )


MANAGED_AI_KEYS = {
    "GENAI_GOOGLE_CLOUD_PROJECT",
    "HUSSH_GEMINI_TEXT_MODEL",
    "HUSHH_VERTEX_LOCATIONS",
    "VERTEX_LIVE_MODEL_ID",
    "VERTEX_LIVE_LOCATION",
    "HUSHH_ONE_CHAT_VERTEX_PROJECT",
    "HUSHH_ONE_VOICE_VERTEX_PROJECT",
    "PWM_TAVILY_API_KEY",
}


def managed_ai_env_violations(source: str) -> list[int]:
    """Resolve constant aliases as well as literal reads through env/helper calls."""
    # Every tracked env reader requires one of these tokens in the module text
    # (os.environ / import environ / os.getenv / import getenv / _clean / _clean_env).
    if "getenv" not in source and "environ" not in source and "_clean" not in source:
        return []
    tree = ast.parse(source)
    environment_objects = {"os.environ"}
    readers = {"os.getenv", "_clean", "_clean_env"}
    aliases: dict[str, str] = {}
    calls: list[ast.Call] = []
    subscripts: list[ast.Subscript] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "os":
                    name = alias.asname or alias.name
                    environment_objects.add(f"{name}.environ")
                    readers.add(f"{name}.getenv")
        elif isinstance(node, ast.ImportFrom) and node.module == "os":
            for alias in node.names:
                if alias.name == "getenv":
                    readers.add(alias.asname or alias.name)
                if alias.name == "environ":
                    environment_objects.add(alias.asname or alias.name)
        elif (
            isinstance(node, ast.Assign)
            and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str)
        ):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    aliases[target.id] = node.value.value
        elif isinstance(node, ast.Call) and node.args:
            calls.append(node)
        elif isinstance(node, ast.Subscript):
            subscripts.append(node)
    readers.update(f"{name}.get" for name in environment_objects)

    def key(node: ast.AST) -> str | None:
        if isinstance(node, ast.Constant):
            return node.value if isinstance(node.value, str) else None
        if isinstance(node, ast.Name):
            return aliases.get(node.id)
        return None

    violations = []
    for node in calls:
        if key(node.args[0]) in MANAGED_AI_KEYS and ast.unparse(node.func) in readers:
            violations.append(node.lineno)
    for node in subscripts:
        if key(node.slice) in MANAGED_AI_KEYS and ast.unparse(node.value) in environment_objects:
            violations.append(node.lineno)
    return sorted(set(violations))


def main() -> int:
    patterns = {
        name: _pattern(name)
        for name in (*FORBIDDEN_NAMES, *FORBIDDEN_CANONICAL_SURFACE_NAMES)
    }
    violations: list[str] = []
    canonical_patterns = {name: _pattern(name) for name in CANONICAL_HIGH_RISK_KEYS}
    forbidden_any = re.compile("|".join(re.escape(name) for name in patterns))
    canonical_any = re.compile("|".join(re.escape(name) for name in canonical_patterns))

    for path in _tracked_files():
        relative = path.relative_to(REPO_ROOT).as_posix()
        if relative in ALLOWED_LEGACY_PATHS:
            continue
        if not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        is_runtime_checked = (
            _is_runtime_source(relative)
            and relative not in ALLOWED_CANONICAL_RUNTIME_READ_PATHS
        )
        if relative.endswith(".py") and is_runtime_checked:
            for line_no in managed_ai_env_violations(text):
                violations.append(
                    f"{relative}:{line_no}: managed AI settings must use runtime_settings"
                )
        # Every match requires this exact literal; retain the original regexes,
        # boundaries and diagnostic order while avoiding absent keys per line.
        file_patterns = (
            {name: pattern for name, pattern in patterns.items() if name in text}
            if forbidden_any.search(text)
            else {}
        )
        file_canonical_patterns = (
            {name: pattern for name, pattern in canonical_patterns.items() if name in text}
            if is_runtime_checked and canonical_any.search(text)
            else {}
        )
        if not file_patterns and not file_canonical_patterns:
            continue
        for line_no, line in enumerate(text.splitlines(), start=1):
            for name, pattern in file_patterns.items():
                if pattern.search(line):
                    violations.append(
                        f"{relative}:{line_no}: legacy runtime key '{name}'"
                    )
            if file_canonical_patterns and _has_direct_env_read(line):
                for name, pattern in file_canonical_patterns.items():
                    if pattern.search(line):
                        violations.append(
                            f"{relative}:{line_no}: direct runtime env read for canonical key '{name}'"
                        )

    if violations:
        sys.stderr.write("Runtime config contract violations detected:\n")
        for item in violations:
            sys.stderr.write(f"  {item}\n")
        return 1

    print(
        "runtime config contract: no retired backend env names leaked outside migration shims, "
        "and high-risk canonical keys resolve through the approved settings modules"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
