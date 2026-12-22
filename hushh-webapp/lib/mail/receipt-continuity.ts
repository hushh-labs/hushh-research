import { sourceSettlement } from "./receipt-settlement";
import { receiptGroupingDetail } from "@/lib/profile/gmail-receipt-presentation";
import { resolveReceiptIconHint } from "./receipt-category-contract";
import { resolveSavedReceiptMerchantBrand } from "./receipt-merchant-registry";
import { buildSnapshotRows, receiptAccountBinding, validateReceiptSnapshot, type ReceiptSnapshot, type ReceiptSyncRecord, type SnapshotRow } from "./receipt-snapshot";
import type { GmailLiveReceiptScanResponse, ReceiptEnrichmentState, ReceiptListItem } from "@/lib/services/gmail-receipts-service";

/** Only v2/v3's closed event facts may re-enter the existing grouping projection.
 * V1 display groups are never reverse-engineered into provider records. */
function normalizedInput(record: ReceiptSyncRecord, index: number): ReceiptListItem {
  const row = record.row, event = row.events[0]!;
  const brand = resolveSavedReceiptMerchantBrand(row.brand, row.merchant);
  return { id: index, source_id: event.ref, event_id: event.ref, receipt_key: event.ref, gmail_message_id: "", source_kind: "gmail_device",
    merchant_name: row.display_kind === "merchant" ? row.merchant : null, merchant_domain: brand?.logoDomain ?? null,
    category: row.category, category_confidence: row.category ? 1 : null, classification_confidence: row.confidence ?? undefined,
    owner_settlement: event.owner_settlement,
    status: row.status, recurrence: row.recurrence, attention_state: row.attention_state, attention_reason: row.attention_reason,
    attention_is_prediction: row.attention_is_prediction, attention_date: row.attention_date, transaction_date: row.transaction_date,
    gmail_internal_date: record.source_time, identifiers: row.identifiers, document_kind: row.document_kind,
    amount: event.amount === null ? null : Number(event.amount), amount_decimal: event.amount, currency: event.currency,
    line_items: row.line_items ?? [], extraction_tier: row.extraction_tier ?? null, amount_provenance: row.amount_provenance ?? null,
    icon_hint: row.icon_hint ?? null,
    ...(row.resolvable_signals?.length ? { resolvable_signals: [...row.resolvable_signals] } : {}),
    ...(row.enrichment_state ? { enrichment_state: row.enrichment_state } : {}),
    event_type: event.kind, durable_source_ref: event.locator ?? undefined, grouping_detail_ref: record.detail_ref ?? undefined };
}

function withV3Enrichment(row: SnapshotRow, enrichmentState: ReceiptEnrichmentState): SnapshotRow {
  const next: SnapshotRow = {
    ...row,
    line_items: row.line_items ?? [],
    extraction_tier: row.extraction_tier ?? null,
    amount_provenance: row.amount_provenance ?? null,
    icon_hint: row.icon_hint ?? resolveReceiptIconHint(null, row.category),
    enrichment_state: enrichmentState,
  };
  if (enrichmentState === "resolved") delete next.resolvable_signals;
  return next;
}

async function rebuildGroupedRows(
  previousRows: readonly SnapshotRow[],
  records: ReadonlyMap<string, ReceiptSyncRecord>,
  account: string,
): Promise<{ rows: SnapshotRow[]; archiveRefs: string[] }> {
  const incomingRows = await buildSnapshotRows([...records.values()].map(normalizedInput), account, { includeV3Fields: true });
  const archive = previousRows.filter(row => row.events.some(event => !records.has(event.ref)));
  const priorByEventRef = new Map<string, SnapshotRow>();
  for (const old of previousRows) {
    if (!old.events.every(event => records.has(event.ref))) continue;
    for (const event of old.events) {
      if (!priorByEventRef.has(event.ref)) {
        priorByEventRef.set(event.ref, old);
      }
    }
  }
  const used = new Set<string>();
  const rows = incomingRows.map(row => {
    let prior: SnapshotRow | undefined;
    for (const event of row.events) {
      const candidate = priorByEventRef.get(event.ref);
      if (candidate && !used.has(candidate.ref)) {
        prior = candidate;
        break;
      }
    }
    if (!prior) return row;
    used.add(prior.ref);
    return { ...row, ref: prior.ref, display_id: prior.display_id };
  });
  const existingRefs = new Set(rows.map(row => row.ref));
  const existingDisplayIds = new Set(rows.map(row => row.display_id));
  const archiveBindings = await Promise.all(
    archive.map(async old => {
      if (existingRefs.has(old.ref) || existingDisplayIds.has(old.display_id)) {
        const ref = await receiptAccountBinding(`archive:${old.ref}`);
        return { ...old, ref, display_id: `group-${ref.slice(0, 20)}` };
      }
      return old;
    }),
  );
  rows.push(...archiveBindings);
  const archiveRefs = rows.filter(row => row.events.some(event => !records.has(event.ref))).map(row => row.ref);
  return { rows, archiveRefs };
}

