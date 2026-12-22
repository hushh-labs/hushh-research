"""Default selection for the protocol floci command only."""

from pathlib import Path

import pytest

_REQUIRED = (
    "tests/test_floci_aws_wire_conformance.py",
    "tests/test_floci_gcp_azure_wire_conformance.py",
    "tests/test_floci_umbrella_cell_and_hosted_azure.py",
    "tests/test_provider_capability_registry_and_aws_parity.py",
    "tests/test_pod_capability_broker.py",
    "tests/test_pod_activation_and_upgrade_clearance.py",
    "tests/services/test_wiki_phase5_floci_conformance.py",
    "tests/services/test_pod_workspace_9511.py",
    "tests/test_floci_files_purge_wire.py",
)
_OPTIONAL = (
    "tests/test_pod_prefix_storage_gateway.py",
    "tests/test_pod_live_resumption_floci.py",
)


def pytest_configure(config: pytest.Config) -> None:
    # Keep explicit paths and node IDs exactly as pytest parsed them. Both
    # testpaths and invocation-directory discovery would run unrelated suites.
    if config.args_source != pytest.Config.ArgsSource.ARGS:
        config.args = [*_REQUIRED, *(path for path in _OPTIONAL if Path(path).is_file())]
