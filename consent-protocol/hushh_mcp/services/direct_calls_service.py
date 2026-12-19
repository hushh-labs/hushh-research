"""Stable calling facade and transaction-bound calling authority."""

from __future__ import annotations

import os
import time
from uuid import uuid4

from sqlalchemy import text

from db.db_client import get_db
from hushh_mcp.services import direct_call_admission as admission
from hushh_mcp.services import direct_call_tasks as tasks
from hushh_mcp.services import direct_call_voip as voip
from hushh_mcp.services import direct_call_wake as wake
from hushh_mcp.services.direct_call_authority import CallAuthority, canonical
from hushh_mcp.services.direct_call_authority import proof_bytes as proof_bytes
from hushh_mcp.services.direct_call_authority import verify_proof as verify_proof
from hushh_mcp.services.direct_call_cloudflare import CloudflareRelay
from hushh_mcp.services.direct_call_lifecycle import clear_call, expire_call
from hushh_mcp.services.direct_call_policy import (
    LEASE_SECONDS,
    TERMINAL_STATES,
    CallError,
    RelayConfig,
    expired,
    transition,
)


def relay_config() -> RelayConfig | CloudflareRelay:
    provider = os.getenv("DIRECT_CALLS_TURN_PROVIDER", "legacy")
    if provider == "cloudflare":
        return CloudflareRelay(
            os.getenv("DIRECT_CALLS_CLOUDFLARE_TURN_KEY_ID", ""),
            os.getenv("DIRECT_CALLS_CLOUDFLARE_TURN_API_TOKEN", ""),
        )
    if provider != "legacy":
        raise CallError("CALL_RELAY_UNAVAILABLE", "Calling relay is unavailable.", 503)
    return RelayConfig(
        os.getenv("DIRECT_CALLS_TURN_HOST", ""), os.getenv("DIRECT_CALLS_TURN_SECRET", "")
    )


def release_available() -> bool:
    # Voice has its own qualification; text-message migration is independent.
    # The native calling qualification remains required for this pilot.
    return all(
        os.getenv(key) == "1"
        for key in (
            "DIRECT_CALLS_ENABLED",
            "DIRECT_CALLS_NATIVE_QUALIFIED",
        )
    )


