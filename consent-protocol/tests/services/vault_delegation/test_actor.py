"""Local RSA signatures exercise the verifier seam. No live Firebase or identity lookup."""

from dataclasses import replace
from unittest.mock import Mock
from uuid import UUID, uuid4

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import Request

from api.routes.one.vault_delegation import Intent, Principal
from hushh_mcp.services.vault_delegation import actor
from hushh_mcp.services.vault_delegation.actor import IntentProof, TrustedActorVerifier
from hushh_mcp.services.vault_delegation.contracts import Purpose, Scope


def _request(*values):
    return Request(
        {
            "type": "http",
            "headers": [(b"authorization", value.encode()) for value in values]
            + [
                (b"x-user-id", str(uuid4()).encode()),
                (b"x-unlocked", b"true"),
                (b"x-confirmed", b"true"),
            ],
        }
    )


@pytest.fixture
def scope(monkeypatch):
    for name in ("DEPLOY_ENV", "_DEPLOY_ENV", "ENVIRONMENT", "APP_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
    return Scope(uuid4(), uuid4(), uuid4(), uuid4(), Purpose.SIGN_IN, "https://portal.example")


def test_signed_actor_revocation_and_claims_are_independent_of_proof(scope, monkeypatch):
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = private.public_key()
    claims = {
        "iss": "https://securetoken.google.com/local-test",
        "aud": "local-test",
        "sub": "verified-subject",
        "exp": 4102444800,
        "unlocked": True,
        "confirmed": True,
        "user_id": str(scope.owner_id),
    }
    revoked = set()

    def signed(**changes):
        return "Bearer " + jwt.encode({**claims, **changes}, private, algorithm="RS256")

    def verify(header, *, check_revoked):
        decoded = jwt.decode(
            header.removeprefix("Bearer "),
            public,
            algorithms=["RS256"],
            issuer=claims["iss"],
            audience=claims["aud"],
            options={"require": ["exp", "sub"]},
        )
        if check_revoked and decoded["sub"] in revoked:
            raise ValueError("revoked")
        return decoded["sub"]

    check = Mock(side_effect=verify)
    monkeypatch.setattr(actor, "verify_firebase_bearer", check)
    resolve = Mock(side_effect={"verified-subject": scope.requester_id}.get)
    intent = Intent("request", uuid4(), scope, 15)
    proof = IntentProof(intent, Principal(scope.requester_id))
    prove = Mock(return_value=proof)
    verifier = TrustedActorVerifier(resolve_actor=resolve, prove=prove)
    valid = signed()
    request = _request(valid)
    assert verifier(request, intent) == Principal(scope.requester_id)
    check.assert_called_once_with(valid, check_revoked=True)
    resolve.assert_called_once_with("verified-subject")
    prove.assert_called_once_with(request, scope.requester_id, intent)

    # Keep a well-formed JWT while changing its signed body without resigning.
    header, _, signature = valid.split(".")
    forged = ".".join((header, signed(sub="other").split(".")[1], signature))
    for invalid in (
        forged,
        signed(exp=1),
        signed(aud="other"),
        signed(iss="other"),
        signed(sub="unknown"),
    ):
        assert verifier(_request(invalid), intent) is None
    revoked.add("verified-subject")
    assert verifier(request, intent) is None
    prove.assert_called_once()


def test_missing_ambiguous_and_disabled_credentials_never_reach_verification(scope, monkeypatch):
    check = Mock()
    monkeypatch.setattr(actor, "verify_firebase_bearer", check)
    verifier = TrustedActorVerifier(resolve_actor=Mock(), prove=Mock())
    bearer = "Bearer synthetic"
    for values in (
        (),
        ("Basic invalid",),
        ("Bearer ",),
        (bearer, bearer),
        (bearer + ", " + bearer,),
    ):
        assert verifier(_request(*values), Intent("history")) is None
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "false")
    assert verifier(_request(bearer), Intent("history")) is None
    check.assert_not_called()


def test_stop_needs_no_switch_or_remote_check_but_keeps_every_proof(scope, monkeypatch):
    check = Mock(return_value="owner")
    monkeypatch.setattr(actor, "verify_firebase_bearer", check)
    owner = Principal(scope.owner_id, confirmed=True)
    prove = Mock(side_effect=lambda request, uid, intent: IntentProof(intent, owner))
    verifier = TrustedActorVerifier(resolve_actor=lambda _: scope.owner_id, prove=prove)
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "false")
    request = _request("Bearer synthetic")
    for intent in (Intent("revoke", uuid4()), Intent("revoke_all")):
        assert verifier(request, intent) == owner
        check.assert_called_with("Bearer synthetic", check_revoked=False)
        for refused in (replace(owner, confirmed=False), replace(owner, user_id=uuid4())):
            prove.side_effect = lambda request, uid, intent, p=refused: IntentProof(intent, p)
            assert verifier(request, intent) is None
        prove.side_effect = lambda request, uid, intent: IntentProof(intent, owner)
    check.side_effect = ValueError("bad signature")
    assert verifier(request, Intent("revoke_all")) is None


