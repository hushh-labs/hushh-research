"""Private chat adapters for the canonical consent continuation and receipt owners."""

import uuid

from ag_ui.core import RunAgentInput
from fastapi import HTTPException

from hushh_mcp.one_adk.consent_chat_admission import admit_session_continuation
from hushh_mcp.one_adk.consent_continuation import ConsentContinuationError
from hushh_mcp.one_adk.information_request_submission import (
    RecordInformationRequestSubmission,
    record_submission,
)
from hushh_mcp.one_adk.pod_agui_context import PodChatContext
from hushh_mcp.services.pod_consent_read import PodConsentReadPort


async def admit_continuation(
    forwarded: dict, input_data: RunAgentInput, owner: PodChatContext, app_name: str
) -> dict:
    if forwarded.get("consentContinuation") is None and forwarded.get("financeShare") is None:
        return {}

    async def finance_lookup(owner_id, source_ref):
        return await PodConsentReadPort(owner).get(requester_user_id=owner_id, bundle_id=source_ref)

    try:
        return await admit_session_continuation(
            forwarded,
            input_data=input_data,
            owner_id=owner.owner,
            sessions=owner.sessions,
            app_name=app_name,
            get_bundle=PodConsentReadPort(owner).get,
            person_name=lambda _: "they",
            finance_lookup=finance_lookup,
        )
    except ConsentContinuationError as exc:
        raise HTTPException(exc.status_code, detail=str(exc)) from None
    except Exception:
        raise HTTPException(503, detail={"code": "POD_CONSENT_AUTHORITY_UNAVAILABLE"}) from None


async def record_request(
    conversation_id: str,
    payload: RecordInformationRequestSubmission,
    owner: PodChatContext,
    app_name: str,
) -> dict:
    from hushh_mcp.services.pod_upgrade_admission import (
        ADMISSION,
        PodUpgradeAdmissionRefused,
        pod_incarnation,
    )

    await owner.require_access()
    try:
        permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
    except PodUpgradeAdmissionRefused:
        raise HTTPException(503, detail={"code": "POD_CONSENT_AUTHORITY_UNAVAILABLE"}) from None
    try:
        return await record_submission(
            owner_id=owner.owner,
            conversation_id=conversation_id,
            payload=payload,
            sessions=owner.sessions,
            verify_submission=PodConsentReadPort(owner).get,
            app_name=app_name,
            require_access=owner.require_access,
        )
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, detail={"code": "POD_CONSENT_AUTHORITY_UNAVAILABLE"}) from None
    finally:
        await permit.release()


async def find_request_conversation(
    bundle_id: uuid.UUID,
    owner: PodChatContext,
    app_name: str,
) -> dict:
    from hushh_mcp.one_adk.history_descriptors import _record

    await owner.require_access()
    wanted = str(bundle_id)
    response = await owner.sessions.list_sessions(app_name=app_name, user_id=owner.owner)
    for session in sorted(response.sessions, key=lambda item: item.last_update_time, reverse=True):
        for event in session.events:
            metadata = _record(event.custom_metadata) or {}
            card = _record(metadata.get("card")) or {}
            if (
                metadata.get("kind") == "information_request_submission_v1"
                and str(card.get("bundleId") or "") == wanted
            ):
                return {"conversationId": session.id}
    raise HTTPException(status_code=404, detail="Conversation not found.")
