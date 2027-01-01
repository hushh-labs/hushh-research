# api/middlewares/rate_limit.py
"""
Rate Limiting Middleware for Hussh Consent Protocol

Implements safe rate limits for the 2-step consent flow:
1. Step 1 (consent_request): 10/min per user
2. Step 2 (consent_action): 20/min per user
3. Token validation: 60/min (higher for polling scenarios)

Two ways to count:

- Work that spends a model or a person's Google quota (chat turns, Calendar and
  Drive reads) is counted once for every server by
  ``hushh_mcp.services.request_budget``, in PostgreSQL. ``person_budget`` below
  uses it. It never falls back to memory on the shared hub.
- Every other route uses slowapi. With no RATE_LIMIT_STORAGE_URI configured its
  storage is in memory, so the effective limit multiplies by gunicorn workers x
  Cloud Run instances. slowapi counts inside the event loop, so PostgreSQL would
  be the wrong store there; its shared backend is RATE_LIMIT_STORAGE_URI (e.g.
  redis://... on Memorystore), a config-only change.
"""

import logging
import os
from collections.abc import Callable
from functools import lru_cache
from typing import Any

from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from limits import parse
from limits.limits import RateLimitItem
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address

from hushh_mcp.consent.token import validate_token

logger = logging.getLogger(__name__)

_HUSHH_TECH_PRODUCT_PREFIX = "/api/v1/products/hushh-tech/"

#: Paths whose 429 reaches a person rather than a machine.
#:
#: slowapi's default body is `{"error": "Rate limit exceeded: 4 per 1 minute"}`,
#: and the web client surfaces whatever string it finds straight into a toast.
#: That is an acceptable answer for a developer hitting an API and a poor one
#: for someone who has just pressed "Check more" on their contacts, so these
#: paths get typed copy instead. Keep this list to routes a human actually
#: triggers -- everything else is better served by the exact numeric limit.
_PUBLIC_BOOKING = "/api/one/calendar/booking/public"
_TYPED_RATE_LIMIT_PATHS = (
    _PUBLIC_BOOKING,
    _HUSHH_TECH_PRODUCT_PREFIX,
    "/api/marketplace/contacts/match",
    "/api/one/connections/contact-sync",
    "/api/one/connections/directory",
    "/api/one/business/suggestion",
    "/api/one/profile-research",
    "/api/one/messages",
    "/api/auth/sso/",
    "/api/auth/desktop/",
)

_TYPED_RATE_LIMIT_MESSAGES = {
    _PUBLIC_BOOKING: "Please wait a minute before trying this booking link again.",
    "/api/auth/sso/": "Too many sign-in attempts. Give it a minute and try again.",
    "/api/auth/desktop/": "Too many sign-in attempts. Give it a minute and try again.",
    "/api/marketplace/contacts/match": (
        "You have checked your contacts a few times just now. Give it a minute and try again."
    ),
    "/api/one/connections/contact-sync": (
        "You have checked many contacts recently. Give it a little time and try again."
    ),
    "/api/one/connections/directory": "Too many searches. Try again shortly.",
    "/api/one/business/suggestion": "Business suggestions are taking a moment. Try again shortly.",
    "/api/one/profile-research": "Your profile is taking a moment. Try again shortly.",
    "/api/one/messages": "Too many messaging requests. Try again shortly.",
}


def rate_limit_exceeded_handler(request: Request, exc: RateLimitExceeded):
    """Keep human-facing 429s typed and non-cacheable without changing other routes."""
    path = request.url.path
    if not path.startswith(_TYPED_RATE_LIMIT_PATHS):
        return _rate_limit_exceeded_handler(request, exc)
    message = next(
        (text for prefix, text in _TYPED_RATE_LIMIT_MESSAGES.items() if path.startswith(prefix)),
        "Try again shortly.",
    )
    response = JSONResponse(
        status_code=429,
        content={
            "detail": {
                "code": "RATE_LIMITED",
                "message": message,
            },
            # slowapi's own shape, kept alongside the typed body so a client
            # that reads `error` (as the marketplace client does) gets the same
            # sentence rather than the raw limit string.
            "error": message,
        },
        headers={
            "Cache-Control": "private, no-store",
            "Pragma": "no-cache",
        },
    )
    if path == _PUBLIC_BOOKING:
        # All public Calendar read and write limits have a one-minute window.
        # SlowAPI can be configured without its optional response headers.
        response.headers["Retry-After"] = "60"
    return request.app.state.limiter._inject_headers(  # noqa: SLF001
        response,
        request.state.view_rate_limit,
    )


