export const GMAIL_RECEIPTS_API_TEMPLATES = {
  connectNativeStart: "/api/kai/gmail/connect/native/start",
  connectNativeComplete: "/api/kai/gmail/connect/native/complete",
  connectStart: "/api/kai/gmail/connect/start",
  connectComplete: "/api/kai/gmail/connect/complete",
  status: "/api/kai/gmail/status/{user_id}",
  disconnect: "/api/kai/gmail/disconnect",
  reconcile: "/api/kai/gmail/reconcile",
  sync: "/api/kai/gmail/sync",
  syncRun: "/api/kai/gmail/sync/{run_id}",
  receipts: "/api/kai/gmail/receipts/{user_id}",
  receiptsScan: "/api/kai/gmail/receipts/scan",
  receiptDetail: "/api/kai/gmail/receipts/detail",
  receiptResolve: "/api/kai/gmail/receipts/resolve",
  receiptNotice: "/api/kai/gmail/receipts/notice",
  receiptNoticeSource: "/api/kai/gmail/receipts/notice/source",
  nudges: "/api/kai/gmail/nudges/{user_id}",
  receiptsMemoryPreview: "/api/kai/gmail/receipts-memory/preview",
  receiptsMemoryArtifact: "/api/kai/gmail/receipts-memory/artifacts/{artifact_id}",
} as const;

export const SUPPORT_API_TEMPLATES = {
  message: "/api/kai/support/message",
} as const;

function encodePathParam(value: string): string {
  return encodeURIComponent(String(value || "").trim());
}

export function buildGmailStatusPath(userId: string): string {
  return GMAIL_RECEIPTS_API_TEMPLATES.status.replace("{user_id}", encodePathParam(userId));
}

export function buildGmailSyncRunPath(runId: string): string {
  return GMAIL_RECEIPTS_API_TEMPLATES.syncRun.replace("{run_id}", encodePathParam(runId));
}

export function buildGmailReceiptsPath(userId: string): string {
  return GMAIL_RECEIPTS_API_TEMPLATES.receipts.replace("{user_id}", encodePathParam(userId));
}

export function buildGmailNudgesPath(userId: string): string {
  return GMAIL_RECEIPTS_API_TEMPLATES.nudges.replace("{user_id}", encodePathParam(userId));
}

export function buildGmailReceiptMemoryArtifactPath(artifactId: string): string {
  return GMAIL_RECEIPTS_API_TEMPLATES.receiptsMemoryArtifact.replace(
    "{artifact_id}",
    encodePathParam(artifactId)
  );
}
