"use client";

import { DurableResourceError } from "@/lib/services/durable-resource-error";
import type { PrivateReceiptMailbox } from "@/lib/services/gmail-receipts-service";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import type { RecentReceiptRow } from "@/lib/profile/gmail-receipt-presentation";
import {
  isReceiptIconHint,
  resolveReceiptIconHint,
  sanitizeCategoryLabel,
  type ReceiptIconHint,
} from "./receipt-category-contract";
import { receiptAccountBinding, type ReceiptSnapshot } from "./receipt-snapshot";

export const RECEIPT_PREFS_PREFIX = "mail_receipt_prefs.v1:";
const RECEIPT_PREFS_MAX_BYTES = 32 * 1024;
const MAX_MERCHANT_OVERRIDES = 60;
const MAX_RECEIPT_OVERRIDES = 120;
const MAX_CUSTOM_CATEGORIES = 40;
const MAX_VOCABULARY_HINTS = 40;

export interface ReceiptCategoryOverride {
  category: string;
  icon_hint: ReceiptIconHint | null;
  updated_at: string;
}

export interface ReceiptCustomCategory {
  label: string;
  icon_hint: ReceiptIconHint;
}

export interface ReceiptPreferencesV1 {
  schema: "mail_receipt_prefs.v1";
  updated_at: string;
  merchant_overrides: Record<string, ReceiptCategoryOverride>;
  receipt_overrides: Record<string, ReceiptCategoryOverride>;
  custom_categories: ReceiptCustomCategory[];
}

export interface OwnerScanHints {
  owner_category_vocabulary: string[];
  owner_merchant_overrides: Array<{
    merchant: string;
    category: string;
    icon_hint?: ReceiptIconHint;
  }>;
}

export type ReceiptPrefsSession = {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  isCurrent?: () => boolean;
  privateMailbox?: PrivateReceiptMailbox;
};

export function emptyReceiptPreferences(now = new Date().toISOString()): ReceiptPreferencesV1 {
  return {
    schema: "mail_receipt_prefs.v1",
    updated_at: now,
    merchant_overrides: {},
    receipt_overrides: {},
    custom_categories: [],
  };
}

export function normalizeMerchantOverrideKey(merchant: string | null | undefined): string {
  return String(merchant || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .slice(0, 100);
}

function validateOverrideEntry(value: unknown): ReceiptCategoryOverride {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt category override.");
  }
  const entry = value as Record<string, unknown>;
  const category = sanitizeCategoryLabel(entry.category);
  if (!category) {
    throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt override category.");
  }
  const iconHint =
    entry.icon_hint === null || entry.icon_hint === undefined
      ? null
      : isReceiptIconHint(entry.icon_hint)
        ? entry.icon_hint
        : null;
  const updatedAt =
    typeof entry.updated_at === "string" && entry.updated_at.length <= 40
      ? entry.updated_at
      : new Date().toISOString();
  return { category, icon_hint: iconHint, updated_at: updatedAt };
}

