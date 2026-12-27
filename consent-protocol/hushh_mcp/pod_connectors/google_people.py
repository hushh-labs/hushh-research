"""Google Contacts, read only inside the owner's own agent. Nowhere else, by construction.

The standing rule (``tests/test_contacts_never_reach_the_server.py``) is that a phone
number belonging to someone who is not a Hussh user never reaches a Hussh server. An
agent that runs in the owner's own cloud account is not a Hussh server: it is the
owner's own computer, holding a login sealed to it. So this module is the one place
the People API may be called, and it enforces where it runs before it defines
anything: importing it raises ``ContactsOutsideOwnerAgent`` unless the process is a
pod (``pod_mode()``) placed in the owner's own cloud (``owner_cloud_agent()``). The
shared hub and a Hussh-hosted pod cannot even load it.

Reads are bounded (25 people), carry names, email addresses and phone numbers only,
are never written anywhere, and use a ``contacts.readonly`` token narrowed to exactly
that scope by ``PodGoogleTokenSource``.
"""

from __future__ import annotations

import asyncio
import json
from functools import lru_cache
from typing import Any

import httpx
from googleapiclient.discovery import build
from googleapiclient.http import build_http
from opentelemetry.instrumentation.utils import suppress_instrumentation

from hushh_mcp.runtime_settings import pod_mode
from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services.pod_connector_tokens import ConnectorTokenError, required_scopes
from hushh_mcp.services.pod_owner_cloud import owner_cloud_agent


class ContactsOutsideOwnerAgent(ImportError):
    """Contacts were asked for somewhere other than the owner's own agent."""


if not (pod_mode() and owner_cloud_agent()):
    raise ContactsOutsideOwnerAgent(
        "Google Contacts are read only inside an agent in its owner's own cloud"
    )

_EMAIL_FIELDS = "names,emailAddresses"
_PEOPLE_ORIGIN = "https://people.googleapis.com"
_FIELDS = f"{_EMAIL_FIELDS},phoneNumbers"
MAX_PEOPLE = 25
_MAX_QUERY = 200
_MAX_RESULT_BYTES = 512 * 1024


