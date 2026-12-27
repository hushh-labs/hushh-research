# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""CI names every test file it runs. Loading them must not read each folder once per file."""

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# Small files, named out of alphabetical order, from two folders.
NAMED = (
    "tests/test_ci_test_loading.py",
    "tests/services/test_share_kind_classification.py",
    "tests/test_seed_crm_registry_row.py",
    "tests/services/test_external_mcp_result.py",
    "tests/test_adk_pin_contract.py",
)
COUNTER = """
from collections import Counter
looks = Counter()

def pytest_collect_file(file_path):
    looks[file_path] += 1

def pytest_terminal_summary(terminalreporter):
    for name, count in looks.items():
        terminalreporter.write_line(f"LOOKED {name} {count}")
"""


def test_each_test_folder_is_read_once_and_files_keep_the_order_given(tmp_path):
    (tmp_path / "look_counter.py").write_text(COUNTER)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PYTEST_", "COV_"))}
    env["PYTHONPATH"] = f"{ROOT}{os.pathsep}{tmp_path}"
    command = [sys.executable, "-m", "pytest", "--collect-only", "-q", "-o", "addopts="]
    command += ["-p", "look_counter", "-p", "no:cacheprovider", *NAMED]
    result = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True)  # noqa: S603 - fixed test command
    assert result.returncode == 0, result.stdout + result.stderr

    lines = result.stdout.splitlines()
    looked = {parts[1]: int(parts[2]) for parts in map(str.split, lines) if parts[:1] == ["LOOKED"]}
    assert looked[str(Path(__file__).resolve())] == 1
    assert set(looked.values()) == {1}
    collected = [line.split("::")[0] for line in lines if "::" in line]
    assert list(dict.fromkeys(collected)) == list(NAMED)
