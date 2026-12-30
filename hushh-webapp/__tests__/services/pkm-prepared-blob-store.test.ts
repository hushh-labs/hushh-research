import { beforeEach, describe, expect, it, vi } from "vitest";

const encryptDataMock = vi.fn();
const transport = vi.hoisted(() => ({ native: false, nativeStore: vi.fn() }));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => transport.native,
  },
  registerPlugin: vi.fn(() => ({})),
}));

vi.mock("@/lib/capacitor", () => ({
  HushhPersonalKnowledgeModel: { storeDomainData: transport.nativeStore },
  HushhVault: {
    encryptData: (...args: unknown[]) => encryptDataMock(...args),
  },
}));

vi.mock("@/lib/firebase/config", () => ({
  app: {},
  auth: { currentUser: null },
  getRecaptchaVerifier: vi.fn(),
  resetRecaptcha: vi.fn(),
}));

import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { ApiService } from "@/lib/services/api-service";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { buildPersonalKnowledgeModelStructureArtifacts } from "@/lib/personal-knowledge-model/manifest";
import { webcrypto } from "node:crypto";
import { encryptData, decryptData, type EncryptedPayload } from "@/lib/vault/encrypt";
import { businessReviewFields, selectBusinessReviewFields } from "@/lib/agent/business-profile-fields";
import type { AgentPkmPreviewCard } from "@/lib/agent/agent-pkm-memory";

function stringify(value: unknown): string {
  return JSON.stringify(value);
}

