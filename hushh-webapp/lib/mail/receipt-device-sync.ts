"use client";
/**
 * One bounded receipt sync through the shared Mail Receipts resource, started only by a receipt question in chat
 * that finds nothing saved. Nothing syncs in the background: Receipts are shelved.
 */
import { MailReceiptResourceService } from "@/lib/services/mail-receipt-resource-service";
import type { ReceiptStoreSession } from "./receipt-store";

/** `unavailable`: Mail isn't connected for sync here, so nothing was started. */
export type DeviceReceiptSync = "synced" | "failed" | "unavailable";

export const RECEIPT_SYNC_BUDGET_MS = 45_000;
let auth: { ownerId: string; getIdToken: () => Promise<string> } | null = null;

/** The signed-in owner's ID token source; the returned release forgets it. */
export function registerReceiptSyncAuth(ownerId: string, getIdToken: () => Promise<string>): () => void {
  const registration = { ownerId, getIdToken };
  auth = registration;
  return () => { if (auth === registration) auth = null; };
}

/** The connected Mail account and token source a sync needs, from state the app already holds. */
async function syncInputs(ownerId: string) {
  // Loaded lazily like knownGmailConnection: browser layout fixtures stub this store.
  const { getConnectorView } = await import("@/lib/profile/gmail-connector-store");
  const identity = () => {
    const status = getConnectorView(ownerId).status;
    if (!status?.connected || status.revoked || status.needs_reauth || status.receipt_sync_available === false) return null;
    return status.google_sub || status.google_email || null;
  };
  const account = identity();
  const registration = auth;
  if (!account || registration?.ownerId !== ownerId) return null;
  return { account, getIdToken: registration.getIdToken,
    isCurrent: () => auth === registration && identity() === account };
}

/** Saves this device's receipts within the budget. `synced` only when a snapshot was written. */
export async function syncReceiptsOnDevice(session: ReceiptStoreSession, onStart?: () => void,
  budgetMs = RECEIPT_SYNC_BUDGET_MS): Promise<DeviceReceiptSync> {
  const inputs = await syncInputs(session.userId);
  if (!inputs) return "unavailable";
  const isCurrent = () => inputs.isCurrent() && (session.isCurrent?.() ?? true);
  if (!isCurrent()) return "unavailable";
  onStart?.();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Past the budget the turn answers honestly; the shared sync may still finish for the next question.
  const deadline = new Promise<"failed">(resolve => { timer = setTimeout(() => resolve("failed"), budgetMs); });
  try {
    return await Promise.race([
      MailReceiptResourceService.refresh({ ...session, isCurrent }, inputs.account, inputs.getIdToken).then(() => "synced" as const, () => "failed" as const),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
