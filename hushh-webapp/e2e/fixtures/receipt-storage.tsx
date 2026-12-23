import { settledReceipt } from "@/__tests__/fixtures/receipt-proof";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { GmailRecentReceipts } from "@/components/gmail/gmail-recent-receipts";
import { applyResolvedReceiptToSnapshot } from "@/lib/mail/receipt-continuity";
import { getVerifiedReceiptMerchant } from "@/lib/mail/receipt-merchant-registry";
import { captureReceiptSnapshot, receiptSnapshotRows, type ReceiptSnapshot } from "@/lib/mail/receipt-snapshot";
import { loadReceiptSnapshot, receiptStoreVersion, writeReceiptSnapshot } from "@/lib/mail/receipt-store";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import type { DurableVersion } from "@/lib/services/secure-durable-resource-service";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";
// Synthetic fixture authority is recreated after reload; no key is persisted.
const session = { userId: "synthetic-owner", vaultKey: "12".repeat(32), vaultOwnerToken: "synthetic-owner-token" };
const account = "synthetic-mail-account";
const query = new URLSearchParams(location.search);
const branding = query.get("brands") === "true";
const phase4 = query.get("phase4") === "true";
const phase4Receipts: ReceiptListItem[] = [
  {
    ...settledReceipt("KWD 12.345"), id: 1, source_id: "p4-kwd", receipt_key: "p4-kwd", source_kind: "gmail_live", gmail_message_id: "RAW_P4_1",
    subject: "RAW_SUBJECT", from_email: "raw@example.com", cleaned_preview: "RAW_PASSAGE", short_detail: "RAW_DETAIL",
    merchant_name: "Kuwait Roasters", merchant_domain: "roasters.example",
    category: "Food", icon_hint: "food", category_confidence: 1, amount: 12.345, amount_decimal: "12.345", currency: "KWD",
    status: "paid", event_type: "purchase", document_kind: "receipt", identifiers: [{ kind: "order", value: "ORDER-KWD-1" }],
    transaction_date: "2026-10-12",
  },
  {
    ...settledReceipt("JPY 1500"), id: 2, source_id: "p4-jpy", receipt_key: "p4-jpy", source_kind: "gmail_live", gmail_message_id: "RAW_P4_2",
    subject: "RAW_SUBJECT", from_email: "raw@example.com", cleaned_preview: "RAW_PASSAGE", short_detail: "RAW_DETAIL",
    merchant_name: "Tokyo Rail", merchant_domain: "tokyorail.example",
    category: "Transport", icon_hint: "transport", category_confidence: 1, amount: 1500, amount_decimal: "1500", currency: "JPY",
    status: "paid", event_type: "purchase", document_kind: "receipt", identifiers: [{ kind: "order", value: "ORDER-JPY-2" }],
    transaction_date: "2026-10-11",
  },
  {
    ...settledReceipt("INR 24899"), id: 3, source_id: "p4-inr", receipt_key: "p4-inr", source_kind: "gmail_live", gmail_message_id: "RAW_P4_3",
    subject: "RAW_SUBJECT", from_email: "raw@example.com", cleaned_preview: "RAW_PASSAGE", short_detail: "RAW_DETAIL",
    merchant_name: "Maple Homes", merchant_domain: "maplehomes.example",
    category: "Bills", icon_hint: "bills", category_confidence: 1, amount: 24899, amount_decimal: "24899.00", currency: "INR",
    status: "paid", event_type: "purchase", document_kind: "receipt", identifiers: [{ kind: "order", value: "ORDER-INR-3" }],
    transaction_date: "2026-10-10",
  },
  {
    id: 4, source_id: "p4-resolve", receipt_key: "p4-resolve", source_kind: "gmail_live", gmail_message_id: "RAW_P4_4",
    durable_source_ref: "grs1_" + "p".repeat(44),
    subject: "RAW_SUBJECT", from_email: "raw@example.com", cleaned_preview: "RAW_PASSAGE", short_detail: "RAW_DETAIL",
    merchant_name: "Apollo Clinic", merchant_domain: "apollo.example",
    category: "Healthcare", icon_hint: "health", category_confidence: 1, amount: null, amount_decimal: null, currency: null,
    status: null, attention_state: "none", event_type: "purchase", document_kind: "invoice",
    resolvable_signals: ["attachment_ocr"], identifiers: [{ kind: "invoice", value: "INV-P4-4" }],
    transaction_date: "2026-10-09",
  },
  {
    ...settledReceipt("USD 20"), id: 5, source_id: "p4-cursor", receipt_key: "p4-cursor", source_kind: "gmail_live", gmail_message_id: "RAW_P4_5",
    subject: "RAW_SUBJECT", from_email: "raw@example.com", cleaned_preview: "RAW_PASSAGE", short_detail: "RAW_DETAIL",
    merchant_name: "Cursor", merchant_domain: "cursor.example",
    category: "Software & Subscriptions", icon_hint: "software", category_confidence: 1, amount: 20, amount_decimal: "20.00", currency: "USD",
    status: "paid", event_type: "purchase", document_kind: "receipt", identifiers: [{ kind: "order", value: "ORDER-CUR-5" }],
    transaction_date: "2026-10-08",
  },
];
const receipts: ReceiptListItem[] = phase4 ? phase4Receipts : Array.from({ length: 13 }, (_, i) => ({
  ...settledReceipt(`USD ${10 + i}`), source_kind: "gmail_live", id: i + 1, source_id: `synthetic-source-${i}`, gmail_message_id: `RAW_PROVIDER_${i}`,
  subject: "RAW_SUBJECT", from_email: "raw@example.com", cleaned_preview: "RAW_PASSAGE", short_detail: "RAW_DETAIL",
  merchant_name: branding && i === 0 ? "Internshala Trainings" : branding && i === 1 ? "Udemy" : i % 2 ? "Amazon" : "Apple",
  merchant_domain: branding && i === 0 ? "internshala.com" : branding && i === 1 ? "email.udemy.com" : i % 2 ? "amazon.com" : "apple.com",
  category: "Shopping", category_confidence: 1, amount: 10 + i, amount_decimal: `${10 + i}.00`, currency: "USD",
  status: "paid", event_type: "purchase", document_kind: "receipt", identifiers: [{ kind: "order", value: `ORDER-${i}` }], transaction_date: "October 1, 2026", attention_date: "October 18",
}));
function Fixture() {
  const [saved, setSaved] = useState<ReceiptSnapshot | null>(null);
  const [mode, setMode] = useState("loading");
  const [feedback, setFeedback] = useState("");
  const pending = useRef<{ snapshot: ReceiptSnapshot; version: DurableVersion } | null>(null);
  useEffect(() => { publishValidatedAuthSessionOwner(session.userId); void loadReceiptSnapshot(session, account).then(result => { setSaved(result?.value ?? null); setMode(result ? "restored" : "live"); }); }, []);
  const persist = async () => {
    const version = await receiptStoreVersion(session.userId, account);
    const snapshot = await captureReceiptSnapshot(receipts, account, { partial: false, truncated: false, source_count: receipts.length, window_from: null, window_to: null, source: "gmail_live" }, new Date("2026-10-13T00:00:00Z"));
    await writeReceiptSnapshot(session, snapshot, version);
    if (phase4) setSaved(snapshot);
    setMode("persisted");
  };
  const resolvePhase4Receipt = async (sourceId: string) => {
    await new Promise((resolve) => setTimeout(resolve, 180));
    const resolvedItem: ReceiptListItem = {
      ...phase4Receipts[3]!,
      ...settledReceipt("INR 1450"),
      amount: 1450,
      amount_decimal: "1450.00",
      currency: "INR",
      status: "paid",
      attention_state: "none",
      extraction_tier: "tier2_adk_deep",
      amount_provenance: "attachment_ocr",
      line_items: [{ description: "Lab Panel", quantity: 1, amount_decimal: "1450.00" }],
      resolvable_signals: [],
      enrichment_state: "resolved",
    };
    const durable = await loadReceiptSnapshot(session, account);
    if (durable?.value) {
      const updated = await applyResolvedReceiptToSnapshot(durable.value, account, sourceId, { status: "resolved", item: resolvedItem });
      await writeReceiptSnapshot(session, updated, durable);
      setSaved(updated);
    }
    return { status: "resolved" as const, item: resolvedItem };
  };
  const failRefresh = async () => {
    const version = await receiptStoreVersion(session.userId, account);
    const empty = await captureReceiptSnapshot([], account, { partial: false, truncated: false, source_count: 0, window_from: null, window_to: null, source: "gmail_live" });
    try { await writeReceiptSnapshot({ ...session, vaultKey: "invalid-key" }, empty, version); }
    catch { setFeedback("failed-refresh-kept-previous"); }
  };
  const delayScan = async () => {
    const version = await receiptStoreVersion(session.userId, account);
    const snapshot = await captureReceiptSnapshot(receipts, account, { partial: false, truncated: false, source_count: receipts.length, window_from: null, window_to: null, source: "gmail_live" });
    pending.current = { snapshot, version }; setFeedback("scan-pending");
  };
  const finishScan = async () => {
    if (!pending.current) return;
    const { snapshot, version } = pending.current; pending.current = null;
    try { await writeReceiptSnapshot(session, snapshot, version); setFeedback("unexpected-stale-save"); }
    catch { setFeedback("stale-scan-rejected"); }
  };
  return <div style={{ maxWidth: 820, padding: phase4 ? 12 : 20 }}>
    <p role="status">{mode}</p><p data-testid="storage-feedback">{feedback}</p>
    <button onClick={() => void persist()}>Persist synthetic receipts</button>
    <button onClick={() => void SecureDurableResourceService.purgeUser(session.userId).then(() => { setSaved(null); setMode("reset"); })}>Reset synthetic receipts</button>
    {mode !== "loading" && mode !== "reset" ? <div data-testid="saved-receipt-list"><GmailRecentReceipts accountKey={account}
      prefsSession={phase4 ? session : null}
      onResolveReceipt={phase4 ? resolvePhase4Receipt : undefined}
      autoEnrichActive={false}
      receipts={saved ? [] : receipts} savedRows={saved ? receiptSnapshotRows(saved) : undefined}
      loadReceiptDetail={async key => { const row = saved?.rows.find(r => r.events.some(e => e.ref === key)); return {
        item: {
          id: 0, gmail_message_id: "", merchant_name: row?.merchant ?? "Apple",
          merchant_domain: getVerifiedReceiptMerchant(row?.brand)?.logoDomain ?? (phase4 ? null : "apple.com"),
          category: row?.category ?? "Shopping", icon_hint: row?.icon_hint ?? null, category_confidence: 1,
          amount: row ? (row.amount === null ? null : Number(row.amount)) : 10,
          amount_decimal: row?.amount ?? (phase4 ? null : "10.00"),
          currency: row ? row.currency : "USD",
          line_items: row?.line_items,
          extraction_tier: row?.extraction_tier ?? null,
          amount_provenance: row?.amount_provenance ?? null,
          resolvable_signals: row?.resolvable_signals,
          enrichment_state: row?.enrichment_state,
          status: row?.status ?? "paid",
          identifiers: row?.identifiers ?? [],
          transaction_date: row?.transaction_date ?? "2026-10-01",
        },
        source_evidence: [], email_excerpt: null, live_unavailable: "Reconnect Gmail or sync again to load the original email and source evidence.",
      }; }} /></div> : null}
    <button onClick={() => void failRefresh()}>Fail synthetic refresh</button>
    <button onClick={() => void delayScan()}>Start delayed synthetic scan</button>
    <button onClick={() => void finishScan()}>Finish delayed synthetic scan</button>
  </div>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