def get_rate_limit_key(request: Request) -> str:
    """
    Extract rate limit key from request.

    Reads the user_id decoded by ``observability_middleware`` from
    ``request.state.rate_limit_user_id`` on the normal request path, avoiding
    a second JWT decode. If a caller reaches this function without middleware
    state, validate the bearer token here so authenticated traffic still gets
    the signed user bucket instead of silently falling back to the IP bucket.
    """
    state = getattr(request, "state", None)
    user_id = getattr(state, "rate_limit_user_id", None)
    if user_id:
        return f"user:{user_id}"

    authorization = request.headers.get("Authorization") or request.headers.get("authorization")
    if authorization and authorization.startswith("Bearer "):
        consent_token = authorization.removeprefix("Bearer ").strip()
        if consent_token:
            valid, _reason, payload = validate_token(consent_token)
            if valid and payload and payload.user_id:
                return f"user:{payload.user_id}"

    return get_remote_address(request)


def _forwarded_for(request: Request) -> str:
    """Every ``X-Forwarded-For`` line, joined in order (RFC 9110 5.3).

    Reading only the first line would let a line the caller sent stand
    "rightmost" ahead of a separate line the platform appended after it. A plain
    mapping holds one value per name, so it is read as the single line it is.
    """
    getlist = getattr(request.headers, "getlist", None)
    if callable(getlist):
        return ",".join(getlist("x-forwarded-for"))
    return str(request.headers.get("x-forwarded-for") or "")


def get_trusted_forwarded_client_ip(
    request: Request,
    *,
    trusted_proxy_hops_env: str | None = None,
) -> str:
    """Resolve the rightmost edge-attested visitor IP for public rate limits."""
    trusted_hops = 0
    if trusted_proxy_hops_env:
        raw = str(os.getenv(trusted_proxy_hops_env) or "").strip()
        try:
            trusted_hops = max(0, int(raw))
        except ValueError:
            trusted_hops = 0
    chain = [part.strip() for part in _forwarded_for(request).split(",") if part.strip()]
    if not chain:
        return get_remote_address(request) or "unknown"
    index = max(len(chain) - 1 - trusted_hops, 0)
    return chain[index][:64]


# Rate limiting is enabled by default but disabled under the pytest harness so
# deterministic route tests are not throttled by shared per-key buckets. Real
# environments never set TESTING, so production/UAT keep enforcement on.
_rate_limit_enabled = os.getenv("TESTING", "").strip().lower() not in {"1", "true", "yes"}

# Initialize limiter with custom key function. Storage is per-process memory
# unless RATE_LIMIT_STORAGE_URI points at a shared backend (see module note).
_storage_uri = os.getenv("RATE_LIMIT_STORAGE_URI", "").strip()
if _storage_uri:
    limiter = Limiter(
        key_func=get_rate_limit_key,
        storage_uri=_storage_uri,
        enabled=_rate_limit_enabled,
    )
    logger.info("rate_limit.shared_storage_enabled")
else:
    limiter = Limiter(key_func=get_rate_limit_key, enabled=_rate_limit_enabled)