function preserveDeepResolvedFields(
  existing: ReceiptSyncRecord | undefined,
  item: ReceiptListItem,
  ref: string,
): ReceiptListItem {
  const incoming: ReceiptListItem = { ...item, event_id: ref };
  const existingRow = existing?.row;
  if (existingRow?.enrichment_state !== "resolved") return incoming;
  const incomingIsDeep = item.extraction_tier === "tier2_adk_deep";
  const incomingHasAuthoritativePayment =
    item.extraction_tier === "tier0_structured" &&
    item.status === "paid" &&
    Boolean((item.amount_decimal || typeof item.amount === "number") && item.currency);
  const proof = sourceSettlement(item);
  if (incomingIsDeep || incomingHasAuthoritativePayment || proof === "paid" || proof === "refunded") return incoming;
  const existingEvent = existingRow.events[0];
  const resolvedAmount = existingRow.amount ?? existingEvent?.amount ?? null;
  const resolvedCurrency = existingRow.currency ?? existingEvent?.currency ?? null;
  const preserveAttention =
    item.attention_state === "needs_review" && existingRow.attention_state !== "needs_review";
  return {
    ...incoming,
    // A new status or a different amount cannot inherit an old payment.
    owner_settlement: existingEvent?.status === item.status && existingEvent?.owner_settlement &&
      (!incoming.amount_decimal || incoming.amount_decimal === resolvedAmount) &&
      (!incoming.currency || incoming.currency === resolvedCurrency) ? existingEvent.owner_settlement : null,
    amount: resolvedAmount !== null ? Number(resolvedAmount) : incoming.amount,
    amount_decimal: resolvedAmount ?? incoming.amount_decimal,
    currency: resolvedCurrency ?? incoming.currency,
    line_items: existingRow.line_items?.length ? [...existingRow.line_items] : incoming.line_items,
    amount_provenance: existingRow.amount_provenance ?? incoming.amount_provenance,
    extraction_tier: existingRow.extraction_tier ?? incoming.extraction_tier,
    attention_state: preserveAttention ? existingRow.attention_state : incoming.attention_state,
    attention_reason: preserveAttention ? existingRow.attention_reason : incoming.attention_reason,
    enrichment_state: "resolved",
    resolvable_signals: [],
  };
}

