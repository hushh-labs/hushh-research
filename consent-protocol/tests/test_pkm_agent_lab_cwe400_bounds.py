"""PKMAgentLabStructureRequest keeps its input-size bounds (CWE-400).

Without bounds on user_id, message and the list fields, a caller can send
arbitrarily large payloads that propagate deep into the PKM agent pipeline.

The request model moved from api/routes/pkm.py into the import-safe contracts
module hushh_mcp/services/pkm_preparation_contracts.py (41e8440980), so these
checks validate the live model instead of scanning route source text.
"""

import pytest
from pydantic import ValidationError

from hushh_mcp.services.pkm_preparation_contracts import PKMAgentLabStructureRequest


def _request(**overrides):
    payload = {"user_id": "user-1", "message": "hello"}
    payload.update(overrides)
    return PKMAgentLabStructureRequest(**payload)


def _bound(field_name: str, kind: str) -> int:
    for item in PKMAgentLabStructureRequest.model_fields[field_name].metadata:
        value = getattr(item, kind, None)
        if value is not None:
            return value
    raise AssertionError(f"PKMAgentLabStructureRequest.{field_name} must declare {kind}")


def test_valid_request_is_accepted():
    request = _request(current_domains=["finance"], current_manifests=[{"domain": "finance"}])
    assert request.user_id == "user-1"


def test_user_id_has_max_length():
    limit = _bound("user_id", "max_length")
    _request(user_id="u" * limit)
    with pytest.raises(ValidationError):
        _request(user_id="u" * (limit + 1))


def test_user_id_has_min_length():
    assert _bound("user_id", "min_length") == 1
    with pytest.raises(ValidationError):
        _request(user_id="")


def test_message_has_max_length():
    limit = _bound("message", "max_length")
    with pytest.raises(ValidationError):
        _request(message="m" * (limit + 1))


def test_current_domains_has_max_length():
    limit = _bound("current_domains", "max_length")
    _request(current_domains=["d"] * limit)
    with pytest.raises(ValidationError):
        _request(current_domains=["d"] * (limit + 1))


def test_current_manifests_has_max_length():
    limit = _bound("current_manifests", "max_length")
    _request(current_manifests=[{}] * limit)
    with pytest.raises(ValidationError):
        _request(current_manifests=[{}] * (limit + 1))