# Rate limit constants (per minute)
class RateLimits:
    """Safe rate limits for 2-step consent flow."""

    # Step 1: Request consent - conservative limit
    CONSENT_REQUEST = "10/minute"  # noqa: S105

    # Step 2: Approve/deny - slightly higher
    CONSENT_ACTION = "20/minute"  # noqa: S105

    # Scope discovery/search - cheap, higher-frequency read. Given its own bucket
    # so search traffic cannot starve the CONSENT_REQUEST budget. Shares the same
    # RATE_LIMIT_STORAGE_URI seam (Redis-later; in-memory per process when unset).
    SEARCH_SCOPES = "60/minute"  # noqa: S105

    # Token validation - higher for polling (soon replaced by SSE)
    TOKEN_VALIDATION = "60/minute"  # noqa: S105

    # UAT-only HushhTech product entry. The public PKCE exchange remains IP
    # keyed because it has no bearer identity; fixed scopes prevent route/path
    # changes from creating fresh buckets. Writes are deliberately tighter
    # than status and compatibility reads.
    HUSHH_TECH_LAUNCH_AUTHORIZE = "10/minute"  # noqa: S105
    HUSHH_TECH_PROXY_ATTESTATION = "240/minute"  # noqa: S105
    HUSHH_TECH_FIREBASE_PREAUTH = "120/minute"  # noqa: S105
    HUSHH_TECH_LAUNCH_EXCHANGE = "20/minute"  # noqa: S105
    HUSHH_TECH_LINK_WRITE = "10/minute"  # noqa: S105
    HUSHH_TECH_CLIENT_READ = "60/minute"  # noqa: S105

    # Agent chat - moderate limit
    AGENT_CHAT = "30/minute"  # noqa: S105
    # Turns sent to One. One message can take a few: a confirmation or a result from the
    # device goes on with the same turn. Far above what a person types, and enough to stop a
    # client stuck in a loop before it spends model quota.
    CHAT_TURN = "60/minute"  # noqa: S105
    CHAT_TURN_ONE_CHAT = "30/minute"  # noqa: S105
    IDENTITY_VERIFICATION_SESSION = "10/minute"  # noqa: S105
    IDENTITY_VERIFICATION_RESET = "5/minute"  # noqa: S105
    IDENTITY_VERIFICATION_STATUS = "60/minute"  # noqa: S105

    # Public person identity is intentionally tiny, but it is also an anonymous
    # lookup surface. Keep it below directory browse rates so opaque-reference
    # guessing cannot become a high-throughput identity oracle.
    PUBLIC_PERSON_PROFILE_READ = "30/minute"  # noqa: S105

    # Human-entered Circle codes are deliberately short enough to type. Keep
    # resolve/join attempts in their own authenticated-user bucket so guessing
    # cannot consume unrelated consent budgets. RATE_LIMIT_STORAGE_URI remains
    # the Redis/Memorystore upgrade seam for cross-instance precision.
    ONE_LOCATION_CIRCLE_JOIN = "10/minute"  # noqa: S105

    # Owners can rotate/revoke a code, but rapid churn is never a normal flow.
    ONE_LOCATION_CIRCLE_MUTATION = "6/minute"  # noqa: S105

    # Contact discovery. This route answers "is the person behind this phone
    # number on Hushh", a thousand numbers at a time, and it was the only
    # identity-revealing route in the product carrying no limit at all --
    # neither its own nor a global one, because SlowAPIMiddleware is never
    # installed and GLOBAL_PER_IP is referenced nowhere outside its own test.
    # An authenticated caller could walk the national number space against the
    # user base at whatever rate their connection allowed.
    #
    # Two ceilings, because one number cannot describe the shape of the abuse.
    # The per-minute bound stops a tight loop; the daily bound is the one that
    # stops the patient walk, which is the realistic version of this attack.
    #
    # The minute bound is deliberately generous, and 4 was wrong. On the web
    # the Contact Picker hands back only what the person hand-picked, so
    # `describeContactSyncOutcome` offers a "Check more" action that re-runs
    # the whole sync -- the product actively asks a user to press this
    # repeatedly to cover a large address book ten contacts at a time. At 4 a
    # minute the fifth press failed, and the refusal came from a limit meant
    # for an attacker. Twelve leaves a press every five seconds, which is
    # faster than a human can work the picker.
    #
    # Nothing is lost by that: the day bound is the security bound. Twenty
    # draws of up to a thousand numbers is far more than any real address book
    # needs across every surface and device, and far less than a walk of the
    # number space requires.
    CONTACT_DISCOVERY_MATCH = "12/minute"  # noqa: S105
    CONTACT_DISCOVERY_MATCH_DAILY = "60/day"  # noqa: S105
    # Interactive name typing needs headroom; exact email/phone discovery must
    # still have a bounded per-owner request budget. Browse and nonempty search
    # have separate daily buckets, with the minute ceiling shared across both.
    ONE_CONNECT_DIRECTORY_READ = "60/minute"  # noqa: S105
    # Nonempty search is the discovery path, so it keeps the tight budget.
    ONE_CONNECT_DIRECTORY_READ_DAILY = "500/day"  # noqa: S105
    # Browse pages the same visible list the person already sees and cannot
    # look anyone up by email or phone, so it is not the enumeration path. It
    # also has to outlast a client that stays foregrounded and refreshes the
    # list on a timer: shipped builds read two pages a minute, 2,880 a day,
    # and with a 500 budget those builds locked every owner out of People by
    # mid-afternoon (UAT, 2026-10-02). Above that cadence, and still bounded.
    ONE_CONNECT_DIRECTORY_BROWSE_DAILY = "3000/day"  # noqa: S105

    # The owner's own position heartbeat onto their live public link. Unlike
    # every other mutation on this router this one is SUPPOSED to repeat: the
    # web client publishes on a twenty-second heartbeat plus a movement watch
    # throttled to one publish per eight seconds, so a walking owner can
    # legitimately reach the high single digits per minute. Sized with headroom
    # for that and nothing more -- it still writes one row per call.
    ONE_LOCATION_PUBLIC_LINK_HEARTBEAT = "30/minute"  # noqa: S105
    # UAT-only One Location nearby-presence simulation. The roster is a stable,
    # bounded sample, and these per-principal limits additionally bound polling,
    # check-in churn, and alias-based connection attempts. Shared enforcement
    # keeps the existing RATE_LIMIT_STORAGE_URI Redis-later seam.
    ONE_LOCATION_NEARBY_READ = "8/minute"  # noqa: S105

    ONE_LOCATION_NEARBY_WRITE = "6/minute"  # noqa: S105
    ONE_LOCATION_NEARBY_CONNECT = "10/minute"  # noqa: S105
    # Two ceilings, for two different attacks. The minute bound stops a tight
    # loop; the daily bound stops the patient walk -- rating forty venues over
    # an afternoon is the realistic way to move an average, and a per-minute
    # limit does nothing about it.
    ONE_LOCATION_PLACE_RATING_WRITE = "6/minute"  # noqa: S105
    ONE_LOCATION_PLACE_RATING_WRITE_DAILY = "40/day"  # noqa: S105
    ONE_LOCATION_PLACE_RATING_READ = "20/minute"  # noqa: S105
    # Provider-backed search/details incur external cost. Keep a separate,
    # comfortably interactive bucket so search cannot consume nearby roster or
    # check-in budgets while still bounding scripted abuse per signed owner.
    ONE_LOCATION_MAPS_PROVIDER = "30/minute"  # noqa: S105

    # Advisor directory (FINRA BrokerCheck proxy). Every miss is an upstream
    # call against a quota we own, so this stays bounded per principal. Paging
    # is served from the upstream's own ranking cache and is therefore cheap;
    # the limit is sized for browse-and-page, not for scraping the directory.
    ONE_ADVISORS_DIRECTORY_READ = "20/minute"  # noqa: S105

    # Insurance agent directory (Nationwide locator proxy). Same reasoning as
    # the advisor directory, and deliberately the same number: both are browsed
    # the same way from the same tab, and a caller allowed to page one of them
    # at this rate has no reason to be held to a different rate on the other.
    ONE_INSURANCE_AGENTS_DIRECTORY_READ = "20/minute"  # noqa: S105

    # Places directory (Google Places proxy) on the same Connect tab. One open
    # of a category is one provider call, and a reader flicking along the chip
    # rail spends one per chip, so this sits above the two registry directories
    # rather than beside them. It is still far below what scraping would need.
    ONE_PLACES_DIRECTORY_READ = "40/minute"  # noqa: S105

    # NWS Nearby Intelligence on the RIA clients screen. Deliberately tighter
    # than the Connect directories: the upstream rate-limits on
    # {api_key}:{client_ip} in process, and every Hushh caller reaches it from
    # this backend's egress address under one key, so its 60/min is the whole
    # surface's budget rather than one principal's. Most repeat queries are
    # served from the service-layer cache and never reach it at all; this bound
    # is what stops one principal from spending the shared allowance.
    RIA_NEARBY_DIRECTORY_READ = "20/minute"  # noqa: S105

    # Shortlisting is a local upsert with no upstream call, so it is bounded for
    # write hygiene rather than to protect a quota.
    RIA_NEARBY_SHORTLIST_WRITE = "30/minute"  # noqa: S105

    # The v4 net-worth lookup. Tighter again than the directory read, for two
    # reasons. Our registered consumer grant is 30 requests a minute for the
    # whole product, not per advisor. And a coordinate lookup costs two upstream
    # calls, because the consent receipt has to be minted before the search and
    # is spent whether or not the search succeeds.
    RIA_NEARBY_NETWORTH_READ = "10/minute"  # noqa: S105

    # Preference Subscription Fabric (PCHP RFC-002).
    # FABRIC_READ is the third-party-facing, monetizable subscriber read path;
    # it must be firmly bounded per principal so no brand can drain an owner's
    # data or flood the receipt ledger (SC-5 / CWE-400). Owner grant writes are
    # conservative; owner reads (list/verify) are cheap and higher-frequency.
    FABRIC_READ = "60/minute"  # noqa: S105 - subscriber read of granted fields
    FABRIC_GRANT_WRITE = "20/minute"  # noqa: S105 - owner create/revoke a grant
    FABRIC_OWNER_READ = "60/minute"  # noqa: S105 - owner list grants/receipts
    # Pairing-code lookup is the code-probe surface of the handshake; bound it
    # tightly (defense-in-depth on top of the CSPRNG code + 15-min TTL + the
    # sign-in requirement) so no authenticated caller can farm codes.
    FABRIC_REQUEST_LOOKUP = "20/minute"  # noqa: S105 - owner lookup of a pairing code
    PWM_WRITE = "30/minute"  # noqa: S105 - owner PUT/DELETE own PWM
    PWM_READ = "60/minute"  # noqa: S105 - owner GET own PWM

    # Calendar, per signed-in person. Display reads (pages, meeting files, follow-ups) and
    # time checks are generous: one screen asks several things at once, and a meeting can
    # read a dozen details, so those are widest. Changes are tighter: each is a person
    # pressing a button. A client stuck in a loop is stopped before it spends that
    # person's Google quota.
    CALENDAR_READ = "120/minute"  # noqa: S105
    CALENDAR_CHECK = "120/minute"  # noqa: S105
    CALENDAR_DETAIL_READ = "240/minute"  # noqa: S105
    CALENDAR_BRIEF = "30/minute"  # noqa: S105
    CALENDAR_WRITE = "30/minute"  # noqa: S105

    # Drive reads One makes in chat, per person and per chat. Reading a file and looking
    # one up both count, so no chat can spend the person's whole Google quota.
    DRIVE_CHAT_READ = "60/minute"  # noqa: S105
    DRIVE_CHAT_READ_ONE_CHAT = "20/minute"  # noqa: S105

    # Global fallback per IP
    GLOBAL_PER_IP = "100/minute"  # noqa: S105


