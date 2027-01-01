"""Pure assertions for the required split web and database CI topology."""

from collections.abc import Mapping
import re


def _job_block(workflow: str, job: str) -> str:
    start = workflow.index(f"  {job}:\n")
    following = re.search(r"\n  [a-z][a-z0-9-]*:\n", workflow[start + 1 :])
    end = start + 1 + following.start() if following else len(workflow)
    return workflow[start:end]


def _assert_job_name(block: str, name: str) -> None:
    assert f'    name: "{name}"' in block, f"job name must be {name}"


def _assert_targeted_node(workflow: str) -> None:
    node = _job_block(workflow, "web-targeted-check")
    _assert_job_name(node, "Web Targeted Contracts (node)")
    assert "WEB_TARGETED_PART: node" in node
    assert "WEB_TARGETED_FULL_SUITE_OWNED: ${{ inputs.production_recovery_sha == '' && 'static' || '0' }}" in node
    assert "needs['preflight-gate'].outputs.frontend == 'true'" in node
    assert "run: bash scripts/ci/orchestrate.sh web-targeted" in node
    assert "playwright install" not in workflow
    assert "web-targeted-browser:" not in workflow
    assert "document-webkit-check:" not in workflow
    assert "WEB_BROWSER" not in workflow and "DOCUMENT_WEBKIT" not in workflow
    assert "run: bash scripts/ci/integration-check.sh --ci-core" in workflow


def _assert_unit_job(workflow: str) -> None:
    unit = _job_block(workflow, "web-full-suite-check")
    _assert_job_name(unit, "Web Unit Contracts")
    assert "fail-fast: false" in unit and "max-parallel: 3" in unit
    assert "needs: [preflight-gate]" in unit
    assert "needs['preflight-gate'].outputs.frontend == 'true'" in unit
    assert "fromJSON(needs['preflight-gate'].outputs.unit_matrix" in unit
    assert "WEB_FULL_SUITE_SHARD: ${{ matrix.shard }}" in unit
    assert "run: bash scripts/ci/orchestrate.sh web-full-suite" in unit
    for shard in ("1/1", "1/3", "2/3", "3/3"):
        assert f"name: Verify unit shard ({shard})" in unit
        assert f"if: matrix.shard == '{shard}'" in unit
    planner = _job_block(workflow, "preflight-checks")
    assert "unit_matrix: ${{ steps.unit-plan.outputs.matrix }}" in planner
    assert "affected-tests.mjs unit-matrix" in planner
    assert 'CI_ACCOUNT_DELETION_CLIENT_OWNED: "1"' in planner
    assert "- id: ci-impact" in planner
    assert "- &ci_impact" in _job_block(workflow, "repo-governance")
    assert "--unshallow" in planner


def _assert_database_pair(workflow: str) -> None:
    protocol_one = _job_block(workflow, "protocol-check")
    protocol_two = _job_block(workflow, "protocol-check-two")
    protocol_three = _job_block(workflow, "protocol-check-three")
    _assert_job_name(protocol_one, "Protocol (Python)")
    _assert_job_name(protocol_two, "Protocol (Python) (2/3)")
    _assert_job_name(protocol_three, "Protocol (Python) (3/3)")
    assert 'CI_PROTOCOL_SHARD: "1"' in protocol_one
    assert 'CI_PROTOCOL_SHARD: "2"' in protocol_two
    assert 'CI_PROTOCOL_SHARD: "3"' in protocol_three
    assert 'PROTOCOL_PARALLEL_SHARD_COUNT: "3"' in protocol_one
    assert "services: *protocol_services" in protocol_two
    assert "steps: *protocol_steps" in protocol_two
    assert "services: *protocol_services" in protocol_three
    assert "steps: *protocol_steps" in protocol_three

    db_shards = (
        ("protocol-database-check", "Protocol Database (1/8)", "1"),
        ("protocol-database-check-two", "Protocol Database (2/8)", "2"),
        ("protocol-database-check-three", "Protocol Database (3/8)", "3"),
        ("protocol-database-check-four", "Protocol Database (4/8)", "4"),
        ("protocol-database-check-five", "Protocol Database (5/8)", "5"),
        ("protocol-database-check-six", "Protocol Database (6/8)", "6"),
        ("protocol-database-check-seven", "Protocol Database (7/8)", "7"),
        ("protocol-database-check-eight", "Protocol Database (8/8)", "8"),
    )
    blocks = [_job_block(workflow, job) for job, _, _ in db_shards]
    for block, (_, label, idx) in zip(blocks, db_shards, strict=True):
        _assert_job_name(block, label)
        assert f'CI_DATABASE_SHARD: "{idx}"' in block
        assert "strategy:" not in block
    first = blocks[0]
    assert "PROTOCOL_TEST_PARTITION: database" in first
    assert 'PROTOCOL_DATABASE_SHARD_COUNT: "8"' in first
    assert "run: bash scripts/run-test-ci.sh" in first
    for replica in blocks[1:]:
        assert "services: *database_services" in replica
        assert "steps: *database_steps" in replica


