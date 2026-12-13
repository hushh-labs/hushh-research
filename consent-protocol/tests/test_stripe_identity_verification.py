from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import stripe

from hushh_mcp.services.stripe_identity_verification import (
    IdentityConfig,
    IdentityVerificationError,
    _stripe_state,
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("issuing_country", "id_number_type", "selfie_status", "outcome"),
    [
        ("US", "us_ssn", "verified", ("verified", None)),
        ("CA", "us_ssn", "verified", ("requires_input", "country_not_supported")),
        ("US", "us_itin", "verified", ("requires_input", "country_not_supported")),
        ("US", "us_ssn", "unverified", None),
    ],
)
async def test_verified_session_requires_us_document_selfie_and_ssn(
    issuing_country, id_number_type, selfie_status, outcome
):
    session_id = "vs_test"
    report_id = "vr_test"
    session = stripe.identity.VerificationSession.construct_from(
        {
            "id": session_id,
            "type": "document",
            "livemode": False,
            "status": "verified",
            "last_verification_report": report_id,
            "options": {"document": {"require_matching_selfie": True, "require_id_number": True}},
        },
        None,
    )
    report = stripe.identity.VerificationReport.construct_from(
        {
            "livemode": False,
            "verification_session": session_id,
            "document": {
                "issuing_country": issuing_country,
                "type": "driving_license",
                "status": "verified",
            },
            "selfie": {"status": selfie_status},
            "id_number": {"id_number_type": id_number_type, "status": "verified"},
        },
        None,
    )
    retrieve = AsyncMock(return_value=report)
    client = SimpleNamespace(
        v1=SimpleNamespace(
            identity=SimpleNamespace(verification_reports=SimpleNamespace(retrieve_async=retrieve))
        )
    )
    config = IdentityConfig(key="", webhook_secret="", mode="test", return_url="")

    if outcome is None:
        with pytest.raises(IdentityVerificationError, match="identity_report_mismatch"):
            await _stripe_state(session, config, client)
    else:
        assert await _stripe_state(session, config, client) == outcome
    retrieve.assert_awaited_once_with(report_id)