@lru_cache(maxsize=32)
def _parsed_limit(limit_value: str) -> RateLimitItem:
    return parse(limit_value)


def consume_shared_rate_limit_budget(*, limit_value: str, scope: str, key: str) -> bool:
    """Consume a budget before FastAPI dependency work starts."""
    if not limiter.enabled:
        return True
    return bool(limiter.limiter.hit(_parsed_limit(limit_value), scope, key))


CALENDAR_RATE_LIMITED = {
    "code": "CALENDAR_RATE_LIMITED",
    "reason_code": "calendar_rate_limited",
    "message": "Too many Calendar requests. Try again in a minute.",
}


CALENDAR_NOT_COUNTED = {
    "code": "CALENDAR_UNAVAILABLE",
    "reason_code": "calendar_unavailable",
    "message": "Calendar isn't responding. Try again in a moment.",
}


def person_budget(scope: str, limit_value: str, identify: Callable[..., Any]) -> Callable[..., Any]:
    """A per-person ceiling on a Calendar route, as a route dependency.

    ``identify`` is the route's own sign-in dependency (FastAPI resolves it once per
    request), so the count is kept against the verified person (never an unverified
    token or a shared proxy address), a refused sign-in spends nothing, and the
    handler's signature stays as it is. One count covers every server.
    """

    async def spend(person: Any = Depends(identify)) -> None:
        from hushh_mcp.services.request_budget import BudgetUnavailable, within_budget

        user_id = person.get("user_id") if isinstance(person, dict) else person
        try:
            allowed = await within_budget(str(user_id), scope, limit=limit_value)
        except BudgetUnavailable:
            raise HTTPException(
                status_code=503,
                detail=dict(CALENDAR_NOT_COUNTED),
                headers={"Retry-After": "5", "Cache-Control": "private, no-store"},
            ) from None
        if not allowed:
            raise HTTPException(
                status_code=429,
                detail=dict(CALENDAR_RATE_LIMITED),
                headers={"Retry-After": "60", "Cache-Control": "private, no-store"},
            )

    return spend


async def admit_chat_turn(owner: str, chat: str) -> None:
    """Refuse a turn sent far faster than a person can type, before a model is called."""
    from hushh_mcp.services.request_budget import BudgetUnavailable, within_budget

    try:
        allowed = await within_budget(
            owner,
            "chat_turn",
            limit=RateLimits.CHAT_TURN,
            chat=chat,
            chat_limit=RateLimits.CHAT_TURN_ONE_CHAT,
        )
    except BudgetUnavailable:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "CHAT_UNAVAILABLE",
                "message": "One isn't responding. Try again in a moment.",
            },
            headers={"Retry-After": "5", "Cache-Control": "private, no-store"},
        ) from None
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail={
                "code": "CHAT_RATE_LIMITED",
                "message": "Too many messages at once. Try again in a minute.",
            },
            headers={"Retry-After": "60", "Cache-Control": "private, no-store"},
        )


def log_rate_limit_hit(request: Request, limit: str):
    """Log when rate limit is exceeded."""
    key = get_rate_limit_key(request)
    logger.warning(
        "Rate limit exceeded",
        extra={
            "key": key,
            "limit": limit,
            "path": request.url.path,
            "event_type": "rate_limit_exceeded",
        },
    )
