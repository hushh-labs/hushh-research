#!/usr/bin/env python3
"""Check every tracked engineering entrypoint, even on focused product PRs."""

import json
import runpy
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
BOUNDARY = runpy.run_path(str(
    ROOT / ".agents/skills/agent-orchestration-governance/scripts/framework_source_boundary.py"
))
OWNER = "@hushh-labs/pipeline-editors"


def required_rules(paths: list[str]) -> set[str]:
    # Native review and the CI guard share literal paths. Future package maps
    # must enroll their exact entrypoint or subtree in the protected policy.
    rules = {"AGENTS.md", "llms.txt", ".agents/"}
    for path in paths:
        parts = path.split("/")
        if ".agents" in parts:
            rules.add("/".join(parts[:parts.index(".agents") + 1]) + "/")
        elif parts[-1] in {"AGENTS.md", "llms.txt"}:
            rules.add(path)
    return rules


def test_tracked_maps_require_pipeline_editors() -> None:
    errors = []
    paths = BOUNDARY["validate_platform_agent_sources"](ROOT, errors)
    if ".agents" in paths:
        errors.append("The canonical .agents directory cannot be replaced by a file or link")
    if not paths:
        errors.append("No tracked files available for the agent map audit")
    required = required_rules(paths)
    policy = json.loads((ROOT / "config/ci-governance.json").read_text())
    for section in ("main", "uat_merge"):
        missing = required.difference(policy[section]["protected_pipeline_paths"])
        if missing:
            errors.append(f"{section} missing protected agent maps: {sorted(missing)}")
    owners = set()
    for line in (ROOT / ".github/CODEOWNERS").read_text().splitlines():
        entry = line.split()
        if not entry or entry[0].startswith("#"):
            continue
        # A later matching rule with another owner can override an earlier one.
        if entry[1:] != [OWNER]:
            errors.append(f"Unexpected protected owner for {entry[0]}")
        owners.add(entry[0])
    missing = {"/" + rule for rule in required} - owners
    if missing:
        errors.append(f"CODEOWNERS missing protected agent maps: {sorted(missing)}")
    if errors:
        raise AssertionError("\n".join(errors))


def test_package_maps_and_vendor_sources() -> None:
    allowed = ["packages/x/AGENTS.md", "a/b/llms.txt", "pkg/.agents/evals/a.json",
               "app/llms.txt/route.ts", "app/.cursorignore", "examples/CLAUDE.md.txt"]
    assert required_rules(allowed) == {
        "AGENTS.md", "llms.txt", ".agents/", "packages/x/AGENTS.md", "a/b/llms.txt", "pkg/.agents/",
    }
    names = [".claude", ".codex", ".cursor", ".qwen", "CLAUDE.md", ".cursorrules"]
    nested = ["app/" + name + "/rules.md" for name in names[:4]]
    nested.extend("docs/nested/" + name for name in names)
    assert BOUNDARY["nested_vendor_sources"](nested + allowed) == sorted(nested)
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        for name in names:
            (root / name).symlink_to("missing")
        errors = []
        BOUNDARY["validate_platform_agent_sources"](root, errors)
        assert {error.split(":")[0] for error in errors} == set(names)


def test_skill_discovery_command() -> None:
    validate = runpy.run_path(str(ROOT / ".agents/skills/repo-context/scripts/repo_scan.py"))[
        "_validate_command_string"
    ]
    discover = "python3 -m unittest discover -s .agents/skills/dependency-security-hygiene/scripts -p 'test_*.py'"
    assert validate(discover)
    assert not validate(discover.replace("dependency-security-hygiene", ".."))
    assert not validate(discover + " && echo extra")


if __name__ == "__main__":
    test_skill_discovery_command()
    test_tracked_maps_require_pipeline_editors()
    test_package_maps_and_vendor_sources()
