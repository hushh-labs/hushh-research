"use client";

/**
 * The reserved `secrets` PKM domain: the single boundary that stores, lists,
 * reveals and removes the owner's secrets. Mirrors the Wallet storage contract
 * (`PersonalKnowledgeModelService.storeWalletDomain`): client-side AES-256-GCM
 * under the vault key, an explicit manifest with one non-exposable branch, and
 * a plaintext summary that carries bookkeeping only (the server refuses
 * anything else, `secrets_domain_validation.py`).
 *
 * Domain data shape (inside the encrypted blob):
 *   { items: { [sec_id]: { label, kind, pattern_id, file_to, offer_noun,
 *                          value, created_at, filed_to? } } }
 *
 * The writer is the registered feature writer `secrets_vault`; sending a
 * message or tapping Save is the owner's own act, so every write is an
 * owner-confirmed plan through `PkmWriteCoordinator`. Values leave this module
 * only through `revealSecret`, to the secure reveal card.
 */

import type {
  DomainManifest,
  PathDescriptor,
  StructureDecision,
} from "@/lib/personal-knowledge-model/manifest";
import { sha256Hex, type PkmUserConfirmation } from "@/lib/personal-knowledge-model/mutation-plan";
import {
  CURRENT_PKM_CONTRACT_VERSION,
  CURRENT_READABLE_PROJECTION_VERSION,
  CURRENT_READABLE_SUMMARY_VERSION,
  currentDomainContractVersion,
} from "@/lib/personal-knowledge-model/upgrade-contracts";
import { parsePasskeyRecord } from "@/lib/pkm/passkey-record";
import type { SecretFileTo, SecretKind } from "@/lib/pkm/secret-patterns";
import type { ResolvedSecret, SecretCapture } from "@/lib/pkm/secret-span-guard";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { InformationExchangeService } from "@/lib/services/information-exchange-service";
import { buildWebsiteCredentialItem, parseWebsiteCredentialItem, websiteCredentialSummary, websiteLoginInput, WEBSITE_SECRET_ID,
  WebsiteCredentialError, type WebsiteLoginInput, type WebsiteLoginSummary } from "./website-credential";
import {
  normalizeVaultGovernance,
  serializeVaultGovernance,
  vaultCategoryForSecretKind,
  type VaultItemGovernance,
} from "./vault-governance";

export const SECRETS_DOMAIN = "secrets";
const ITEMS_BRANCH = "items";
const SECRET_ID = /^sec_[a-f0-9]{16}$/;

export type SecretsVaultContext = {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  beforeEffect?: () => Promise<void>;
};

/** One stored secret, without its value. Safe to render and to name to a model. */
export type SecretItemSummary = {
  id: string;
  label: string;
  kind: SecretKind;
  patternId: string;
  fileTo: SecretFileTo;
  offerNoun: string | null;
  createdAt: string;
  filedTo: Exclude<SecretFileTo, "none"> | null;
  websiteLogin?: boolean;
  notes?: string;
  governance?: VaultItemGovernance;
};

export type ManualSecretInput = {
  id?: string;
  label: string;
  kind: SecretKind;
  value: string;
  notes?: string;
  governance?: Partial<VaultItemGovernance>;
};

export type SaveSecretCapturesResult =
  | { ok: true; resolved: ReadonlyMap<string, ResolvedSecret> }
  | { ok: false; reason: "locked" | "failed" | "not_persistable"; message: string };