describe("PersonalKnowledgeModelService.storeMergedDomainWithPreparedBlob", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    transport.native = false;
    transport.nativeStore.mockReset();
    encryptDataMock.mockResolvedValue({
      ciphertext: "ciphertext-1",
      iv: "iv-1",
      tag: "tag-1",
    });
  });

  it("copies a retained domain once and isolates the saved data from its source", async () => {
    vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(null);
    vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    const clone = vi.spyOn(globalThis, "structuredClone");
    const original = { retained: { value: "before" } };
    const result = await PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
      userId: "synthetic-owner", vaultKey: "synthetic-key", domain: "preferences",
      domainData: {}, baseFullBlob: { preferences: original }, summary: {},
      mergeDecision: { merge_mode: "no_op", target_domain: "preferences" }, cacheFullBlob: false,
    });
    const saved = result.fullBlob.preferences as typeof original;
    expect(saved).toEqual(original);
    saved.retained.value = "after";
    expect(original.retained.value).toBe("before");
    expect(clone.mock.calls.filter(([data]) =>
      data && typeof data === "object" && "retained" in data,
    )).toHaveLength(1);
  });

  it("rejects malformed commit lookup responses instead of treating them as uncommitted checkpoints", async () => {
    vi.spyOn(ApiService, "apiFetch").mockResolvedValue(new Response(JSON.stringify({ commits: [] })));
    await expect(PersonalKnowledgeModelService.lookupMutationCommits({
      userId: "synthetic-owner", vaultOwnerToken: "synthetic-token",
      commits: [{ domain: "one_memory", planId: "synthetic-plan" }],
    })).rejects.toThrow("could not be confirmed");
  });

  it.each([false, true])("retains an idempotent replay receipt without publishing speculative rebuilt Markdown (native=%s)", async native => {
    transport.native = native;
    transport.nativeStore.mockResolvedValue({ success: true, dataVersion: 1, idempotentReplay: true });
    vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(null);
    vi.spyOn(ApiService, "apiFetch").mockResolvedValue(new Response(JSON.stringify({
      success: true, data_version: 1, idempotent_replay: true,
    })));
    const publish = vi.spyOn(CacheSyncService, "onPkmDomainStored");
    const result = await PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
      userId: "synthetic-owner", vaultKey: "synthetic-key", vaultOwnerToken: "synthetic-token",
      domain: "one_memory", domainData: { markdown: "# Memory\n- Previously deleted fact.\n" },
      summary: {}, baseFullBlob: {}, cacheFullBlob: false,
    });
    expect(result).toMatchObject({ success: true, idempotentReplay: true });
    expect(publish).not.toHaveBeenCalled();
  });

  it.each(["create_entity", "extend_entity"])("encrypts and round-trips only selected business fields (%s)", async mode => {
    vi.stubGlobal("crypto", webcrypto);
    const vaultKey = "7f".repeat(32); // Synthetic key; no live owner writes.
    encryptDataMock.mockImplementation(({ plaintext, keyHex }: { plaintext: string; keyHex: string }) => encryptData(plaintext, keyHex));
    vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(null);
    const api = vi.spyOn(ApiService, "apiFetch").mockResolvedValue(new Response(JSON.stringify({ success: true, data_version: 2 })));
    const prior = { name: "Prior synthetic name", phone: "Previously saved phone", _business_origin: { business_uid: "business-one" } };
    const sibling = { name: "Unrelated synthetic business", _business_origin: { business_uid: "business-two" } };
    const card: AgentPkmPreviewCard = { card_id: "business-one", write_mode: "confirm_first", target_domain: "professional",
      target_entity_scope: "businesses", target_entity_id: null,
      candidate_payload: { businesses: { entities: { reviewed: {
        name: "Selected synthetic name", phone: "Unchecked new phone", _business_origin: { business_uid: "business-one" },
      } } } },
      structure_decision: { target_domain: "professional" },
      merge_decision: { merge_mode: mode, target_entity_path: mode === "create_entity" ? "" : "businesses.entities.reviewed" },
    };
    const chosen = selectBusinessReviewFields(card, businessReviewFields(card).filter(field => field.path[0] === "name").map(field => field.id))!;
    try {
      const result = await PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
        userId: "synthetic-owner", vaultKey, vaultOwnerToken: "synthetic-owner-token", domain: "professional",
        baseFullBlob: { professional: { businesses: { entities: { sibling, ...(mode === "extend_entity" ? { reviewed: prior } : {}) } } } },
        domainData: chosen.candidate_payload!, summary: {}, mergeDecision: chosen.merge_decision,
        structureDecision: chosen.structure_decision, cacheFullBlob: false,
      });
      expect(result.success).toBe(true);
      expect(result.dataVersion).toBe(2);
      const payload = JSON.parse(String(api.mock.calls[0]![1]!.body)) as { encrypted_blob: EncryptedPayload };
      expect(payload.encrypted_blob.ciphertext).not.toContain("Selected synthetic name");
      expect(JSON.stringify(payload)).not.toContain("Unchecked new phone");
      const readback = JSON.parse(await decryptData(payload.encrypted_blob, vaultKey));
      expect(readback).toEqual(result.fullBlob.professional);
      expect(readback.businesses.entities.sibling).toEqual(sibling);
      expect(readback.businesses.entities.reviewed).toMatchObject({ name: "Selected synthetic name", entity_id: "reviewed",
        _business_origin: { business_uid: "business-one" } });
      if (mode === "extend_entity") expect(readback.businesses.entities.reviewed.phone).toBe(prior.phone);
      else expect(readback.businesses.entities.reviewed.phone).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      encryptDataMock.mockReset().mockResolvedValue({ ciphertext: "ciphertext-1", iv: "iv-1", tag: "tag-1" });
    }
  });

  it.each(["prepared", "merged"] as const)("retains reviewed semantic metadata in the %s writer", async (writer) => {
    const previous = buildPersonalKnowledgeModelStructureArtifacts({
      domain: "professional", domainData: { role: "synthetic", sibling: "retained" },
    }).manifest;
    previous.paths.find(path => path.json_path === "sibling")!.consent_label = "Reviewed sibling";
    const reviewed = buildPersonalKnowledgeModelStructureArtifacts({
      domain: "professional", domainData: { role: "updated" },
    }).manifest;
    reviewed.paths[0]!.consent_label = "Reviewed role";
    reviewed.paths[0]!.sensitivity_label = "confidential";
    // The older merged entrypoint accepts an optional complete manifest rather
    // than a partial reviewed preview. Without one, retain previous metadata.
    previous.paths.find(path => path.json_path === "role")!.consent_label = "Reviewed role";
    previous.paths.find(path => path.json_path === "role")!.sensitivity_label = "restricted";
    vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(previous);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    const save = writer === "prepared"
      ? PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob.bind(PersonalKnowledgeModelService)
      : PersonalKnowledgeModelService.storeMergedDomainWithPreparedBlob.bind(PersonalKnowledgeModelService);
    await save({
      userId: "synthetic-owner", vaultKey: "synthetic-key", domain: "professional",
      baseFullBlob: { professional: { role: "old", sibling: "retained" } },
      domainData: { role: "updated", sibling: "retained" }, summary: {},
      mergeDecision: { merge_mode: "replace_domain", target_domain: "professional" },
      manifest: writer === "prepared" ? reviewed : undefined,
      structureDecision: { target_domain: "professional", sensitivity_labels: { role: "restricted", removed: "restricted" } },
      cacheFullBlob: false,
    });
    const saved = store.mock.calls[0]![0];
    expect(saved.manifest?.paths).toEqual(expect.arrayContaining([
      expect.objectContaining({ json_path: "role", consent_label: "Reviewed role", sensitivity_label: "restricted" }),
      expect.objectContaining({ json_path: "sibling", consent_label: "Reviewed sibling" }),
    ]));
    expect(saved.manifest?.paths.some(path => path.json_path === "removed")).toBe(false);
    expect(saved.structureDecision?.sensitivity_labels).toMatchObject({ role: "restricted" });
    expect(saved.domainData).toEqual({ role: "updated", sibling: "retained" });
  });

  it.each(["prepared", "merged"] as const)("does not build an unused conflicting fallback in the %s writer", async (writer) => {
    const domainData = { preferences: { entities: { synthetic: { summary: "synthetic" } } } };
    const supplied = buildPersonalKnowledgeModelStructureArtifacts({ domain: "professional", domainData });
    const previous = { ...supplied.manifest, paths: [{
      json_path: "preferences.entities.synthetic.summary", path_type: "leaf" as const,
      exposure_eligibility: false, consent_label: "Old custom concrete label",
    }] };
    vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(previous);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    const save = writer === "prepared"
      ? PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob.bind(PersonalKnowledgeModelService)
      : PersonalKnowledgeModelService.storeMergedDomainWithPreparedBlob.bind(PersonalKnowledgeModelService);
    await save({
      userId: "synthetic-owner", vaultKey: "synthetic-key", domain: "professional",
      domainData, baseFullBlob: {}, summary: {}, manifest: supplied.manifest,
      structureDecision: supplied.structureDecision, cacheFullBlob: false,
    });
    expect(store.mock.calls[0]![0].manifest).toBe(supplied.manifest);
  });

  it.each([false, true])("blocks final dispatch if the session changes during encryption (native=%s)", async (native) => {
    transport.native = native;
    let canceled = false;
    vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(null);
    const api = vi.spyOn(ApiService, "apiFetch");
    encryptDataMock.mockImplementation(async () => {
      canceled = true;
      return { ciphertext: "ciphertext", iv: "iv", tag: "tag", algorithm: "aes-256-gcm" };
    });
    await expect(PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
      userId: "owner-fixture", vaultKey: "vault-key-fixture", vaultOwnerToken: "owner-token-fixture",
      domain: "food", domainData: { preference: "tea" }, baseFullBlob: {}, summary: {},
      beforeEffect: async () => { if (canceled) throw new DOMException("Canceled", "AbortError"); },
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(api).not.toHaveBeenCalled();
    expect(transport.nativeStore).not.toHaveBeenCalled();
  });

  it.each([
    { native: false, writer: "prepared" }, { native: true, writer: "prepared" },
    { native: false, writer: "merged" }, { native: true, writer: "merged" },
  ])("preserves a confirmed receipt without republishing after session change ($writer, native=$native)", async ({ native, writer }) => {
    transport.native = native;
    let current = true;
    vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(null);
    const cache = vi.spyOn(CacheSyncService, "onPkmDomainStored").mockImplementation(() => {});
    const fullBlobCache = vi.spyOn(PersonalKnowledgeModelService, "cacheDecryptedBlob").mockImplementation(() => {});
    if (native) transport.nativeStore.mockImplementation(async () => {
      current = false;
      return { success: true, dataVersion: 2 };
    });
    else vi.spyOn(ApiService, "apiFetch").mockImplementation(async (_path, options) => {
      await options?.beforeDispatch?.();
      current = false;
      return new Response(JSON.stringify({ success: true, data_version: 2 }));
    });
    const store = writer === "merged" ? PersonalKnowledgeModelService.storeMergedDomainWithPreparedBlob : PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob;
    const result = await store.call(PersonalKnowledgeModelService, {
      userId: "owner-fixture", vaultKey: "vault-key-fixture", vaultOwnerToken: "owner-token-fixture",
      domain: "food", domainData: { preference: "tea" }, baseFullBlob: {}, summary: {},
      beforeEffect: async () => { if (!current) throw new DOMException("Canceled", "AbortError"); },
      mayPublish: () => current,
    });
    expect(result.success).toBe(true);
    expect(result.dataVersion).toBe(2);
    expect(cache).not.toHaveBeenCalled();
    expect(fullBlobCache).not.toHaveBeenCalled();
  });

  it("checks native effect authority synchronously after an async guard yields", async () => {
    transport.native = true;
    let current = true;
    await expect(PersonalKnowledgeModelService.storeDomainData({
      userId: "owner-fixture", domain: "food", summary: {},
      encryptedBlob: { ciphertext: "ciphertext", iv: "iv", tag: "tag", algorithm: "aes-256-gcm" },
      vaultOwnerToken: "owner-token-fixture",
      beforeEffect: async () => { queueMicrotask(() => { current = false; }); },
      mayPublish: () => current,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(transport.nativeStore).not.toHaveBeenCalled();
  });

  it("surfaces the backend's structured error code/message on a non-409, non-2xx store failure", async () => {
    // Regression: a real portfolio save failed with a 422 the backend
    // explains precisely (code + message in the response body), but
    // storeDomainData threw only "Failed to store domain data: 422" --
    // every caller up the chain (pkm-write-coordinator's generic catch,
    // then the UI) had nothing left to work with, and it surfaced to the
    // person as an unexplained "Backend returned failure on store".
    transport.native = false;
    vi.spyOn(ApiService, "apiFetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          detail: {
            code: "PKM_MUTATION_PLAN_INVALID",
            message: "The PKM mutation plan does not match this write.",
          },
        }),
        { status: 422 },
      ),
    );

    await expect(
      PersonalKnowledgeModelService.storeDomainData({
        userId: "owner-fixture",
        domain: "financial",
        summary: {},
        encryptedBlob: { ciphertext: "ciphertext", iv: "iv", tag: "tag", algorithm: "aes-256-gcm" },
        vaultOwnerToken: "owner-token-fixture",
      }),
    ).rejects.toMatchObject({ status: 422, name: "PkmStoreDomainError",
      message: expect.stringMatching(/422.*PKM_MUTATION_PLAN_INVALID.*The PKM mutation plan does not match this write\./) });
  });

  it("falls back to the bare status when a non-409 failure has no parseable JSON body", async () => {
    transport.native = false;
    vi.spyOn(ApiService, "apiFetch").mockResolvedValue(
      new Response("not json", { status: 500 }),
    );

    await expect(
      PersonalKnowledgeModelService.storeDomainData({
        userId: "owner-fixture",
        domain: "financial",
        summary: {},
        encryptedBlob: { ciphertext: "ciphertext", iv: "iv", tag: "tag", algorithm: "aes-256-gcm" },
        vaultOwnerToken: "owner-token-fixture",
      }),
    ).rejects.toThrow("Failed to store domain data: 500");
  });

  it("surfaces FastAPI's own request-validation shape (detail: [{loc, msg, type}]), not just our route's {code, message}", async () => {
    // Regression: StoreDomainRequest's structure_decision.json_paths has a
    // server-side max_length=1000. That cap rejects the request before our
    // route code ever runs, so FastAPI's own pydantic validation error
    // shape reaches the client -- `detail` is a LIST, not an object with
    // {code, message} -- and the object-only extraction above silently
    // matched neither, falling back to a bare "422" exactly like the
    // no-body case. A manifest that outgrew the path cap is precisely the
    // failure this needs to be diagnosable for.
    transport.native = false;
    vi.spyOn(ApiService, "apiFetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          detail: [
            {
              type: "too_long",
              loc: ["body", "structure_decision", "json_paths"],
              msg: "List should have at most 1000 items after validation, not 1132",
            },
          ],
        }),
        { status: 422 },
      ),
    );

    await expect(
      PersonalKnowledgeModelService.storeDomainData({
        userId: "owner-fixture",
        domain: "financial",
        summary: {},
        encryptedBlob: { ciphertext: "ciphertext", iv: "iv", tag: "tag", algorithm: "aes-256-gcm" },
        vaultOwnerToken: "owner-token-fixture",
      }),
    ).rejects.toThrow(
      /422.*too_long.*structure_decision\.json_paths.*List should have at most 1000 items/,
    );
  });

  it("stores merged domain from prepared blob without loading blob again", async () => {
    const loadSpy = vi
      .spyOn(PersonalKnowledgeModelService, "loadFullBlob")
      .mockResolvedValue({ existing: { foo: "bar" } });
    const storeSpy = vi
      .spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({ success: true });

    const result = await PersonalKnowledgeModelService.storeMergedDomainWithPreparedBlob({
      userId: "user-1",
      vaultKey: "vault-key-1",
      domain: "food",
      domainData: { favorite: "sushi" },
      summary: { item_count: 1 },
      baseFullBlob: { existing: { foo: "bar" } },
      vaultOwnerToken: "vault-owner-token",
    });

    expect(result.success).toBe(true);
    expect(result.fullBlob).toEqual({
      existing: { foo: "bar" },
      food: { favorite: "sushi" },
    });
    expect(loadSpy).not.toHaveBeenCalled();
    expect(encryptDataMock).toHaveBeenCalledTimes(2);
    expect(storeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        domain: "food",
        domainData: { favorite: "sushi" },
        summary: expect.objectContaining({
          domain_intent: "food",
          item_count: 1,
        }),
      }),
    );
  });

  it("can replace an authoritative financial domain without preserving stale portfolio data", async () => {
    const storeSpy = vi
      .spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({ success: true });

    const nextFinancialDomain = {
      schema_version: 3,
      portfolio: {
        holdings: [{ symbol: "NEW", market_value: 200 }],
        total_value: 200,
      },
      documents: {
        statements: [
          {
            id: "stmt_new",
            canonical_v2: {
              holdings: [{ symbol: "NEW", market_value: 200 }],
              total_value: 200,
            },
          },
        ],
      },
      sources: {
        active_source: "statement",
        statement: {
          active_snapshot_id: "stmt_new",
        },
      },
    };

    const result = await PersonalKnowledgeModelService.storeMergedDomainWithPreparedBlob({
      userId: "user-1",
      vaultKey: "vault-key-1",
      domain: "financial",
      baseFullBlob: {
        financial: {
          schema_version: 3,
          portfolio: {
            holdings: [{ symbol: "OLD", market_value: 100 }],
            total_value: 100,
            stale_field: "remove-me",
          },
          documents: {
            statements: [
              {
                id: "stmt_old",
                canonical_v2: {
                  holdings: [{ symbol: "OLD", market_value: 100 }],
                  total_value: 100,
                },
              },
            ],
          },
          sources: {
            active_source: "plaid",
            plaid: {
              aggregate: {
                portfolio_data: {
                  holdings: [{ symbol: "PLAID", market_value: 300 }],
                },
              },
            },
          },
        },
      },
      domainData: nextFinancialDomain,
      summary: { item_count: 1 },
      mergeDecision: {
        merge_mode: "replace_domain",
        target_domain: "financial",
      },
      vaultOwnerToken: "vault-owner-token",
    });

    expect(result.fullBlob.financial).toEqual(nextFinancialDomain);
    expect(storeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: "financial",
        domainData: nextFinancialDomain,
        portfolioData: nextFinancialDomain.portfolio,
      }),
    );
  });

  it("validates prepared domain with the same normalized PKM store contract payload", async () => {
    const apiFetchSpy = vi.spyOn(ApiService, "apiFetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, message: "validated" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );

    const result = await PersonalKnowledgeModelService.validatePreparedDomainStore({
      userId: "user-1",
      vaultKey: "vault-key-1",
      domain: "financial",
      domainData: { holdings: [{ ticker: "AAPL" }] },
      summary: {},
      manifest: {
        domain: "financial",
        manifest_version: 2,
        domain_contract_version: 3,
        readable_summary_version: 1,
        upgraded_at: null,
        summary_projection: {},
        top_level_scope_paths: ["holdings"],
        externalizable_paths: ["holdings._items.ticker"],
        paths: [
          {
            json_path: "holdings",
            path_type: "array",
            exposure_eligibility: true,
          },
        ],
      },
      baseFullBlob: {},
      expectedDataVersion: 4,
      upgradeContext: {
        schemaVersion: "pkm_upgrade_claim.v1",
        claimId: "00000000-0000-4000-8000-000000000001",
        commitId: "00000000-0000-4000-8000-000000000002",
        ownerUserId: "user-1",
        runId: "rehearsal_user-1",
        domain: "financial",
        sourceContentRevision: 4,
        sourceManifestRevision: 2,
        targetDomainContractVersion: 3,
        targetReadableSummaryVersion: 1,
        targetPkmContractVersion: "6.0.0",
        targetReadableProjectionVersion: "6.0.0",
        expiresAt: "2026-07-15T12:05:00Z",
        mode: "real",
      },
      preservationReceipt: {
        schemaVersion: "pkm_preservation_receipt.v1",
        totalSourceOccurrences: 1,
        preserved: 1,
        moved: 0,
        equalValueDeduplicated: 0,
        quarantined: 0,
        rejected: 0,
        complete: true,
      },
      vaultOwnerToken: "vault-owner-token",
    });

    expect(result.success).toBe(true);
    expect(apiFetchSpy).toHaveBeenCalledTimes(1);
    const [, requestInit] = apiFetchSpy.mock.calls[0] || [];
    const payload = JSON.parse(String((requestInit as RequestInit | undefined)?.body || "{}"));
    expect(payload).toMatchObject({
      user_id: "user-1",
      domain: "financial",
      expected_data_version: 4,
      upgrade_claim: {
        schema_version: "pkm_upgrade_claim.v1",
        claim_id: "00000000-0000-4000-8000-000000000001",
        commit_id: "00000000-0000-4000-8000-000000000002",
        owner_user_id: "user-1",
        run_id: "rehearsal_user-1",
        domain: "financial",
        source_content_revision: 4,
        source_manifest_revision: 2,
        target_domain_contract_version: 3,
        target_readable_summary_version: 1,
        target_pkm_contract_version: "6.0.0",
        target_readable_projection_version: "6.0.0",
        expires_at: "2026-07-15T12:05:00Z",
        mode: "real",
      },
      preservation_receipt: {
        total_source_occurrences: 1,
        preserved: 1,
        rejected: 0,
        complete: true,
      },
      manifest: expect.objectContaining({
        domain_contract_version: 3,
        readable_summary_version: 1,
      }),
      summary: expect.objectContaining({
        domain_intent: "financial",
        domain_contract_version: 3,
        readable_summary_version: 1,
      }),
    });
    expect(typeof payload.manifest.upgraded_at).toBe("string");
    expect(typeof payload.summary.upgraded_at).toBe("string");
  });

  it("lets a chat save into the sibling through while the domain's app branches sit beside it", async () => {
    // Regression for the enforce flip: a merged save's structure decision lists
    // EVERY branch of the domain. The light check judged those paths, so a chat
    // fact for location.agent_memory read as a write to saved_places and threw.
    transport.native = false;
    const apiFetchSpy = vi.spyOn(ApiService, "apiFetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, data_version: 3 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const store = (proposedScope: string) =>
      PersonalKnowledgeModelService.storeDomainData({
        userId: "user-1",
        domain: "location",
        encryptedBlob: { ciphertext: "cipher", iv: "iv", tag: "tag" },
        summary: {},
        structureDecision: {
          top_level_scope_paths: ["agent_memory", "saved_places"],
          json_paths: ["agent_memory", "agent_memory.entities", "saved_places", "saved_places.locations"],
        },
        mutationPlan: {
          proposed_scope: proposedScope,
          writer_id: "agent_chat_owner_confirmed_card",
          confirmation_receipt: { authorization_mode: "owner_confirmed" },
        } as unknown as Parameters<typeof PersonalKnowledgeModelService.storeDomainData>[0]["mutationPlan"],
        vaultOwnerToken: "vault-owner-token",
      });

    await expect(store("agent_memory")).resolves.toMatchObject({ success: true });
    expect(apiFetchSpy).toHaveBeenCalledTimes(1);
    // Negative control: the same writer declaring the app's branch is blocked
    // before the network.
    await expect(store("saved_places")).rejects.toMatchObject({ name: "ReservedBranchWriteBlocked" });
    expect(apiFetchSpy).toHaveBeenCalledTimes(1);
  });

  it("forwards sync checkpoint metadata in the normalized PKM store payload", async () => {
    const apiFetchSpy = vi.spyOn(ApiService, "apiFetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data_version: 12,
          updated_at: "2026-04-01T00:00:00Z",
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      )
    );

    await PersonalKnowledgeModelService.storeDomainData({
      userId: "user-1",
      domain: "financial",
      encryptedBlob: {
        ciphertext: "cipher",
        iv: "iv",
        tag: "tag",
      },
      summary: {},
      expectedDataVersion: 11,
      syncCheckpoint: {
        schemaVersion: "pkm_sync_checkpoint.v1",
        checkpointKey:
          "pkm_sync_checkpoint.v1|merged_domain|financial|attempt:0|expected:11|current_manifest:2|target_manifest:3|upgrade:none",
        domain: "financial",
        source: "merged_domain",
        attempt: 0,
        expectedDataVersion: 11,
        currentManifestVersion: 2,
        targetManifestVersion: 3,
        upgradedInSession: false,
        conflictRetry: false,
        upgradeRunId: null,
      },
      vaultOwnerToken: "vault-owner-token",
    });

    const [, requestInit] = apiFetchSpy.mock.calls[0] || [];
    const payload = JSON.parse(String((requestInit as RequestInit | undefined)?.body || "{}"));
    expect(payload.sync_checkpoint).toEqual({
      schema_version: "pkm_sync_checkpoint.v1",
      checkpoint_key:
        "pkm_sync_checkpoint.v1|merged_domain|financial|attempt:0|expected:11|current_manifest:2|target_manifest:3|upgrade:none",
      domain: "financial",
      source: "merged_domain",
      attempt: 0,
      expected_data_version: 11,
      current_manifest_version: 2,
      target_manifest_version: 3,
      upgraded_in_session: false,
      conflict_retry: false,
      upgrade_run_id: null,
    });
  });

  it("applies correct_entity as an in-place canonical entity update", async () => {
    const storeSpy = vi
      .spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({
        success: true,
      });

    const result = await PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
      userId: "user-1",
      vaultKey: "vault-key-1",
      domain: "travel",
      baseFullBlob: {
        travel: {
          seat_preferences: {
            entities: {
              seat_pref_001: {
                entity_id: "seat_pref_001",
                kind: "preference",
                summary: "Prefers aisle seats.",
                observations: ["Prefers aisle seats."],
                status: "active",
                created_at: "2026-05-01T00:00:00.000Z",
              },
            },
          },
        },
      },
      domainData: {
        seat_preferences: {
          entities: {
            seat_pref_001: {
              entity_id: "seat_pref_001",
              kind: "correction",
              summary: "Actually window seats work better now.",
              observations: ["Actually window seats work better now."],
              status: "active",
            },
          },
        },
      },
      summary: {},
      mergeDecision: {
        merge_mode: "correct_entity",
        target_domain: "travel",
        target_entity_id: "seat_pref_001",
        target_entity_path: "seat_preferences.entities.seat_pref_001",
        match_confidence: 0.91,
        match_reason: "Corrects the active seat preference.",
      },
      vaultOwnerToken: "vault-owner-token",
    });

    const travel = result.fullBlob.travel as {
      seat_preferences: { entities: Record<string, Record<string, unknown>> };
    };
    const entities = travel.seat_preferences.entities;
    expect(Object.keys(entities)).toEqual(["seat_pref_001"]);
    expect(entities.seat_pref_001).toMatchObject({
      entity_id: "seat_pref_001",
      summary: "Actually window seats work better now.",
      observations: ["Actually window seats work better now."],
      status: "active",
      created_at: "2026-05-01T00:00:00.000Z",
    });
    expect(entities.seat_pref_001.supersedes_entity_id).toBeUndefined();
    // The corrected value is current and the earlier one stays recoverable.
    const history = entities.seat_pref_001.superseded as Record<string, Array<{ value: unknown; superseded_at: string }>>;
    expect(history.summary.map((entry) => entry.value)).toEqual(["Prefers aisle seats."]);
    expect(typeof history.summary[0]!.superseded_at).toBe("string");
    expect(storeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: "travel",
        domainData: result.fullBlob.travel,
      }),
    );
  });

  it("applies a correction that is not entity-shaped instead of dropping it, and keeps history", async () => {
    // Before 2026-09-29 this branch returned the stored domain unchanged while
    // the save reported success, so a newer fact never replaced an older one.
    vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    const result = await PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
      userId: "user-1",
      vaultKey: "vault-key-1",
      domain: "career",
      baseFullBlob: {
        career: { current_role: { title: "Engineer", employer: "Example Labs" } },
      },
      domainData: { current_role: { title: "Staff Engineer", employer: "Example Labs" } },
      summary: {},
      mergeDecision: { merge_mode: "correct_entity", target_domain: "career" },
      vaultOwnerToken: "vault-owner-token",
    });
    const role = (result.fullBlob.career as { current_role: Record<string, unknown> }).current_role;
    expect(role.title).toBe("Staff Engineer");
    expect(role.employer).toBe("Example Labs");
    expect((role.superseded as Record<string, Array<{ value: unknown }>>).title.map((entry) => entry.value))
      .toEqual(["Engineer"]);
    expect((role.superseded as Record<string, unknown>).employer).toBeUndefined();
  });

  it("keeps a structured writer's plain merge: no history accumulates outside memory writes", async () => {
    // Runtime settings and connector records pass no memory merge decision. An
    // old credential must be replaced, never retained under `superseded`.
    vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    const result = await PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
      userId: "user-1",
      vaultKey: "vault-key-1",
      domain: "profile_settings",
      baseFullBlob: { profile_settings: { reply_style: { value: "short" } } },
      domainData: { reply_style: { value: "detailed" } },
      summary: {},
      vaultOwnerToken: "vault-owner-token",
    });
    expect(result.fullBlob.profile_settings).toEqual({ reply_style: { value: "detailed" } });
  });

  it("applies delete_entity by removing the active entity from shareable domain data", async () => {
    vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({
      success: true,
    });

    const result = await PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
      userId: "user-1",
      vaultKey: "vault-key-1",
      domain: "travel",
      baseFullBlob: {
        travel: {
          seat_preferences: {
            entities: {
              seat_pref_001: {
                entity_id: "seat_pref_001",
                kind: "preference",
                summary: "Prefers aisle seats.",
                observations: ["Prefers aisle seats."],
                status: "active",
              },
            },
          },
        },
      },
      domainData: {
        seat_preferences: {
          entities: {
            seat_pref_001: {
              entity_id: "seat_pref_001",
              status: "deleted",
            },
          },
        },
      },
      summary: {},
      mergeDecision: {
        merge_mode: "delete_entity",
        target_domain: "travel",
        target_entity_id: "seat_pref_001",
        target_entity_path: "seat_preferences.entities.seat_pref_001",
        match_confidence: 0.91,
        match_reason: "Deletes the active seat preference.",
      },
      vaultOwnerToken: "vault-owner-token",
    });

    expect(result.fullBlob.travel).toEqual({});
  });

  it("extends canonical entities without duplicating existing observations", async () => {
    vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({
      success: true,
    });

    const result = await PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
      userId: "user-1",
      vaultKey: "vault-key-1",
      domain: "shopping",
      baseFullBlob: {
        shopping: {
          product_preferences: {
            entities: {
              brand_pref_001: {
                entity_id: "brand_pref_001",
                kind: "preference",
                summary: "Prefers Patagonia for outdoor jackets.",
                observations: ["Prefers Patagonia for outdoor jackets."],
                status: "active",
              },
            },
          },
        },
      },
      domainData: {
        product_preferences: {
          entities: {
            brand_pref_001: {
              entity_id: "brand_pref_001",
              kind: "preference",
              summary: "Still prefers Patagonia for outdoor jackets and trail gear.",
              observations: [
                "Prefers Patagonia for outdoor jackets.",
                "Still prefers Patagonia for outdoor jackets and trail gear.",
              ],
              status: "active",
            },
          },
        },
      },
      summary: {},
      mergeDecision: {
        merge_mode: "extend_entity",
        target_domain: "shopping",
        target_entity_id: "brand_pref_001",
        target_entity_path: "product_preferences.entities.brand_pref_001",
        match_confidence: 0.9,
        match_reason: "Extends the active shopping preference.",
      },
      vaultOwnerToken: "vault-owner-token",
    });

    const entity = (
      result.fullBlob.shopping as {
        product_preferences: { entities: Record<string, Record<string, unknown>> };
      }
    ).product_preferences.entities.brand_pref_001;
    expect(entity.observations).toEqual([
      "Prefers Patagonia for outdoor jackets.",
      "Still prefers Patagonia for outdoor jackets and trail gear.",
    ]);
    expect(entity.summary).toBe("Still prefers Patagonia for outdoor jackets and trail gear.");
  });

  it("keeps no_op previews from mutating canonical PKM data", async () => {
    vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({
      success: true,
    });

    const existingFinancial = {
      goals: {
        entities: {
          goal_001: {
            entity_id: "goal_001",
            summary: "Pay off student loans in three years.",
            status: "active",
          },
        },
      },
    };

    const result = await PersonalKnowledgeModelService.storePreparedDomainWithPreparedBlob({
      userId: "user-1",
      vaultKey: "vault-key-1",
      domain: "financial",
      baseFullBlob: {
        financial: existingFinancial,
      },
      domainData: {
        goals: {
          entities: {
            noisy_task: {
              entity_id: "noisy_task",
              summary: "Remind me tomorrow.",
              status: "active",
            },
          },
        },
      },
      summary: {},
      mergeDecision: {
        merge_mode: "no_op",
        target_domain: "financial",
        target_entity_id: "",
        target_entity_path: "",
        match_confidence: 1,
        match_reason: "Not durable PKM data.",
      },
      vaultOwnerToken: "vault-owner-token",
    });

    expect(result.fullBlob.financial).toEqual(existingFinancial);
  });
});