class ContactsUnavailable(RuntimeError):
    """The read did not happen. ``code`` is the whole explanation."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class ContactMatches(list[dict[str, Any]]):
    """People found, plus every connected account this search could not read.

    An empty result with ``unread_accounts`` is not "no such contact": it only covers the
    accounts that answered. Each entry is ``{"account_email", "code"}``.
    """

    def __init__(
        self,
        people: list[dict[str, Any]] | None = None,
        unread_accounts: list[dict[str, str]] | None = None,
    ) -> None:
        super().__init__(people or [])
        self.unread_accounts = unread_accounts or []


def _text(value: Any, limit: int = 200) -> str:
    raw = value if isinstance(value, str) else ""
    return " ".join("".join(ch for ch in raw if ch.isprintable()).split())[:limit]


def _person(raw: Any, *, emails_only: bool) -> dict[str, Any]:
    person = raw.get("person", raw) if isinstance(raw, dict) else {}
    person = person if isinstance(person, dict) else {}

    def values(field: str, key: str = "value") -> list[str]:
        items = person.get(field)
        if not isinstance(items, list):
            return []
        return [
            item[key]
            for item in items[:5]
            if isinstance(item, dict) and isinstance(item.get(key), str)
        ]

    names = values("names", "displayName")
    addresses = values("emailAddresses")
    result: dict[str, Any] = {
        "name": _text(names[0]) if names else "",
        "emails": addresses if emails_only else [_text(value, 320) for value in addresses],
    }
    if not emails_only:
        result["phones"] = [_text(value, 40) for value in values("phoneNumbers")]
    return result


def _held_contacts_credentials() -> list[credentials.ConnectorCredential]:
    if not (pod_mode() and owner_cloud_agent()):
        raise ContactsOutsideOwnerAgent("Contacts are available only in the owner's cloud")
    try:
        all_creds = list(credentials.connector_account_credentials("contacts"))
    except credentials.ConnectorCredentialsUnavailable:
        raise ContactsUnavailable("CREDENTIALS_UNAVAILABLE") from None
    if not all_creds:
        primary = credentials.active_connector_credential("contacts")
        if primary is not None:
            all_creds = [primary]
    return all_creds


def _connected_contacts_credentials(level: str = "read") -> list[credentials.ConnectorCredential]:
    all_creds = _held_contacts_credentials()
    if not all_creds:
        raise ContactsUnavailable("NOT_CONNECTED")
    connected = [item for item in all_creds if item.status == credentials.STATUS_CONNECTED]
    if not connected:
        raise ContactsUnavailable("NEEDS_REAUTH")
    eligible: list[credentials.ConnectorCredential] = []
    last_scope_err: str | None = None
    for item in connected:
        try:
            required_scopes("contacts", level, item.granted_scopes)
            eligible.append(item)
        except ConnectorTokenError as exc:
            last_scope_err = exc.code
    if not eligible:
        raise ContactsUnavailable(last_scope_err or "SCOPE_NOT_GRANTED")
    return eligible


def contacts_grant_binding(level: str = "read") -> tuple[str, ...]:
    """Identify the current Contacts account(s) and grant(s), excluding token rotation."""
    eligible = _connected_contacts_credentials(level)
    if len(eligible) == 1:
        held = eligible[0]
        return (
            held.credential_id,
            held.account_subject,
            str(held.connected_at_ms),
            *sorted(held.granted_scopes),
        )
    parts: list[str] = []
    for held in eligible:
        parts.extend(
            (
                held.credential_id,
                held.account_subject,
                str(held.connected_at_ms),
                *sorted(held.granted_scopes),
            )
        )
    return tuple(parts)


def _require_success(response: httpx.Response) -> None:
    if response.status_code in {401, 403}:
        raise ContactsUnavailable("NEEDS_REAUTH")
    if response.status_code != 200:
        raise ContactsUnavailable("PROVIDER_UNREACHABLE")


@lru_cache(maxsize=1)
def _people_discovery() -> Any:
    # Use the SDK's packaged REST discovery contract. It constructs requests
    # without credentials or network access. The async transport below owns
    # the operation-scoped bearer, deadline, body cap and telemetry.
    return build("people", "v1", http=build_http(), static_discovery=True, cache_discovery=False)


async def _read_result(client: httpx.AsyncClient, uri: str, headers: dict[str, str]) -> Any:
    async with client.stream("GET", uri, headers=headers) as response:
        _require_success(response)
        payload = bytearray()
        async for chunk in response.aiter_bytes():
            if len(chunk) > _MAX_RESULT_BYTES - len(payload):
                raise ContactsUnavailable("PROVIDER_UNREACHABLE")
            payload.extend(chunk)
    try:
        return json.loads(payload)
    except (ValueError, UnicodeError):
        raise ContactsUnavailable("PROVIDER_UNREACHABLE") from None


async def search_contacts(
    query: str = "",
    *,
    limit: int = 10,
    emails_only: bool = False,
    other: bool = False,
    token_source: Any = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> ContactMatches:
    """The owner's contacts matching ``query`` (or the most recently changed when empty)."""
    from hushh_mcp.services.pod_connector_tokens import google_token_source

    clean = _text(query, _MAX_QUERY)
    if (emails_only or other) and not clean:
        raise ContactsUnavailable("QUERY_REQUIRED")
    size = max(1, min(int(limit) if type(limit) is int else 10, MAX_PEOPLE))
    fields = _EMAIL_FIELDS if emails_only else _FIELDS
    level = "read_other" if other else "read"
    eligible = _connected_contacts_credentials(level)
    binding = contacts_grant_binding(level)
    source = token_source if token_source is not None else google_token_source()
    discovery = _people_discovery()
    warmup_uri = None
    if clean:
        search = discovery.otherContacts().search if other else discovery.people().searchContacts
        params = {"readMask": fields, "pageSize": size}
        uri = search(query=clean, **params).uri
        warmup_uri = search(query="", **params).uri
        key = "results"
    else:
        uri = (
            discovery.people()
            .connections()
            .list(
                resourceName="people/me",
                personFields=fields,
                pageSize=size,
                sortOrder="LAST_MODIFIED_DESCENDING",
            )
            .uri
        )
        key = "connections"
    if not uri.startswith(f"{_PEOPLE_ORIGIN}/v1/") or (
        warmup_uri and not warmup_uri.startswith(f"{_PEOPLE_ORIGIN}/v1/")
    ):
        raise ContactsUnavailable("PROVIDER_UNREACHABLE")

    async def _query_one(cred: credentials.ConnectorCredential) -> list[dict[str, Any]]:
        try:
            if cred.account_id:
                token = str(
                    await source.access_token("contacts", level, account_id=cred.account_id)
                )
            else:
                token = str(await source.access_token("contacts", level))
        except ConnectorTokenError as exc:
            raise ContactsUnavailable(exc.code) from None
        try:
            with suppress_instrumentation():
                async with (
                    asyncio.timeout(10),
                    httpx.AsyncClient(
                        transport=transport, timeout=10, follow_redirects=False
                    ) as client,
                ):
                    headers = {"Authorization": f"Bearer {token}", "Accept-Encoding": "identity"}
                    if warmup_uri:
                        async with client.stream("GET", warmup_uri, headers=headers) as warmup:
                            _require_success(warmup)
                    if contacts_grant_binding(level) != binding:
                        raise ContactsUnavailable("CONNECTION_CHANGED")
                    body = await _read_result(client, uri, headers)
        except (httpx.HTTPError, TimeoutError):
            raise ContactsUnavailable("PROVIDER_UNREACHABLE") from None
        if contacts_grant_binding(level) != binding:
            raise ContactsUnavailable("CONNECTION_CHANGED")
        items = body.get(key, []) if isinstance(body, dict) else None
        if not isinstance(items, list):
            raise ContactsUnavailable("PROVIDER_UNREACHABLE")
        parsed = [_person(item, emails_only=emails_only) for item in items[:size]]
        if len(eligible) > 1 and cred.account_email:
            for p in parsed:
                p["account_email"] = cred.account_email
        return parsed

    # An account whose login has lapsed is skipped above, so it has to be named here.
    unread = [
        {"account_email": item.account_email or "", "code": "NEEDS_REAUTH"}
        for item in _held_contacts_credentials()
        if item.status == credentials.STATUS_NEEDS_REAUTH
    ]
    if len(eligible) == 1:
        return ContactMatches(await _query_one(eligible[0]), unread)

    results = await asyncio.gather(*(_query_one(cred) for cred in eligible), return_exceptions=True)
    merged: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    failures = [
        (cred, res)
        for cred, res in zip(eligible, results, strict=True)
        if isinstance(res, BaseException)
    ]
    if len(failures) == len(results):
        raise failures[0][1]
    unread.extend(
        {
            "account_email": cred.account_email or "",
            "code": exc.code if isinstance(exc, ContactsUnavailable) else "PROVIDER_UNREACHABLE",
        }
        for cred, exc in failures
    )
    for res in results:
        if isinstance(res, BaseException):
            continue
        for person in res:
            dedupe = (
                "|".join(sorted(e.casefold() for e in person.get("emails", [])))
                or person.get("name", "").casefold()
            )
            if dedupe and dedupe in seen_keys:
                continue
            if dedupe:
                seen_keys.add(dedupe)
            merged.append(person)
            if len(merged) >= size:
                return ContactMatches(merged, unread)
    return ContactMatches(merged, unread)


__all__ = [
    "MAX_PEOPLE",
    "ContactMatches",
    "ContactsOutsideOwnerAgent",
    "ContactsUnavailable",
    "contacts_grant_binding",
    "search_contacts",
]