/** A reveal or change was asked for without an unlocked vault. Nothing was read. */
export class SecretsLockedError extends Error {
  constructor() {
    super("Unlock your vault to see this secret.");
    this.name = "SecretsLockedError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function itemsOf(domainData: unknown): Record<string, Record<string, unknown>> {
  const items = isRecord(domainData) && isRecord(domainData.items) ? domainData.items : {};
  return Object.fromEntries(
    Object.entries(items).filter((entry): entry is [string, Record<string, unknown>] =>
      SECRET_ID.test(entry[0]) && isRecord(entry[1]) && entry[1].kind !== "card_security_code"),
  );
}

function toSummary(id: string, item: Record<string, unknown>): SecretItemSummary {
  const fileTo = String(item.file_to ?? "none");
  const filedTo = String(item.filed_to ?? "");
  const isLogin = Boolean(parseWebsiteCredentialItem(id, item));
  const kind = String(item.kind ?? "credential") as SecretKind;
  const category = vaultCategoryForSecretKind(kind, isLogin);
  return {
    id,
    label: String(item.label ?? "Secret"),
    kind,
    patternId: String(item.pattern_id ?? ""),
    ...(isLogin ? { websiteLogin: true } : {}),
    fileTo: (fileTo === "wallet" || fileTo === "kyc_identity_documents" ? fileTo : "none") as SecretFileTo,
    offerNoun: typeof item.offer_noun === "string" ? item.offer_noun : null,
    createdAt: String(item.created_at ?? ""),
    filedTo: filedTo === "wallet" || filedTo === "kyc_identity_documents" ? filedTo : null,
    ...(typeof item.notes === "string" && item.notes.trim() ? { notes: item.notes.trim() } : {}),
    governance: normalizeVaultGovernance(item.governance, category),
  };
}

function requireUnlocked(context: SecretsVaultContext): { userId: string; vaultKey: string; vaultOwnerToken: string } {
  if (!context.userId || !context.vaultKey || !context.vaultOwnerToken) throw new SecretsLockedError();
  return { userId: context.userId, vaultKey: context.vaultKey, vaultOwnerToken: context.vaultOwnerToken };
}

/**
 * Artifacts for the reserved `secrets` domain: one branch, `items`, never
 * exposable and consent-required, and a summary holding only bookkeeping and
 * a count. No label and no value ever reaches the plaintext index.
 */
export async function buildSecretsArtifacts(params: {
  userId: string;
  domainData: Record<string, unknown>;
  previousManifest: DomainManifest | null;
}): Promise<{ summary: Record<string, unknown>; manifest: DomainManifest }> {
  const nowIso = new Date().toISOString();
  const domainContractVersion = currentDomainContractVersion(SECRETS_DOMAIN);
  const manifestVersion = Math.max(1, params.previousManifest?.manifest_version || 0) + 1;
  const previousHandle = params.previousManifest?.scope_registry?.find(
    (entry) => String(entry.summary_projection?.top_level_scope_path || "") === ITEMS_BRANCH,
  )?.scope_handle;
  const scopeHandle = previousHandle && /^(?:s|scope|pending)_[A-Za-z0-9_-]{6,128}$/.test(previousHandle)
    ? previousHandle
    : `s_${(await sha256Hex(`${params.userId}:${SECRETS_DOMAIN}:${ITEMS_BRANCH}`)).slice(0, 12)}`;
  const summary = {
    domain_intent: SECRETS_DOMAIN,
    manifest_version: manifestVersion,
    domain_contract_version: domainContractVersion,
    readable_summary_version: CURRENT_READABLE_SUMMARY_VERSION,
    pkm_contract_version: CURRENT_PKM_CONTRACT_VERSION,
    readable_projection_version: CURRENT_READABLE_PROJECTION_VERSION,
    consumer_visible: false,
    internal_only: false,
    storage_mode: "encrypted_domain",
    item_count: Object.keys(itemsOf(params.domainData)).length,
  };
  const paths: PathDescriptor[] = [{
    json_path: ITEMS_BRANCH,
    parent_path: null,
    path_type: "object",
    exposure_eligibility: false,
    consent_label: "Secrets",
    sensitivity_label: "restricted",
    segment_id: ITEMS_BRANCH,
    scope_handle: scopeHandle,
    source_agent: "secrets_vault",
  }];
  const structureDecision: StructureDecision = {
    action: params.previousManifest ? "extend_domain" : "create_domain",
    target_domain: SECRETS_DOMAIN,
    json_paths: [ITEMS_BRANCH],
    top_level_scope_paths: [ITEMS_BRANCH],
    externalizable_paths: [],
    summary_projection: summary,
    sensitivity_labels: { [ITEMS_BRANCH]: "restricted" },
    confidence: 1,
    source_agent: "secrets_vault",
    contract_version: 1,
  };
  const manifest: DomainManifest = {
    domain: SECRETS_DOMAIN,
    manifest_version: manifestVersion,
    domain_contract_version: domainContractVersion,
    readable_summary_version: CURRENT_READABLE_SUMMARY_VERSION,
    pkm_contract_version: CURRENT_PKM_CONTRACT_VERSION,
    readable_projection_version: CURRENT_READABLE_PROJECTION_VERSION,
    upgraded_at: nowIso,
    structure_decision: structureDecision,
    summary_projection: summary,
    top_level_scope_paths: [ITEMS_BRANCH],
    externalizable_paths: [],
    segment_ids: [ITEMS_BRANCH],
    path_count: 1,
    externalizable_path_count: 0,
    last_structured_at: nowIso,
    last_content_at: nowIso,
    paths,
    scope_registry: [{
      scope_handle: scopeHandle,
      scope_label: "Secrets",
      segment_ids: [ITEMS_BRANCH],
      sensitivity_tier: "restricted",
      scope_kind: "reserved_domain_branch",
      exposure_enabled: false,
      visibility_posture: "consent_required",
      default_projection_ready: false,
      default_projection_updated_at: null,
      summary_projection: {
        top_level_scope_path: ITEMS_BRANCH,
        consumer_visible: false,
        internal_only: false,
        visibility_reason: "A secret leaves the vault only through a per-item grant the owner starts.",
        storage_mode: "encrypted_domain",
      },
    }],
  };
  return { summary, manifest };
}

async function writeItems(params: {
  context: { userId: string; vaultKey: string; vaultOwnerToken: string };
  confirmation: PkmUserConfirmation;
  mutate: (items: Record<string, Record<string, unknown>>) => Record<string, Record<string, unknown>>;
  beforeEffect?: () => Promise<void>;
}) {
  return PkmWriteCoordinator.saveMergedDomain({
    userId: params.context.userId,
    domain: SECRETS_DOMAIN,
    vaultKey: params.context.vaultKey,
    vaultOwnerToken: params.context.vaultOwnerToken,
    confirmation: params.confirmation,
    beforeEffect: params.beforeEffect,
    build: async (writeContext) => {
      await params.beforeEffect?.();
      const base = isRecord(writeContext.currentDomainData) ? writeContext.currentDomainData : {};
      const domainData = { ...base, [ITEMS_BRANCH]: params.mutate({ ...itemsOf(base) }) };
      const artifacts = await buildSecretsArtifacts({
        userId: params.context.userId,
        domainData,
        previousManifest: writeContext.currentManifest,
      });
      return {
        domainData,
        summary: artifacts.summary,
        manifest: artifacts.manifest,
        mergeDecision: { merge_mode: "replace_domain" },
        scopePath: ITEMS_BRANCH,
      };
    },
  });
}

async function loadItems(context: SecretsVaultContext): Promise<Record<string, Record<string, unknown>>> {
  const unlocked = requireUnlocked(context);
  await context.beforeEffect?.();
  const { data } = await PersonalKnowledgeModelService.loadDomainSnapshot({
    userId: unlocked.userId,
    domain: SECRETS_DOMAIN,
    vaultKey: unlocked.vaultKey,
    vaultOwnerToken: unlocked.vaultOwnerToken,
    force: true,
  });
  await context.beforeEffect?.();
  return itemsOf(data);
}

export class SecretsVaultService {
  /** The owner's explicit recovery action. Old ciphertext is never modified. */
  static async importLegacyWebsiteLogins(context: SecretsVaultContext): Promise<number> {
    const unlocked = requireUnlocked(context);
    const { readLegacyWebsiteLogins } = await import("./legacy-website-logins");
    const legacy = await readLegacyWebsiteLogins(context);
    const records = await Promise.all(legacy.map(async value => ({ ...value,
      secretId: `sec_${(await sha256Hex(`${context.userId}:credentials:${value.id}`)).slice(0, 16)}` })));
    if (!records.length) return 0;
    const imported = new Set<string>();
    const result = await writeItems({ context: unlocked, beforeEffect: context.beforeEffect,
      confirmation: { confirmedByUser: true, source: "secrets_vault", surface: "web" }, mutate: items => {
        imported.clear();
        for (const record of records) {
          const existing = items[record.secretId];
          if (existing) {
            const marker = existing.legacy_source;
            if (!isRecord(marker) || marker.domain !== "credentials" || marker.id !== record.id || marker.revision !== record.revision) throw new WebsiteCredentialError("LEGACY_LOGIN_CONFLICT");
            continue;
          }
          imported.add(record.secretId);
          items[record.secretId] = { ...buildWebsiteCredentialItem(record.input),
            legacy_source: { domain: "credentials", id: record.id, revision: record.revision } };
        }
        return items;
      } });
    if (!result.success) throw new WebsiteCredentialError("LEGACY_LOGIN_IMPORT_UNCONFIRMED");
    const readback = await loadItems(context);
    for (const record of records) {
      const stored = readback[record.secretId];
      const checked = parseWebsiteCredentialItem(record.secretId, stored);
      if (!stored || !checked || !isRecord(stored.legacy_source) ||
        stored.legacy_source.domain !== "credentials" || stored.legacy_source.id !== record.id || imported.has(record.secretId) && (checked.value !== record.input.password ||
          checked.credential.username !== record.input.username || JSON.stringify(checked.bound_origins) !== JSON.stringify(record.input.boundOrigins) ||
          checked.totp_secret !== record.input.totpSecret || checked.credential.notes !== record.input.notes)) throw new WebsiteCredentialError("LEGACY_LOGIN_IMPORT_UNCONFIRMED");
    }
    return records.length;
  }