export function validateReceiptPreferences(raw: unknown): ReceiptPreferencesV1 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DurableResourceError("schema_invalid", "schema", "Invalid receipt preferences.");
  }
  const data = raw as Record<string, unknown>;
  if (data.schema !== "mail_receipt_prefs.v1") {
    throw new DurableResourceError("schema_invalid", "schema", "Unsupported receipt preferences schema.");
  }
  const merchantRaw =
    data.merchant_overrides && typeof data.merchant_overrides === "object" && !Array.isArray(data.merchant_overrides)
      ? (data.merchant_overrides as Record<string, unknown>)
      : {};
  const receiptRaw =
    data.receipt_overrides && typeof data.receipt_overrides === "object" && !Array.isArray(data.receipt_overrides)
      ? (data.receipt_overrides as Record<string, unknown>)
      : {};
  const merchantOverrides: Record<string, ReceiptCategoryOverride> = {};
  for (const [key, val] of Object.entries(merchantRaw).slice(0, MAX_MERCHANT_OVERRIDES)) {
    const cleanKey = normalizeMerchantOverrideKey(key);
    if (!cleanKey) continue;
    merchantOverrides[cleanKey] = validateOverrideEntry(val);
  }
  const receiptOverrides: Record<string, ReceiptCategoryOverride> = {};
  for (const [key, val] of Object.entries(receiptRaw).slice(0, MAX_RECEIPT_OVERRIDES)) {
    const cleanKey = key.trim().slice(0, 340);
    if (!cleanKey) continue;
    receiptOverrides[cleanKey] = validateOverrideEntry(val);
  }
  const customCategories: ReceiptCustomCategory[] = [];
  const seenCustom = new Set<string>();
  if (Array.isArray(data.custom_categories)) {
    for (const item of data.custom_categories) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const label = sanitizeCategoryLabel(obj.label);
      if (!label) continue;
      const folded = label.toLowerCase();
      if (seenCustom.has(folded)) continue;
      seenCustom.add(folded);
      customCategories.push({
        label,
        icon_hint: resolveReceiptIconHint(obj.icon_hint, label),
      });
      if (customCategories.length >= MAX_CUSTOM_CATEGORIES) break;
    }
  }
  const validated: ReceiptPreferencesV1 = {
    schema: "mail_receipt_prefs.v1",
    updated_at:
      typeof data.updated_at === "string" && data.updated_at.length <= 40
        ? data.updated_at
        : new Date().toISOString(),
    merchant_overrides: merchantOverrides,
    receipt_overrides: receiptOverrides,
    custom_categories: customCategories,
  };
  if (new TextEncoder().encode(JSON.stringify(validated)).length > RECEIPT_PREFS_MAX_BYTES) {
    throw new DurableResourceError("schema_invalid", "schema", "Receipt preferences exceed 32 KiB.");
  }
  return validated;
}

export function resolveCategoryOverride(
  prefs: ReceiptPreferencesV1 | null | undefined,
  params: { receiptKey?: string | null; ref?: string | null; merchantName?: string | null },
): ReceiptCategoryOverride | null {
  if (!prefs) return null;
  if (params.receiptKey && prefs.receipt_overrides[params.receiptKey]) {
    return prefs.receipt_overrides[params.receiptKey]!;
  }
  if (params.ref && prefs.receipt_overrides[params.ref]) {
    return prefs.receipt_overrides[params.ref]!;
  }
  const merchantKey = normalizeMerchantOverrideKey(params.merchantName);
  if (merchantKey && prefs.merchant_overrides[merchantKey]) {
    return prefs.merchant_overrides[merchantKey]!;
  }
  return null;
}

export function applyReceiptPreferencesToSnapshot(
  snapshot: ReceiptSnapshot,
  prefs: ReceiptPreferencesV1 | null | undefined,
): ReceiptSnapshot {
  if (
    !prefs ||
    (!Object.keys(prefs.merchant_overrides).length && !Object.keys(prefs.receipt_overrides).length)
  ) {
    return snapshot;
  }
  let changed = false;
  const rows = snapshot.rows.map((row) => {
    const override = resolveCategoryOverride(prefs, {
      ref: row.ref,
      merchantName: row.display_kind === "merchant" ? row.merchant : null,
    });
    if (!override) return row;
    const nextHint = override.icon_hint ?? resolveReceiptIconHint(row.icon_hint, override.category);
    if (row.category === override.category && row.icon_hint === nextHint) return row;
    changed = true;
    return { ...row, category: override.category, icon_hint: nextHint };
  });
  return changed ? { ...snapshot, rows } : snapshot;
}

export function applyReceiptPreferencesToRows(
  rows: readonly RecentReceiptRow[],
  prefs: ReceiptPreferencesV1 | null | undefined,
): RecentReceiptRow[] {
  if (
    !prefs ||
    (!Object.keys(prefs.merchant_overrides).length && !Object.keys(prefs.receipt_overrides).length)
  ) {
    return [...rows];
  }
  return rows.map((row) => {
    const override = resolveCategoryOverride(prefs, {
      receiptKey: row.primaryReceiptKey,
      ref: row.id,
      merchantName: row.displayKind === "merchant" ? row.merchantName : null,
    });
    if (!override) return row;
    const nextHint = override.icon_hint ?? resolveReceiptIconHint(row.iconHint, override.category);
    return {
      ...row,
      category: override.category,
      iconHint: nextHint,
      searchText: `${row.searchText} ${override.category}`.trim(),
    };
  });
}

