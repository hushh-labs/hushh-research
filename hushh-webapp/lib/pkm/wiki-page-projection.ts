import { AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT, loadAgentPkmAutoSavePolicy } from "@/lib/agent/agent-pkm-auto-save-policy";
/** Client-only projection of the committed paged Wiki. Markdown is the source
 * of truth. Neither a projection nor its absence authorizes a sharing change. */
import type { SharedFilesAccess } from "@/lib/files/shared/store";
import { sha256Hex, validateProjectionDomain, validateProjectionJsonPath } from "@/lib/files/wiki/contracts";
import {
  WIKI_CLAIMS_PER_PREPARATION, materializeWikiReceiptToPkm, prepareWikiClaimsForPkm,
  retractStaleWikiProjectionsFromPkm,
  type StaledWikiProjectionDescriptor, type WikiPkmProjectionProvenance,
} from "@/lib/files/wiki/pkm-projection-sync";
import { WIKI_PROJECTIONS_BRANCH } from "@/lib/personal-knowledge-model/manifest";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { MEMORY_V2_MAX_CHARS, MEMORY_V2_MAX_PAGES, parseMemoryV2 } from "./memory-v2";
import { memoryClaimId, olderMemoryClaimId, pageStatements } from "./memory-v3";
import { PkmDomainResourceService } from "./pkm-domain-resource";
import { loadUnplacedWikiClaims } from "./wiki-unplaced-claims";
import { findSecretSpans } from "./secret-patterns";
import { splitSecretPlaceholders } from "./secret-span-guard";

type Claim = {
  pageId: string; pageRevision: number; claimId: string; statement: string; slug: string;
  /** Its id before symbols counted. The same as `claimId` for most facts. */
  olderId: string;
};

type ProjectionInput = {
  markdown: string;
  previousMarkdown?: string;
  changedPages?: readonly string[];
  signal?: AbortSignal;
  explicitChatSave?: boolean;
  surface?: "web" | "chat";
};

function factualStatements(body: string) {
  let fence = "";
  const visible = body.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split("\n").filter((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      return false;
    }
    return !fence && !line.includes("[[") && !/^\s*[-*+]\s+\[.+?\]\(.+?\)\s*$/.test(line);
  });
  return pageStatements(visible.join("\n")).filter((statement) =>
    !findSecretSpans(statement).length &&
    !splitSecretPlaceholders(statement).some((part) => part.kind === "secret"));
}

async function claims(markdown: string) {
  const parsed = parseMemoryV2(markdown);
  // Never infer Forget from a partial page read or a truncated index. Older v2
  // documents can predate style.md, but always include these three core pages.
  if (!parsed.ok || markdown.length > MEMORY_V2_MAX_CHARS || parsed.pages.length > MEMORY_V2_MAX_PAGES ||
      !["memory", "identity", "soul"].every((slug) => parsed.pages.some((page) => page.slug === slug))) {
    throw new Error("WIKI_PKM_INVALID_DOCUMENT");
  }
  const facts = new Map<string, Claim>();
  for (const { slug, body } of parsed.pages) {
    if (slug === "style" || slug === "soul") continue;
    const pageId = `wpg_${(await sha256Hex(`paged-wiki|${slug}`)).slice(0, 16)}`;
    const pageRevision = parseInt((await sha256Hex(body)).slice(0, 7), 16) + 1;
    for (const statement of factualStatements(body)) {
      const claimId = await memoryClaimId(statement);
      if (!facts.has(claimId)) facts.set(claimId, { pageId, pageRevision, claimId, olderId: await olderMemoryClaimId(statement), statement, slug });
    }
  }
  return facts;
}

async function receiptId(pageId: string, claimId: string, domain: string, path: string) {
  const digest = await sha256Hex(`paged-wiki|${pageId}|${claimId}|${domain}|${path}`);
  return `wpr_${digest.slice(0, 16)}`;
}

// Read the encrypted provenance, never reclassify deleted text. Verify our own
// receipt namespace so a legacy Wiki claim cannot be retracted by this adapter.
async function inventory(access: SharedFilesAccess) {
  const metadata = await PersonalKnowledgeModelService.getMetadata(access.owner, true, access.ownerToken);
  const domains = metadata.domains.flatMap(({ key }) => {
    try { return [validateProjectionDomain(key)]; } catch { return []; }
  });
  const owned: StaledWikiProjectionDescriptor[] = [];
  if (!domains.length) return owned;
  access.check();
  const batch = await PkmDomainResourceService.getManyStaleFirst({
    userId: access.owner, vaultKey: access.vaultKey, vaultOwnerToken: access.ownerToken,
    domains, forceRefresh: true, backgroundRefresh: false,
  });
  access.check();
  if (batch.failedDomains?.length) throw new Error("WIKI_PKM_INVENTORY_INCOMPLETE");
  for (const domain of domains) {
    const ledger = batch.snapshots[domain]?.data[WIKI_PROJECTIONS_BRANCH];
    if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) continue;
    for (const [path, entry] of Object.entries(ledger as Record<string, WikiPkmProjectionProvenance>)) {
      if (!entry || entry.receipt_id !== await receiptId(entry.page_id, entry.claim_id, domain, path)) continue;
      owned.push({
        domain, jsonPath: validateProjectionJsonPath(path), receiptId: entry.receipt_id,
        claimId: entry.claim_id, pageId: entry.page_id, pageRevision: entry.page_revision,
        sourceRevision: entry.source_revision,
      });
    }
  }
  return owned;
}