def test_unmapped_or_wrong_role_never_reaches_intent_adapter(scope, monkeypatch):
    monkeypatch.setattr(actor, "verify_firebase_bearer", Mock(return_value="verified-subject"))
    resolve, prove = Mock(), Mock()
    verifier = TrustedActorVerifier(resolve_actor=resolve, prove=prove)
    request = _request("Bearer synthetic")
    for resolve.return_value in (
        None,
        "display name",
        str(scope.owner_id),
        UUID(int=0),
        scope.owner_id,
    ):
        assert verifier(request, Intent("request", uuid4(), scope, 15)) is None
        assert (
            verifier(request, Intent("authorize_use", uuid4(), scope, operation_id=uuid4())) is None
        )
    resolve.return_value = scope.requester_id
    assert verifier(request, Intent("approve", uuid4(), scope, 15)) is None
    assert verifier(request, Intent("decline", uuid4(), scope)) is None
    prove.assert_not_called()


def test_owner_evidence_is_bound_to_actor_target_scope_duration_and_action(scope, monkeypatch):
    monkeypatch.setattr(actor, "verify_firebase_bearer", Mock(return_value="owner"))
    intent = Intent("approve", uuid4(), scope, 15)
    owner = Principal(scope.owner_id, unlocked=True, confirmed=True)
    prove = Mock(return_value=IntentProof(intent, owner))
    verifier = TrustedActorVerifier(resolve_actor=lambda _: scope.owner_id, prove=prove)
    request = _request("Bearer synthetic")
    assert verifier(request, intent) == owner
    for changed in (
        replace(intent, target=uuid4()),
        replace(intent, minutes=60),
        replace(intent, scope=replace(scope, credential_id=uuid4())),
        Intent("decline", intent.target, scope),
        Intent("revoke", uuid4()),
        Intent("revoke_all"),
    ):
        assert verifier(request, changed) is None
    for principal in (
        replace(owner, user_id=uuid4()),
        replace(owner, confirmed=False),
        replace(owner, unlocked=False),
        replace(owner, confirmed=1),
    ):
        prove.return_value = IntentProof(intent, principal)
        assert verifier(request, intent) is None
    for action in (
        Intent("history"),
        Intent("revoke_all"),
        Intent("revoke", uuid4()),
        Intent("decline", intent.target, scope),
    ):
        prove.return_value = IntentProof(action, Principal(scope.owner_id))
        assert verifier(request, action) is None
        prove.return_value = IntentProof(action, owner)
        assert verifier(request, action) == owner


def test_broker_requires_exact_operation_and_custody_attestation(scope, monkeypatch):
    monkeypatch.setattr(actor, "verify_firebase_bearer", Mock(return_value="requester"))
    intent = Intent("authorize_use", uuid4(), scope, operation_id=uuid4())
    requester = Principal(scope.requester_id, custody_verified=True)
    prove = Mock(return_value=IntentProof(intent, requester))
    verifier = TrustedActorVerifier(resolve_actor=lambda _: scope.requester_id, prove=prove)
    request = _request("Bearer synthetic")
    assert verifier(request, intent) == requester
    assert verifier(request, replace(intent, operation_id=uuid4())) is None
    prove.return_value = IntentProof(intent, replace(requester, custody_verified=False))
    assert verifier(request, intent) is None


def test_adapter_failures_do_not_echo_private_diagnostics(scope, monkeypatch, caplog):
    marker = "synthetic-" + uuid4().hex
    verify = Mock(return_value="owner")
    monkeypatch.setattr(actor, "verify_firebase_bearer", verify)
    resolve, prove = Mock(return_value=scope.owner_id), Mock(return_value=None)
    verifier = TrustedActorVerifier(resolve_actor=resolve, prove=prove)
    request = _request("Bearer " + marker)
    assert verifier(request, Intent("history")) is None
    for boundary in (prove, resolve, verify):
        boundary.side_effect = RuntimeError(marker)
        assert verifier(request, Intent("history")) is None
        boundary.side_effect = None
    assert marker not in caplog.text