export function upsertReceiptCategoryOverride(
  current: ReceiptPreferencesV1 | null | undefined,
  params: {
    scope: "merchant" | "receipt";
    merchantName?: string | null;
    receiptKey?: string | null;
    category: string;
    iconHint: ReceiptIconHint;
  },
): ReceiptPreferencesV1 {
  const cleanCategory = sanitizeCategoryLabel(params.category);
  if (!cleanCategory) {
    throw new Error("Enter a valid category name (2–40 characters).");
  }
  const now = new Date().toISOString();
  const base = current ? structuredClone(current) : emptyReceiptPreferences(now);
  const override: ReceiptCategoryOverride = {
    category: cleanCategory,
    icon_hint: params.iconHint,
    updated_at: now,
  };
  if (params.scope === "merchant") {
    const key = normalizeMerchantOverrideKey(params.merchantName);
    if (key) {
      base.merchant_overrides[key] = override;
      const entries = Object.entries(base.merchant_overrides);
      if (entries.length > MAX_MERCHANT_OVERRIDES) {
        entries.sort((a, b) => b[1].updated_at.localeCompare(a[1].updated_at));
        base.merchant_overrides = Object.fromEntries(entries.slice(0, MAX_MERCHANT_OVERRIDES));
      }
    }
    if (params.receiptKey && base.receipt_overrides[params.receiptKey]) {
      delete base.receipt_overrides[params.receiptKey];
    }
  } else if (params.receiptKey) {
    base.receipt_overrides[params.receiptKey] = override;
    const entries = Object.entries(base.receipt_overrides);
    if (entries.length > MAX_RECEIPT_OVERRIDES) {
      entries.sort((a, b) => b[1].updated_at.localeCompare(a[1].updated_at));
      base.receipt_overrides = Object.fromEntries(entries.slice(0, MAX_RECEIPT_OVERRIDES));
    }
  }
  const folded = cleanCategory.toLowerCase();
  const existingIdx = base.custom_categories.findIndex(
    (entry) => entry.label.toLowerCase() === folded,
  );
  if (existingIdx >= 0) {
    base.custom_categories[existingIdx] = { label: cleanCategory, icon_hint: params.iconHint };
  } else {
    base.custom_categories = [
      { label: cleanCategory, icon_hint: params.iconHint },
      ...base.custom_categories,
    ].slice(0, MAX_CUSTOM_CATEGORIES);
  }
  base.updated_at = now;
  return validateReceiptPreferences(base);
}

export function buildOwnerScanHints(
  snapshot: ReceiptSnapshot | null | undefined,
  prefs: ReceiptPreferencesV1 | null | undefined,
): OwnerScanHints {
  const counts = new Map<string, { label: string; count: number }>();
  const addLabel = (raw: string | null | undefined, weight = 1) => {
    const label = sanitizeCategoryLabel(raw);
    if (!label) return;
    const folded = label.toLowerCase();
    if (folded === "uncategorized" || folded === "other") return;
    const prev = counts.get(folded);
    counts.set(folded, { label: prev?.label ?? label, count: (prev?.count ?? 0) + weight });
  };
  for (const item of prefs?.custom_categories ?? []) addLabel(item.label, 3);
  for (const item of Object.values(prefs?.merchant_overrides ?? {})) addLabel(item.category, 2);
  for (const row of snapshot?.rows ?? []) addLabel(row.category, 1);

  const vocabulary = [...counts.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, MAX_VOCABULARY_HINTS)
    .map((entry) => entry.label);

  const merchantDisplayByKey = new Map<string, string>();
  for (const row of snapshot?.rows ?? []) {
    if (row.display_kind === "merchant" && row.merchant) {
      merchantDisplayByKey.set(normalizeMerchantOverrideKey(row.merchant), row.merchant);
    }
  }
  const overrides = Object.entries(prefs?.merchant_overrides ?? {})
    .slice(0, MAX_MERCHANT_OVERRIDES)
    .map(([key, entry]) => ({
      merchant: merchantDisplayByKey.get(key) || key,
      category: entry.category,
      ...(entry.icon_hint ? { icon_hint: entry.icon_hint } : {}),
    }));

  return {
    owner_category_vocabulary: vocabulary,
    owner_merchant_overrides: overrides,
  };
}