class DirectCallsService:
    def __init__(self, db=None):
        self.db = db or get_db()

    @staticmethod
    def capabilities() -> dict:
        available = release_available()
        if available:
            try:
                relay_config()
            except CallError:
                available = False
        platforms = wake.capabilities(available)
        return {
            "available": available,
            # Keep the legacy field for already-shipped native builds.
            "iosAvailable": platforms["ios"]["available"],
            "platforms": platforms,
            "relayOnly": True,
            "agentParticipation": False,
            "reason": None if available else "Calling is awaiting release verification.",
        }

    @staticmethod
    def _require_release():
        if not release_available():
            raise CallError("CALL_NOT_QUALIFIED", "Calling is awaiting release verification.", 503)
        relay_config()

    def register_key(self, user: str, payload: dict, proof: dict) -> dict:
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            return admission.register_key(authority, user, payload, proof)

    def register_voip(self, user: str, payload: dict, proof: dict) -> dict:
        if payload["token"] is not None:
            self._require_release()
        with self.db.engine.begin() as conn:
            return voip.register(CallAuthority(conn), user, payload, proof)

    def directory(self, user: str, payload: dict, proof: dict) -> dict:
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            return admission.directory(authority, user, payload, proof)

    def create(self, user: str, payload: dict, proof: dict) -> dict:
        self._require_release()
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            return admission.create(authority, self.db, user, payload, proof)

    def offer(self, user: str, payload: dict, proof: dict) -> dict:
        self._require_release()
        staged = tasks.enabled()
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            result = admission.offer(authority, user, payload, proof, staged=staged)
            pending = (
                conn.execute(
                    text(
                        "SELECT device_id,token_generation FROM direct_call_voip_outbox WHERE call_id=CAST(:id AS UUID)"
                    ),
                    {"id": result["id"]},
                ).all()
                if staged
                else []
            )
            staged_tokens = {(item[0], str(item[1])) for item in pending}
            if staged and not pending:
                row = authority.one(
                    "UPDATE direct_calls SET state='ringing',revision=revision+1 WHERE id=CAST(:id AS UUID) RETURNING *",
                    {"id": result["id"]},
                )
                return authority.project(row, user)
        if not pending:
            return result

        try:
            # A staged call remains preparing until both tasks exist. Provider
            # IO runs outside all call, device and relationship transactions.
            task_config = tasks.TaskConfig.load()
            tasks.enqueue(result["id"], result["expiresAt"], str(uuid4()))
            self._require_release()
            if not tasks.enabled() or tasks.TaskConfig.load() != task_config:
                raise CallError("CALL_VOIP_UNAVAILABLE", "Calling delivery is unavailable.", 503)
            with self.db.engine.begin() as conn:
                authority = CallAuthority(conn)
                row = authority.call(user, result["id"])
                call = authority.snapshot(row)
                if (
                    call.state != "preparing"
                    or call.caller != user
                    or call.caller_device != proof["deviceId"]
                    or row["caller_proof"].get("proof", {}).get("nonce") != proof["nonce"]
                    or canonical(row["offers"]) != canonical(payload["offers"])
                    or int(time.time()) >= call.expires_at
                ):
                    raise CallError("CALL_ACTION_INVALID", "This call can no longer ring.")
                authority.endpoints_active(call)
                caller = authority.one(
                    "SELECT device_public_key FROM trusted_devices WHERE user_id=:owner AND device_id=:device AND status='active' FOR UPDATE",
                    {"owner": user, "device": proof["deviceId"]},
                )
                if not caller:
                    raise CallError(
                        "CALL_DEVICE_REVOKED", "A call device is no longer authorized.", 403
                    )
                verify_proof(
                    caller["device_public_key"], user, "offer", payload, proof, int(time.time())
                )
                devices = (
                    conn.execute(
                        text("""SELECT k.device_id,k.key_id FROM direct_communication_keys k
                    JOIN trusted_devices d ON d.device_id=k.device_id AND d.user_id=k.user_id
                    WHERE k.user_id=:peer AND d.status='active' ORDER BY k.device_id FOR UPDATE OF d"""),
                        {"peer": call.callee},
                    )
                    .mappings()
                    .all()
                )
                expected = {(device["device_id"], str(device["key_id"])) for device in devices}
                supplied = {(offer["deviceId"], offer["keyId"]) for offer in payload["offers"]}
                if not expected or expected != supplied:
                    raise CallError("CALL_ROSTER_CHANGED", "The recipient devices changed.")
                tokens = conn.execute(
                    text("""SELECT o.device_id,o.token_generation FROM direct_call_voip_outbox o
                    JOIN direct_call_voip_tokens t ON t.device_id=o.device_id AND t.generation=o.token_generation
                    WHERE o.call_id=CAST(:id AS UUID) FOR UPDATE OF t"""),
                    {"id": call.id},
                ).all()
                if {(item[0], str(item[1])) for item in tokens} != staged_tokens:
                    raise CallError(
                        "CALL_VOIP_UNAVAILABLE", "Calling delivery is unavailable.", 503
                    )
                row = authority.one(
                    "UPDATE direct_calls SET state='ringing',revision=revision+1 WHERE id=CAST(:id AS UUID) RETURNING *",
                    {"id": call.id},
                )
                return authority.project(row, user)
        except Exception:
            # Commit terminal cleanup separately; never revive a concurrently
            # cancelled or expired call, including when a task was accepted.
            with self.db.engine.begin() as conn:
                authority = CallAuthority(conn)
                try:
                    row = authority.call(user, result["id"], allow_finished=True)
                except CallError as exc:
                    if exc.code == "CALL_NOT_FOUND":
                        row = None
                    else:
                        raise
                if row and (
                    row["state"] == "preparing"
                    and row["caller_proof"].get("proof", {}).get("nonce") == proof["nonce"]
                ):
                    conn.execute(
                        text(
                            "UPDATE direct_calls SET state='cancelled',revision=revision+1 WHERE id=CAST(:id AS UUID)"
                        ),
                        {"id": result["id"]},
                    )
                    clear_call(conn, result["id"])
            raise

    def read(self, user: str, payload: dict, proof: dict) -> dict:
        self._require_release()
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            row = authority.call(user, payload["callId"])
            authority.proof(user, "read", payload, proof)
            call = authority.snapshot(row)
            if (
                user == call.caller
                and proof["deviceId"] != call.caller_device
                or user == call.callee
                and call.callee_device
                and proof["deviceId"] != call.callee_device
            ):
                raise CallError("CALL_DEVICE_MISMATCH", "This call belongs to another device.", 403)
            # Revoke either endpoint => stop delivery/credentials immediately.
            authority.endpoints_active(call)
            if call.state not in TERMINAL_STATES and expired(call, int(time.time())):
                row = expire_call(conn, row)
            offers = [offer for offer in row["offers"] if offer["deviceId"] == proof["deviceId"]]
            signals = (
                conn.execute(
                    text("""SELECT sequence,sender_device_id AS "senderDeviceId",envelope,proof
                FROM direct_call_signals WHERE call_id=CAST(:id AS UUID) AND sequence>:after
                AND sender_device_id<>:device ORDER BY sequence LIMIT 100"""),
                    {"id": call.id, "after": payload.get("after", 0), "device": proof["deviceId"]},
                )
                .mappings()
                .all()
            )
            return {
                **authority.project(row, user),
                "offers": offers,
                "offerProof": row["caller_proof"],
                "signals": [dict(signal) for signal in signals],
            }

    def heartbeat(self, user: str, payload: dict, proof: dict) -> dict:
        self._require_release()
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            row = authority.call(user, payload["callId"])
            authority.proof(user, "heartbeat", payload, proof)
            call = authority.snapshot(row)
            device = call.caller_device if user == call.caller else call.callee_device
            if device != proof["deviceId"]:
                raise CallError("CALL_DEVICE_MISMATCH", "This call belongs to another device.", 403)
            authority.endpoints_active(call)
            if call.state in TERMINAL_STATES:
                return authority.project(row, user)
            if expired(call, int(time.time())):
                return authority.project(expire_call(conn, row), user)
            if call.state in {"connecting", "active"}:
                if user == call.caller:
                    conn.execute(
                        text(
                            "UPDATE direct_calls SET caller_seen_at=clock_timestamp() WHERE id=CAST(:id AS UUID)"
                        ),
                        {"id": call.id},
                    )
                else:
                    conn.execute(
                        text(
                            "UPDATE direct_calls SET callee_seen_at=clock_timestamp() WHERE id=CAST(:id AS UUID)"
                        ),
                        {"id": call.id},
                    )
            return authority.project(row, user)

    def inbox(self, user: str, payload: dict, proof: dict) -> dict:
        self._require_release()
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            authority.proof(user, "inbox", payload, proof)
            rows = (
                conn.execute(
                    text("""SELECT c.*,p.display_name AS peer_display_name FROM direct_calls c
                LEFT JOIN actor_identity_cache p ON p.user_id=CASE WHEN c.caller_user_id=:owner THEN c.callee_user_id ELSE c.caller_user_id END
                JOIN conversations v ON v.id=c.conversation_id
                JOIN connections edge ON edge.user_a_id=v.participant_a_user_id AND edge.user_b_id=v.participant_b_user_id
                WHERE :owner IN(c.caller_user_id,c.callee_user_id) AND edge.status='active'
                AND c.state IN ('ringing','connecting','active')
                AND NOT public.direct_call_expired(c.state,c.expires_at,c.caller_seen_at,c.callee_seen_at,clock_timestamp(),:lease)
                AND NOT EXISTS(SELECT 1 FROM direct_message_blocks b WHERE
                  (b.blocker_user_id=c.caller_user_id AND b.blocked_user_id=c.callee_user_id)
                  OR (b.blocker_user_id=c.callee_user_id AND b.blocked_user_id=c.caller_user_id))
                AND (c.caller_user_id<>:owner OR c.caller_device_id=:device)
                AND (c.callee_user_id<>:owner OR c.callee_device_id IS NULL OR c.callee_device_id=:device)
                ORDER BY c.created_at DESC LIMIT 1"""),
                    {"owner": user, "device": proof["deviceId"], "lease": LEASE_SECONDS},
                )
                .mappings()
                .all()
            )
            return {"items": [authority.project(dict(row), user) for row in rows]}

    def action(self, user: str, payload: dict, proof: dict) -> dict:
        # Pausing new calls must leave signed participant cleanup reachable.
        # Authority, device binding and replay protection still apply below.
        if payload["action"] != "end":
            self._require_release()
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            row = authority.call(user, payload["callId"], allow_finished=payload["action"] == "end")
            authority.proof(user, "action", payload, proof)
            call = authority.snapshot(row)
            if payload["action"] != "end":
                authority.endpoints_active(call)
            state, device, expiry = transition(
                call,
                actor=user,
                device=proof["deviceId"],
                action=payload["action"],
                revision=payload["revision"],
                now=int(time.time()),
            )
            row = authority.one(
                """UPDATE direct_calls SET state=:state,callee_device_id=:device,
                caller_connected=caller_connected OR :caller_connected,
                callee_connected=callee_connected OR :callee_connected,
                caller_seen_at=CASE WHEN :accepted THEN clock_timestamp() ELSE caller_seen_at END,
                callee_seen_at=CASE WHEN :accepted THEN clock_timestamp() ELSE callee_seen_at END,
                expires_at=to_timestamp(:expiry),revision=revision+1 WHERE id=CAST(:id AS UUID) RETURNING *""",
                {
                    "state": state,
                    "device": device,
                    "expiry": expiry,
                    "id": call.id,
                    "caller_connected": payload["action"] == "connected" and user == call.caller,
                    "callee_connected": payload["action"] == "connected" and user == call.callee,
                    "accepted": payload["action"] == "accept",
                },
            )
            if state in TERMINAL_STATES:
                clear_call(conn, call.id)
            return authority.project(row, user)

    def signal(self, user: str, payload: dict, proof: dict) -> dict:
        self._require_release()
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            row = authority.call(user, payload["callId"])
            authority.proof(user, "signal", payload, proof)
            call = authority.snapshot(row)
            authority.endpoints_active(call)
            if call.state not in {"connecting", "active"} or expired(call, int(time.time())):
                raise CallError("CALL_NOT_CONNECTED", "This call cannot receive signaling.")
            device = call.caller_device if user == call.caller else call.callee_device
            if device != proof["deviceId"]:
                raise CallError("CALL_DEVICE_MISMATCH", "Use the device in this call.", 403)
            target = call.callee_device if user == call.caller else call.caller_device
            key = authority.one(
                "SELECT key_id FROM direct_communication_keys WHERE device_id=:device",
                {"device": target},
            )
            if (
                not key
                or payload["envelope"]["deviceId"] != target
                or payload["envelope"]["keyId"] != str(key["key_id"])
            ):
                raise CallError("CALL_ROSTER_CHANGED", "The call recipient changed.")
            prior = conn.execute(
                text("""SELECT COALESCE(MAX(sender_sequence),0) FROM direct_call_signals
                WHERE call_id=CAST(:id AS UUID) AND sender_device_id=:device"""),
                {"id": call.id, "device": device},
            ).scalar_one()
            if payload["sequence"] != prior + 1 or prior >= 100:
                raise CallError("CALL_SIGNAL_SEQUENCE", "Call signaling sequence changed.")
            conn.execute(
                text("""INSERT INTO direct_call_signals(call_id,sender_device_id,sender_sequence,envelope,proof)
                VALUES(CAST(:id AS UUID),:device,:seq,CAST(:envelope AS JSONB),CAST(:proof AS JSONB))"""),
                {
                    "id": call.id,
                    "device": device,
                    "seq": payload["sequence"],
                    "envelope": canonical(payload["envelope"]),
                    "proof": canonical({"payload": payload, "proof": proof}),
                },
            )
        return {"accepted": True}

    def credentials(self, user: str, payload: dict, proof: dict) -> dict:
        self._require_release()
        relay = relay_config()
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            row = authority.call(user, payload["callId"])
            authority.proof(user, "credentials", payload, proof)
            call = authority.snapshot(row)
            authority.endpoints_active(call)
            device = call.caller_device if user == call.caller else call.callee_device
            if device != proof["deviceId"] or call.state in TERMINAL_STATES:
                raise CallError("CALL_DEVICE_MISMATCH", "Use the device in this call.", 403)
            if expired(call, int(time.time())):
                raise CallError("CALL_EXPIRED", "This call has expired.")
            # Allocation admission lasts at most this call's absolute lifetime;
            # it never reveals the relay's deployment secret to a client.
            from hushh_mcp.services.direct_call_policy import CALL_SECONDS

            deadline = int(row["created_at"].timestamp()) + CALL_SECONDS
            if isinstance(relay, RelayConfig):
                return relay.credentials(
                    call_id=call.id, device_id=device, now=int(time.time()), expires_at=deadline
                )

        # Provider I/O must not hold call, relationship or device locks. The
        # one-use proof is committed before the request; retries need a new proof.
        credentials = relay.credentials(
            call_id=call.id, device_id=device, now=int(time.time()), expires_at=deadline
        )
        self._require_release()
        if relay_config() != relay:
            raise CallError("CALL_RELAY_UNAVAILABLE", "Calling relay is unavailable.", 503)
        with self.db.engine.begin() as conn:
            authority = CallAuthority(conn)
            current = authority.snapshot(authority.call(user, payload["callId"]))
            authority.endpoints_active(current)
            device_row = authority.one(
                """SELECT device_public_key FROM trusted_devices
                WHERE device_id=:device AND user_id=:owner AND status='active' FOR UPDATE""",
                {"device": proof["deviceId"], "owner": user},
            )
            if not device_row:
                raise CallError("CALL_DEVICE_REVOKED", "This device is no longer authorized.", 403)
            verify_proof(
                device_row["device_public_key"],
                user,
                "credentials",
                payload,
                proof,
                int(time.time()),
            )
            selected = current.caller_device if user == current.caller else current.callee_device
            if (
                selected != device
                or current.caller_device != call.caller_device
                or current.callee_device != call.callee_device
                or current.created_at != call.created_at
                or current.state in TERMINAL_STATES
            ):
                raise CallError("CALL_DEVICE_MISMATCH", "Use the device in this call.", 403)
            if expired(current, int(time.time())) or int(time.time()) >= credentials["expiresAt"]:
                raise CallError("CALL_EXPIRED", "This call has expired.")
        return credentials