/** Reconcile exact event identity, then reuse the canonical grouping owner. */
export async function mergeReceiptSnapshot(previous: ReceiptSnapshot | null, items: readonly ReceiptListItem[], account: string,
  response: GmailLiveReceiptScanResponse, unavailable: readonly string[], complete: boolean,
  pending: NonNullable<ReceiptSnapshot["sync"]>["pending"] = null): Promise<ReceiptSnapshot> {
  const priorPartial = previous?.sync?.pending?.prior_partial ?? previous?.coverage.partial ?? false;
  const coverage = { partial: !complete || priorPartial, truncated: response.coverage.reached_limit,
    source_count: items.length, window_from: previous?.coverage.window_from ?? response.coverage.window_start ?? null,
    window_to: response.coverage.window_end ?? previous?.coverage.window_to ?? null, source: "gmail_live" as const };
  const account_binding = await receiptAccountBinding(account);
  const aliases: Record<string, string> = { ...previous?.sync?.aliases };
  const records = new Map((previous?.sync?.records ?? []).map(record => [record.row.events[0]!.ref, record]));
  const preparedItems = await Promise.all(
    items.map(async item => {
      const originalRef = await receiptAccountBinding(`event:${item.source_id || item.receipt_key || item.id}`);
      const ref = item.event_id ?? originalRef;
      const effectiveItem = preserveDeepResolvedFields(records.get(ref), item, ref);
      const detail = receiptGroupingDetail(effectiveItem);
      const [singleRows, detailRef] = await Promise.all([
        buildSnapshotRows([effectiveItem], account, { includeV3Fields: true }),
        detail ? receiptAccountBinding(`detail:${detail}`) : Promise.resolve(null),
      ]);
      const sourceTime = effectiveItem.gmail_internal_date;
      return {
        originalRef,
        ref,
        record: {
          row: singleRows[0]!,
          source_time: sourceTime && Number.isFinite(Date.parse(sourceTime)) ? new Date(sourceTime).toISOString() : null,
          detail_ref: detailRef,
        } satisfies ReceiptSyncRecord,
      };
    }),
  );
  for (const prepared of preparedItems) {
    aliases[prepared.originalRef] = prepared.ref;
    records.set(prepared.ref, prepared.record);
  }
  const canonical = (ref: string) => aliases[ref] ?? ref;
  const previousRows = (previous?.rows ?? []).map(row => ({ ...row, primary_event_ref: canonical(row.primary_event_ref),
    events: row.events.map(event => ({ ...event, ref: canonical(event.ref) })) }));
  const incomingFreshness = new Date().toISOString();
  const { rows, archiveRefs } = await rebuildGroupedRows(previousRows, records, account);
  const archive = previousRows.filter(row => row.events.some(event => !records.has(event.ref)));
  const missing = new Set(previous?.sync?.unavailable ?? []);
  const knownRefs = new Set(rows.flatMap(row => row.events.map(event => event.ref)));
  unavailable.forEach(ref => { if (knownRefs.has(ref)) missing.add(ref); });
  items.forEach(item => { if (item.event_id) missing.delete(item.event_id); });
  const previousCheckpoint = previous?.sync?.settlement_version === 1 ? previous.sync.checkpoint : null;
  return validateReceiptSnapshot({ schema: "mail_receipt_snapshot.v3", account_binding, rows,
    freshness: complete ? incomingFreshness : previous?.freshness ?? incomingFreshness,
    coverage: { ...coverage, source_count: new Set([...records.keys(), ...archive.flatMap(row => row.events.map(event => event.ref))]).size,
      partial: !complete || priorPartial || archive.length > 0,
      truncated: response.coverage.reached_limit || Boolean(previous?.coverage.truncated) },
    sync: { settlement_version: 1, checkpoint: complete ? response.checkpoint ?? null : previousCheckpoint,
      aliases, unavailable: [...missing], archive_refs: archiveRefs, records: [...records.values()], pending } });
}

