// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as session from "@/lib/auth/session-owner";
import { emptyMemoryV2, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { memoryClaimId } from "@/lib/pkm/memory-v3";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { classifyWikiClaimsForPkm } from "@/lib/files/wiki/pkm-projection-sync";
import { syncWikiPageProjections } from "@/lib/pkm/wiki-page-projection";
import { UNPLACED_WIKI_CLAIMS_KEY, UNPLACED_WIKI_CLAIMS_VERSION } from "@/lib/pkm/wiki-unplaced-claims";
import { ApiService } from "@/lib/services/api-service";
import { PersonalKnowledgeModelService as Pkm } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import * as placement from "@/lib/services/private-agent-specialist-chat";
import { SecureResourceCacheService } from "@/lib/services/secure-resource-cache-service";

const access = { owner: "owner", vaultKey: "a".repeat(64), ownerToken: "owner-token", check: () => {} };
const DAY = 24 * 60 * 60 * 1000;
const documentWith = (facts: string[]) =>
  spliceMemoryV2Page(emptyMemoryV2(), "memory", facts.map((fact) => `- ${fact}`).join("\n"));
const facts = (count: number, word = "Vague") => Array.from({ length: count }, (_, n) => `${word} remark ${n + 100}`);

describe("wiki facts that cannot be placed", () => {
  let data: Record<string, any>;
  let manifest: any;
  let device: Map<string, any>;
  let asked: string[][];
  /** What the service decides for one fact, or undefined when it has nowhere to go. */
  let decide: (fact: string) => Record<string, unknown> | undefined;
  let health: Record<string, unknown>;

  const seat = (fact: string) => ({
    target_domain: "travel", structure_decision: { target_domain: "travel" }, write_mode: "can_save",
    primary_json_path: `notes.n${fact.replace(/\D/g, "")}`,
    candidate_payload: { notes: { [`n${fact.replace(/\D/g, "")}`]: fact } },
  });
  const unlock = (markdown: string) => syncWikiPageProjections(access, { markdown });
  const remembered = () => Object.keys(device.get(UNPLACED_WIKI_CLAIMS_KEY)?.claims ?? {});

  beforeEach(() => {
    data = {};
    manifest = null;
    device = new Map();
    asked = [];
    decide = () => undefined;
    health = {};
    vi.spyOn(Pkm, "loadRuntimeSecret").mockResolvedValue(null);
    vi.spyOn(session, "snapshotValidatedAuthSessionOwner").mockReturnValue({ userId: access.owner } as any);
    vi.spyOn(placement, "ownerContentIsPrivate").mockResolvedValue(false);
    // Like the service: every fact is a segment, and only the first 8 are prepared.
    vi.spyOn(ApiService, "apiFetch").mockImplementation(async (_url, init) => {
      const batch = String(JSON.parse(String(init?.body)).message).split("\n").map((line) => line.slice(2));
      asked.push(batch);
      return Response.json({
        preview_cards: batch.slice(0, 8).map((fact) => ({ source_quote: fact, write_mode: "do_not_save", ...decide(fact) })),
        validation_hints: batch.length > 8 ? ["split_recommended"] : [],
        ...health,
      }) as any;
    });
    vi.spyOn(Pkm, "getMetadata").mockResolvedValue({ domains: [{ key: "travel" }] } as any);
    vi.spyOn(Pkm, "getDomainManifest").mockImplementation(async () => manifest);
    vi.spyOn(Pkm, "getMutationSharingImpact").mockResolvedValue({
      activeRecipientCount: 0, recipientLabels: [], entersNextExportRevision: false,
      summary: "", affectedGrantIds: [], affectedExportIds: [],
    } as any);
    vi.spyOn(PkmDomainResourceService, "getManyStaleFirst").mockImplementation(async () => ({
      snapshots: { travel: { data } }, failedDomains: [],
    } as any));
    vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockImplementation(async (params: any) => {
      await params.beforeEffect();
      const plan = await params.build({ currentDomainData: data, currentManifest: manifest });
      if (!plan.unchanged) ({ domainData: data, manifest } = plan);
      return { success: true, dataVersion: 1 } as any;
    });
    vi.spyOn(SecureResourceCacheService, "read").mockImplementation(async ({ resourceKey }) =>
      structuredClone(device.get(resourceKey) ?? null));
    vi.spyOn(SecureResourceCacheService, "write").mockImplementation(async ({ resourceKey, value }) => {
      device.set(resourceKey, structuredClone(value));
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("asks once about 240 unchanged facts, however often the vault is unlocked", async () => {
    const markdown = documentWith(facts(240));
    await unlock(markdown);
    expect(asked).toHaveLength(30);
    expect(new Set(asked.flat()).size).toBe(240);
    await unlock(markdown);
    await unlock(markdown);
    expect(asked).toHaveLength(30);
  });

  it("asks again only about a fact that changed", async () => {
    await unlock(documentWith(facts(20)));
    asked = [];
    await unlock(documentWith([...facts(19), "Vague remark, reworded 500"]));
    expect(asked).toEqual([["Vague remark, reworded 500"]]);
  });

  it("asks again when the placement version changes, and after 30 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T00:00:00Z") });
    const markdown = documentWith(facts(8));
    await unlock(markdown);
    device.get(UNPLACED_WIKI_CLAIMS_KEY).version = "0:older";
    await unlock(markdown);
    expect(asked).toHaveLength(2);
    expect(device.get(UNPLACED_WIKI_CLAIMS_KEY).version).toBe(UNPLACED_WIKI_CLAIMS_VERSION);
    vi.setSystemTime(Date.now() + 29 * DAY);
    await unlock(markdown);
    expect(asked).toHaveLength(2);
    vi.setSystemTime(Date.now() + 2 * DAY);
    await unlock(markdown);
    expect(asked).toHaveLength(3);
  });

  it("saves every fact that has a place at the first unlock, and remembers only the others", async () => {
    decide = (fact) => (fact.startsWith("Seat") ? seat(fact) : undefined);
    const result = await unlock(documentWith([...facts(12), ...facts(12, "Seat")]));
    expect(result.materializedCount).toBe(12);
    expect(Object.keys(data.notes)).toHaveLength(12);
    expect(remembered().sort()).toEqual((await Promise.all(facts(12).map(memoryClaimId))).sort());
    // Ids only. The record never repeats what the owner wrote.
    expect(JSON.stringify([...device.values()])).not.toContain("remark");
  });

  it("prepares every fact for the other callers too, 8 at a time", async () => {
    decide = seat;
    const mappings = await classifyWikiClaimsForPkm(access, facts(20));
    expect(asked.map((batch) => batch.length)).toEqual([8, 8, 4]);
    expect(mappings.map(({ statement }) => statement)).toEqual(facts(20));
  });

  it.each([429, 500, 503])("remembers nothing after HTTP %s, and saves the facts next time", async (status) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    decide = (fact) => (fact.startsWith("Seat") ? seat(fact) : undefined);
    const markdown = documentWith([...facts(8), ...facts(4, "Faint"), ...facts(4, "Seat")]);
    const healthy = vi.mocked(ApiService.apiFetch).getMockImplementation()!;
    vi.mocked(ApiService.apiFetch).mockImplementationOnce(healthy)
      .mockImplementationOnce(async () => Response.json({ detail: { code: "BUSY" } }, { status }) as any);
    await expect(unlock(markdown)).rejects.toThrow();
    // The first answer was a real decision. The second request decided nothing.
    expect(remembered()).toHaveLength(8);
    asked = [];
    expect((await unlock(markdown)).materializedCount).toBe(4);
    expect(asked).toEqual([[...facts(4, "Faint"), ...facts(4, "Seat")]]);
  });

  it.each([
    ["a fallback answer", { used_fallback: true }],
    ["a failed stage", { error: "memory_intent_agent_fallback" }],
    ["an unmatched quote", { validation_hints: ["segment_quote_unmatched"] }],
    ["a missing card list", { preview_cards: null }],
  ])("never treats %s as a decision", async (_name, answer) => {
    health = answer;
    const markdown = documentWith(facts(8));
    await unlock(markdown);
    expect(remembered()).toEqual([]);
    health = {};
    decide = seat;
    expect((await unlock(markdown)).materializedCount).toBe(8);
  });

  it("asks again with fewer facts when they did not all fit in one answer", async () => {
    vi.mocked(ApiService.apiFetch).mockImplementation(async (_url, init) => {
      const batch = String(JSON.parse(String(init?.body)).message).split("\n").map((line) => line.slice(2));
      asked.push(batch);
      return Response.json({
        preview_cards: batch.slice(0, 2).map((fact) => ({ source_quote: fact, ...seat(fact) })),
        validation_hints: batch.length > 2 ? ["split_recommended"] : [],
      }) as any;
    });
    expect((await unlock(documentWith(facts(8)))).materializedCount).toBe(8);
    expect(remembered()).toEqual([]);
    expect(asked.map((batch) => batch.length)).toEqual([8, 4, 2, 2]);
  });

  it("stops asking when one fact alone never fits", async () => {
    health = { preview_cards: [], validation_hints: ["split_recommended"] };
    const markdown = documentWith(facts(2));
    await unlock(markdown);
    expect(asked.map((batch) => batch.length)).toEqual([2, 1, 1]);
    await unlock(markdown);
    expect(asked).toHaveLength(3);
  });

  it("remembers a fact the service will not save alone, but not one held for a recipient", async () => {
    decide = (fact) => ({
      ...seat(fact), write_mode: "confirm_first",
      ...(fact.endsWith("101") ? { sharing_impact: { active_recipient_count: 1, recipient_labels: [] } } : {}),
    });
    expect((await unlock(documentWith(facts(2)))).candidateCount).toBe(2);
    expect(remembered()).toEqual([await memoryClaimId("Vague remark 100")]);
  });

  it("drops a forgotten fact, and always asks when the owner saves one in chat", async () => {
    const [kept, forgotten] = facts(2) as [string, string];
    await unlock(documentWith([kept, forgotten]));
    await syncWikiPageProjections(access, {
      previousMarkdown: documentWith([kept, forgotten]), markdown: documentWith([kept]),
    });
    expect(remembered()).toEqual([await memoryClaimId(kept)]);
    asked = [];
    await syncWikiPageProjections(access, {
      previousMarkdown: emptyMemoryV2(), markdown: documentWith([kept]), explicitChatSave: true,
    });
    expect(asked).toEqual([[kept]]);
  });
});
