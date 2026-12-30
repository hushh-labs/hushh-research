import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockApiFetch, mockCacheSet } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
  mockCacheSet: vi.fn(),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: { apiFetch: mockApiFetch },
}));

// Cache mocks — keeps each test hermetic; listEntries hits the cache path.
vi.mock("@/lib/services/cache-service", () => ({
  CacheService: {
    getInstance: vi.fn(() => ({ get: vi.fn(() => undefined), peek: vi.fn(), set: mockCacheSet })),
  },
  CACHE_KEYS: {
    CONSENT_CENTER_LIST: (...a: unknown[]) => `list:${a.join(":")}`,
    CONSENT_CENTER_PREVIEW: (...a: unknown[]) => `preview:${a.join(":")}`,
    CONSENT_CENTER: (...a: unknown[]) => `center:${a.join(":")}`,
    CONSENT_CENTER_SUMMARY: (...a: unknown[]) => `summary:${a.join(":")}`,
  },
  CACHE_TTL: { SHORT: 60_000 },
}));

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: { onConsentMutated: vi.fn() },
}));

import { ConsentCenterService } from "@/lib/services/consent-center-service";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { noteConsentMutated } from "@/lib/cache/consent-read-after-write";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ConsentCenterService actorless One routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["summary", "locked"], ["summary", "unchanged"], ["list", "unchanged"],
    ["summary", "mutated"], ["list", "mutated"],
    ["summary", "signed-out"], ["list", "signed-out"],
  ] as const)("preserves a slow %s response and caches only its current %s scope", async (kind, state) => {
    publishValidatedAuthSessionOwner("test-owner");
    let finish!: (value: Response) => void;
    mockApiFetch.mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }));
    const payload = kind === "summary" ? { counts: { pending: 1 }, extra: "preserved" }
      : { items: [], total: 0, page: 1, limit: 20, has_more: false, extra: "preserved" };
    const options = { idToken: "tok", userId: `slow-${kind}`, force: true };
    if (state === "mutated") noteConsentMutated(options.userId, 12345);
    const pending = kind === "summary" ? ConsentCenterService.getSummary(options)
      : ConsentCenterService.listEntries({ ...options, surface: "pending" });
    if (state === "mutated") noteConsentMutated(options.userId, 12345);
    if (state === "locked") advanceVaultSessionEpoch();
    if (state === "signed-out") publishValidatedAuthSessionOwner(null);
    if (kind === "summary") {
      const { isEffectCurrent } = mockApiFetch.mock.calls[0][1];
      expect(isEffectCurrent()).toBe(state === "mutated" || state === "unchanged");
    }
    finish(jsonResponse(payload));
    await expect(pending).resolves.toEqual(payload);
    if (state === "unchanged") expect(mockCacheSet).toHaveBeenCalled();
    else expect(mockCacheSet).not.toHaveBeenCalled();
    publishValidatedAuthSessionOwner("test-owner");
  });

  it("clears history without sending an owner, and refreshes only after success", async () => {
    mockApiFetch.mockResolvedValueOnce(jsonResponse({ detail: "no" }, 503));
    const clear = () => ConsentCenterService.clearHistory({ idToken: "tok", userId: "user-1" });
    await expect(clear()).rejects.toThrow();
    expect(CacheSyncService.onConsentMutated).not.toHaveBeenCalled();
    mockApiFetch.mockResolvedValueOnce(jsonResponse({ cleared_at: "2026-12-01T00:00:00Z" }));
    await clear();
    expect(mockApiFetch).toHaveBeenLastCalledWith("/api/consent/history/clear", {
      method: "POST",
      headers: { Authorization: "Bearer tok" },
    });
    expect(CacheSyncService.onConsentMutated).toHaveBeenCalledWith("user-1");
  });

  it("requests the isolated Sent documents projection without RIA compatibility", async () => {
    mockApiFetch.mockResolvedValueOnce(jsonResponse({ items: [], total: 0, page: 1, limit: 20, has_more: false }));
    await ConsentCenterService.listEntries({ idToken: "tok", userId: "u-1", surface: "pending", requestView: "sent" });
    const [url] = mockApiFetch.mock.calls[0];
    expect(url).toContain("request_view=sent");
    expect(url).not.toContain("actor=ria");
  });

  it("loads One summary without emitting actor=investor", async () => {
    mockApiFetch.mockResolvedValueOnce(
      jsonResponse({
        user_id: "u-1",
        actor: "investor",
        mode: "consents",
        counts: {
          pending: 0,
          active: 0,
          previous: 0,
          relationships: 0,
          self_activity: 0,
        },
        generated_at: "2026-06-17T00:00:00.000Z",
      }),
    );

    await ConsentCenterService.getSummary({
      idToken: "tok",
      userId: "u-1",
      mode: "consents",
    });

    expect(mockApiFetch).toHaveBeenCalledWith(
      "/api/consent/center/summary?mode=consents",
      expect.objectContaining({
        method: "GET",
        headers: {
          Authorization: "Bearer tok",
        },
      }),
    );
  });

  it("loads One lists without emitting actor=investor", async () => {
    mockApiFetch.mockResolvedValueOnce(listResponse([]));

    await ConsentCenterService.listEntries({
      idToken: "tok",
      userId: "u-1",
      mode: "consents",
      surface: "pending",
      page: 1,
      limit: 20,
    });

    expect(mockApiFetch).toHaveBeenCalledWith(
      "/api/consent/center/list?mode=consents&surface=pending&page=1&limit=20",
      expect.objectContaining({
        method: "GET",
        headers: {
          Authorization: "Bearer tok",
        },
      }),
    );
  });

  it("preserves grouped consent history trails from the paged list", async () => {
    mockApiFetch.mockResolvedValueOnce(
      jsonResponse({
        user_id: "u-1",
        actor: "investor",
        mode: "consents",
        surface: "previous",
        query: "",
        page: 1,
        limit: 20,
        total: 1,
        has_more: false,
        items: [
          {
            id: "identifier:developer|developer:google_ads|user_123",
            kind: "history",
            status: "approved",
            action: "CONSENT_GRANTED",
            counterpart_type: "developer",
            counterpart_id: "developer:google_ads",
            identifier_key: "developer|developer:google_ads|user_123",
            trail_count: 2,
            event_count: 3,
            consent_trails: [
              {
                id: "trail:shopping",
                scope: "attr.shopping.receipts_memory.*",
                event_count: 2,
                events: [
                  {
                    id: "evt_latest",
                    request_id: "req_latest",
                    status: "approved",
                    action: "CONSENT_GRANTED",
                    scope: "attr.shopping.receipts_memory.*",
                    issued_at: 300,
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const { items } = await ConsentCenterService.listEntries({
      idToken: "tok",
      userId: "u-1",
      mode: "consents",
      surface: "previous",
      page: 1,
      limit: 20,
    });

    expect(items).toHaveLength(1);
    expect(items[0]!.trail_count).toBe(2);
    expect(items[0]!.event_count).toBe(3);
    expect(items[0]!.consent_trails?.[0]?.events?.[0]?.request_id).toBe(
      "req_latest",
    );
  });

  it("keeps RIA summary explicitly actor-scoped", async () => {
    mockApiFetch.mockResolvedValueOnce(
      jsonResponse({
        user_id: "u-1",
        actor: "ria",
        mode: "consents",
        counts: {
          pending: 0,
          active: 0,
          previous: 0,
          relationships: 0,
          self_activity: 0,
        },
        generated_at: "2026-06-17T00:00:00.000Z",
      }),
    );

    await ConsentCenterService.getSummary({
      idToken: "tok",
      userId: "u-1",
      actor: "ria",
      mode: "consents",
    });

    expect(mockApiFetch).toHaveBeenCalledWith(
      "/api/consent/center/summary?mode=consents&actor=ria",
      expect.any(Object),
    );
  });
});

describe("ConsentCenterService.lookupPendingRequests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves canonical pending consent requests by request id", async () => {
    mockApiFetch.mockResolvedValueOnce(
      jsonResponse({
        items: [
          {
            request_id: "req_email_scope",
            requester_label: "One",
            scope: "attr.travel.preferences.seat.*",
            metadata: {
              request_source: "one_email_kyc_v1",
              connector_public_key: "public-key",
            },
          },
        ],
        missing_request_ids: ["missing_scope"],
      }),
    );

    const result = await ConsentCenterService.lookupPendingRequests({
      vaultOwnerToken: "vault-token",
      userId: "user-1",
      requestIds: ["req_email_scope", " ", "req_email_scope", "missing_scope"],
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.scope).toBe("attr.travel.preferences.seat.*");
    expect(result.missing_request_ids).toEqual(["missing_scope"]);
    expect(mockApiFetch).toHaveBeenCalledWith(
      "/api/consent/pending/lookup?userId=user-1&request_id=req_email_scope&request_id=missing_scope",
      expect.objectContaining({
        method: "GET",
        headers: {
          Authorization: "Bearer vault-token",
        },
      }),
    );
  });

  it("does not call the API when no request ids are present", async () => {
    const result = await ConsentCenterService.lookupPendingRequests({
      vaultOwnerToken: "vault-token",
      userId: "user-1",
      requestIds: ["", "  "],
    });

    expect(result).toEqual({ items: [], missing_request_ids: [] });
    expect(mockApiFetch).not.toHaveBeenCalled();
  });
});

// ── Override-precedence proof ─────────────────────────────────────────────────
// Uses listEntries because it pipes every item through normalizeConsentEntry.

function listResponse(items: unknown[]): Response {
  return jsonResponse({
    user_id: "u-1",
    actor: "investor",
    mode: "consents",
    surface: "active",
    query: "",
    page: 1,
    limit: 20,
    total: items.length,
    has_more: false,
    items,
  });
}

describe("normalizeConsentEntry — local-override precedence matrix", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("active: false overrides granted: true — system path never promotes status", async () => {
    // Without the override matrix normalizeConsentResponse({ active: false,
    // granted: true }) returns { isGranted: true }, which promotes status to
    // "approved".  The override matrix must short-circuit that path.
    mockApiFetch.mockResolvedValueOnce(
      listResponse([
        {
          id: "e1",
          kind: "incoming_request",
          status: "pending",
          active: false,
          granted: true, // explicit revocation vs system grant
          action: "deny",
          counterpart_type: "ria",
        },
      ]),
    );

    const { items } = await ConsentCenterService.listEntries({
      idToken: "tok",
      userId: "u-1",
      surface: "active",
    });

    expect(items[0]!.active).toBe(false);
    expect(items[0]!.status).toBe("pending"); // NOT promoted to "approved"
  });

  it("active: true on active_grant promotes status to 'active' immediately", async () => {
    mockApiFetch.mockResolvedValueOnce(
      listResponse([
        {
          id: "e2",
          kind: "active_grant",
          status: "pending",
          active: true,
          action: "approve",
          counterpart_type: "ria",
        },
      ]),
    );

    const { items } = await ConsentCenterService.listEntries({
      idToken: "tok",
      userId: "u-1",
      surface: "active",
    });

    expect(items[0]!.active).toBe(true);
    expect(items[0]!.status).toBe("active"); // promoted via override, not normalization
  });

  it("active: true on non-grant entry promotes status to 'approved'", async () => {
    mockApiFetch.mockResolvedValueOnce(
      listResponse([
        {
          id: "e3",
          kind: "incoming_request",
          status: "pending",
          active: true,
          action: "approve",
          counterpart_type: "ria",
        },
      ]),
    );

    const { items } = await ConsentCenterService.listEntries({
      idToken: "tok",
      userId: "u-1",
      surface: "active",
    });

    expect(items[0]!.status).toBe("approved");
  });

  it("active: true preserves already-canonical status unchanged", async () => {
    mockApiFetch.mockResolvedValueOnce(
      listResponse([
        {
          id: "e4",
          kind: "active_grant",
          status: "granted",
          active: true,
          action: "approve",
          counterpart_type: "ria",
        },
      ]),
    );

    const { items } = await ConsentCenterService.listEntries({
      idToken: "tok",
      userId: "u-1",
      surface: "active",
    });

    expect(items[0]!.status).toBe("granted"); // already canonical — unchanged
  });

  it("active: undefined falls through to existing normalizeConsentResponse path without promotion", async () => {
    // When active is absent the override matrix is skipped entirely and
    // normalizeConsentEntry calls normalizeConsentResponse with
    // { active: undefined, ... } as an own-property object.  The integrity
    // guard inside normalizeConsentResponse fires because
    //   own("active") && typeof undefined !== "boolean"
    // evaluates to true, returning DENY_STATE (isGranted: false).
    // The entry is returned unchanged — status stays "pending".
    mockApiFetch.mockResolvedValueOnce(
      listResponse([
        {
          id: "e5",
          kind: "active_grant",
          status: "pending",
          granted: true, // no active field — falls through
          action: "approve",
          counterpart_type: "ria",
        },
      ]),
    );

    const { items } = await ConsentCenterService.listEntries({
      idToken: "tok",
      userId: "u-1",
      surface: "active",
    });

    // The integrity guard in normalizeConsentResponse rejects the
    // { active: undefined } own-property shape, so isGranted stays false
    // and the status is NOT promoted.  This is the current contract.
    expect(items[0]!.status).toBe("pending");
  });

  it("coalesces concurrent cold getSummary requests into a single network flight", async () => {
    let resolveFetch!: (value: Response) => void;
    mockApiFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const first = ConsentCenterService.getSummary({
      idToken: "tok",
      userId: "u-coalesce",
      mode: "consents",
    });
    const second = ConsentCenterService.getSummary({
      idToken: "tok",
      userId: "u-coalesce",
      mode: "consents",
    });

    await vi.waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(1));
    resolveFetch({
      ok: true,
      status: 200,
      json: async () => ({
        actor: "investor",
        mode: "consents",
        counts: { pending: 2, active: 1, previous: 0 },
      }),
    } as unknown as Response);

    const [a, b] = await Promise.all([first, second]);
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
    expect(a.counts.pending).toBe(2);
    expect(b.counts.pending).toBe(2);
  });
});
// ── End override-precedence proof ─────────────────────────────────────────────
