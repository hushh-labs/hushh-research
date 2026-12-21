"use client";

import { useEffect, useState } from "react";

import { HostedPdfCanvas } from "@/components/consent/hosted-pdf-canvas";
import { mailboxSchema } from "@/lib/mail/mail-followup-model";
import type { ReceiptListItem } from "@/lib/services/gmail-receipts-service";
import { withDeadline } from "@/lib/utils/with-deadline";
import { base64ToBytes } from "@/lib/vault/base64";
import styles from "./receipts.module.css";

type InvoiceSource = {
  sourceId: string;
  receipt: ReceiptListItem;
  loadDetail: (
    sourceId: string,
    signal: AbortSignal,
    invoiceIndex: number,
  ) => Promise<{ item: ReceiptListItem; invoice_pdf?: { index: number; base64: string } }>;
};

// Only a deliberate open requests the bytes. Never store them in receipt or query caches.
function InvoicePreview({ sourceId, receipt, loadDetail, index }: InvoiceSource & { index: number }) {
  const [preview, setPreview] = useState<{ bytes: Uint8Array; signal: AbortSignal } | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const messageId = receipt.gmail_message_id;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let bytes: Uint8Array | undefined;
    async function open() {
      const detail = await withDeadline(loadDetail(sourceId, signal, index), Date.now() + 20_000);
      signal.throwIfAborted();
      if (detail.item.gmail_message_id !== messageId || detail.invoice_pdf?.index !== index)
        throw new Error("invoice_unavailable");
      bytes = base64ToBytes(detail.invoice_pdf.base64);
      setPreview({ bytes, signal });
    }
    void open().catch(() => {
      if (signal.aborted) return;
      setFailed(true);
      controller.abort();
    });
    return () => {
      controller.abort();
      if (bytes?.byteLength) bytes.fill(0);
    };
  }, [sourceId, messageId, loadDetail, index, attempt]);

  if (failed) {
    return (
      <div className="space-y-2">
        <p role="alert">This PDF couldn’t be opened here.</p>
        <button
          type="button"
          className={styles.secondaryPill}
          onClick={() => {
            setPreview(null);
            setFailed(false);
            setAttempt((current) => current + 1);
          }}
        >
          Try opening PDF again
        </button>
      </div>
    );
  }
  if (!preview || preview.signal.aborted) return <p role="status">Opening PDF…</p>;
  return (
    <HostedPdfCanvas
      bytes={preview.bytes}
      signal={preview.signal}
      onRendered={() => { if (preview.bytes.byteLength) preview.bytes.fill(0); }}
      onFailed={() => setFailed(true)}
    />
  );
}

export function ReceiptInvoice({ mailboxEmail, ...source }: InvoiceSource & { mailboxEmail?: string | null }) {
  const [index, setIndex] = useState<number | null>(null);
  const { receipt } = source;
  const count = receipt.invoice_pdf_count === 2 ? 2 : receipt.invoice_pdf_count === 1 ? 1 : 0;
  const mailbox = mailboxSchema.shape.address.safeParse(mailboxEmail);
  const gmail = mailbox.success && /^[A-Za-z0-9_-]{1,200}$/.test(receipt.gmail_message_id)
    ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(mailbox.data)}#all/${encodeURIComponent(receipt.gmail_message_id)}`
    : null;
  if (!count && !gmail) return null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {Array.from({ length: count }, (_, i) => (
          <button key={i} type="button" className={styles.primaryPill} aria-expanded={index === i}
            onClick={() => setIndex(index === i ? null : i)}>
            {index === i ? "Close PDF" : receipt.document_kind === "invoice" ? "Open invoice PDF" : "Open PDF"}
            {count > 1 ? ` ${i + 1}` : ""}
          </button>
        ))}
        {gmail ? <a href={gmail} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center px-2 text-primary">Open in Gmail</a> : null}
      </div>
      {index !== null && index < count ? <InvoicePreview key={`${source.sourceId}:${receipt.gmail_message_id}:${index}`} {...source} index={index} /> : null}
    </div>
  );
}
