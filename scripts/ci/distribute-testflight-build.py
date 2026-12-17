#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Attach one VALID TestFlight build to the explicitly selected beta groups.

This tool is deliberately limited to App Store Connect's TestFlight beta
resources. It never creates an App Store version, an App Store submission, or
a public release. External availability is reported as pending until Apple
approves beta review; a group assignment is not treated as an approval.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, NoReturn

from wait_for_testflight_build import (
    ASC_API_ROOT,
    build_upload_url,
    mint_jwt,
    resolve_app_id,
)


RESOURCE_ID = re.compile(r"^[A-Za-z0-9-]{2,128}$")
ASC_ERROR_CODE = re.compile(r"^[A-Z0-9_.-]{2,96}$")
EXTERNAL_ACTIVE_STATES = {"APPROVED", "ACCEPTED"}
EXTERNAL_PENDING_STATES = {
    "WAITING_FOR_REVIEW",
    "IN_REVIEW",
    "READY_FOR_REVIEW",
    "PENDING",
    "SUBMITTED",
}
EXTERNAL_REJECTED_STATES = {"REJECTED", "EXPIRED", "INVALID"}
INTERNAL_ACTIVE_STATES = frozenset({"IN_BETA_TESTING"})
INTERNAL_TERMINAL_BAD_STATES = frozenset(
    {
        "BETA_REMOVED",
        "EXPIRED",
        "INVALID",
        "MISSING_EXPORT_COMPLIANCE",
        "PROCESSING_EXCEPTION",
    }
)
ATTACH_PROPAGATION_TIMEOUT_SECONDS = 900
ATTACH_PROPAGATION_POLL_SECONDS = 20
RETRYABLE_ATTACH_STATUS_CODES = frozenset({404, 429, 500, 502, 503, 504})


class DistributionError(RuntimeError):
    """A fail-closed TestFlight beta distribution error."""


def _extract_error_codes(raw: bytes) -> tuple[str, ...]:
    """Extract only bounded uppercase App Store Connect error enum codes.

    Freeform detail, title, source, and reviewer-facing strings are ignored so
    CI logs stay value-free while remaining actionable.
    """
    if not raw:
        return ()
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return ()
    errors = payload.get("errors") if isinstance(payload, dict) else None
    if not isinstance(errors, list):
        return ()
    codes: list[str] = []
    for entry in errors:
        if not isinstance(entry, dict):
            continue
        code = entry.get("code")
        if (
            isinstance(code, str)
            and ASC_ERROR_CODE.fullmatch(code)
            and code not in codes
        ):
            codes.append(code)
            if len(codes) >= 6:
                break
    return tuple(codes)


class AppStoreConnectHTTPError(DistributionError):
    """An App Store Connect HTTP response with a status useful to callers."""

    def __init__(
        self,
        method: str,
        path: str,
        status_code: int,
        error_codes: tuple[str, ...] = (),
    ) -> None:
        suffix = f" (codes: {', '.join(error_codes)})" if error_codes else ""
        super().__init__(
            f"App Store Connect {method} {path} failed with HTTP {status_code}{suffix}"
        )
        self.method = method
        self.path = path
        self.status_code = status_code
        self.error_codes = error_codes


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass(frozen=True)
class BetaReviewContact:
    first_name: str
    last_name: str
    email: str
    phone: str

    @classmethod
    def parse(cls, raw: str) -> "BetaReviewContact":
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise DistributionError("beta review contact must be valid JSON") from exc
        if not isinstance(payload, dict):
            raise DistributionError("beta review contact must be a JSON object")
        fields = {
            "first_name": payload.get("first_name"),
            "last_name": payload.get("last_name"),
            "email": payload.get("email"),
            "phone": payload.get("phone"),
        }
        normalized = {
            key: value.strip() if isinstance(value, str) else ""
            for key, value in fields.items()
        }
        if not all(normalized.values()) or "@" not in normalized["email"]:
            raise DistributionError(
                "beta review contact needs first_name, last_name, email, and phone"
            )
        return cls(**normalized)


