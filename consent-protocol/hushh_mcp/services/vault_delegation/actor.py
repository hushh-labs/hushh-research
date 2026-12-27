"""Authenticate a Firebase bearer and require independent evidence for one delegation intent."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING
from uuid import UUID

from fastapi import Request

from api.utils.firebase_auth import verify_firebase_bearer

from .contracts import _valid_id, delegation_enabled

if TYPE_CHECKING:
    from api.routes.one.vault_delegation import Intent, Principal


# Stopping only removes access, so it never waits for a switch or a remote check.
_STOPS = frozenset({"revoke", "revoke_all"})


@dataclass(frozen=True, slots=True, repr=False)
class IntentProof:
    """The exact reviewed operation and actor facts attested by the trusted host."""

    intent: Intent
    principal: Principal


class TrustedActorVerifier:
    """Resolve the admitted application owner to a UUID via the trusted account directory.

    The host must independently verify session binding, credential membership,
    unlock and fresh confirmation or broker custody as applicable. Neither that
    evidence nor the UUID comes from caller-supplied identity headers.
    """

    def __init__(
        self,
        *,
        resolve_actor: Callable[[str], UUID | None],
        prove: Callable[[Request, UUID, Intent], IntentProof | None],
    ) -> None:
        self._resolve_actor = resolve_actor
        self._prove = prove

    def __call__(self, request: Request, intent: Intent) -> Principal | None:
        from api.routes.one.vault_delegation import Intent, Principal

        if type(intent) is not Intent:
            return None
        stopping = intent.action in _STOPS
        if not stopping and not delegation_enabled():
            return None
        headers = request.headers.getlist("authorization")
        if len(headers) != 1 or not headers[0].startswith("Bearer "):
            return None
        token = headers[0][7:]
        if not token or "," in token or any(c.isspace() for c in token):
            return None
        try:
            # The shared verifier also enforces account-generation and device policy.
            # Its revocation answer can be 60 seconds old. Leases never rely on it: the
            # engine reads the owner's stop from storage at every use.
            account = verify_firebase_bearer(headers[0], check_revoked=not stopping)
            if type(account) is not str or not account or account != account.strip():
                return None
            actor = self._resolve_actor(account)
            if not _valid_id(actor):
                return None
            if intent.action in {"request", "authorize_use"}:
                if intent.scope is None or actor != intent.scope.requester_id:
                    return None
            elif intent.action in {"approve", "decline"}:
                if intent.scope is None or actor != intent.scope.owner_id:
                    return None
            elif intent.action not in {"revoke", "revoke_all", "history"}:
                return None

            proof = self._prove(request, actor, intent)
            if (
                type(proof) is not IntentProof
                or type(proof.intent) is not Intent
                or proof.intent != intent
            ):
                return None
            principal = proof.principal
            if (
                type(principal) is not Principal
                or not _valid_id(principal.user_id)
                or principal.user_id != actor
            ):
                return None
            if (
                intent.action in {"approve", "decline", "revoke", "revoke_all"}
                and principal.confirmed is not True
            ):
                return None
            if intent.action in {"approve", "history"} and principal.unlocked is not True:
                return None
            if intent.action == "authorize_use" and principal.custody_verified is not True:
                return None
            return principal
        except Exception:
            # Reject without echoing token, proof or directory diagnostics.
            return None