describe("PersonalKnowledgeModelService runtime secrets", () => {
  it.each([
    {}, { encrypted_blob: null },
    { encrypted_blob: {}, content_revision: "7" },
    { encrypted_blob: {}, content_revision: -1 },
  ])("rejects malformed successful snapshots instead of creating replacement settings: %j", async payload => {
    transport.native = false;
    vi.spyOn(ApiService, "apiFetch").mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 }));
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData");
    await expect(PersonalKnowledgeModelService.storeRuntimeSecret({
      userId: "user-1", vaultKey: "vault-key-1", vaultOwnerToken: "vault-owner-token",
      credentialRef: "pkm:runtime_secrets.connectors.custom_id", secret: "synthetic",
      confirmation: { confirmedByUser: true, surface: "web", source: "connector_settings_test" },
    })).rejects.toThrow("Coherent PKM domain snapshot");
    expect(store).not.toHaveBeenCalled();
  });

  function mockRuntimeRead() {
    const read = vi.fn<() => Promise<Record<string, unknown> | null>>();
    let revision = 7;
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainSnapshot").mockImplementation(async () => {
      const data = await read();
      return { data, snapshot: data === null ? null : {
        schemaVersion: "pkm_domain_snapshot.v1",
        userId: "user-1", domain: "runtime_secrets",
        encryptedBlob: { ciphertext: "synthetic", iv: "synthetic", tag: "synthetic", algorithm: "aes-256-gcm" },
        contentRevision: revision++, manifestRevision: 0, manifest: null,
        paths: [], scopes: [], updatedAt: null, etag: "synthetic-7", segmentIds: [],
      } };
    });
    return read;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    encryptDataMock.mockResolvedValue({
      ciphertext: "ciphertext-1",
      iv: "iv-1",
      tag: "tag-1",
    });
  });

  it("rechecks connector capacity after a concurrent vault update", async () => {
    mockRuntimeRead()
      .mockResolvedValueOnce({ connectors: {} })
      .mockResolvedValueOnce({ connectors: Object.fromEntries(
        Array.from({ length: 32 }, (_, i) => [`existing_${i}`, "synthetic-record"]),
      ) });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({ success: false, conflict: true });
    await expect(PersonalKnowledgeModelService.storeRuntimeSecret({
      userId: "user-1", vaultKey: "vault-key-1", vaultOwnerToken: "vault-owner-token",
      credentialRef: "pkm:runtime_secrets.connectors.new_connector", secret: "synthetic-record",
      confirmation: { confirmedByUser: true, surface: "web", source: "connector_settings_test" },
    })).rejects.toThrow("Remove a connector before adding another.");
    expect(store).toHaveBeenCalledTimes(1);
  });

  it("binds each write to the decrypted snapshot revision and rebases unrelated edits", async () => {
    mockRuntimeRead()
      .mockResolvedValueOnce({ connectors: { custom_id: "old" }, llm: { sibling: "before" } })
      .mockResolvedValueOnce({ connectors: { custom_id: "old" }, llm: { sibling: "after" } });
    const manifest = vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest");
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockImplementationOnce(async payload => {
        // A competing writer advanced the domain after the snapshot was decrypted.
        // The backend must receive the old revision, not infer today's revision.
        expect(payload.expectedDataVersion).toBe(7);
        expect(payload.mutationPlan?.source_revision).toBe(7);
        return { success: false, conflict: true };
      }).mockResolvedValueOnce({ success: true });
    await PersonalKnowledgeModelService.storeRuntimeSecret({
      userId: "user-1", vaultKey: "vault-key-1", vaultOwnerToken: "vault-owner-token",
      credentialRef: "pkm:runtime_secrets.connectors.custom_id", secret: "replacement", expectedValue: "old",
      confirmation: { confirmedByUser: true, surface: "web", source: "connector_settings_test" },
    });
    expect(store).toHaveBeenCalledTimes(2);
    expect(store.mock.calls[1]![0]).toMatchObject({
      expectedDataVersion: 8, mutationPlan: { source_revision: 8 },
      domainData: { connectors: { custom_id: "replacement" }, llm: { sibling: "after" } },
    });
    expect(manifest).not.toHaveBeenCalled();
  });

  it.each(["save", "remove"] as const)("rejects a stale connector %s after conflict recovery", async operation => {
    mockRuntimeRead()
      .mockResolvedValueOnce({ connectors: { custom_id: "old-record" } })
      .mockResolvedValueOnce({ connectors: { custom_id: "newer-record" } });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({ success: false, conflict: true });
    const params = {
      userId: "user-1", vaultKey: "vault-key-1", vaultOwnerToken: "vault-owner-token",
      credentialRef: "pkm:runtime_secrets.connectors.custom_id", secret: "replacement",
      expectedValue: "old-record",
      confirmation: { confirmedByUser: true as const, surface: "web" as const, source: "connector_settings_test" },
    };
    await expect(operation === "save" ? PersonalKnowledgeModelService.storeRuntimeSecret(params)
      : PersonalKnowledgeModelService.removeRuntimeSecret(params)).rejects.toThrow("These settings changed.");
    expect(store).toHaveBeenCalledTimes(1);
  });

  it("stores a connector record only in ciphertext with fixed internal metadata", async () => {
    const record = JSON.stringify({
      version: 1, name: "Synthetic private connector",
      endpoint: "https://synthetic-private.example/mcp", credential: "synthetic-credential",
    });
    const sibling = "synthetic-other-connector";
    mockRuntimeRead().mockResolvedValue({
      llm: { gemini_api_key: "synthetic-model-key" },
      connectors: { existing: sibling },
    });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({ success: true });
    await PersonalKnowledgeModelService.storeRuntimeSecret({
      userId: "user-1", vaultKey: "vault-key-1", vaultOwnerToken: "vault-owner-token",
      credentialRef: "pkm:runtime_secrets.connectors.synthetic_id", secret: record,
      confirmation: { confirmedByUser: true, surface: "web", source: "connector_settings_test" },
    });
    const payload = store.mock.calls[0]![0];
    expect(payload.domainData).toEqual({
      llm: { gemini_api_key: "synthetic-model-key" },
      connectors: { existing: sibling, synthetic_id: record },
    });
    const metadata = JSON.stringify([payload.manifest, payload.summary, payload.structureDecision]);
    for (const privateValue of ["synthetic_id", sibling, "Synthetic private connector", "synthetic-private.example", "synthetic-credential"]) {
      expect(metadata).not.toContain(privateValue);
    }
    expect(payload.manifest?.externalizable_paths).toEqual([]);
    expect(payload.manifest?.scope_registry).toEqual(expect.arrayContaining([
      expect.objectContaining({
        segment_ids: ["connectors"], scope_kind: "internal_secret",
        exposure_enabled: false, visibility_posture: "private",
      }),
    ]));
    expect(encryptDataMock).toHaveBeenCalledWith(expect.objectContaining({
      plaintext: JSON.stringify(payload.domainData),
    }));
  });

  it.each(["store", "remove"] as const)("does not %s settings after a failed snapshot read", async operation => {
    const failure = new Error("Synthetic snapshot unavailable");
    mockRuntimeRead().mockRejectedValue(failure);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData");
    const params = {
      userId: "user-1", vaultKey: "vault-key-1", vaultOwnerToken: "vault-owner-token",
      credentialRef: "pkm:runtime_secrets.llm.gemini_api_key", secret: "synthetic-new-value",
      confirmation: { confirmedByUser: true as const, surface: "web" as const, source: "runtime_secret_test" },
    };
    await expect(operation === "store"
      ? PersonalKnowledgeModelService.storeRuntimeSecret(params)
      : PersonalKnowledgeModelService.removeRuntimeSecret(params)).rejects.toBe(failure);
    expect(store).not.toHaveBeenCalled();
  });

  it("stops conflict recovery when the snapshot read fails without a replacement write", async () => {
    const failure = new TypeError("Failed to fetch");
    mockRuntimeRead().mockResolvedValueOnce({ llm: { sibling: "synthetic" } }).mockRejectedValueOnce(failure);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValueOnce({ success: false, conflict: true }).mockResolvedValue({ success: true });
    await expect(PersonalKnowledgeModelService.storeRuntimeSecret({
      userId: "user-1", vaultKey: "vault-key-1", vaultOwnerToken: "vault-owner-token",
      credentialRef: "pkm:runtime_secrets.llm.gemini_api_key", secret: "synthetic-value",
      confirmation: { confirmedByUser: true, surface: "web", source: "runtime_secret_test" },
    })).rejects.toBe(failure);
    expect(store).toHaveBeenCalledTimes(1);
  });

  it("allows a first settings write after authoritative absence", async () => {
    mockRuntimeRead().mockResolvedValue(null);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({ success: true });
    await PersonalKnowledgeModelService.storeRuntimeSecret({
      userId: "user-1", vaultKey: "vault-key-1", vaultOwnerToken: "vault-owner-token",
      credentialRef: "pkm:runtime_secrets.llm.gemini_api_key", secret: "synthetic-value",
      confirmation: { confirmedByUser: true, surface: "web", source: "runtime_secret_test" },
    });
    expect(store).toHaveBeenCalledTimes(1);
    expect(store.mock.calls[0]![0].expectedDataVersion).toBe(0);
  });

  it("stores a Gemini runtime key in the encrypted runtime_secrets domain without metadata leakage", async () => {
    const rawKey = "gemini-user-key-123";
    mockRuntimeRead().mockResolvedValue({
      llm: { other_provider_key: "keep-me", credential_mode: "hushh_managed_vertex" },
    });
    const storeSpy = vi
      .spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({ success: true });

    await PersonalKnowledgeModelService.storeRuntimeSecret({
      userId: "user-1",
      vaultKey: "vault-key-1",
      vaultOwnerToken: "vault-owner-token",
      confirmation: { confirmedByUser: true, surface: "web", source: "runtime_secret_test" },
      credentialRef: "pkm:runtime_secrets.llm.gemini_api_key",
      secret: ` ${rawKey} `,
    });

    expect(encryptDataMock).toHaveBeenCalledWith(
      expect.objectContaining({
        plaintext: JSON.stringify({
          llm: {
            other_provider_key: "keep-me",
            credential_mode: "hushh_managed_vertex",
            gemini_api_key: rawKey,
          },
        }),
      }),
    );
    expect(storeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        domain: "runtime_secrets",
        domainData: {
          llm: {
            other_provider_key: "keep-me",
            credential_mode: "hushh_managed_vertex",
            gemini_api_key: rawKey,
          },
        },
        summary: expect.objectContaining({
          consumer_visible: false,
          internal_only: true,
          configured_runtime_providers: ["gemini"],
          has_gemini_api_key: true,
          credential_mode: "hushh_managed_vertex",
        }),
      }),
    );

    const storedPayload = storeSpy.mock.calls[0]?.[0];
    expect(stringify(storedPayload?.summary)).not.toContain(rawKey);
    expect(stringify(storedPayload?.manifest)).not.toContain(rawKey);
    expect(stringify(storedPayload?.structureDecision)).not.toContain(rawKey);
    expect(storedPayload?.manifest?.externalizable_paths).toEqual([]);
    expect(storedPayload?.manifest?.paths).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          json_path: "llm.gemini_api_key",
          exposure_eligibility: false,
          sensitivity_label: "restricted",
        }),
        expect.objectContaining({
          json_path: "llm.credential_mode",
          exposure_eligibility: false,
          sensitivity_label: "restricted",
        }),
      ]),
    );
  });

  it("removes the Gemini runtime key while preserving sibling runtime secrets", async () => {
    mockRuntimeRead().mockResolvedValue({
      llm: {
        gemini_api_key: "remove-me",
        other_provider_key: "keep-me",
      },
    });
    const storeSpy = vi
      .spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({ success: true });

    await PersonalKnowledgeModelService.removeRuntimeSecret({
      userId: "user-1",
      vaultKey: "vault-key-1",
      vaultOwnerToken: "vault-owner-token",
      confirmation: { confirmedByUser: true, surface: "web", source: "runtime_secret_test" },
      credentialRef: "pkm:runtime_secrets.llm.gemini_api_key",
    });

    expect(storeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: "runtime_secrets",
        domainData: {
          llm: {
            other_provider_key: "keep-me",
          },
        },
        summary: expect.objectContaining({
          has_gemini_api_key: false,
          configured_runtime_providers: [],
          credential_mode: "byok",
        }),
      }),
    );
  });

  it("returns null when a runtime secret path is missing", async () => {
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue({
      llm: {},
    });

    await expect(
      PersonalKnowledgeModelService.loadRuntimeSecret({
        userId: "user-1",
        vaultKey: "vault-key-1",
        vaultOwnerToken: "vault-owner-token",
        credentialRef: "pkm:runtime_secrets.llm.gemini_api_key",
      }),
    ).resolves.toBeNull();
  });

  it("rejects invalid runtime credential refs before storage", async () => {
    const storeSpy = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData");

    await expect(
      PersonalKnowledgeModelService.storeRuntimeSecret({
        userId: "user-1",
        vaultKey: "vault-key-1",
        vaultOwnerToken: "vault-owner-token",
        credentialRef: "pkm:runtime_secrets",
        secret: "gemini-user-key-123",
      }),
    ).rejects.toThrow("Invalid PKM credential reference.");
    expect(storeSpy).not.toHaveBeenCalled();
  });

  it("rejects empty runtime secrets before encryption", async () => {
    const storeSpy = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData");

    await expect(
      PersonalKnowledgeModelService.storeRuntimeSecret({
        userId: "user-1",
        vaultKey: "vault-key-1",
        vaultOwnerToken: "vault-owner-token",
        credentialRef: "pkm:runtime_secrets.llm.gemini_api_key",
        secret: "   ",
      }),
    ).rejects.toThrow("Runtime secret is required.");
    expect(encryptDataMock).not.toHaveBeenCalled();
    expect(storeSpy).not.toHaveBeenCalled();
  });

  it("stores non-Gemini runtime keys without exposing raw key material in metadata", async () => {
    const rawKey = "openai-user-key-123";
    mockRuntimeRead().mockResolvedValue({
      llm: { gemini_api_key: "keep-gemini" },
    });
    const storeSpy = vi
      .spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValue({ success: true });

    await PersonalKnowledgeModelService.storeRuntimeSecret({
      userId: "user-1",
      vaultKey: "vault-key-1",
      vaultOwnerToken: "vault-owner-token",
      confirmation: { confirmedByUser: true, surface: "web", source: "runtime_secret_test" },
      credentialRef: "pkm:runtime_secrets.llm.openai_api_key",
      secret: rawKey,
    });

    expect(storeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: "runtime_secrets",
        domainData: {
          llm: {
            gemini_api_key: "keep-gemini",
            openai_api_key: rawKey,
          },
        },
        summary: expect.objectContaining({
          configured_runtime_providers: ["gemini", "openai"],
          configured_provider_count: 2,
          has_gemini_api_key: true,
          has_openai_api_key: true,
          has_claude_api_key: false,
          has_grok_api_key: false,
        }),
      }),
    );

    const storedPayload = storeSpy.mock.calls[0]?.[0];
    expect(stringify(storedPayload?.summary)).not.toContain(rawKey);
    expect(stringify(storedPayload?.manifest)).not.toContain(rawKey);
    expect(stringify(storedPayload?.structureDecision)).not.toContain(rawKey);
    expect(storedPayload?.manifest?.paths).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          json_path: "llm.claude_api_key",
          exposure_eligibility: false,
          sensitivity_label: "restricted",
        }),
        expect.objectContaining({
          json_path: "llm.grok_api_key",
          exposure_eligibility: false,
          sensitivity_label: "restricted",
        }),
        expect.objectContaining({
          json_path: "llm.openai_api_key",
          exposure_eligibility: false,
          sensitivity_label: "restricted",
        }),
      ]),
    );
  });
});

