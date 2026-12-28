import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as session from "@/lib/auth/session-owner";
import * as placement from "@/lib/services/private-agent-specialist-chat";
import { ApiService } from "@/lib/services/api-service";
import { PersonalKnowledgeModelService as Pkm } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { WIKI_PROJECTIONS_BRANCH } from "@/lib/personal-knowledge-model/manifest";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { emptyMemoryV2, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { memoryClaimId, olderMemoryClaimId } from "@/lib/pkm/memory-v3";
import { retractStaleWikiProjectionsFromPkm } from "@/lib/files/wiki/pkm-projection-sync";
import { syncWikiPageProjections } from "@/lib/pkm/wiki-page-projection";

const access = { owner: "owner", vaultKey: "a".repeat(64), ownerToken: "owner-token", check: () => {} };
const statement = "Prefers a window seat.";
const documentWith = (body: string) => spliceMemoryV2Page(emptyMemoryV2(), "memory", body);
const markdown = documentWith(`- ${statement}`);

describe("paged Wiki scope projection", () => {
  let data: Record<string, any>;
  let manifest: any;
  let recipients: number;
  const proposal = () => Response.json({ preview_cards: [{
    target_domain: "travel", structure_decision: { target_domain: "travel" },
    source_quote: statement, write_mode: "can_save", primary_json_path: "preferences.seat",
    candidate_payload: { preferences: { seat: "Window" } },
  }] });

  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    data = { preferences: { cabin: "Coach" } };
    manifest = null;
    recipients = 0;
    vi.spyOn(Pkm, "loadRuntimeSecret").mockResolvedValue(null);
    vi.spyOn(session, "snapshotValidatedAuthSessionOwner").mockReturnValue({userId: access.owner} as any);
    vi.spyOn(placement, "ownerContentIsPrivate").mockResolvedValue(false);
    vi.spyOn(ApiService, "apiFetch").mockImplementation(async () => proposal());
    vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async () => proposal());
    vi.spyOn(Pkm, "getMetadata").mockResolvedValue({ domains: [{ key: "travel" }] } as any);
    vi.spyOn(Pkm, "getDomainManifest").mockImplementation(async () => manifest);
    vi.spyOn(Pkm, "getMutationSharingImpact").mockImplementation(async () => ({
      activeRecipientCount: recipients, recipientLabels: [], entersNextExportRevision: false,
      summary: "", affectedGrantIds: [], affectedExportIds: [],
    }));
    vi.spyOn(PkmDomainResourceService, "getManyStaleFirst").mockImplementation(async () => ({
      snapshots: { travel: { data } }, failedDomains: [],
    } as any));
    vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockImplementation(async (params: any) => {
      await params.beforeEffect();
      const plan = await params.build({ currentDomainData: data, currentManifest: manifest });
      if (!plan.unchanged) {
        data = plan.domainData;
        manifest = plan.manifest;
      }
      return { success: true, dataVersion: 1 } as any;
    });
  });

  it("requires separate sharing evidence for each scope on Forget", async () => {
    const impact = vi.mocked(Pkm.getMutationSharingImpact);
    const lookup = impact.getMockImplementation()!;
    impact.mockImplementationOnce(lookup).mockRejectedValueOnce(new Error("offline"));
    const receipts = ["preferences.seat", "bookings.date"].map((jsonPath) => ({
      receiptId: jsonPath, domain: "travel", jsonPath, pageId: "memory",
      pageRevision: 1, claimId: jsonPath, sourceRevision: 1,
    }));
    const result = await retractStaleWikiProjectionsFromPkm(access, receipts, { requireSharingImpact: true });
    expect(impact.mock.calls.map(([input]) => input.scopePath)).toEqual(["preferences", "bookings"]);
    expect(PkmWriteCoordinator.saveMergedDomain).toHaveBeenCalledTimes(1);
    expect(result.allSucceeded).toBe(false);
  });

  it.each([false, true])("prepares only owner facts on the selected transport (private=%s)", async (privateOwner) => {
    vi.mocked(placement.ownerContentIsPrivate).mockResolvedValue(privateOwner);
    const page = documentWith(`# Facts\n- ${statement}\n- [[index]]\n<!--\n- excluded\n-->\n~~~\n- code\n~~~`);
    const next = spliceMemoryV2Page(page, "style", "- Write shorter replies.");
    const result = await syncWikiPageProjections(access, {
      markdown: next, previousMarkdown: emptyMemoryV2(), changedPages: ["memory", "style"],
    });
    expect(result.materializedCount).toBe(1);
    const request = privateOwner ? ApiService.ownerPodRequest : ApiService.apiFetch;
    expect(privateOwner ? ApiService.apiFetch : ApiService.ownerPodRequest).not.toHaveBeenCalled();
    const [url, init] = vi.mocked(request).mock.calls[0]!;
    expect(url).toBe(privateOwner ? "memory/proposals" : "/api/pkm/memory/proposals");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      memory_profile: "wiki_claim_projection_v1", message: `- ${statement}`,
    });
    expect(data.preferences).toEqual({ seat: "Window", cabin: "Coach" });
    expect(data[WIKI_PROJECTIONS_BRANCH]["preferences.seat"]).toMatchObject({
      claim_id: await memoryClaimId(statement), page_id: expect.stringMatching(/^wpg_[0-9a-f]{16}$/),
      receipt_id: expect.stringMatching(/^wpr_[0-9a-f]{16}$/),
    });
    expect(manifest.paths).toContainEqual(expect.objectContaining({
      json_path: "preferences.seat", projection_state: "materialized", source_agent: "one_paged_wiki",
    }));
  });

  it("honors a disabled auto-save policy even on cold recovery of a chat save", async () => {
    vi.mocked(Pkm.loadRuntimeSecret).mockResolvedValue(JSON.stringify({ enabled: false }));
    await syncWikiPageProjections(access, { markdown, explicitChatSave: true });
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
  });

  it("backfills once, keeps moved facts, and retracts only owned leaves after Forget", async () => {
    await syncWikiPageProjections(access, { markdown });
    await syncWikiPageProjections(access, { markdown });
    const moved = spliceMemoryV2Page(emptyMemoryV2(), "trips", `- ${statement}`);
    await syncWikiPageProjections(access, { previousMarkdown: markdown, markdown: moved, changedPages: ["memory", "trips"] });
    expect(ApiService.apiFetch).toHaveBeenCalledTimes(1);
    expect(PkmWriteCoordinator.saveMergedDomain).toHaveBeenCalledTimes(1);
    vi.mocked(Pkm.loadRuntimeSecret).mockResolvedValue(JSON.stringify({ enabled: false }));
    const result = await syncWikiPageProjections(access, { previousMarkdown: moved, markdown: emptyMemoryV2() });
    expect(result.retractedCount).toBe(1);
    expect(data.preferences).toEqual({ cabin: "Coach" });
    expect(data[WIKI_PROJECTIONS_BRANCH]).toBeUndefined();
  });

  it("keeps a value saved before symbols counted, and still withdraws it after Forget", async () => {
    const fact = `${statement} +1`;
    const document = documentWith(`# Facts\n- ${fact}`);
    vi.mocked(ApiService.apiFetch).mockClear();
    await syncWikiPageProjections(access, { markdown });
    const [entry] = Object.values(data[WIKI_PROJECTIONS_BRANCH]) as { page_id: string; claim_id: string; receipt_id: string }[];
    entry!.claim_id = await olderMemoryClaimId(fact);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
      `paged-wiki|${entry!.page_id}|${entry!.claim_id}|travel|preferences.seat`));
    entry!.receipt_id = `wpr_${Buffer.from(hash).toString("hex").slice(0, 16)}`;
    vi.mocked(ApiService.apiFetch).mockClear();
    const updated = await syncWikiPageProjections(access, { markdown: document });
    expect(updated).toMatchObject({ retractedCount: 0, materializedCount: 0 });
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
    expect(data.preferences.seat).toBe("Window");
    const removed = await syncWikiPageProjections(access, { previousMarkdown: document, markdown: emptyMemoryV2() });
    expect(removed.retractedCount).toBe(1);
    expect(data.preferences).toEqual({ cabin: "Coach" });
  });

  it("never infers a removal from an incomplete backfill document", async () => {
    await expect(syncWikiPageProjections(access, { markdown: "<!-- PAGE: memory -->\n# Facts" }))
      .rejects.toThrow("WIKI_PKM_INVALID_DOCUMENT");
    expect(Pkm.getMetadata).not.toHaveBeenCalled();
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
  });

  it("preserves an independently edited leaf on Forget", async () => {
    await syncWikiPageProjections(access, { markdown });
    data.preferences.seat = "Aisle";
    await syncWikiPageProjections(access, { previousMarkdown: markdown, markdown: emptyMemoryV2() });
    expect(data.preferences.seat).toBe("Aisle");
    expect(data[WIKI_PROJECTIONS_BRANCH]).toBeUndefined();
  });

  it("holds active grants, specialist conflicts and unavailable sharing evidence", async () => {
    recipients = 1;
    expect((await syncWikiPageProjections(access, { markdown })).candidateCount).toBe(1);
    recipients = 0;
    vi.spyOn(Pkm, "loadRuntimeSecret").mockResolvedValue(null);
    data.preferences.seat = "Aisle";
    expect((await syncWikiPageProjections(access, { markdown })).conflictedCount).toBe(1);
    vi.mocked(Pkm.getMutationSharingImpact).mockRejectedValueOnce(new Error("unavailable"));
    await expect(syncWikiPageProjections(access, { markdown })).rejects.toThrow("unavailable");
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
  });

  it("keeps placement failures retryable and does not fall back to the hub", async () => {
    vi.mocked(placement.ownerContentIsPrivate).mockRejectedValueOnce(new Error("unknown"));
    await expect(syncWikiPageProjections(access, { markdown })).rejects.toThrow();
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
  });

  it("processes subsequent pages of claims without re-preparing existing text", async () => {
    const extra = Array.from({length: 24}, (_, n) => `- Preference number ${n}`).join("\n");
    await syncWikiPageProjections(access, {
      previousMarkdown: documentWith("- Old fact"),
      markdown: documentWith(`- Old fact\n${extra}\n- ${statement}`), changedPages: ["memory"],
    });
    // 25 new facts, 8 per request: the service answers for no more than that.
    expect(ApiService.apiFetch).toHaveBeenCalledTimes(4);
    expect(data.preferences.seat).toBe("Window");
  });
});