async function applyResolvedSyncRecord(
  previous: ReceiptSnapshot,
  account: string,
  targetRef: string,
  outcome: { status: "resolved" | "unchanged" | "unavailable"; item: ReceiptListItem | null },
  enrichmentState: ReceiptEnrichmentState,
  locator?: string | null,
): Promise<ReceiptSnapshot> {
  const sync = previous.sync!;
  const records = new Map(sync.records.map(record => [record.row.events[0]!.ref, record]));
  const aliased = sync.aliases[targetRef] ?? targetRef;
  let matchedRef = records.has(aliased) ? aliased : null;
  if (!matchedRef) {
    for (const [ref, record] of records) {
      const event = record.row.events[0];
      if (
        event?.locator === targetRef ||
        (locator && event?.locator === locator) ||
        record.row.ref === targetRef
      ) {
        matchedRef = ref;
        break;
      }
    }
  }
  if (!matchedRef && outcome.item?.event_id && records.has(outcome.item.event_id)) {
    matchedRef = outcome.item.event_id;
  }
  if (!matchedRef) return validateReceiptSnapshot(previous);
  const existing = records.get(matchedRef)!;
  if (enrichmentState === "resolved" && outcome.item) {
    const resolvedItem: ReceiptListItem = {
      ...outcome.item,
      event_id: matchedRef,
      durable_source_ref:
        outcome.item.durable_source_ref ?? existing.row.events[0]?.locator ?? locator ?? undefined,
      enrichment_state: "resolved",
      resolvable_signals: [],
    };
    const singleRows = await buildSnapshotRows([resolvedItem], account, { includeV3Fields: true });
    const detail = receiptGroupingDetail(resolvedItem);
    const sourceTime = resolvedItem.gmail_internal_date;
    records.set(matchedRef, {
      row: singleRows[0]!,
      source_time:
        sourceTime && Number.isFinite(Date.parse(sourceTime))
          ? new Date(sourceTime).toISOString()
          : existing.source_time,
      detail_ref: detail ? await receiptAccountBinding(`detail:${detail}`) : existing.detail_ref,
    });
  } else {
    records.set(matchedRef, { ...existing, row: withV3Enrichment(existing.row, "unavailable") });
  }
  const { rows, archiveRefs } = await rebuildGroupedRows(previous.rows, records, account);
  const nextUnavailable =
    enrichmentState === "resolved"
      ? sync.unavailable.filter((ref) => ref !== matchedRef)
      : sync.unavailable;
  return validateReceiptSnapshot({
    ...previous,
    schema: "mail_receipt_snapshot.v3",
    rows,
    sync: { ...sync, unavailable: nextUnavailable, archive_refs: archiveRefs, records: [...records.values()] },
  });
}

async function applyResolvedStandaloneRow(
  previous: ReceiptSnapshot,
  account: string,
  targetRef: string,
  outcome: { status: "resolved" | "unchanged" | "unavailable"; item: ReceiptListItem | null },
  enrichmentState: ReceiptEnrichmentState,
  locator?: string | null,
): Promise<ReceiptSnapshot> {
  const rowIndex = previous.rows.findIndex(
    row =>
      row.primary_event_ref === targetRef ||
      row.ref === targetRef ||
      row.events.some(
        event => event.ref === targetRef || event.locator === targetRef || (locator && event.locator === locator),
      ),
  );
  if (rowIndex < 0) return validateReceiptSnapshot(previous);
  const existing = previous.rows[rowIndex]!;
  let updatedRow: SnapshotRow;
  if (enrichmentState === "resolved" && outcome.item) {
    const built = (
      await buildSnapshotRows(
        [
          {
            ...outcome.item,
            event_id: existing.primary_event_ref,
            durable_source_ref:
              outcome.item.durable_source_ref ??
              existing.events.find(e => e.ref === existing.primary_event_ref)?.locator ??
              locator ??
              undefined,
            enrichment_state: "resolved",
            resolvable_signals: [],
          },
        ],
        account,
        { includeV3Fields: true },
      )
    )[0]!;
    updatedRow = {
      ...built,
      ref: existing.ref,
      display_id: existing.display_id,
      primary_event_ref: existing.primary_event_ref,
      events: existing.events.map(event =>
        event.ref === existing.primary_event_ref ? built.events[0]! : event,
      ),
    };
  } else {
    updatedRow = withV3Enrichment(existing, "unavailable");
  }
  const rows = previous.rows.map((row, index) => (index === rowIndex ? updatedRow : row));
  return validateReceiptSnapshot({ ...previous, schema: "mail_receipt_snapshot.v3", rows });
}

/**
 * Merges one on-demand deep-resolution verdict into an existing snapshot without
 * dropping other receipts, changing the scan checkpoint, or losing group IDs.
 */
export async function applyResolvedReceiptToSnapshot(
  previous: ReceiptSnapshot,
  account: string,
  targetRef: string,
  outcome: { status: "resolved" | "unchanged" | "unavailable"; item: ReceiptListItem | null },
  locator?: string | null,
): Promise<ReceiptSnapshot> {
  const enrichmentState: ReceiptEnrichmentState =
    outcome.status === "resolved" && outcome.item ? "resolved" : "unavailable";
  return previous.sync
    ? applyResolvedSyncRecord(previous, account, targetRef, outcome, enrichmentState, locator)
    : applyResolvedStandaloneRow(previous, account, targetRef, outcome, enrichmentState, locator);
}
