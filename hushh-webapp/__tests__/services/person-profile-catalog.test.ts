import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiService } from "@/lib/services/api-service";
import { mergePersonScopePage, PersonProfileService, PersonProfileNotFoundError, InformationRequestAlreadyPendingError, type ViewerPersonProfile } from "@/lib/services/person-profile-service";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch: vi.fn() } }));

function page(number: number, revision = "a".repeat(64)): ViewerPersonProfile {
  return {
    personRef: "fixture-person", displayName: "Fixture Person", photoUrl: null, verifiedRole: null,
    relationship: { status: "none", connectionId: null, connectedAt: null, requestId: null },
    grants: [], requestHistory: [],
    requestableScopes: [{ scopeRef: `field-${number}`, label: "Test field", description: null, domain: "professional", sensitivity: null, wildcard: false }],
    scopeCatalog: { page: number, nextPage: number + 1, hasMore: true, limit: 100, totalCount: 601,
      catalogRevision: revision, paginationReset: false, domains: [{ domain: "professional", count: 601 }] },
  };
}

describe("recipient-bound catalog pages", () => {
  it("reports a refused duplicate without treating it as a successful information request", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          detail: {
            code: "INFORMATION_REQUEST_ALREADY_PENDING",
            message: "This request is already waiting for a response.",
          },
        }),
        { status: 409 },
      ),
    );
    await expect(
      PersonProfileService.createInformationRequest({
        personRef: "fixture-person",
        scopeRefs: ["opaque"],
        purpose: "Synthetic test",
        durationSeconds: 86400,
        connectorKeyId: "synthetic",
        idempotencyKey: "synthetic-idempotency",
        vaultOwnerToken: "synthetic-token",
      }),
    ).rejects.toBeInstanceOf(InformationRequestAlreadyPendingError);
  });
  beforeEach(() => vi.clearAllMocks());

  it.each([undefined, false, true])("serializes duplicate protection only when Messages explicitly opts in (%s)", async (preventPendingDuplicate) => {
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ personRef: "fixture-person", bundleId: "synthetic" })));
    await PersonProfileService.createInformationRequest({ personRef: "fixture-person", scopeRefs: ["opaque"], purpose: "Synthetic test",
      durationSeconds: 86400, connectorKeyId: "synthetic", idempotencyKey: "synthetic-idempotency", vaultOwnerToken: "synthetic-token", preventPendingDuplicate });
    const input = vi.mocked(ApiService.apiFetch).mock.calls.at(-1)![1]!;
    expect(JSON.parse(String(input.body)).prevent_pending_duplicate).toBe(preventPendingDuplicate === true ? true : undefined);
  });

  it("merges consecutive pages without duplicate fields", () => {
    const next = page(2);
    next.requestableScopes.push(page(1).requestableScopes[0]!);
    expect(mergePersonScopePage(page(1), next).requestableScopes.map(item => item.scopeRef)).toEqual(["field-1", "field-2"]);
  });

  it("replaces stale eligibility when the catalog revision changes", () => {
    const next = page(1, "b".repeat(64));
    next.scopeCatalog!.paginationReset = true;
    expect(mergePersonScopePage(page(2), next)).toBe(next);
  });

  it("rejects wrong-person and out-of-order pages", () => {
    expect(() => mergePersonScopePage(page(1), { ...page(2), personRef: "other-person" })).toThrow(/person/);
    expect(() => mergePersonScopePage(page(1), page(3))).toThrow(/changed/);
  });

  it("binds displayed prices to exact selection and rejects altered money", async () => {
    const input = { personRef: "fixture-person", scopeRefs: ["field-1"], durationSeconds: 3600, vaultOwnerToken: "fixture-token" };
    const price = { version: 1, ...input, currency: "USD", coinsPerDollar: 100,
      items: [{scopeRef:"field-1",label:"Role",amountCoins:24}], totalCoins:24, availableCoins:50, shortfallCoins:0,binding:"a".repeat(64) };
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(price)));
    expect((await PersonProfileService.informationRequestPrice(input)).totalCoins).toBe(24);
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({...price,totalCoins:1})));
    await expect(PersonProfileService.informationRequestPrice(input)).rejects.toThrow(/verified/);
  });

  it("forwards pagination and filters through the existing endpoint", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(new Response(JSON.stringify(page(2))));
    await PersonProfileService.getViewer("fixture-person", "fixture-token", { page: 2, revision: "a".repeat(64), domain: "professional", query: "test employer" });
    const url = String(vi.mocked(ApiService.apiFetch).mock.calls[0]![0]);
    const query = new URL(url, "https://example.test").searchParams;
    expect(query.get("catalog_page")).toBe("2");
    expect(query.get("catalog_revision")).toBe("a".repeat(64));
    expect(query.get("catalog_domain")).toBe("professional");
    expect(query.get("catalog_query")).toBe("test employer");
    expect(vi.mocked(ApiService.apiFetch).mock.calls[0]![1]).toEqual(expect.objectContaining({ cache: "no-store" }));
  });

  it("rejects a response for another person before it reaches a card", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(new Response(JSON.stringify({ ...page(1), personRef: "other" })));
    await expect(PersonProfileService.getViewer("fixture-person", "fixture-token")).rejects.toThrow(/person/);
  });

  it("refuses to acknowledge a request response for a different recipient", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(new Response(JSON.stringify({ personRef: "other", bundleId: "synthetic" })));
    await expect(PersonProfileService.createInformationRequest({ personRef: "fixture-person", scopeRefs: ["opaque"], purpose: "Synthetic test", durationSeconds: 86400,
      connectorKeyId: "synthetic", idempotencyKey: "synthetic-idempotency", vaultOwnerToken: "synthetic-token" })).rejects.toThrow(/person/);
  });

  it.each([403, 404, 410])("clears cached identity and fences a delayed public read on authenticated %s", async (status) => {
    PersonProfileService.invalidatePublicProfiles();
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(page(1))));
    await PersonProfileService.getPublic("fixture-person");
    expect(PersonProfileService.peekPublic("fixture-person")).not.toBeNull();
    let finishPublic!: (response: Response) => void;
    vi.mocked(ApiService.apiFetch).mockImplementationOnce(() => new Promise(resolve => { finishPublic = resolve; }));
    const olderRead = PersonProfileService.getPublic("fixture-person");
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response("{}", { status }));
    await expect(PersonProfileService.getViewer("fixture-person", "fixture-token")).rejects.toBeInstanceOf(PersonProfileNotFoundError);
    finishPublic(new Response(JSON.stringify(page(1))));
    await olderRead;
    expect(PersonProfileService.peekPublic("fixture-person")).toBeNull();
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response("{}", { status }));
    await expect(PersonProfileService.getRelationship("fixture-person", "fixture-token")).rejects.toBeInstanceOf(PersonProfileNotFoundError);
  });
});
