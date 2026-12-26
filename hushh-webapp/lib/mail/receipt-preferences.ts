"use client";

import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { DurableResourceError } from "@/lib/services/durable-resource-error";
import type { PrivateReceiptMailbox } from "@/lib/services/gmail-receipts-service";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { RecentReceiptRow } from "@/lib/profile/gmail-receipt-presentation";
import {
  isReceiptIconHint,
  resolveReceiptIconHint,
  sanitizeCategoryLabel,
  type ReceiptIconHint,
} from "./receipt-category-contract";
import {
  receiptAccountBinding,
  registerProjectedReceiptSnapshot,
  type ReceiptSnapshot,
} from "./receipt-snapshot";

export const RECEIPT_PREFS_PREFIX = "mail_receipt_prefs.v1:";
const RECEIPT_PREFS_MAX_BYTES = 32 * 1024;
const MAX_MERCHANT_OVERRIDES = 60;
const MAX_RECEIPT_OVERRIDES = 120;
const MAX_CUSTOM_CATEGORIES = 40;
const MAX_VOCABULARY_HINTS = 40;

type PrefsMutationDelta = {
  deletedReceiptKeys: ReadonlySet<string>;
};

const prefsMutationDeltas = new WeakMap<ReceiptPreferencesV1, PrefsMutationDelta>();

