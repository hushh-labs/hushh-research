"""Progressive, request-local assessment of one fixed mailbox window."""

import asyncio
from datetime import datetime, timezone
from functools import partial

from hushh_mcp.services import mail_overview_brief as brief
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.mail_overview import MailOverviewError
from hushh_mcp.services.mail_source_identity import seal_source_id
from hushh_mcp.services.pod_ai_selection import ai_selection_revision

# A model call that fails once is tried again before the scan gives up, so one dropped call
# never costs the owner the batches already read or the ones still to come.
_MODEL_ATTEMPTS = 3
_MODEL_RETRY_PAUSE_SECONDS = 0.6


async def _assess(prompt, owner, consent, model):
    for attempt in range(1, _MODEL_ATTEMPTS + 1):
        try:
            return await brief._run_gene(prompt, owner, consent, model=model)
        except MailOverviewError as exc:
            if exc.code != "BRIEF_UNAVAILABLE" or attempt == _MODEL_ATTEMPTS:
                raise
            await asyncio.sleep(_MODEL_RETRY_PAUSE_SECONDS * attempt)


async def brief_batches(new_reader, check, owner, account, credential, key, consent, model_factory):
    revision = ai_selection_revision()
    started = datetime.now(timezone.utc)
    listing = new_reader()
    threads = await listing.brief_listing(brief.BRIEF_WINDOW_DAYS, brief.BRIEF_MAX_MESSAGES)
    ids = list(threads)
    positions = {identity: index for index, identity in enumerate(ids, 1)}
    aliases = {thread: f"t{i}" for i, thread in enumerate(dict.fromkeys(threads.values()), 1)}
    rows = []
    proposed = {"attention": [], "updates": []}
    assessed = set()
    model = model_factory() if ids else None
    if ids and model is None:
        raise MailOverviewError("PRIVATE_MAIL_MODEL_UNAVAILABLE", "Mail analysis unavailable.", 503)
    for start in range(0, max(1, len(ids)), 6):
        batch = ids[start : start + 6]
        if batch:
            try:
                incoming = await new_reader().brief_batch(batch)
            except GmailMetadataError as exc:
                if exc.code != "retryable":
                    raise
                await check()
                incoming = await new_reader().brief_batch(batch)
            if any(threads.get(row["message_id"]) != row["thread_id"] for row in incoming):
                raise GmailMetadataError("source_changed")
            rows.extend(incoming)
        end = start + len(batch)
        packet = brief.build_packet(rows, now=started)
        for message in packet.messages:
            message.ref = f"m{positions[message.message_id]}"
            message.thread = aliases[message.thread_id]
        # Wait for every listed message in a thread, so a reply can settle an older request.
        ready = set(aliases).difference(assessed, (threads[i] for i in ids[end:]))
        messages = [m for m in packet.messages if m.thread_id in ready]
        await check()
        if ai_selection_revision() != revision:
            raise GmailMetadataError("source_changed")
        if messages:
            raw = await _assess(
                brief.model_prompt(brief.Packet(messages=messages, today=packet.today)),
                owner,
                consent,
                model,
            )
            allowed_threads = {message.thread for message in messages}
            for section in proposed:
                for item in raw[section]:
                    # Reject references to conversations outside this model call, even if
                    # a guessed alias happens to belong to an earlier six-message batch.
                    proposed[section].append(
                        item
                        if isinstance(item, dict)
                        and isinstance(item.get("thread"), str)
                        and item["thread"] in allowed_threads
                        else {}
                    )
        assessed.update(ready)
        verified = brief.verify_brief(
            proposed,
            packet,
            owner_user_id=owner,
            account=credential,
            seal=partial(seal_source_id, key=key),
        )
        await check()
        if ai_selection_revision() != revision:
            raise GmailMetadataError("source_changed")
        yield {
            "account": account,
            "generated_at": started.isoformat(),
            "coverage": {
                "messages": len(packet.messages),
                "window_days": brief.BRIEF_WINDOW_DAYS,
                "may_be_partial": end < len(ids) or listing.brief_has_more,
            },
            "scan": {"checked": end, "total": len(ids), "complete": end == len(ids)},
            **{k: verified[k] for k in ("attention", "updates", "incomplete")},
        }