export type WikiProjectionSyncResult = {
  materializedCount: number;
  candidateCount: number;
  conflictedCount: number;
  retractedCount: number;
};

export async function syncWikiPageProjections(
  session: SharedFilesAccess,
  input: ProjectionInput,
): Promise<WikiProjectionSyncResult> {
  const access = { ...session, check() { input.signal?.throwIfAborted(); session.check(); } };
  access.check();
  const result: WikiProjectionSyncResult = {
    materializedCount: 0,
    candidateCount: 0,
    conflictedCount: 0,
    retractedCount: 0,
  };
  const current = await claims(input.markdown);
  const previous = input.previousMarkdown ? await claims(input.previousMarkdown) : new Map<string, Claim>();
  const removed = new Set([...previous.keys()].filter((id) => !current.has(id)));
  const backfill = input.previousMarkdown === undefined;
  const changed = new Set(input.changedPages);
  const pending = [...current.values()].filter(({ claimId, slug }) =>
    !previous.has(claimId) && (backfill || !input.changedPages || changed.has(slug)));
  access.check();
  if (!pending.length && !removed.size && !backfill) return result;

  const owned = backfill || removed.size ? await inventory(access) : [];
  // A receipt can carry the id a fact had before symbols counted. It still belongs to that
  // fact, so it is not withdrawn by an update, and it is withdrawn when that fact is removed.
  const older = (facts: Iterable<Claim>) => new Set([...facts].filter(({ claimId, olderId }) => claimId !== olderId).map(({ olderId }) => olderId));
  const removedOlder = older([...previous.values()].filter(({ claimId }) => removed.has(claimId)));
  const currentOlder = older(current.values());
  const stale = owned.filter(({ claimId }) => removed.has(claimId) || (!current.has(claimId) &&
    (removedOlder.has(claimId) || (backfill && !currentOlder.has(claimId)))));
  if (stale.length) {
    const retraction = await retractStaleWikiProjectionsFromPkm(access, stale, { requireSharingImpact: true });
    if (!retraction.allSucceeded) throw new Error("WIKI_PKM_RETRACTION_INCOMPLETE");
    result.retractedCount = retraction.retractedPaths.length;
  }
  // Never apply a single chat approval to an entire cold or recovered document.
  // A disabled policy must still allow the provenance-backed withdrawal above.
  const explicitChatSave = !backfill && input.explicitChatSave === true;
  const projected = new Set(owned.map(({ claimId }) => claimId));
  const unplaced = await loadUnplacedWikiClaims(access, current);
  access.check();
  const onlyOlder = (id: string) => !current.has(id) && [...current.values()].filter(({ olderId }) => olderId === id).length === 1;
  const additions = pending.filter(({ claimId, olderId }) =>
    !projected.has(claimId) && !(onlyOlder(olderId) && projected.has(olderId)) && (explicitChatSave || !unplaced.has(claimId)));
  if (!additions.length) return result;
  const policy = explicitChatSave ? null : await loadAgentPkmAutoSavePolicy({
    userId: access.owner, vaultKey: access.vaultKey, vaultOwnerToken: access.ownerToken,
  });
  access.check();
  if (policy && !policy.enabled) return result;
  // Preserve each original statement and never substitute a model-authored
  // paraphrase for provenance. A larger batch would silently lose its tail.
  const batches: Claim[][] = [];
  const enqueue = (items: Claim[], size: number) => {
    for (let start = 0; start < items.length; start += size) batches.push(items.slice(start, start + size));
  };
  enqueue(additions, WIKI_CLAIMS_PER_PREPARATION);
  for (let batch = batches.shift(); batch; batch = batches.shift()) {
    access.check();
    const { mappings, complete, split, unplaced: silent } = await prepareWikiClaimsForPkm(
      access, batch.map(({ statement }) => statement), input.signal, { requirePreparation: true },
    );
    access.check();
    const declined = batch.filter(({ statement }) => silent.includes(statement));
    if (complete && split && batch.length > 1) {
      // Not a decision: these claims did not fit in the answer.
      enqueue(declined.splice(0), Math.ceil(batch.length / 2));
    }
    for (const item of batch) {
      const mapping = mappings.find((candidate) => candidate.statement === item.statement);
      if (!mapping) continue;
      if (mapping.requiresConfirmation || mapping.sharingImpact?.activeRecipientCount) {
        // A recipient can leave, so only the service's own refusal is remembered.
        if (!mapping.sharingImpact?.activeRecipientCount) declined.push(item);
        result.candidateCount++;
        continue;
      }
      const { targetDomain: domain, jsonPath, proposedValue } = mapping;
      const outcome = await materializeWikiReceiptToPkm(access, {
        ...item, domain, jsonPath, proposedValue, sourceRevision: item.pageRevision,
        receiptId: await receiptId(item.pageId, item.claimId, domain, jsonPath),
      }, {
        insertOnly: true, ownerConfirmed: false, explicitChatSave,
        surface: input.surface, autoSaveEnabledAtIso: policy?.enabledAt ?? AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT,
      });
      if (outcome.outcome === "materialized") result.materializedCount++;
      else if (outcome.outcome === "conflicted") result.conflictedCount++;
      else result.candidateCount++;
    }
    // An outage or a partial answer is retried at the next unlock.
    access.check();
    if (complete) await unplaced.remember(declined.map(({ claimId }) => claimId));
  }
  access.check();
  return result;
}
