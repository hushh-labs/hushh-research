"use client";

import { Badge } from "@/components/ui/badge";
import { formatConsentHistoryStatus } from "@/components/consent/consent-history-trails";

/** The one colour a status carries: a small dot. The pill itself stays neutral. */
function dotClassName(status?: string | null): string {
  switch (String(status || "pending").trim().toLowerCase()) {
    case "approved":
    case "active":
    case "granted":
    case "shared":
    case "allowed":
    case "accepted":
    case "answered":
    case "completed":
      return "bg-[color:var(--app-success)]";
    case "pending":
    case "request_pending":
    case "waiting":
      return "bg-[color:var(--app-accent)]";
    case "denied":
    case "declined":
    case "pod_access_denied":
      return "bg-[color:var(--app-destructive)]";
    default:
      return "bg-[color:var(--app-tertiary-label)]";
  }
}

/**
 * A row's status in the list: neutral, with the word doing the work. The words
 * are the ones History and the detail sheet use.
 */
export function ConsentStatusPill({ status }: { status?: string | null }) {
  return (
    <Badge
      data-consent-role="status"
      data-one-type-role="caption"
      data-testid="consent-status-pill"
      className="shrink-0 gap-1.5 border-transparent bg-[color:var(--app-neutral-fill)] font-medium text-[color:var(--app-secondary-label)]"
    >
      <span aria-hidden="true" className={`size-1.5 rounded-full ${dotClassName(status)}`} />
      {formatConsentHistoryStatus(status)}
    </Badge>
  );
}