def _assert_status_gate(workflow: str) -> None:
    gate = _job_block(workflow, "ci-status")
    required_jobs = (
        "web-targeted-check",
        "web-full-suite-check",
        "protocol-check",
        "protocol-check-two",
        "protocol-check-three",
        "protocol-database-check",
        "protocol-database-check-two",
        "protocol-database-check-three",
        "protocol-database-check-four",
        "protocol-database-check-five",
        "protocol-database-check-six",
        "protocol-database-check-seven",
        "protocol-database-check-eight",
    )
    needs = gate.split("    needs:\n", 1)[1].split("\n    if:", 1)[0]
    for job in required_jobs:
        assert f"- {job}" in needs, f"ci-status must need {job}"
    assert "WEB_TARGETED=\"${{ needs['web-targeted-check'].result }}\"" in gate
    assert "WEB_FULL_SUITE=\"${{ needs['web-full-suite-check'].result }}\"" in gate
    assert "PROTOCOL_TWO=\"${{ needs['protocol-check-two'].result }}\"" in gate
    assert "PROTOCOL_THREE=\"${{ needs['protocol-check-three'].result }}\"" in gate
    for var, job in (
        ("PROTOCOL_DATABASE", "protocol-database-check"),
        ("PROTOCOL_DATABASE_TWO", "protocol-database-check-two"),
        ("PROTOCOL_DATABASE_THREE", "protocol-database-check-three"),
        ("PROTOCOL_DATABASE_FOUR", "protocol-database-check-four"),
        ("PROTOCOL_DATABASE_FIVE", "protocol-database-check-five"),
        ("PROTOCOL_DATABASE_SIX", "protocol-database-check-six"),
        ("PROTOCOL_DATABASE_SEVEN", "protocol-database-check-seven"),
        ("PROTOCOL_DATABASE_EIGHT", "protocol-database-check-eight"),
    ):
        assert f"{var}=\"${{{{ needs['{job}'].result }}}}\"" in gate
    assert (
        'if [ "${{ needs[\'preflight-gate\'].outputs.frontend }}" = "true" ] && [ "$WEB_TARGETED" != "success" ]; then'
        in gate
    )
    assert (
        'if [ "${{ needs[\'preflight-gate\'].outputs.frontend }}" = "true" ] && [ "$WEB_FULL_SUITE" != "success" ]; then'
        in gate
    )
    # Database shards are required with backend unless a pull request to dev
    # explicitly deferred them to the merge queue (database=false).
    assert (
        'if [ "$BACKEND_SELECTED" = "true" ] && [ "$DATABASE_SELECTED" != "false" ]; then\n'
        "            DATABASE_REQUIRED=true"
        in gate
    )
    assert (
        'if [ "$DATABASE_REQUIRED" = "true" ] && [ "$PROTOCOL_DATABASE" != "success" ]; then'
        in gate
    )
    # Only an affected-tests run drops the extra shards; its own refusals are
    # covered by consent-protocol/tests/test_ci_status_gate_fails_closed.py.
    assert (
        'PROTOCOL_SHARDS_REQUIRED="$BACKEND_SELECTED"\n'
        '          DATABASE_SHARDS_REQUIRED="$DATABASE_REQUIRED"\n'
        '          if [ "$BACKEND_TESTS" = "affected" ]; then\n'
        in gate
    )
    assert gate.count("_SHARDS_REQUIRED=") == 4
    for var in ("PROTOCOL_TWO", "PROTOCOL_THREE"):
        assert (
            f'if [ "$PROTOCOL_SHARDS_REQUIRED" = true ] && [ "${var}" != success ]; then fail=1; fi'
            in gate
        )
    for var in (
        "PROTOCOL_DATABASE_TWO",
        "PROTOCOL_DATABASE_THREE",
        "PROTOCOL_DATABASE_FOUR",
        "PROTOCOL_DATABASE_FIVE",
        "PROTOCOL_DATABASE_SIX",
        "PROTOCOL_DATABASE_SEVEN",
        "PROTOCOL_DATABASE_EIGHT",
    ):
        assert (
            f'if [ "$DATABASE_SHARDS_REQUIRED" = true ] && [ "${var}" != success ]; then fail=1; fi'
            in gate
        )
    assert not re.search(r"^  web-editor-performance-check:$", workflow, re.M)
    assert "WEB_EDITOR_PERF" not in gate


def assert_web_lane_topology(
    workflow: str, scripts: Mapping[str, str], playwright: str
) -> None:
    job_ids = re.findall(r"^  ([a-z][a-z0-9-]*):$", workflow, re.M)
    assert len(job_ids) == len(set(job_ids)), "CI workflow has duplicate job IDs"
    _assert_targeted_node(workflow)
    _assert_unit_job(workflow)
    _assert_database_pair(workflow)
    _assert_status_gate(workflow)
    assert "test:layout-editor-performance" not in scripts["test:layout-contracts"]
