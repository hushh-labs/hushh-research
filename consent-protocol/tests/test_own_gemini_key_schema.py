"""An owner's own Gemini key must accept the closed answer models the specialists use."""

import pytest
from google.genai import types

from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel
from hushh_mcp.services.email_delegated_read import MailReadPlan


@pytest.mark.parametrize(
    ("mode", "provider", "transport", "as_json_schema"),
    [
        ("byok", "gemini", "developer_api", True),  # refuses additional_properties
        ("byok", "gemini", "vertex_api_key", False),
        ("hosted_pod_adc", "gemini", "developer_api", False),
        ("puppy_relay", "puppy", "developer_api", False),  # its translator reads response_schema
    ],
)
def test_only_the_developer_api_gets_the_answer_model_as_json_schema(
    mode, provider, transport, as_json_schema
):
    model = ProviderAdkModel(
        model="gemini-test",
        provider=provider,
        credential="synthetic",
        runtime_mode=mode,
        gemini_byok_transport=transport,
    )
    asked = types.GenerateContentConfig(response_schema=MailReadPlan)
    sent = model._request_config(asked)
    if as_json_schema:
        assert sent.response_schema is None
        assert sent.response_json_schema == MailReadPlan.model_json_schema()
    else:
        assert sent.response_schema is MailReadPlan
        assert sent.response_json_schema is None
    assert asked.response_schema is MailReadPlan  # Another turn's request is not changed.