async function writeLocalReadThroughCache(
  session: ReceiptPrefsSession,
  resourceKey: string,
  validated: ReceiptPreferencesV1,
): Promise<void> {
  if (!session.vaultKey || !session.vaultOwnerToken) return;
  try {
    const expected = await SecureDurableResourceService.version(session.userId, resourceKey);
    await SecureDurableResourceService.write({
      ...session,
      resourceKey,
      value: validated,
      expected,
      isCurrent: session.isCurrent ?? (() => true),
      validateReadback: validateReceiptPreferences,
    });
  } catch {
    // Local cache mirror is best-effort when private-agent storage is authoritative.
  }
}

async function readLocalPreferences(
  session: ReceiptPrefsSession,
  resourceKey: string,
): Promise<ReceiptPreferencesV1 | null> {
  try {
    const stored = await SecureDurableResourceService.read<ReceiptPreferencesV1>(
      session.userId,
      resourceKey,
      session.vaultKey,
      session.isCurrent,
    );
    return stored ? validateReceiptPreferences(stored.value) : null;
  } catch {
    return null;
  }
}

export interface LoadedReceiptPreferences {
  prefs: ReceiptPreferencesV1 | null;
  revision: number;
}

export async function readCachedReceiptPreferences(
  session: ReceiptPrefsSession,
  accountOrBinding: string,
  options: { alreadyBound?: boolean; privateMailbox?: PrivateReceiptMailbox } = {},
): Promise<LoadedReceiptPreferences | null> {
  const mailbox = options.privateMailbox ?? session.privateMailbox;
  if (!session.vaultKey || !session.userId) return null;
  if (mailbox) {
    try {
      const { PrivateMailStateService } = await import("@/lib/services/private-mail-state-service");
      const cached = await PrivateMailStateService.readCached(session, mailbox, "receipt_prefs");
      if (cached) {
        return { prefs: validateReceiptPreferences(cached.value), revision: cached.revision };
      }
    } catch {
      // Fall through to local read-through cache.
    }
  }
  const binding = options.alreadyBound
    ? accountOrBinding
    : await receiptAccountBinding(accountOrBinding);
  const local = await readLocalPreferences(session, RECEIPT_PREFS_PREFIX + binding);
  return local ? { prefs: local, revision: 0 } : null;
}

export async function loadReceiptPreferencesWithRevision(
  session: ReceiptPrefsSession,
  accountOrBinding: string,
  options: { alreadyBound?: boolean; privateMailbox?: PrivateReceiptMailbox } = {},
): Promise<LoadedReceiptPreferences> {
  if (!session.vaultKey || !session.userId) return { prefs: null, revision: 0 };
  const binding = options.alreadyBound
    ? accountOrBinding
    : await receiptAccountBinding(accountOrBinding);
  const resourceKey = RECEIPT_PREFS_PREFIX + binding;
  const mailbox = options.privateMailbox ?? session.privateMailbox;
  if (mailbox) {
    try {
      const { PrivateMailStateService } = await import("@/lib/services/private-mail-state-service");
      const remote = await PrivateMailStateService.read(session, mailbox, "receipt_prefs");
      if (remote) {
        const validated = validateReceiptPreferences(remote.value);
        void writeLocalReadThroughCache(session, resourceKey, validated);
        return { prefs: validated, revision: remote.revision };
      }
      const legacy = await readLocalPreferences(session, resourceKey);
      if (!legacy) return { prefs: null, revision: 0 };
      try {
        const revision = await PrivateMailStateService.write(
          session,
          mailbox,
          "receipt_prefs",
          legacy,
          0,
        );
        return { prefs: legacy, revision };
      } catch (failure) {
        if (!(failure instanceof DurableResourceError) || failure.code !== "stale_version") {
          return { prefs: legacy, revision: 0 };
        }
        const committed = await PrivateMailStateService.read(session, mailbox, "receipt_prefs");
        if (!committed) return { prefs: legacy, revision: 0 };
        const validated = validateReceiptPreferences(committed.value);
        void writeLocalReadThroughCache(session, resourceKey, validated);
        return { prefs: validated, revision: committed.revision };
      }
    } catch {
      const fallback = await readLocalPreferences(session, resourceKey);
      return { prefs: fallback, revision: 0 };
    }
  }
  return { prefs: await readLocalPreferences(session, resourceKey), revision: 0 };
}

