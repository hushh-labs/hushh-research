"""Exercise the CLI with real pytest parsing in a tiny, isolated test tree."""

import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.parametrize(
    ("args", "expected"),
    [
        ([], {"wire", "optional"}),
        (["-q"], {"wire", "optional"}),
        (["-k", "not absent", "--ignore", "tests/unrelated.py"], {"wire", "optional"}),
        (["--rootdir=tests", "-q"], {"wire", "optional"}),
        (["-q", "tests/test_other.py::test_other"], {"other"}),
        (["tests/test_other.py", "-k", "other"], {"other"}),
    ],
)
def test_floci_default_selection_and_explicit_overrides(tmp_path, args, expected):
    root = Path(__file__).resolve().parents[1]
    (tmp_path / "bin").mkdir()
    cli = tmp_path / "bin/consent-protocol"
    shutil.copy(root / "bin/consent-protocol", cli)
    (tmp_path / "scripts").mkdir()
    plugin = root / "scripts/floci_pytest.py"
    shutil.copy(plugin, tmp_path / "scripts")
    (tmp_path / "pytest.ini").write_text("[pytest]\ntestpaths = tests\n")
    tests = tmp_path / "tests"
    tests.mkdir()
    for path in (
        "test_floci_aws_wire_conformance.py",
        "test_floci_gcp_azure_wire_conformance.py",
        "test_floci_umbrella_cell_and_hosted_azure.py",
        "test_provider_capability_registry_and_aws_parity.py",
        "test_pod_capability_broker.py",
        "test_pod_activation_and_upgrade_clearance.py",
        "services/test_wiki_phase5_floci_conformance.py",
        "services/test_pod_workspace_9511.py",
        "test_floci_files_purge_wire.py",
    ):
        (tests / path).parent.mkdir(exist_ok=True)
        (tests / path).touch()
    for path, name in (
        ("test_floci_aws_wire_conformance.py", "wire"),
        ("test_pod_live_resumption_floci.py", "optional"),
        ("test_other.py", "other"),
    ):
        (tests / path).write_text(
            f"from pathlib import Path\ndef test_{name}(): Path('{name}.ran').touch()\n"
        )

    # Never invoke the developer's uv or resolve dependencies.
    python = tmp_path / ".venv/bin/python"
    python.parent.mkdir(parents=True)
    python.write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} "$@"\n')
    python.chmod(0o700)
    result = subprocess.run(  # noqa: S603 - repository CLI with fixed test arguments
        [str(cli), "floci", *args],
        cwd=tmp_path,
        env={
            "PATH": os.defpath,
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
            "PYTEST_PLUGINS": "xdist.plugin",
            "PYTEST_XDIST_AUTO_NUM_WORKERS": "1",
        },
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert {path.stem for path in tmp_path.glob("*.ran")} == expected, result.stdout