function overrideTimestamp(entry: { updated_at: string }): number {
  const parsed = Date.parse(entry.updated_at);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareOverrideNewestFirst(
  a: readonly [string, ReceiptCategoryOverride],
  b: readonly [string, ReceiptCategoryOverride],
): number {
  const diff = overrideTimestamp(b[1]) - overrideTimestamp(a[1]);
  if (diff !== 0) return diff;
  return b[1].updated_at.localeCompare(a[1].updated_at) || a[0].localeCompare(b[0]);
}

function isNewerOrEqualTimestamp(candidate: string, baseline: string): boolean {
  const cTs = overrideTimestamp({ updated_at: candidate });
  const bTs = overrideTimestamp({ updated_at: baseline });
  if (cTs !== bTs) return cTs > bTs;
  return candidate >= baseline;
}

function prefsByteLength(prefs: ReceiptPreferencesV1): number {
  return new TextEncoder().encode(JSON.stringify(prefs)).length;
}

function capOverridesNewestFirst(
  overrides: Record<string, ReceiptCategoryOverride>,
  limit: number,
): Record<string, ReceiptCategoryOverride> {
  const entries = Object.entries(overrides);
  if (entries.length <= limit) return overrides;
  entries.sort(compareOverrideNewestFirst);
  return Object.fromEntries(entries.slice(0, limit));
}

function fitPreferencesWithinBudget(prefs: ReceiptPreferencesV1): ReceiptPreferencesV1 {
  const working: ReceiptPreferencesV1 = {
    ...prefs,
    merchant_overrides: capOverridesNewestFirst({ ...prefs.merchant_overrides }, MAX_MERCHANT_OVERRIDES),
    receipt_overrides: capOverridesNewestFirst({ ...prefs.receipt_overrides }, MAX_RECEIPT_OVERRIDES),
    custom_categories: prefs.custom_categories.slice(0, MAX_CUSTOM_CATEGORIES),
  };
  if (prefsByteLength(working) <= RECEIPT_PREFS_MAX_BYTES) return working;

  const receiptOrder = Object.entries(working.receipt_overrides)
    .sort((a, b) => compareOverrideNewestFirst(b, a))
    .map(([key]) => key);
  for (const key of receiptOrder) {
    delete working.receipt_overrides[key];
    if (prefsByteLength(working) <= RECEIPT_PREFS_MAX_BYTES) return working;
  }

  const merchantOrder = Object.entries(working.merchant_overrides)
    .sort((a, b) => compareOverrideNewestFirst(b, a))
    .map(([key]) => key);
  for (const key of merchantOrder) {
    delete working.merchant_overrides[key];
    if (prefsByteLength(working) <= RECEIPT_PREFS_MAX_BYTES) return working;
  }

  while (working.custom_categories.length > 0 && prefsByteLength(working) > RECEIPT_PREFS_MAX_BYTES) {
    working.custom_categories.pop();
  }
  return working;
}

function prefsStoreGuard(session: ReceiptPrefsSession): () => boolean {
  const owner = snapshotValidatedAuthSessionOwner();
  const epoch = snapshotVaultSessionEpoch();
  return () =>
    Boolean(
      session.vaultKey &&
        session.vaultOwnerToken &&
        owner?.userId === session.userId &&
        isValidatedAuthSessionOwnerCurrent(owner) &&
        isVaultSessionEpochCurrent(epoch) &&
        (session.isCurrent?.() ?? true),
    );
}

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
    // Names used to keep the comma PayPal cuts at, and saved choices still do.
    .replace(/[\s,]+$/, "")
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
  const merchantEntries: Array<[string, ReceiptCategoryOverride]> = [];
  for (const [key, val] of Object.entries(merchantRaw)) {
    const cleanKey = normalizeMerchantOverrideKey(key);
    if (!cleanKey) continue;
    merchantEntries.push([cleanKey, validateOverrideEntry(val)]);
  }
  merchantEntries.sort(compareOverrideNewestFirst);
  const merchantOverrides: Record<string, ReceiptCategoryOverride> = {};
  for (const [cleanKey, entry] of merchantEntries) {
    if (cleanKey in merchantOverrides) continue;
    merchantOverrides[cleanKey] = entry;
    if (Object.keys(merchantOverrides).length >= MAX_MERCHANT_OVERRIDES) break;
  }

  const receiptEntries: Array<[string, ReceiptCategoryOverride]> = [];
  for (const [key, val] of Object.entries(receiptRaw)) {
    const cleanKey = key.trim().slice(0, 340);
    if (!cleanKey) continue;
    receiptEntries.push([cleanKey, validateOverrideEntry(val)]);
  }
  receiptEntries.sort(compareOverrideNewestFirst);
  const receiptOverrides: Record<string, ReceiptCategoryOverride> = {};
  for (const [cleanKey, entry] of receiptEntries) {
    if (cleanKey in receiptOverrides) continue;
    receiptOverrides[cleanKey] = entry;
    if (Object.keys(receiptOverrides).length >= MAX_RECEIPT_OVERRIDES) break;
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
  const isV3 = snapshot.schema === "mail_receipt_snapshot.v3";
  let changed = false;
  const categoryByRowRef = new Map<string, string>();
  const rows = snapshot.rows.map((row) => {
    const matchedReceiptKey =
      (prefs.receipt_overrides[row.primary_event_ref] ? row.primary_event_ref : null) ??
      (prefs.receipt_overrides[row.ref] ? row.ref : null) ??
      row.events.find((event) => Boolean(prefs.receipt_overrides[event.ref]))?.ref ??
      row.primary_event_ref;
    const override = resolveCategoryOverride(prefs, {
      receiptKey: matchedReceiptKey,
      ref: row.ref,
      merchantName: row.display_kind === "merchant" ? row.merchant : null,
    });
    if (!override) return row;
    const canCarryIconHint = isV3 && "line_items" in row;
    const nextHint = canCarryIconHint
      ? (override.icon_hint ?? resolveReceiptIconHint(row.icon_hint, override.category))
      : undefined;
    if (
      row.category === override.category &&
      (!canCarryIconHint || row.icon_hint === nextHint)
    ) {
      return row;
    }
    changed = true;
    categoryByRowRef.set(row.ref, override.category);
    return canCarryIconHint
      ? { ...row, category: override.category, icon_hint: nextHint }
      : { ...row, category: override.category };
  });
  if (!changed) return snapshot;
  const projected: ReceiptSnapshot = { ...snapshot, rows };
  return registerProjectedReceiptSnapshot(projected, snapshot, categoryByRowRef);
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
    const matchedReceiptKey =
      (prefs.receipt_overrides[row.primaryReceiptKey] ? row.primaryReceiptKey : null) ??
      (prefs.receipt_overrides[row.id] ? row.id : null) ??
      row.sourceReceiptKeys.find((key) => Boolean(prefs.receipt_overrides[key])) ??
      row.primaryReceiptKey;
    const override = resolveCategoryOverride(prefs, {
      receiptKey: matchedReceiptKey,
      ref: row.id,
      merchantName: row.displayKind === "merchant" ? row.merchantName : null,
    });
    if (!override) return row;
    const nextHint = override.icon_hint ?? resolveReceiptIconHint(row.iconHint, override.category);
    const nextSecondaryDetail =
      row.displayKind === "merchant" &&
      override.category !== "Other" &&
      override.category !== "Uncategorized"
        ? override.category
        : null;
    const prevCategorySecondary =
      row.displayKind === "merchant"
        ? row.category === "Other"
          ? "Uncategorized"
          : row.category
        : row.category === "Uncategorized" || row.category === "Other"
          ? "Uncategorized"
          : null;
    const nextCategorySecondary =
      row.displayKind === "merchant"
        ? override.category === "Other"
          ? "Uncategorized"
          : override.category
        : override.category === "Uncategorized" || override.category === "Other"
          ? "Uncategorized"
          : null;
    let nextSecondaryText = row.secondaryText;
    if (prevCategorySecondary && row.secondaryText.startsWith(prevCategorySecondary)) {
      const rest = row.secondaryText.slice(prevCategorySecondary.length).replace(/^\s*·\s*/, "");
      nextSecondaryText = [nextCategorySecondary, rest].filter(Boolean).join(" · ");
    } else if (nextCategorySecondary && !row.secondaryText.includes(nextCategorySecondary)) {
      nextSecondaryText = [nextCategorySecondary, row.secondaryText].filter(Boolean).join(" · ");
    }
    return {
      ...row,
      category: override.category,
      iconHint: nextHint,
      secondaryDetail: nextSecondaryDetail,
      secondaryText: nextSecondaryText,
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
  const deletedReceiptKeys = new Set<string>(
    current ? [...(prefsMutationDeltas.get(current)?.deletedReceiptKeys ?? [])] : [],
  );
  if (params.scope === "merchant") {
    const key = normalizeMerchantOverrideKey(params.merchantName);
    if (key) {
      base.merchant_overrides[key] = override;
      base.merchant_overrides = capOverridesNewestFirst(
        base.merchant_overrides,
        MAX_MERCHANT_OVERRIDES,
      );
    }
    const cleanReceiptKey = params.receiptKey?.trim().slice(0, 340);
    if (cleanReceiptKey) {
      delete base.receipt_overrides[cleanReceiptKey];
      deletedReceiptKeys.add(cleanReceiptKey);
    }
  } else if (params.receiptKey) {
    const cleanReceiptKey = params.receiptKey.trim().slice(0, 340);
    if (cleanReceiptKey) {
      base.receipt_overrides[cleanReceiptKey] = override;
      deletedReceiptKeys.delete(cleanReceiptKey);
      base.receipt_overrides = capOverridesNewestFirst(
        base.receipt_overrides,
        MAX_RECEIPT_OVERRIDES,
      );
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
  const validated = validateReceiptPreferences(fitPreferencesWithinBudget(base));
  if (deletedReceiptKeys.size > 0) {
    prefsMutationDeltas.set(validated, { deletedReceiptKeys });
  }
  return validated;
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
    .map(([key, entry]) => ({
      merchant: (merchantDisplayByKey.get(key) || key).trim(),
      category: entry.category,
      ...(entry.icon_hint ? { icon_hint: entry.icon_hint } : {}),
    }))
    .filter((entry) => entry.merchant.length >= 2 && entry.merchant.length <= 100)
    .slice(0, MAX_MERCHANT_OVERRIDES);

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
  const isCurrent = prefsStoreGuard(session);
  if (!isCurrent()) return;
  try {
    const expected = await SecureDurableResourceService.version(session.userId, resourceKey);
    if (!isCurrent()) return;
    await SecureDurableResourceService.write({
      ...session,
      resourceKey,
      value: validated,
      expected,
      isCurrent,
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
    deletedReceiptKeys?: readonly string[];
    previous?: ReceiptPreferencesV1 | null;
  } = {},
): Promise<{ prefs: ReceiptPreferencesV1; revision: number }> {
  if (!session.vaultKey || !session.vaultOwnerToken) {
    throw new DurableResourceError("key_unavailable", "authority", "Unlock your vault to save category changes.");
  }
  const isCurrent = prefsStoreGuard(session);
  if (!isCurrent()) {
    throw new DurableResourceError("authority_changed", "authority", "Receipt authority changed.");
  }
  const guardedSession: ReceiptPrefsSession = { ...session, isCurrent };
  const validated = validateReceiptPreferences(fitPreferencesWithinBudget(prefs));
  const deletedReceiptKeys = new Set<string>([
    ...(prefsMutationDeltas.get(prefs)?.deletedReceiptKeys ?? []),
    ...(options.deletedReceiptKeys ?? []),
  ]);
  if (options.previous) {
    for (const key of Object.keys(options.previous.receipt_overrides)) {
      if (!(key in validated.receipt_overrides)) {
        deletedReceiptKeys.add(key);
      }
    }
  }
  const binding = options.alreadyBound
    ? accountOrBinding
    : await receiptAccountBinding(accountOrBinding);
  if (!isCurrent()) {
    throw new DurableResourceError("authority_changed", "authority", "Receipt authority changed.");
  }
  const resourceKey = RECEIPT_PREFS_PREFIX + binding;
  const mailbox = options.privateMailbox ?? session.privateMailbox;
  if (mailbox) {
    const { PrivateMailStateService } = await import("@/lib/services/private-mail-state-service");
    let expectedRevision = options.expectedRevision ?? 0;
    try {
      const revision = await PrivateMailStateService.write(
        guardedSession,
        mailbox,
        "receipt_prefs",
        validated,
        expectedRevision,
      );
      if (!isCurrent()) {
        throw new DurableResourceError("authority_changed", "authority", "Receipt authority changed.");
      }
      await writeLocalReadThroughCache(guardedSession, resourceKey, validated);
      return { prefs: validated, revision };
    } catch (failure) {
      if (!(failure instanceof DurableResourceError) || failure.code !== "stale_version") {
        throw failure;
      }
      const latest = await PrivateMailStateService.read(guardedSession, mailbox, "receipt_prefs");
      if (!isCurrent()) {
        throw new DurableResourceError("authority_changed", "authority", "Receipt authority changed.");
      }
      expectedRevision = latest?.revision ?? 0;
      const merged = latest
        ? mergeReceiptPreferences(validateReceiptPreferences(latest.value), validated, {
            deletedReceiptKeys,
          })
        : validated;
      const revision = await PrivateMailStateService.write(
        guardedSession,
        mailbox,
        "receipt_prefs",
        merged,
        expectedRevision,
      );
      if (!isCurrent()) {
        throw new DurableResourceError("authority_changed", "authority", "Receipt authority changed.");
      }
      await writeLocalReadThroughCache(guardedSession, resourceKey, merged);
      return { prefs: merged, revision };
    }
  }
  const expected = await SecureDurableResourceService.version(session.userId, resourceKey);
  if (!isCurrent()) {
    throw new DurableResourceError("authority_changed", "authority", "Receipt authority changed.");
  }
  await SecureDurableResourceService.write({
    ...session,
    resourceKey,
    value: validated,
    expected,
    isCurrent,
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
    deletedReceiptKeys?: readonly string[];
    previous?: ReceiptPreferencesV1 | null;
  } = {},
): Promise<ReceiptPreferencesV1> {
  const saved = await saveReceiptPreferencesWithRevision(session, accountOrBinding, prefs, options);
  return saved.prefs;
}

export function mergeReceiptPreferences(
  remote: ReceiptPreferencesV1,
  incoming: ReceiptPreferencesV1,
  delta?: { deletedReceiptKeys?: ReadonlySet<string> | readonly string[] },
): ReceiptPreferencesV1 {
  const deletedReceiptSet = new Set<string>(
    delta?.deletedReceiptKeys
      ? [...delta.deletedReceiptKeys]
      : [...(prefsMutationDeltas.get(incoming)?.deletedReceiptKeys ?? [])],
  );
  const mergeOverrideMap = (
    remoteMap: Record<string, ReceiptCategoryOverride>,
    incomingMap: Record<string, ReceiptCategoryOverride>,
    limit: number,
    deletedKeys?: ReadonlySet<string>,
  ): Record<string, ReceiptCategoryOverride> => {
    const merged: Record<string, ReceiptCategoryOverride> = {};
    const keys = new Set([...Object.keys(remoteMap), ...Object.keys(incomingMap)]);
    for (const key of keys) {
      const rem = remoteMap[key];
      const inc = incomingMap[key];
      if (rem && inc) {
        merged[key] = isNewerOrEqualTimestamp(inc.updated_at, rem.updated_at) ? inc : rem;
      } else if (inc) {
        merged[key] = inc;
      } else if (rem) {
        if (deletedKeys?.has(key) && isNewerOrEqualTimestamp(incoming.updated_at, rem.updated_at)) {
          continue;
        }
        merged[key] = rem;
      }
    }
    return capOverridesNewestFirst(merged, limit);
  };

  const merchant_overrides = mergeOverrideMap(
    remote.merchant_overrides,
    incoming.merchant_overrides,
    MAX_MERCHANT_OVERRIDES,
  );
  const receipt_overrides = mergeOverrideMap(
    remote.receipt_overrides,
    incoming.receipt_overrides,
    MAX_RECEIPT_OVERRIDES,
    deletedReceiptSet,
  );
  const seen = new Set<string>();
  const custom_categories: ReceiptCustomCategory[] = [];
  for (const entry of [...incoming.custom_categories, ...remote.custom_categories]) {
    const key = entry.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    custom_categories.push(entry);
    if (custom_categories.length >= MAX_CUSTOM_CATEGORIES) break;
  }
  const latestUpdatedAt = isNewerOrEqualTimestamp(incoming.updated_at, remote.updated_at)
    ? incoming.updated_at
    : remote.updated_at;
  return validateReceiptPreferences(
    fitPreferencesWithinBudget({
      schema: "mail_receipt_prefs.v1",
      updated_at: latestUpdatedAt,
      merchant_overrides,
      receipt_overrides,
      custom_categories,
    }),
  );
}