@dataclass(frozen=True)
class DistributionConfiguration:
    internal_group_id: str
    external_group_id: str
    review_contact: BetaReviewContact | None
    review_notes: str
    internal_only: bool = False

    @classmethod
    def from_values(
        cls,
        *,
        internal_group_id: str,
        external_group_id: str,
        review_contact_json: str,
        review_notes: str,
        internal_only: bool = False,
    ) -> "DistributionConfiguration":
        internal = validate_resource_id("internal TestFlight group", internal_group_id)
        if internal_only:
            return cls(internal, "", None, "", internal_only=True)
        external = validate_resource_id("external TestFlight group", external_group_id)
        if internal == external:
            raise DistributionError(
                "internal and external TestFlight groups must differ"
            )
        notes = review_notes.strip()
        if not notes:
            raise DistributionError(
                "beta review notes are required for external TestFlight"
            )
        return cls(
            internal_group_id=internal,
            external_group_id=external,
            review_contact=BetaReviewContact.parse(review_contact_json),
            review_notes=notes,
        )


def validate_resource_id(label: str, value: str) -> str:
    normalized = value.strip()
    if not RESOURCE_ID.fullmatch(normalized):
        raise DistributionError(f"{label} id is missing or malformed")
    return normalized


class AppStoreConnectClient:
    """Small JSON client whose request seam keeps release behavior testable."""

    def __init__(
        self,
        token: str,
        request: Callable[[str, str, dict[str, Any] | None], dict[str, Any]]
        | None = None,
    ) -> None:
        self.token = token
        self._request = request or self._urllib_request

    def get(self, path_or_url: str) -> dict[str, Any]:
        return self._request("GET", self.absolute_url(path_or_url), None)

    def post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", self.absolute_url(path), payload)

    def patch(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("PATCH", self.absolute_url(path), payload)

    @staticmethod
    def absolute_url(path_or_url: str) -> str:
        url = urllib.parse.urljoin(ASC_API_ROOT, path_or_url)
        parsed = urllib.parse.urlsplit(url)
        if (
            f"{parsed.scheme}://{parsed.netloc}" != ASC_API_ROOT
            or not parsed.path.startswith("/v1/")
        ):
            raise DistributionError(
                "App Store Connect URL left the expected API origin"
            )
        return url

    def _urllib_request(
        self, method: str, url: str, payload: dict[str, Any] | None
    ) -> dict[str, Any]:
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        request = urllib.request.Request(
            url,
            data=body,
            method=method,
            headers={
                "Authorization": f"Bearer {self.token}",
                "Accept": "application/json",
                **({"Content-Type": "application/json"} if body is not None else {}),
            },
        )
        try:
            with urllib.request.build_opener(_NoRedirect()).open(
                request, timeout=60
            ) as response:
                raw = response.read()
        except urllib.error.HTTPError as exc:
            # Apple responses can contain reviewer-facing information. Keep only
            # status and bounded uppercase error enum codes; never echo detail,
            # title, source, or request payloads.
            path = urllib.parse.urlsplit(url).path
            try:
                error_body = exc.read(16384)
            except OSError:
                error_body = b""
            error_codes = _extract_error_codes(error_body)
            raise AppStoreConnectHTTPError(method, path, exc.code, error_codes) from exc
        except urllib.error.URLError as exc:
            raise DistributionError(
                f"App Store Connect {method} request failed"
            ) from exc
        if not raw:
            return {}
        try:
            result = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise DistributionError(
                f"App Store Connect {method} returned invalid JSON"
            ) from exc
        if not isinstance(result, dict):
            raise DistributionError(
                f"App Store Connect {method} returned an invalid payload"
            )
        return result


def require_resource(
    payload: dict[str, Any], resource_type: str, label: str
) -> dict[str, Any]:
    resource = payload.get("data")
    if not isinstance(resource, dict) or resource.get("type") != resource_type:
        raise DistributionError(f"App Store Connect did not return {label}")
    if not isinstance(resource.get("id"), str) or not resource["id"].strip():
        raise DistributionError(f"App Store Connect returned {label} without an id")
    return resource


def resolve_valid_build_id(
    client: AppStoreConnectClient,
    app_id: str,
    marketing_version: str,
    build_number: str,
    build_id: str | None = None,
) -> str:
    if build_id is not None:
        return validate_resource_id("TestFlight build", build_id)

    # Resolve through buildUploads, the same endpoint used by the processing
    # gate. App Store Connect rejects the preReleaseVersion.version filter on
    # the top-level /v1/builds endpoint for some apps, even though the upload
    # resource includes the definitive build and its processing state.
    payload = client.get(
        build_upload_url(app_id, marketing_version, build_number, "IOS")
    )
    uploads = payload.get("data")
    if not isinstance(uploads, list):
        raise DistributionError("App Store Connect did not return build uploads")
    matches = [
        upload
        for upload in uploads
        if isinstance(upload, dict) and upload.get("type") == "buildUploads"
    ]
    if len(matches) > 1:
        version_matches = [
            upload
            for upload in matches
            if str((upload.get("attributes") or {}).get("cfBundleShortVersionString"))
            == marketing_version
            and str((upload.get("attributes") or {}).get("cfBundleVersion"))
            == str(build_number)
        ]
        matches = version_matches
    if len(matches) != 1:
        raise DistributionError("exact TestFlight build upload was not found")

    upload = matches[0]
    build_ref = ((upload.get("relationships") or {}).get("build") or {}).get("data")
    included_builds = [
        resource
        for resource in payload.get("included") or []
        if isinstance(resource, dict)
        and resource.get("type") == "builds"
        and (
            not isinstance(build_ref, dict) or resource.get("id") == build_ref.get("id")
        )
    ]
    if len(included_builds) != 1:
        raise DistributionError("App Store Connect did not return the uploaded build")
    build = included_builds[0]
    if not isinstance(build.get("id"), str) or not build["id"].strip():
        raise DistributionError("App Store Connect returned the build without an id")
    if (build.get("attributes") or {}).get("processingState") != "VALID":
        raise DistributionError("TestFlight build is not VALID")
    return validate_resource_id("TestFlight build", build["id"])


def require_group_type(
    client: AppStoreConnectClient, group_id: str, *, is_internal: bool
) -> bool:
    payload = client.get(
        f"/v1/betaGroups/{group_id}?fields[betaGroups]=name,isInternalGroup,hasAccessToAllBuilds"
    )
    group = require_resource(payload, "betaGroups", "TestFlight group")
    attrs = group.get("attributes") or {}
    actual = attrs.get("isInternalGroup")
    if actual is not is_internal:
        expected = "internal" if is_internal else "external"
        raise DistributionError(
            f"configured {expected} TestFlight group has the wrong group type"
        )
    has_all_builds = attrs.get("hasAccessToAllBuilds") is True
    kind = "internal" if is_internal else "external"
    print(
        f"distribute-testflight-build: verified {kind} betaGroup "
        f"(hasAccessToAllBuilds={str(has_all_builds).lower()})",
        file=sys.stderr,
        flush=True,
    )
    return has_all_builds


def relationship_contains_build(
    client: AppStoreConnectClient, group_id: str, build_id: str
) -> bool:
    next_url: str | None = f"/v1/betaGroups/{group_id}/relationships/builds?limit=200"
    visited: set[str] = set()
    while next_url:
        absolute = client.absolute_url(next_url)
        if absolute in visited:
            raise DistributionError(
                "App Store Connect returned a cyclic TestFlight group page"
            )
        visited.add(absolute)
        payload = client.get(next_url)
        rows = payload.get("data")
        if not isinstance(rows, list):
            raise DistributionError(
                "App Store Connect returned invalid group-build relationships"
            )
        if any(
            isinstance(row, dict)
            and row.get("type") == "builds"
            and row.get("id") == build_id
            for row in rows
        ):
            return True
        candidate = (payload.get("links") or {}).get("next")
        next_url = candidate if isinstance(candidate, str) and candidate else None
    return False


def attach_build_once(
    client: AppStoreConnectClient,
    group_id: str,
    build_id: str,
    *,
    timeout_seconds: int = ATTACH_PROPAGATION_TIMEOUT_SECONDS,
    poll_interval_seconds: int = ATTACH_PROPAGATION_POLL_SECONDS,
    now: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> str:
    if relationship_contains_build(client, group_id, build_id):
        return "already_assigned"

    # App Store Connect can mark a build VALID in buildUploads / builds several
    # minutes before the betaGroups relationship service indexes that build,
    # returning transient HTTP 404 NOT_FOUND during the propagation window.
    deadline = now() + max(0, timeout_seconds)
    attempt = 0
    while True:
        attempt += 1
        try:
            client.post(
                f"/v1/betaGroups/{group_id}/relationships/builds",
                {"data": [{"type": "builds", "id": build_id}]},
            )
            break
        except AppStoreConnectHTTPError as exc:
            if exc.status_code not in RETRYABLE_ATTACH_STATUS_CODES:
                raise
            remaining = deadline - now()
            if remaining <= 0:
                raise
            wait_seconds = min(float(max(1, poll_interval_seconds)), remaining)
            print(
                f"distribute-testflight-build: transient HTTP {exc.status_code} on "
                f"betaGroup build attach (attempt {attempt}); retrying in "
                f"{int(round(wait_seconds))}s...",
                file=sys.stderr,
                flush=True,
            )
            sleep(wait_seconds)
            if relationship_contains_build(client, group_id, build_id):
                return "assigned"

    # A successful relationship POST can have an empty body. The follow-up is
    # the idempotency proof and catches an API success that did not assign it.
    if not relationship_contains_build(client, group_id, build_id):
        raise DistributionError(
            "TestFlight group assignment was not observable after success"
        )
    return "assigned"


def _internal_build_beta_state(client: AppStoreConnectClient, build_id: str) -> str:
    detail = require_resource(
        client.get(f"/v1/builds/{build_id}/buildBetaDetail"),
        "buildBetaDetails",
        "TestFlight beta status",
    )
    raw = str((detail.get("attributes") or {}).get("internalBuildState") or "").upper()
    return raw if ASC_ERROR_CODE.fullmatch(raw) else ""


def confirm_internal_all_builds_distribution(
    client: AppStoreConnectClient,
    group_id: str,
    build_id: str,
    *,
    timeout_seconds: int = ATTACH_PROPAGATION_TIMEOUT_SECONDS,
    poll_interval_seconds: int = ATTACH_PROPAGATION_POLL_SECONDS,
    now: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> str:
    # Apple automatically delivers every VALID build to internal groups with
    # hasAccessToAllBuilds=true and rejects manual POST relationship writes
    # with HTTP 404 NOT_FOUND while the read-side relationship index lags.
    if relationship_contains_build(client, group_id, build_id):
        return "already_assigned"
    deadline = now() + max(0, timeout_seconds)
    attempt = 0
    while True:
        attempt += 1
        try:
            state = _internal_build_beta_state(client, build_id)
        except AppStoreConnectHTTPError as exc:
            if exc.status_code not in RETRYABLE_ATTACH_STATUS_CODES:
                raise
            state = f"HTTP_{exc.status_code}"
        if state in INTERNAL_ACTIVE_STATES:
            return "automatic_all_builds"
        if state in INTERNAL_TERMINAL_BAD_STATES:
            raise DistributionError(
                f"TestFlight internal build state is {state}"
            )
        remaining = deadline - now()
        if remaining <= 0:
            raise DistributionError(
                "TestFlight automatic internal group distribution did not "
                f"become active (state: {state or 'UNKNOWN'})"
            )
        wait_seconds = min(float(max(1, poll_interval_seconds)), remaining)
        print(
            f"distribute-testflight-build: automatic internal group awaiting "
            f"IN_BETA_TESTING (state={state or 'UNKNOWN'}, attempt {attempt}); "
            f"retrying in {int(round(wait_seconds))}s...",
            file=sys.stderr,
            flush=True,
        )
        sleep(wait_seconds)
        if relationship_contains_build(client, group_id, build_id):
            return "already_assigned"


def assign_internal_group(
    client: AppStoreConnectClient,
    group_id: str,
    build_id: str,
    *,
    has_all_builds: bool,
    timeout_seconds: int = ATTACH_PROPAGATION_TIMEOUT_SECONDS,
    poll_interval_seconds: int = ATTACH_PROPAGATION_POLL_SECONDS,
    now: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> str:
    if has_all_builds:
        return confirm_internal_all_builds_distribution(
            client,
            group_id,
            build_id,
            timeout_seconds=timeout_seconds,
            poll_interval_seconds=poll_interval_seconds,
            now=now,
            sleep=sleep,
        )
    return attach_build_once(
        client,
        group_id,
        build_id,
        timeout_seconds=timeout_seconds,
        poll_interval_seconds=poll_interval_seconds,
        now=now,
        sleep=sleep,
    )


def beta_review_attributes(contact: BetaReviewContact, notes: str) -> dict[str, Any]:
    return {
        "contactFirstName": contact.first_name,
        "contactLastName": contact.last_name,
        "contactEmail": contact.email,
        "contactPhone": contact.phone,
        "notes": notes,
    }


def upsert_beta_review_detail(
    client: AppStoreConnectClient,
    app_id: str,
    contact: BetaReviewContact,
    notes: str,
) -> None:
    payload = client.get(f"/v1/apps/{app_id}/betaAppReviewDetail")
    resource = payload.get("data")
    attributes = beta_review_attributes(contact, notes)
    if isinstance(resource, dict) and resource.get("type") == "betaAppReviewDetails":
        detail_id = validate_resource_id(
            "beta review detail", str(resource.get("id") or "")
        )
        client.patch(
            f"/v1/betaAppReviewDetails/{detail_id}",
            {
                "data": {
                    "type": "betaAppReviewDetails",
                    "id": detail_id,
                    "attributes": attributes,
                }
            },
        )
        return
    if resource not in (None, {}):
        raise DistributionError("App Store Connect returned invalid beta review detail")
    client.post(
        "/v1/betaAppReviewDetails",
        {
            "data": {
                "type": "betaAppReviewDetails",
                "attributes": attributes,
                "relationships": {"app": {"data": {"type": "apps", "id": app_id}}},
            }
        },
    )


def upsert_beta_build_localization(
    client: AppStoreConnectClient, build_id: str, notes: str
) -> None:
    # The build relationship endpoint supports `limit` but not the collection
    # `filter[locale]` parameter. Fetch the bounded relationship page and select
    # the requested locale locally so Apple does not reject the request with 400.
    query = urllib.parse.urlencode({"limit": "200"})
    next_url = f"/v1/builds/{build_id}/betaBuildLocalizations?{query}"
    records: list[Any] = []
    visited: set[str] = set()
    while next_url:
        absolute = client.absolute_url(next_url)
        if absolute in visited:
            raise DistributionError(
                "App Store Connect returned cyclic localization pages"
            )
        visited.add(absolute)
        payload = client.get(next_url)
        page = payload.get("data")
        if not isinstance(page, list):
            raise DistributionError(
                "App Store Connect returned invalid beta build localizations"
            )
        records.extend(page)
        next_url = (payload.get("links") or {}).get("next")
    matches = [
        record
        for record in records
        if isinstance(record, dict)
        and record.get("type") == "betaBuildLocalizations"
        and (record.get("attributes") or {}).get("locale") == "en-US"
    ]
    if len(matches) > 1:
        raise DistributionError(
            "App Store Connect returned duplicate en-US beta localizations"
        )
    attributes = {"locale": "en-US", "whatsNew": notes}
    if matches:
        localization_id = validate_resource_id(
            "beta build localization", str(matches[0].get("id") or "")
        )
        client.patch(
            f"/v1/betaBuildLocalizations/{localization_id}",
            {
                "data": {
                    "type": "betaBuildLocalizations",
                    "id": localization_id,
                    "attributes": {"whatsNew": notes},
                }
            },
        )
        return
    client.post(
        "/v1/betaBuildLocalizations",
        {
            "data": {
                "type": "betaBuildLocalizations",
                "attributes": attributes,
                "relationships": {
                    "build": {"data": {"type": "builds", "id": build_id}}
                },
            }
        },
    )


def external_beta_status(
    client: AppStoreConnectClient, build_id: str
) -> tuple[str, str]:
    try:
        payload = client.get(f"/v1/builds/{build_id}/betaAppReviewSubmission")
    except AppStoreConnectHTTPError as exc:
        if exc.status_code == 404:
            # A build can be attached to an external group before the operator
            # submits it for beta review. That is a valid pending state; this
            # workflow must not submit it implicitly or fail the upload.
            return "pending_apple_beta_review", "NOT_SUBMITTED"
        raise
    resource = payload.get("data")
    if resource is None:
        return "pending_apple_beta_review", "NOT_SUBMITTED"
    if (
        not isinstance(resource, dict)
        or resource.get("type") != "betaAppReviewSubmissions"
    ):
        raise DistributionError(
            "App Store Connect returned invalid beta review submission"
        )

    state = str((resource.get("attributes") or {}).get("betaReviewState") or "").upper()
    if state in EXTERNAL_ACTIVE_STATES:
        return "active", state
    if state in EXTERNAL_REJECTED_STATES:
        raise DistributionError(
            f"Apple rejected external TestFlight beta review ({state})"
        )
    # Unknown states remain deliberately conservative. Apple can add a state;
    # it must never be reported as external availability without confirmation.
    if not state or state not in EXTERNAL_PENDING_STATES:
        state = state or "SUBMITTED"
    return "pending_apple_beta_review", state


def distribute_valid_build(
    *,
    client: AppStoreConnectClient,
    app_id: str,
    marketing_version: str,
    build_number: str,
    configuration: DistributionConfiguration,
    build_id: str | None = None,
    attach_timeout_seconds: int = ATTACH_PROPAGATION_TIMEOUT_SECONDS,
    attach_poll_interval_seconds: int = ATTACH_PROPAGATION_POLL_SECONDS,
    now: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> dict[str, str]:
    build_id = resolve_valid_build_id(
        client, app_id, marketing_version, build_number, build_id=build_id
    )
    internal_has_all_builds = require_group_type(
        client, configuration.internal_group_id, is_internal=True
    )
    if configuration.internal_only:
        assignment = assign_internal_group(
            client,
            configuration.internal_group_id,
            build_id,
            has_all_builds=internal_has_all_builds,
            timeout_seconds=attach_timeout_seconds,
            poll_interval_seconds=attach_poll_interval_seconds,
            now=now,
            sleep=sleep,
        )
        return {
            "build_id": build_id,
            "internal": "active",
            "internal_assignment": assignment,
            "external": "not_requested",
            "external_assignment": "not_requested",
            "external_beta_review_state": "NOT_REQUESTED",
        }
    require_group_type(client, configuration.external_group_id, is_internal=False)
    if configuration.review_contact is None:
        raise DistributionError("external TestFlight requires beta review contact")
    # Apple requires the beta-review metadata to be present before an external
    # group can accept a build. Prepare it before the relationship writes, but
    # leave the actual beta-review submission to an explicit operator action.
    upsert_beta_review_detail(
        client, app_id, configuration.review_contact, configuration.review_notes
    )
    upsert_beta_build_localization(client, build_id, configuration.review_notes)
    internal_assignment = assign_internal_group(
        client,
        configuration.internal_group_id,
        build_id,
        has_all_builds=internal_has_all_builds,
        timeout_seconds=attach_timeout_seconds,
        poll_interval_seconds=attach_poll_interval_seconds,
        now=now,
        sleep=sleep,
    )
    external_assignment = attach_build_once(
        client,
        configuration.external_group_id,
        build_id,
        timeout_seconds=attach_timeout_seconds,
        poll_interval_seconds=attach_poll_interval_seconds,
        now=now,
        sleep=sleep,
    )
    external, review_state = external_beta_status(client, build_id)
    return {
        "build_id": build_id,
        "internal": "active",
        "internal_assignment": internal_assignment,
        "external": external,
        "external_assignment": external_assignment,
        "external_beta_review_state": review_state,
    }


def configured_tester_access(
    client: AppStoreConnectClient,
    app_id: str,
    build_id: str,
    configuration: DistributionConfiguration,
    email: str,
    *,
    internal_has_all_builds: bool = False,
) -> str:
    """Check the named tester's eligibility through the configured groups."""
    email = email.strip().casefold()
    if not re.fullmatch(r"[^\s@]+@[^\s@]+", email):
        return "lookup_unavailable"
    query = urllib.parse.urlencode(
        {
            "filter[email]": email,
            "filter[apps]": app_id,
            "fields[betaTesters]": "email,state",
            "limit": 20,
        }
    )
    testers = client.get(f"/v1/betaTesters?{query}")
    matches = [
        row
        for row in testers["data"]
        if row.get("type") == "betaTesters"
        and (row.get("attributes") or {}).get("email", "").casefold() == email
    ]
    if (testers.get("links") or {}).get("next") or len(matches) > 1:
        return "lookup_unavailable"
    if not matches:
        return "no_matching_tester"
    tester = matches[0]
    state = tester["attributes"].get("state")
    if state not in {"ACCEPTED", "INSTALLED"}:
        return "invitation_pending" if state == "INVITED" else "tester_inactive"
    tester_id = validate_resource_id("TestFlight tester", tester["id"])
    membership = client.get(
        f"/v1/betaTesters/{tester_id}/relationships/betaGroups?limit=200"
    )
    group_ids = {
        row["id"] for row in membership["data"] if row.get("type") == "betaGroups"
    }
    build = require_resource(
        client.get(f"/v1/builds/{build_id}"), "builds", "TestFlight build"
    )
    attrs = build.get("attributes") or {}
    if (
        build["id"] != build_id
        or attrs.get("expired") is not False
        or attrs.get("processingState") != "VALID"
    ):
        return "build_unavailable"
    detail = (
        require_resource(
            client.get(f"/v1/builds/{build_id}/buildBetaDetail"),
            "buildBetaDetails",
            "TestFlight beta status",
        ).get("attributes")
        or {}
    )
    for group, lane in (
        (configuration.internal_group_id, "internal"),
        (configuration.external_group_id, "external"),
    ):
        if (
            group in group_ids
            and detail.get(f"{lane}BuildState") == "IN_BETA_TESTING"
            and (
                (lane == "internal" and internal_has_all_builds)
                or relationship_contains_build(client, group, build_id)
            )
        ):
            return f"eligible_{lane}"
    return "configured_group_access_unconfirmed"


def die(message: str) -> NoReturn:
    print(f"distribute-testflight-build: {message}", file=sys.stderr, flush=True)
    raise SystemExit(1)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--internal-only",
        action="store_true",
        help="Attach only to the internal group; do not prepare external review",
    )
    parser.add_argument(
        "--p8-path", default=os.environ.get("APPSTORE_CONNECT_API_KEY_PATH")
    )
    parser.add_argument("--key-id", default=os.environ.get("ASC_KEY_ID"))
    parser.add_argument("--issuer-id", default=os.environ.get("ASC_ISSUER_ID"))
    parser.add_argument(
        "--bundle-id", default=os.environ.get("IOS_BUNDLE_ID", "com.hushh.app")
    )
    parser.add_argument("--marketing-version", required=True)
    parser.add_argument("--build-number", required=True)
    parser.add_argument(
        "--internal-group-id",
        default=os.environ.get("APPSTORE_CONNECT_INTERNAL_TESTFLIGHT_GROUP_ID"),
    )
    parser.add_argument(
        "--external-group-id",
        default=os.environ.get("APPSTORE_CONNECT_EXTERNAL_TESTFLIGHT_GROUP_ID"),
    )
    parser.add_argument(
        "--beta-review-contact-json",
        default=os.environ.get("APPSTORE_CONNECT_BETA_REVIEW_CONTACT_JSON"),
    )
    parser.add_argument(
        "--beta-review-notes",
        default=os.environ.get("APPSTORE_CONNECT_BETA_REVIEW_NOTES"),
    )
    parser.add_argument(
        "--beta-review-contact-file",
        help="Read beta-review contact JSON from a protected runner-local file.",
    )
    parser.add_argument(
        "--beta-review-notes-file",
        help="Read beta-review notes from a protected runner-local file.",
    )
    parser.add_argument(
        "--build-id",
        help="Use the exact VALID Apple build id returned by the processing gate.",
    )
    parser.add_argument(
        "--build-id-file",
        help="Read the exact VALID Apple build id from a runner-local JSON file.",
    )
    parser.add_argument("--output-json")
    return parser.parse_args(argv)


def read_optional_file(path: str | None, label: str) -> str | None:
    if not path:
        return None
    try:
        return open(path, "r", encoding="utf-8").read()
    except (OSError, UnicodeDecodeError) as exc:
        raise DistributionError(f"cannot read {label} file") from exc


def read_build_id_file(path: str, *, build_number: str) -> str:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise DistributionError("validated TestFlight build file is invalid") from exc
    if not isinstance(payload, dict) or payload.get("type") != "builds":
        raise DistributionError(
            "validated TestFlight build file has the wrong resource type"
        )
    build_id = payload.get("id")
    if not isinstance(build_id, str):
        raise DistributionError("validated TestFlight build file has no build id")
    attrs = payload.get("attributes") or {}
    if attrs.get("processingState") != "VALID":
        raise DistributionError("validated TestFlight build file is not VALID")
    version = attrs.get("version")
    if version is not None and str(version) != str(build_number):
        raise DistributionError(
            "validated TestFlight build does not match the requested build number"
        )
    return validate_resource_id("TestFlight build", build_id)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    try:
        review_contact_json = (
            None
            if args.internal_only
            else read_optional_file(
                args.beta_review_contact_file, "beta review contact"
            )
            or args.beta_review_contact_json
        )
        review_notes = (
            None
            if args.internal_only
            else read_optional_file(args.beta_review_notes_file, "beta review notes")
            or args.beta_review_notes
        )
        if args.build_id and args.build_id_file:
            raise DistributionError("use only one of --build-id and --build-id-file")
        build_id = args.build_id
        if args.build_id_file:
            build_id = read_build_id_file(
                args.build_id_file, build_number=str(args.build_number)
            )
    except DistributionError as exc:
        die(str(exc))
    missing = [
        name
        for name, value in (
            ("--p8-path", args.p8_path),
            ("--key-id", args.key_id),
            ("--issuer-id", args.issuer_id),
            ("--internal-group-id", args.internal_group_id),
            ("--external-group-id", args.external_group_id),
            ("--beta-review-contact-json", review_contact_json),
            ("--beta-review-notes", review_notes),
        )
        if not value
        and not (
            args.internal_only
            and name
            in {
                "--external-group-id",
                "--beta-review-contact-json",
                "--beta-review-notes",
            }
        )
    ]
    if missing:
        die(f"missing required argument(s): {', '.join(missing)}")
    try:
        configuration = DistributionConfiguration.from_values(
            internal_group_id=args.internal_group_id,
            external_group_id=args.external_group_id,
            review_contact_json=review_contact_json,
            review_notes=review_notes,
            internal_only=args.internal_only,
        )
        token = mint_jwt(args.p8_path, args.key_id, args.issuer_id)
        client = AppStoreConnectClient(token)
        app_id = resolve_app_id(token, args.bundle_id)
        result = distribute_valid_build(
            client=client,
            app_id=app_id,
            marketing_version=args.marketing_version,
            build_number=str(args.build_number),
            configuration=configuration,
            build_id=build_id,
        )
        if tester_email := os.environ.get("TESTFLIGHT_TESTER_EMAIL"):
            try:
                result["tester_access"] = configured_tester_access(
                    client,
                    app_id,
                    result["build_id"],
                    configuration,
                    tester_email,
                    internal_has_all_builds=(
                        result.get("internal_assignment") == "automatic_all_builds"
                    ),
                )
            except (
                DistributionError,
                AttributeError,
                KeyError,
                OSError,
                TypeError,
                ValueError,
            ):
                # Tester lookup is read-only. Keep the verified distribution
                # receipt when Apple cannot establish individual access.
                result["tester_access"] = "lookup_unavailable"
    except DistributionError as exc:
        die(str(exc))

    rendered = json.dumps(result, sort_keys=True)
    print(rendered, flush=True)
    if args.output_json:
        with open(args.output_json, "w", encoding="utf-8") as handle:
            handle.write(rendered + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