describe("PersonalKnowledgeModelService wallet commits", () => {
  const context = {
    userId: "synthetic-owner", vaultKey: "synthetic-key", vaultOwnerToken: "synthetic-token",
    scopePath: "summary" as const,
    explanation: "Synthetic owner confirmed a payment card.",
    confirmation: { confirmedByUser: true as const, surface: "web" as const, source: "one_wallet_add" },
  };
  const firstId = "card_123e4567-e89b-12d3-a456-426614174000";
  const nextId = "card_123e4567-e89b-12d3-a456-426614174001";
  const metadata = { brand: "visa", last4: "1111", expiry_month: 5, expiry_year: 2031, issuing_region: "" };
  const nextCard = { pan: "4111111111111111", cvv: "123", pin: "", cardholder_name: "Synthetic Owner", share_receipts: [{ messageId: "message", recipientName: "Private Recipient", recipientPersonRef: "private-person" }] };
  const safeNextCard = { pan: nextCard.pan, cardholder_name: nextCard.cardholder_name, share_receipts: nextCard.share_receipts };
  const applyMutation = (base: Record<string, unknown>) => ({
    ...base,
    summary: { ...(base.summary as Record<string, unknown>), [nextId]: metadata },
    secrets: { ...(base.secrets as Record<string, unknown>), [nextId]: nextCard },
  });

  function mockWalletRead() {
    const read = vi.fn<() => Promise<Record<string, unknown> | null>>();
    let revision = 7;
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainSnapshot").mockImplementation(async () => {
      const data = await read();
      return { data, snapshot: data === null ? null : {
        schemaVersion: "pkm_domain_snapshot.v1",
        userId: context.userId, domain: "wallet",
        encryptedBlob: { ciphertext: "synthetic", iv: "synthetic", tag: "synthetic", algorithm: "aes-256-gcm" },
        contentRevision: revision++, manifestRevision: 0, manifest: null,
        paths: [], scopes: [], updatedAt: null, etag: "synthetic", segmentIds: [],
      } };
    });
    return read;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    transport.native = false;
    encryptDataMock.mockReset().mockResolvedValue({ ciphertext: "synthetic", iv: "synthetic", tag: "synthetic" });
  });

  it("initializes an absent wallet and keeps credentials out of the plaintext envelope", async () => {
    mockWalletRead().mockResolvedValue(null);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    await PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation });
    const payload = store.mock.calls[0]![0];
    expect(payload.expectedDataVersion).toBe(0);
    expect(payload.mutationPlan?.source_revision).toBe(0);
    expect(payload.domainData).toEqual({ summary: { [nextId]: metadata }, secrets: { [nextId]: safeNextCard } });
    const plaintext = JSON.stringify([payload.summary, payload.manifest, payload.structureDecision]);
    for (const privateValue of [nextCard.pan, nextCard.cardholder_name, "Private Recipient", "private-person", '"cvv"', '"pin"', '"share_receipts"']) {
      expect(plaintext).not.toContain(privateValue);
    }
    expect(encryptDataMock).toHaveBeenCalledWith(expect.objectContaining({ plaintext: JSON.stringify(payload.domainData) }));
  });

  it("round-trips an explicitly entered manual code only inside encrypted private content", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const vaultKey = "7f".repeat(32), value = "007";
    encryptDataMock.mockImplementation(({ plaintext, keyHex }: { plaintext: string; keyHex: string }) => encryptData(plaintext, keyHex));
    mockWalletRead().mockResolvedValue(null);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    try {
      await PersonalKnowledgeModelService.storeWalletDomain({ ...context, vaultKey, securityCodeChange: { cardId: nextId, value }, applyMutation: base => ({ ...applyMutation(base), secrets: { [nextId]: { ...nextCard, manual_cvv: value } } }) });
      const payload = store.mock.calls[0][0];
      const decrypted = JSON.parse(await decryptData(payload.encryptedBlob as EncryptedPayload, vaultKey));
      expect(decrypted.secrets[nextId]).toEqual({ ...safeNextCard, manual_cvv: value });
      expect(JSON.stringify([payload.summary, payload.manifest, payload.structureDecision, payload.mutationPlan])).not.toContain("manual_cvv");
      expect(JSON.parse(await decryptData(payload.encryptedBlob.segments!.secrets as EncryptedPayload, vaultKey))[nextId].manual_cvv).toBe(value);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(["inject", "change", "drop", "drop-record", "drop-branch", "rebind", "chat-authority"])("blocks unauthorized manual code %s before encryption", async operation => {
    const value = "007";
    mockWalletRead().mockResolvedValue({ summary: { [nextId]: metadata }, secrets: { [nextId]: { ...safeNextCard, ...(operation !== "inject" ? { manual_cvv: value } : {}) } } });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    await expect(PersonalKnowledgeModelService.storeWalletDomain({ ...context,
      ...(operation === "chat-authority" ? { confirmation: { ...context.confirmation, source: "agent_chat_wallet_add" }, securityCodeChange: { cardId: nextId, value: "0123" } } : {}),
      applyMutation: base => {
        if (operation === "drop-branch") { delete base.secrets; return base; }
        if (operation === "rebind") return { ...base, secrets: { [nextId]: { ...safeNextCard, pan: "4242424242424242", manual_cvv: value } } };
        return { ...base, secrets: operation === "drop-record" ? {} : { [nextId]: { ...safeNextCard, ...(operation !== "drop" ? { manual_cvv: operation === "inject" ? value : "0123" } : {}) } } };
      },
    })).rejects.toThrow("Security code write unavailable");
    expect(encryptDataMock).not.toHaveBeenCalled(); expect(store).not.toHaveBeenCalled();
  });

  it("preserves a concurrent manual code through canonical conflict reconstruction", async () => {
    mockWalletRead().mockResolvedValueOnce({ summary: {}, secrets: {} }).mockResolvedValueOnce({ summary: { [firstId]: metadata }, secrets: { [firstId]: { ...safeNextCard, manual_cvv: "007" } } });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValueOnce({ success: false, conflict: true }).mockResolvedValueOnce({ success: true });
    await PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation });
    expect((store.mock.calls[1][0].domainData.secrets as Record<string, unknown>)[firstId]).toEqual({ ...safeNextCard, manual_cvv: "007" });
  });

  it("encrypts artwork atomically into the private segment and round-trips real AES-GCM bytes", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const vaultKey = "7f".repeat(32), artwork = { [nextId]: { source: "photo", version: 1, image: "data:image/png;base64,U1lOVEhFVElD", digest: "a".repeat(64), sanitizerVersion: 1 } };
    encryptDataMock.mockImplementation(({ plaintext, keyHex }: { plaintext: string; keyHex: string }) => encryptData(plaintext, keyHex));
    mockWalletRead().mockResolvedValue(null);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    try {
      await PersonalKnowledgeModelService.storeWalletDomain({ ...context, vaultKey, applyMutation: base => ({ ...applyMutation(base), artwork }) });
      const payload = store.mock.calls[0]![0], encrypted = payload.encryptedBlob;
      expect(JSON.parse(await decryptData(encrypted as EncryptedPayload, vaultKey))).toEqual({ summary: { [nextId]: metadata }, secrets: { [nextId]: safeNextCard }, artwork });
      expect(JSON.parse(await decryptData(encrypted.segments!.artwork as EncryptedPayload, vaultKey))).toEqual(artwork);
      const envelope = JSON.stringify([payload.summary, payload.manifest, payload.structureDecision, payload.mutationPlan]);
      expect(envelope).not.toContain("data:image"); expect(envelope).not.toContain(nextCard.pan); expect(envelope).not.toContain(nextCard.cardholder_name);
      expect(payload.manifest?.paths.find(row => row.json_path === "artwork")?.exposure_eligibility).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(["agent_chat_wallet_add", "one_wallet_share_card"])("blocks existing private artwork changes hidden behind summary by %s", async source => {
    const artwork = { [firstId]: { source: "neutral", version: 1 } };
    mockWalletRead().mockResolvedValue({ summary: { [firstId]: metadata }, secrets: { [firstId]: safeNextCard }, artwork });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    await expect(PersonalKnowledgeModelService.storeWalletDomain({ ...context, confirmation: { ...context.confirmation, source }, applyMutation: base => { (base.artwork as Record<string, unknown>)[firstId] = { source: "photo", image: "synthetic" }; return base; } })).rejects.toMatchObject({ name: "ReservedBranchWriteBlocked" });
    expect(store).not.toHaveBeenCalled(); expect(encryptDataMock).not.toHaveBeenCalled();
    await expect(PersonalKnowledgeModelService.storeWalletDomain({ ...context, confirmation: { ...context.confirmation, source }, applyMutation })).resolves.toMatchObject({ success: true });
  });

  it("scrubs nested legacy receipt security-code extras and refuses malformed per-card records", async () => {
    mockWalletRead().mockResolvedValue(null);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData").mockResolvedValue({ success: true });
    await PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation: base => ({ ...applyMutation(base), secrets: { [nextId]: { ...nextCard, share_receipts: [{ ...nextCard.share_receipts[0], cvv: "legacy-secret", pin: "legacy-pin", payload: { cvc: "legacy-cvc" } }] } } }) });
    const content = JSON.stringify(store.mock.calls[0]![0].domainData); expect(content).not.toContain("legacy-"); expect(content).not.toContain('"cvv"'); expect(content).not.toContain('"pin"'); expect(content).toContain("Private Recipient");
    encryptDataMock.mockClear(); store.mockClear();
    await expect(PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation: base => ({ ...applyMutation(base), secrets: { [nextId]: [nextCard] } }) })).rejects.toThrow("could not be read");
    expect(encryptDataMock).not.toHaveBeenCalled(); expect(store).not.toHaveBeenCalled();
  });

  it("does not dispatch a wallet receipt after its effect session changes while encrypting", async () => {
    mockWalletRead().mockResolvedValue(null);
    let current = true;
    encryptDataMock.mockImplementation(async () => { current = false; return { ciphertext: "synthetic", iv: "synthetic", tag: "synthetic" }; });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData");
    await expect(PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation, mayPublish: () => current })).rejects.toMatchObject({ name: "AbortError" });
    expect(store).not.toHaveBeenCalled();
  });

  it("does not replace an unreadable wallet with an empty collection", async () => {
    const failure = new Error("Synthetic encrypted wallet unavailable");
    mockWalletRead().mockRejectedValue(failure);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData");
    await expect(PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation })).rejects.toBe(failure);
    expect(store).not.toHaveBeenCalled();
    expect(encryptDataMock).not.toHaveBeenCalled();
  });

  it.each(["summary", "secrets"] as const)("does not overwrite a malformed %s branch", async (branch) => {
    const valid = { summary: { [firstId]: metadata }, secrets: { [firstId]: nextCard } };
    mockWalletRead().mockResolvedValue({ ...valid, [branch]: [valid[branch][firstId]] });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData");
    const mutate = vi.fn(applyMutation);
    await expect(PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation: mutate }))
      .rejects.toThrow("Your saved cards could not be read.");
    expect(mutate).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    expect(encryptDataMock).not.toHaveBeenCalled();
  });

  it("does not initialize an existing wallet whose decrypted root is null", async () => {
    mockWalletRead().mockResolvedValue({});
    const snapshot = (await PersonalKnowledgeModelService.loadDomainSnapshot({ ...context, domain: "wallet" })).snapshot;
    vi.mocked(PersonalKnowledgeModelService.loadDomainSnapshot).mockResolvedValue({ snapshot, data: null });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData");
    await expect(PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation }))
      .rejects.toThrow("Your saved cards could not be read.");
    expect(store).not.toHaveBeenCalled();
    expect(encryptDataMock).not.toHaveBeenCalled();
  });

  it("binds the decrypted revision and retains a concurrent card after a conflict", async () => {
    mockWalletRead()
      .mockResolvedValueOnce({ summary: {}, secrets: {} })
      .mockResolvedValueOnce({ summary: { [firstId]: metadata }, secrets: { [firstId]: { ...nextCard, cardholder_name: "Existing Owner" } } });
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValueOnce({ success: false, conflict: true })
      .mockResolvedValueOnce({ success: true });
    await PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation: async base => { await Promise.resolve(); return applyMutation(base); } });
    const initial = store.mock.calls[0]![0];
    const retried = store.mock.calls[1]![0];
    expect(initial.expectedDataVersion).toBe(7);
    expect(initial.mutationPlan?.source_revision).toBe(7);
    expect(retried.expectedDataVersion).toBe(8);
    expect(retried.mutationPlan?.source_revision).toBe(8);
    expect(retried.domainData).toMatchObject({
      summary: { [firstId]: metadata, [nextId]: metadata },
      secrets: { [firstId]: { cardholder_name: "Existing Owner" }, [nextId]: safeNextCard },
    });
  });

  it("stops conflict recovery if the fresh read fails", async () => {
    const failure = new TypeError("Failed to fetch");
    mockWalletRead().mockResolvedValueOnce({ summary: {}, secrets: {} }).mockRejectedValueOnce(failure);
    const store = vi.spyOn(PersonalKnowledgeModelService, "storeDomainData")
      .mockResolvedValueOnce({ success: false, conflict: true }).mockResolvedValue({ success: true });
    await expect(PersonalKnowledgeModelService.storeWalletDomain({ ...context, applyMutation })).rejects.toBe(failure);
    expect(store).toHaveBeenCalledTimes(1);
  });
});
