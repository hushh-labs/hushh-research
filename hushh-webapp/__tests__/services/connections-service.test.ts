import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));
vi.mock("@/lib/pkm/live-activity/live-activity-journal", () => ({ recordLiveActivity: vi.fn(), snapshotLiveActivityOwner: () => null }));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: { apiFetch: mockApiFetch },
}));

import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import {
  ConnectionsService,
  ConnectionsServiceRequestError,
} from "@/lib/services/connections-service";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ConnectionsService", () => {
  beforeEach(() => mockApiFetch.mockReset());

  it("keeps pending card references out of URLs and caches", async () => {
    const result = { id: "pending", incoming: true, scopes: false };
    mockApiFetch.mockResolvedValue(jsonResponse(result));
    const signal = new AbortController().signal;
    expect(await ConnectionsService.pendingCard({
      idToken: "token", personRef: "sealed", conversationId: "chat", signal,
    })).toEqual(result);
    expect(mockApiFetch).toHaveBeenCalledWith("/api/one/connections/requests/pending-card", {
      method: "GET", signal, cache: "no-store",
      headers: expect.objectContaining({
        Authorization: "Bearer token", "X-Connection-Person-Ref": "sealed",
        "X-Agent-Conversation-Id": "chat",
      }),
    });
  });

  it("sends network discovery, permission and visibility through the authenticated no-store API owner", async () => {
    mockApiFetch.mockResolvedValue(jsonResponse({ person: null, items: [], page: 2, hasMore: false }));
    await ConnectionsService.listNetwork({ idToken: "token", degree: 3, query: " A & B ", page: 2, includeSuggestions: true });
    const [href, options] = mockApiFetch.mock.calls[0];
    const params = new URL(href, "https://app.test").searchParams;
    expect(Object.fromEntries(params)).toEqual({ degree: "3", query: "A & B", page: "2", limit: "20", include_suggestions: "true" });
    expect(options).toMatchObject({ method: "GET", cache: "no-store", headers: { Authorization: "Bearer token" } });
    mockApiFetch.mockResolvedValue(jsonResponse({ shareConnectionList: true }));
    mockApiFetch.mockResolvedValue(jsonResponse({ detail: "Unavailable" }, 403));
    await expect(ConnectionsService.listNetwork({ idToken: "token", personRef: "private-person", page: 1 })).rejects.toMatchObject({ status: 403 });
  });

  it.each([
    {person:{userId:"different",relationship:"none"},request:null},
    {person:{userId:"target",relationship:"pending_outgoing"},request:null},
    {person:{userId:"target",relationship:"pending_outgoing"},request:{id:"r",direction:"incoming",status:"pending"}},
    {person:{userId:"target",relationship:"pending_incoming"},request:{id:5,direction:"incoming",status:"pending"}},
    {person:{userId:"target",relationship:"pending_incoming"},request:{id:"r",direction:"incoming",status:"accepted"}},
  ])("rejects mismatched or malformed current connection context",async(payload)=>{
    mockApiFetch.mockResolvedValue(jsonResponse(payload));
    await expect(ConnectionsService.getPersonContext({idToken:"token",counterpartUserId:"target"})).rejects.toThrow("could not be verified");
  });

  it("reads participant context with Firebase authentication without gaining Location authority",async()=>{
    const payload = {person:{userId:"target",publicPersonRef:"public-target",relationship:"none",displayName:"Synthetic",photoUrl:null,email:null},request:{id:"r",direction:"outgoing",status:"accepted"}};
    mockApiFetch.mockResolvedValue(jsonResponse(payload));
    expect(await ConnectionsService.getPersonContext({idToken:"token",counterpartUserId:"target"})).toEqual(payload);
    expect(mockApiFetch).toHaveBeenCalledWith("/api/one/connections/target/context",expect.objectContaining({method:"GET",cache:"no-store",headers:expect.objectContaining({Authorization:"Bearer token"})}));
  });

  it("surfaces a safe FastAPI detail message for contact-sync failures", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse(
        {
          detail: {
            code: "CONTACT_SYNC_RATE_LIMITED",
            message: "Contact sync is temporarily limited. Try again later.",
            internal_context: { lookup_hash: "must-not-leak" },
          },
        },
        429,
      ),
    );

    const error = await ConnectionsService.syncContacts({
      idToken: "tok",
      lookups: [],
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConnectionsServiceRequestError);
    expect(error).toMatchObject({
      status: 429,
      message: "Contact sync is temporarily limited. Try again later.",
    });
  });

  it("accepts string FastAPI detail without serializing object details", async () => {
    mockApiFetch
      .mockResolvedValueOnce(
        jsonResponse({ detail: "Verify your phone before syncing contacts." }, 403),
      )
      .mockResolvedValueOnce(
        jsonResponse({ detail: { code: "SCHEMA_NOT_READY" } }, 503),
      );

    await expect(
      ConnectionsService.syncContacts({ idToken: "tok", lookups: [] }),
    ).rejects.toThrow("Verify your phone before syncing contacts.");
    await expect(
      ConnectionsService.syncContacts({ idToken: "tok", lookups: [] }),
    ).rejects.toThrow("Request failed (503)");
  });

  it("preserves legacy error priority over FastAPI detail", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse(
        {
          error: "Legacy service message.",
          detail: { message: "Lower-priority detail." },
        },
        503,
      ),
    );

    await expect(
      ConnectionsService.syncContacts({ idToken: "tok", lookups: [] }),
    ).rejects.toThrow("Legacy service message.");
  });

  it("syncContacts sends one opaque, bounded lookup batch", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        checkedLookupCount: 1,
        indeterminateLookupIds: [],
        items: [
          {
            lookupId: "lookup_1",
            userId: "u2",
            displayName: "Bo",
            photoUrl: null,
            outcome: "auto_connected",
            hash: "server-must-not-echo-this",
            last4: "0101",
          },
        ],
      }),
    );

    const controller = new AbortController();
    const result = await ConnectionsService.syncContacts({
      idToken: "tok",
      signal: controller.signal,
      lookups: [
        {
          lookupId: "lookup_1",
          hash: "a".repeat(64),
          last4: "0101",
        },
      ],
    });

    const [path, opts] = mockApiFetch.mock.calls[0];
    expect(path).toBe("/api/one/connections/contact-sync");
    expect(opts.signal).toBe(controller.signal);
    expect(JSON.parse(opts.body as string)).toEqual({
      lookups: [
        {
          lookup_id: "lookup_1",
          hash: "a".repeat(64),
          last4: "0101",
        },
      ],
    });
    expect(result.matches[0]).toMatchObject({
      userId: "u2",
      outcome: "auto_connected",
    });
    expect(result.indeterminateLookupIds).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("0101");
    expect(JSON.stringify(result)).not.toContain("server-must-not-echo-this");
  });

  it("rejects oversized contact batches before making a request", async () => {
    await expect(
      ConnectionsService.syncContacts({
        idToken: "tok",
        lookups: Array.from({ length: 1001 }, (_, index) => ({
          lookupId: `lookup_${index}`,
          hash: "a".repeat(64),
          last4: "0101",
        })),
      }),
    ).rejects.toThrow("at most 1000");
    expect(mockApiFetch).not.toHaveBeenCalled();
  });

  it("rejects missing or malformed indeterminate lookup ids instead of implying unmatched", async () => {
    mockApiFetch
      .mockResolvedValueOnce(jsonResponse({ items: [], checkedLookupCount: 1 }))
      .mockResolvedValueOnce(
        jsonResponse({
          items: [],
          checkedLookupCount: 1,
          indeterminateLookupIds: "lookup_1",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [],
          checkedLookupCount: 1,
          indeterminateLookupIds: ["lookup_1", "lookup_1"],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [],
          checkedLookupCount: 1,
          indeterminateLookupIds: ["unexpected"],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [
            {
              lookupId: "lookup_1",
              userId: "u2",
              outcome: "auto_connected",
            },
          ],
          checkedLookupCount: 1,
          indeterminateLookupIds: ["lookup_1"],
        }),
      );
    const lookup = { lookupId: "lookup_1", hash: "a".repeat(64), last4: "0101" };

    for (let index = 0; index < 5; index += 1) {
      await expect(
        ConnectionsService.syncContacts({ idToken: "tok", lookups: [lookup] }),
      ).rejects.toThrow("incomplete response");
    }
  });

  it("returns unique expected indeterminate lookup ids", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        items: [],
        checkedLookupCount: 2,
        indeterminateLookupIds: ["lookup_2"],
      }),
    );

    const result = await ConnectionsService.syncContacts({
      idToken: "tok",
      lookups: [
        { lookupId: "lookup_1", hash: "a".repeat(64), last4: "0101" },
        { lookupId: "lookup_2", hash: "b".repeat(64), last4: "0202" },
      ],
    });

    expect(result).toMatchObject({
      matches: [],
      indeterminateLookupIds: ["lookup_2"],
    });
  });

  it.each(["bo", "b", "bo+tag@", "BO@EXAMPLE", "+91 (98765) 43210", "98765"])(
    "searchDirectory preserves query %s and authentication",
    async (query) => {
      mockApiFetch.mockResolvedValue(
        jsonResponse({ items: [{ userId: "u2", displayName: "Bo", photoUrl: null, email: null, relationship: "none" }], page: 1, hasMore: false }),
      );
      const out = await ConnectionsService.searchDirectory({ idToken: "tok", query, page: 1 });
      const [path, opts] = mockApiFetch.mock.calls[0];
      expect(path).toContain("/api/one/connections/directory");
      expect(new URL(path, "https://example.test").searchParams.get("query")).toBe(query);
      expect(new URL(path, "https://example.test").searchParams.has("name_only")).toBe(false);
      expect((opts.headers as Record<string, string>).Authorization).toBe("Bearer tok");
      expect(out.items[0].userId).toBe("u2");
    },
  );

  describe("directory identities", () => {
    const ownerId = "acct_0123456789abcdef0123456789abcdef";
    beforeEach(() => publishValidatedAuthSessionPrincipal({ ownerId, firebaseUid: "me", accountGeneration: 1 }));
    afterEach(() => publishValidatedAuthSessionPrincipal(null));

    it("filters both viewer identifiers, keeps server order and distinguishes namesakes by public profile", async () => {
      const first = { userId: "a", displayName: "Sharukhan", publicPersonRef: "00000000-1111-4222-8333-444444aaa111" };
      const second = { userId: "b", displayName: "Sharu Khan", publicPersonRef: "00000000-1111-4222-8333-444444bbb222" };
      mockApiFetch.mockResolvedValue(jsonResponse({
        items: [{ userId: ownerId }, first, { userId: "me" }, first, second],
      }));
      const page = await ConnectionsService.searchDirectory({ idToken: "tok" });
      expect(page.items).toEqual([
        { ...first, profileHint: "Profile · AAA111" },
        { ...second, profileHint: "Profile · BBB222" },
      ]);
    });

    it("never falls back to an account or contact identifier for missing public profiles", async () => {
      const shared = { displayName: "Sam", email: "private@example.test", profileHint: "private@example.test" };
      mockApiFetch.mockResolvedValue(jsonResponse({
        items: [{ ...shared, userId: "a" }, { ...shared, userId: "b" }],
      }));
      const page = await ConnectionsService.searchDirectory({ idToken: "tok" });
      expect(page.items.map(person => person.profileHint)).toEqual(["Match 1 of 2", "Match 2 of 2"]);
    });

    it.each([ownerId, " me "])("rejects direct requests to the viewer before POST (%s)", async addresseeUserId => {
      await expect(ConnectionsService.sendRequest({ idToken: "tok", addresseeUserId }))
        .rejects.toMatchObject({ status: 422 });
      expect(mockApiFetch).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["Priya", { nameOnly: true }, "name_only"],
    ["priya@example.test", { mailOnly: true }, "mail_only"],
  ] as const)("sends the directory filter for %s before pagination", async (query, filter, key) => {
    mockApiFetch.mockResolvedValue(jsonResponse({ items: [], page: 1, hasMore: false }));
    await ConnectionsService.searchDirectory({ idToken: "tok", query, ...filter });
    const [path] = mockApiFetch.mock.calls[0];
    expect(new URL(path, "https://example.test").searchParams.get(key)).toBe("true");
  });

  it("sends the typed search mode with the original directory query", async () => {
    mockApiFetch.mockResolvedValue(jsonResponse({ items: [], page: 2, hasMore: false }));
    await ConnectionsService.searchDirectory({ idToken: "tok", query: "Sharu  K", typedSearch: true, page: 2 });
    const [path] = mockApiFetch.mock.calls[0];
    const params = new URL(path, "https://example.test").searchParams;
    expect(params.get("typed_search")).toBe("true");
    expect(params.get("query")).toBe("Sharu  K");
    expect(params.get("page")).toBe("2");
  });

  it("sendRequest POSTs the addressee id", async () => {
    mockApiFetch.mockResolvedValue(jsonResponse({ request: { id: "r1" } }));
    await ConnectionsService.sendRequest({ idToken: "tok", addresseeUserId: "u2" });
    const [path, opts] = mockApiFetch.mock.calls[0];
    expect(path).toBe("/api/one/connections/requests");
    expect(opts.method).toBe("POST");
    expect(JSON.parse(opts.body as string)).toEqual({
      addressee_user_id: "u2",
      message: undefined,
      requested_scope_handles: [],
      offered_scope_handles: [],
    });
  });

  it("getVoicePreferences GETs the standing scope-sharing default", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        preferences: { shareScopesFromLastRequest: false, updatedAt: null },
      }),
    );
    const out = await ConnectionsService.getVoicePreferences({ idToken: "tok" });
    const [path, opts] = mockApiFetch.mock.calls[0];
    expect(path).toBe("/api/one/connect/voice-preferences");
    expect(opts.method).toBe("GET");
    expect(out).toEqual({ shareScopesFromLastRequest: false, updatedAt: null });
  });

  it("updateVoicePreferences PATCHes the scope-sharing default", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        preferences: {
          shareScopesFromLastRequest: true,
          updatedAt: "2026-08-26T09:00:00.000Z",
        },
      }),
    );
    await ConnectionsService.updateVoicePreferences({
      idToken: "tok",
      shareScopesFromLastRequest: true,
    });
    const [path, opts] = mockApiFetch.mock.calls[0];
    expect(path).toBe("/api/one/connect/voice-preferences");
    expect(opts.method).toBe("PATCH");
    expect(JSON.parse(opts.body as string)).toEqual({
      share_scopes_from_last_request: true,
    });
  });

  it("accept POSTs to the accept endpoint", async () => {
    mockApiFetch.mockResolvedValue(jsonResponse({ result: { status: "accepted" } }));
    await ConnectionsService.accept({ idToken: "tok", requestId: "r1" });
    const [path, opts] = mockApiFetch.mock.calls[0];
    expect(path).toBe("/api/one/connections/requests/r1/accept");
    expect(opts.method).toBe("POST");
    expect(opts.body).toBeUndefined();
  });

  it("cancel POSTs to the request cancellation endpoint", async () => {
    mockApiFetch.mockResolvedValue(jsonResponse({ result: { status: "cancelled" } }));

    await ConnectionsService.cancel({ idToken: "tok", requestId: "r1" });

    const [path, opts] = mockApiFetch.mock.calls[0];
    expect(path).toBe("/api/one/connections/requests/r1/cancel");
    expect(opts.method).toBe("POST");
    expect((opts.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("loads counterpart-requestable and viewer-offerable scope catalogs", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        counterpartUserId: "u2",
        items: [{ handle: "scp-u2", label: "RIA Picks", description: "Picks" }],
        offerableItems: [{ handle: "scp-u1", label: "RIA Picks", description: "Picks" }],
      }),
    );

    const catalog = await ConnectionsService.getScopeCatalog({ idToken: "tok", counterpartUserId: "u2" });

    expect(mockApiFetch.mock.calls[0][0]).toBe("/api/one/connections/u2/scope-catalog");
    expect(catalog.items[0].handle).toBe("scp-u2");
    expect(catalog.offerableItems[0].handle).toBe("scp-u1");
  });

  it("searches a connected person's discoverable information scopes", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        counterpartUserId: "u2",
        items: [{ scope: "attr.financial.holdings", label: "Holdings", domain: "financial", path: "holdings", wildcard: false, match_reason: "substring_match" }],
      }),
    );

    const catalog = await ConnectionsService.searchInformationScopes({
      idToken: "tok",
      counterpartUserId: "u2",
      query: "holding",
    });

    expect(mockApiFetch.mock.calls[0][0]).toBe(
      "/api/one/connections/u2/information-scopes?query=holding",
    );
    expect(catalog.items[0].scope).toBe("attr.financial.holdings");
  });

  it("sends both explicit scope selections when accepting a scoped request", async () => {
    mockApiFetch.mockResolvedValue(jsonResponse({ result: { status: "accepted" } }));

    await ConnectionsService.accept({
      idToken: "tok",
      requestId: "r1",
      selectedRequestedScopeHandles: ["scp-ria"],
      selectedOfferedScopeHandles: [],
    });

    const [, opts] = mockApiFetch.mock.calls[0];
    expect(JSON.parse(opts.body as string)).toEqual({
      selected_requested_scope_handles: ["scp-ria"],
      selected_offered_scope_handles: [],
    });
  });

  it("linkCircleInvite POSTs the peer id", async () => {
    mockApiFetch.mockResolvedValue(jsonResponse({ result: { status: "connected" } }));
    await ConnectionsService.linkCircleInvite({ idToken: "tok", peerUserId: "u2" });
    const [path, opts] = mockApiFetch.mock.calls[0];
    expect(path).toBe("/api/one/connections/link-circle-invite");
    expect(opts.method).toBe("POST");
    expect((opts.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(JSON.parse(opts.body as string)).toEqual({ peer_user_id: "u2" });
  });

  it("preserves Circle provenance returned by the connection list", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        items: [
          {
            connectionId: "c1",
            userId: "u2",
            displayName: "Bo",
            photoUrl: null,
            createdAt: "2026-07-24T00:00:00Z",
            connectionKind: "circle",
            circleIds: ["circle-1"],
            circleNames: ["Family"],
            canRemoveDirect: false,
          },
        ],
      }),
    );

    const items = await ConnectionsService.listConnections({ idToken: "tok" });

    expect(items[0]).toMatchObject({
      connectionKind: "circle",
      circleNames: ["Family"],
      canRemoveDirect: false,
    });
  });

  it("loads a bounded, audience-filtered connection page", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        items: [{ connectionId: "c51", userId: "u51", displayName: "Same", connectedFromContacts: true }],
        page: 2,
        hasMore: true,
        totalCount: 5000,
        audience: "ria",
      }),
    );

    const result = await ConnectionsService.listConnectionsPage({
      idToken: "tok",
      page: 2,
      limit: 50,
      query: "same",
      audience: "ria",
    });

    expect(mockApiFetch.mock.calls[0][0]).toBe(
      "/api/one/connections?page=2&limit=50&audience=ria&query=same",
    );
    expect(result).toMatchObject({ page: 2, hasMore: true, totalCount: 5000 });
    expect(result.items[0]).toMatchObject({
      userId: "u51",
      connectedFromContacts: true,
    });
  });

  it("does not turn a malformed source page into an empty memory snapshot", async () => {
    mockApiFetch
      .mockResolvedValueOnce(jsonResponse({ items: [], page: 1, hasMore: false, audience: "all" }))
      .mockResolvedValueOnce(jsonResponse({ items: "invalid", page: 1, hasMore: false, totalCount: 0, audience: "all" }));
    await expect(ConnectionsService.listConnectionsPage({ idToken: "tok", audience: "all", sourceRead: true }))
      .rejects.toThrow("could not be verified");
    await expect(ConnectionsService.listConnectionsPage({ idToken: "tok", audience: "all", sourceRead: true }))
      .rejects.toThrow("could not be verified");
  });

  it("prefers canonical Circle objects after direct removal", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        result: {
          removed: 1,
          stillConnected: true,
          connectionKind: "circle",
          circles: [{ id: "circle-1", name: "Family" }],
          circleIds: ["stale-circle"],
          circleNames: ["Stale name"],
          canRemoveDirect: false,
        },
      }),
    );

    const result = await ConnectionsService.removeConnection({
      idToken: "tok",
      connectionId: "connection-1",
    });

    expect(mockApiFetch).toHaveBeenCalledWith(
      "/api/one/connections/connection-1",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(result.stillConnected).toBe(true);
    expect(result.circleNames).toEqual(["Family"]);
    expect(result.circleIds).toEqual(["circle-1"]);
    expect(result.circles).toEqual([{ id: "circle-1", name: "Family" }]);
  });

  it("falls back to legacy parallel Circle arrays for old servers", async () => {
    mockApiFetch.mockResolvedValue(
      jsonResponse({
        result: {
          removed: 1,
          stillConnected: true,
          connectionKind: "circle",
          circleIds: ["circle-legacy"],
          circleNames: ["Legacy Family"],
          canRemoveDirect: false,
        },
      }),
    );

    const result = await ConnectionsService.removeConnection({
      idToken: "tok",
      connectionId: "connection-1",
    });

    expect(result.circles).toEqual([
      { id: "circle-legacy", name: "Legacy Family" },
    ]);
  });
});
