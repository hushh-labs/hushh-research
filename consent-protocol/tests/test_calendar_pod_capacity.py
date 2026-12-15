"""Calendar-only grant admission through an isolated owner pod."""

import uuid

from hushh_mcp.services.pod_connector_credential_seal import seal_connector_credential
from hushh_mcp.services.pod_sealed_envelope import b64url_decode
from tests.test_pod_connector_doors import (
    OWNER_SESSION,
    TRANSITION,
    VECTOR,
    _client,
    _id_token,
    _now_ms,
    pod,  # noqa: F401
)


async def test_fourth_calendar_account_is_refused_without_replacing_the_default(request):
    _, google = request.getfixturevalue("pod")
    client = _client()
    path = "/api/one/pod/connectors/calendar"
    issued = _now_ms() - 1000
    scopes = [
        "openid",
        "email",
        "https://www.googleapis.com/auth/calendar.events.readonly",
        "https://www.googleapis.com/auth/calendar.freebusy",
    ]
    for index in range(4):
        google.token_answer[1].update(
            id_token=_id_token(
                sub=f"990{index}", email=f"user{index}@example.com", email_verified=True
            ),
            scope=" ".join(scopes),
            refresh_token=f"synthetic-{index}",
        )
        sealed = seal_connector_credential(
            {**VECTOR["plaintext"], "scopes": scopes, "mailAccount": {"mode": "add"}},
            pod_public_key_raw=b64url_decode(VECTOR["podPublicKey"]),
            aad={
                **VECTOR["aad"],
                "connectorId": "calendar",
                "issuedAtMs": issued + index,
                "credentialId": str(uuid.uuid4()),
            },
        )
        response = client.put(
            path, json={"envelope": sealed, "transition": TRANSITION}, headers=OWNER_SESSION
        )
        if index < 3:
            assert response.status_code == 200
        else:
            assert response.status_code == 422
            assert response.json()["code"] == "account_cap_exceeded"
        accounts = client.get(path + "/accounts", headers=OWNER_SESSION).json()["accounts"]
        assert len(accounts) == min(index + 1, 3)
        assert next(item for item in accounts if item["isDefault"])["email"] == "user0@example.com"
    status = client.get(path, headers=OWNER_SESSION).json()
    assert status["unsupportedAccountCount"] == 2