export async function loadReceiptPreferences(
  session: ReceiptPrefsSession,
  accountOrBinding: string,
  options: { alreadyBound?: boolean; privateMailbox?: PrivateReceiptMailbox } = {},
): Promise<ReceiptPreferencesV1 | null> {
  const loaded = await loadReceiptPreferencesWithRevision(session, accountOrBinding, options);
  return loaded.prefs;
}

export async function saveReceiptPreferencesWithRevision(
  session: ReceiptPrefsSession,
  accountOrBinding: string,
  prefs: ReceiptPreferencesV1,
  options: {
    alreadyBound?: boolean;
    privateMailbox?: PrivateReceiptMailbox;
    expectedRevision?: number;
  } = {},
): Promise<{ prefs: ReceiptPreferencesV1; revision: number }> {
  if (!session.vaultKey || !session.vaultOwnerToken) {
    throw new DurableResourceError("key_unavailable", "authority", "Unlock your vault to save category changes.");
  }
  const validated = validateReceiptPreferences(prefs);
  const binding = options.alreadyBound
    ? accountOrBinding
    : await receiptAccountBinding(accountOrBinding);
  const resourceKey = RECEIPT_PREFS_PREFIX + binding;
  const mailbox = options.privateMailbox ?? session.privateMailbox;
  if (mailbox) {
    const { PrivateMailStateService } = await import("@/lib/services/private-mail-state-service");
    let expectedRevision = options.expectedRevision ?? 0;
    try {
      const revision = await PrivateMailStateService.write(
        session,
        mailbox,
        "receipt_prefs",
        validated,
        expectedRevision,
      );
      await writeLocalReadThroughCache(session, resourceKey, validated);
      return { prefs: validated, revision };
    } catch (failure) {
      if (!(failure instanceof DurableResourceError) || failure.code !== "stale_version") {
        throw failure;
      }
      const latest = await PrivateMailStateService.read(session, mailbox, "receipt_prefs");
      expectedRevision = latest?.revision ?? 0;
      const merged = latest
        ? mergeReceiptPreferences(validateReceiptPreferences(latest.value), validated)
        : validated;
      const revision = await PrivateMailStateService.write(
        session,
        mailbox,
        "receipt_prefs",
        merged,
        expectedRevision,
      );
      await writeLocalReadThroughCache(session, resourceKey, merged);
      return { prefs: merged, revision };
    }
  }
  const expected = await SecureDurableResourceService.version(session.userId, resourceKey);
  await SecureDurableResourceService.write({
    ...session,
    resourceKey,
    value: validated,
    expected,
    isCurrent: session.isCurrent ?? (() => true),
    validateReadback: validateReceiptPreferences,
  });
  return { prefs: validated, revision: expected.revision + 1 };
}

export async function saveReceiptPreferences(
  session: ReceiptPrefsSession,
  accountOrBinding: string,
  prefs: ReceiptPreferencesV1,
  options: {
    alreadyBound?: boolean;
    privateMailbox?: PrivateReceiptMailbox;
    expectedRevision?: number;
  } = {},
): Promise<ReceiptPreferencesV1> {
  const saved = await saveReceiptPreferencesWithRevision(session, accountOrBinding, prefs, options);
  return saved.prefs;
}

function mergeReceiptPreferences(
  remote: ReceiptPreferencesV1,
  incoming: ReceiptPreferencesV1,
): ReceiptPreferencesV1 {
  const merchant_overrides = { ...remote.merchant_overrides, ...incoming.merchant_overrides };
  const receipt_overrides = { ...remote.receipt_overrides, ...incoming.receipt_overrides };
  const seen = new Set<string>();
  const custom_categories: ReceiptCustomCategory[] = [];
  for (const entry of [...incoming.custom_categories, ...remote.custom_categories]) {
    const key = entry.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    custom_categories.push(entry);
    if (custom_categories.length >= MAX_CUSTOM_CATEGORIES) break;
  }
  return validateReceiptPreferences({
    schema: "mail_receipt_prefs.v1",
    updated_at: incoming.updated_at,
    merchant_overrides,
    receipt_overrides,
    custom_categories,
  });
}