  static async listWebsiteLogins(context: SecretsVaultContext): Promise<WebsiteLoginSummary[]> {
    return Object.entries(await loadItems(context)).flatMap(([id, value]) => {
      const item = parseWebsiteCredentialItem(id, value);
      return item ? [websiteCredentialSummary(id, item)] : [];
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Fresh source identity for a human-approved, single-use Browser lease. */
  static async websiteLoginSnapshot(context: SecretsVaultContext, id: string) {
    const unlocked = requireUnlocked(context);
    if (!WEBSITE_SECRET_ID.test(id)) throw new WebsiteCredentialError("WEBSITE_LOGIN_UNAVAILABLE");
    await context.beforeEffect?.();
    const loaded = await PersonalKnowledgeModelService.loadDomainSnapshot({ ...unlocked, domain: SECRETS_DOMAIN, force: true });
    await context.beforeEffect?.();
    const item = parseWebsiteCredentialItem(id, itemsOf(loaded.data)[id]);
    if (!item || !loaded.snapshot?.contentRevision || !loaded.snapshot.manifestRevision) throw new WebsiteCredentialError("WEBSITE_LOGIN_UNAVAILABLE");
    return { item, contentRevision: loaded.snapshot.contentRevision, manifestRevision: loaded.snapshot.manifestRevision };
  }

  static async readWebsiteLogin(context: SecretsVaultContext, id: string): Promise<WebsiteLoginInput> {
    const { item } = await this.websiteLoginSnapshot(context, id);
    return { label: item.label, boundOrigins: item.bound_origins, username: item.credential.username, password: item.value,
      ...(item.totp_secret ? { totpSecret: item.totp_secret } : {}), ...(item.credential.notes ? { notes: item.credential.notes } : {}),
      staySignedInEnabled: item.stay_signed_in_enabled };
  }

  static async saveWebsiteLogin(context: SecretsVaultContext, input: WebsiteLoginInput, existing?: WebsiteLoginSummary): Promise<boolean> {
    const unlocked = requireUnlocked(context);
    const checked = websiteLoginInput(input);
    const id = existing?.id ?? `sec_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    if (!WEBSITE_SECRET_ID.test(id)) throw new WebsiteCredentialError("WEBSITE_LOGIN_INVALID");
    const result = await writeItems({ context: unlocked, beforeEffect: context.beforeEffect,
      confirmation: { confirmedByUser: true, source: "secrets_vault", surface: "web" }, mutate: items => {
        const old = parseWebsiteCredentialItem(id, items[id]);
        if (existing && (!old || old.revision !== existing.revision || old.updated_at !== existing.updatedAt)) throw new WebsiteCredentialError("WEBSITE_REVISION_STALE");
        if (!existing && items[id]) throw new WebsiteCredentialError("WEBSITE_REVISION_STALE");
        items[id] = buildWebsiteCredentialItem(checked, old ?? undefined);
        return items;
      } });
    return result.success;
  }

  static async importCsvWebsiteLogins(
    context: SecretsVaultContext,
    rows: readonly WebsiteLoginInput[],
  ): Promise<{ created: number; updated: number }> {
    const unlocked = requireUnlocked(context);
    const checkedRows = rows.map((row) => websiteLoginInput(row));
    if (!checkedRows.length) return { created: 0, updated: 0 };
    let created = 0;
    let updated = 0;
    const result = await writeItems({
      context: unlocked,
      beforeEffect: context.beforeEffect,
      confirmation: { confirmedByUser: true, source: "secrets_vault", surface: "web" },
      mutate: (items) => {
        created = 0;
        updated = 0;
        const existingByKey = new Map<string, string>();
        for (const [id, raw] of Object.entries(items)) {
          const parsed = parseWebsiteCredentialItem(id, raw);
          if (parsed) {
            existingByKey.set(`${parsed.credential.origin}\u0000${parsed.credential.username}`, id);
          }
        }
        for (const checked of checkedRows) {
          const lookupKey = `${checked.boundOrigins[0]!}\u0000${checked.username}`;
          const matchedId = existingByKey.get(lookupKey);
          if (matchedId) {
            const old = parseWebsiteCredentialItem(matchedId, items[matchedId]);
            const mergedOrigins = websiteLoginInput({
              ...checked,
              boundOrigins: [
                ...new Set([...checked.boundOrigins, ...(old?.bound_origins ?? [])]),
              ].slice(0, 16),
              ...(old?.totp_secret ? { totpSecret: old.totp_secret } : {}),
            });
            items[matchedId] = buildWebsiteCredentialItem(mergedOrigins, old ?? undefined);
            updated += 1;
            continue;
          }
          let id = `sec_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
          while (items[id]) {
            id = `sec_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
          }
          items[id] = buildWebsiteCredentialItem(checked);
          existingByKey.set(lookupKey, id);
          created += 1;
        }
        return items;
      },
    });
    if (!result.success) throw new WebsiteCredentialError("WEBSITE_CSV_IMPORT_UNCONFIRMED");
    return { created, updated };
  }

  static async removeWebsiteLogin(context: SecretsVaultContext, selected: WebsiteLoginSummary): Promise<boolean> {
    const unlocked = requireUnlocked(context);
    const result = await writeItems({ context: unlocked, beforeEffect: context.beforeEffect,
      confirmation: { confirmedByUser: true, source: "secrets_vault_remove", surface: "web" }, mutate: items => {
        const item = parseWebsiteCredentialItem(selected.id, items[selected.id]);
        if (!item || item.revision !== selected.revision || item.updated_at !== selected.updatedAt) throw new WebsiteCredentialError("WEBSITE_REVISION_STALE");
        delete items[selected.id]; return items;
      } });
    if (result.success) {
      await InformationExchangeService.cascadeWipeSecrets(
        { secret_id: selected.id, reason: "secrets_vault_remove" },
        unlocked.vaultOwnerToken,
      ).catch(() => undefined);
    }
    return result.success;
  }

  /**
   * Save the secrets the guard captured from one outgoing turn. An item that
   * already holds the same value is reused, so its placeholder names it.
   * Returns the final id and label per provisional capture id.
   */
  static async saveCaptures(params: SecretsVaultContext & {
    captures: readonly SecretCapture[];
    surface: PkmUserConfirmation["surface"];
  }): Promise<SaveSecretCapturesResult> {
    if (params.captures.some(capture => capture.kind === "card_security_code")) return { ok: false, reason: "not_persistable", message: "Card security codes cannot be saved." };
    if (params.captures.length === 0) return { ok: true, resolved: new Map() };
    let context: ReturnType<typeof requireUnlocked>;
    try {
      context = requireUnlocked(params);
    } catch {
      return { ok: false, reason: "locked", message: "Unlock your vault so this secret can be kept in Secrets." };
    }
    const resolved = new Map<string, ResolvedSecret>();
    const createdAt = new Date().toISOString();
    const result = await writeItems({
      context,
      confirmation: { confirmedByUser: true, surface: params.surface, source: "secrets_vault" },
      mutate: (items) => {
        resolved.clear();
        const byValue = new Map(Object.entries(items).map(([id, item]) => [String(item.value ?? ""), id]));
        for (const capture of params.captures) {
          const existingId = byValue.get(capture.value);
          if (existingId) {
            resolved.set(capture.id, { id: existingId, label: String(items[existingId]?.label ?? capture.label) });
            continue;
          }
          items[capture.id] = {
            label: capture.label,
            kind: capture.kind,
            pattern_id: capture.patternId,
            file_to: capture.fileTo,
            offer_noun: capture.offerNoun,
            value: capture.value,
            created_at: createdAt,
          };
          byValue.set(capture.value, capture.id);
          resolved.set(capture.id, { id: capture.id, label: capture.label });
        }
        return items;
      },
    });
    if (!result.success) {
      return { ok: false, reason: result.saveState === "blocked_pending_unlock" ? "locked" : "failed",
        message: "This secret couldn't be saved, so nothing was sent. Try again." };
    }
    return { ok: true, resolved };
  }

  /** Labels and kinds only: what the Secrets list and One may know. */
  static async listSecrets(context: SecretsVaultContext): Promise<SecretItemSummary[]> {
    const items = await loadItems(context);
    return Object.entries(items)
      .map(([id, item]) => toSummary(id, item))
      .sort((left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0));
  }

  /**
   * Decrypt one value for the secure reveal card. Requires an unlocked vault;
   * the caller holds the value in component state only and never logs it.
   */
  static async revealSecret(context: SecretsVaultContext & { secretId: string }): Promise<string | null> {
    const items = await loadItems(context);
    const value = items[context.secretId]?.value;
    return typeof value === "string" && value ? value : null;
  }

  static async removeSecret(context: SecretsVaultContext & { secretId: string; beforeEffect?: () => Promise<void> }): Promise<boolean> {
    const unlocked = requireUnlocked(context);
    const result = await writeItems({
      context: unlocked,
      confirmation: { confirmedByUser: true, surface: "web", source: "secrets_vault_remove" },
      beforeEffect: context.beforeEffect,
      mutate: (items) => {
        delete items[context.secretId];
        return items;
      },
    });
    if (result.success) {
      await InformationExchangeService.cascadeWipeSecrets(
        { secret_id: context.secretId, reason: "secrets_vault_remove" },
        unlocked.vaultOwnerToken,
      ).catch(() => undefined);
    }
    return result.success;
  }

  /** Manually create or update an encrypted API key, ID number, or secure note in Secrets. */
  static async saveManualSecret(
    context: SecretsVaultContext,
    input: ManualSecretInput,
  ): Promise<{ ok: boolean; id: string }> {
    const unlocked = requireUnlocked(context);
    const record = input.kind === "passkey" ? parsePasskeyRecord(input.value) : null;
    if (input.kind === "passkey" && (!record || /-----BEGIN .*PRIVATE KEY-----/.test(input.notes ?? ""))) {
      throw new WebsiteCredentialError("SECRET_ITEM_INVALID");
    }
    const label = record ? 'Passkey · ' + record.rpDomain : input.label.trim().slice(0, 128);
    const value = record ? JSON.stringify(record) : input.value;
    if (!label || !value || value.length > 16_384 || input.kind === "card_security_code") {
      throw new WebsiteCredentialError("SECRET_ITEM_INVALID");
    }
    const id = input.id && SECRET_ID.test(input.id)
      ? input.id
      : `sec_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();
    const category = vaultCategoryForSecretKind(input.kind, false);
    const result = await writeItems({
      context: unlocked,
      beforeEffect: context.beforeEffect,
      confirmation: { confirmedByUser: true, source: "secrets_vault", surface: "web" },
      mutate: (items) => {
        const existing = items[id];
        if (existing && existing.kind !== input.kind && (existing.kind === "passkey" || record)) {
          throw new WebsiteCredentialError("SECRET_ITEM_INVALID");
        }
        const governance = normalizeVaultGovernance(
          { ...(isRecord(existing?.governance) ? existing.governance : {}), ...(input.governance ?? {}) },
          category,
        );
        const notes = input.notes?.trim().slice(0, 2048);
        items[id] = {
          ...(existing ?? {}),
          label,
          kind: input.kind,
          pattern_id: typeof existing?.pattern_id === "string" && existing.pattern_id
            ? existing.pattern_id
            : `manual_${input.kind}`,
          file_to: existing?.file_to ?? "none",
          offer_noun: existing?.offer_noun ?? null,
          value,
          ...(notes ? { notes } : {}),
          governance: serializeVaultGovernance(governance),
          created_at: typeof existing?.created_at === "string" && existing.created_at ? existing.created_at : nowIso,
          updated_at: nowIso,
        };
        if (!notes) delete items[id]!.notes;
        return items;
      },
    });
    return { ok: result.success, id };
  }

  /** Update PKM governance flags (Vault-only vs Blind Broker, Consent sharing) on any secret or login. */
  static async updateSecretGovernance(
    context: SecretsVaultContext,
    secretId: string,
    patch: Partial<VaultItemGovernance>,
  ): Promise<boolean> {
    const unlocked = requireUnlocked(context);
    if (!SECRET_ID.test(secretId)) return false;
    const nowIso = new Date().toISOString();
    const result = await writeItems({
      context: unlocked,
      beforeEffect: context.beforeEffect,
      confirmation: { confirmedByUser: true, source: "secrets_vault", surface: "web" },
      mutate: (items) => {
        const existing = items[secretId];
        if (!existing) return items;
        const isLogin = Boolean(parseWebsiteCredentialItem(secretId, existing));
        const category = vaultCategoryForSecretKind(String(existing.kind ?? "credential"), isLogin);
        const current = normalizeVaultGovernance(existing.governance, category);
        const next = normalizeVaultGovernance({ ...current, ...patch }, category);
        items[secretId] = {
          ...existing,
          governance: serializeVaultGovernance(next),
          updated_at: nowIso,
          ...(typeof existing.revision === "number" ? { revision: existing.revision + 1 } : {}),
        };
        return items;
      },
    });
    return result.success;
  }

  /** Record that the owner filed this secret in Wallet or Identity documents. */
  static async markFiled(context: SecretsVaultContext & {
    secretId: string;
    filedTo: Exclude<SecretFileTo, "none">;
    beforeEffect?: () => Promise<void>;
  }): Promise<boolean> {
    const unlocked = requireUnlocked(context);
    const result = await writeItems({
      context: unlocked,
      confirmation: { confirmedByUser: true, surface: "web", source: "secrets_vault" },
      beforeEffect: context.beforeEffect,
      mutate: (items) => {
        const item = items[context.secretId];
        if (item) items[context.secretId] = { ...item, filed_to: context.filedTo };
        return items;
      },
    });
    return result.success;
  }
}
