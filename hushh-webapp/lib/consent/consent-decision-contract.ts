import {
  consentEntryInformationLabel,
  joinInformationLabels,
  requesterShortName,
} from "@/lib/consent/consent-owner-copy";
import { buildConsentCenterHref } from "@/lib/consent/consent-sheet-route";
import { ROUTES } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

/**
 * One canonical decision contract for information and connection requests.
 *
 * Every surface that shows or decides an information request (Consent request
 * sheet, Consent request row, Feed "Needs you" row, Chat pending request card,
 * and the in-app incoming request banner) reads its button labels, 5-second
 * Undo window, sheet destination, and confirmation feedback here so controls,
 * undo behavior, and links stay identical everywhere.
 */

/** How long an owner can undo a decline or a confirmed stop before dispatch. */
export const CONSENT_DECISION_UNDO_MS = 5000;
export const CONSENT_DECLINE_UNDO_MS = CONSENT_DECISION_UNDO_MS;

/** How long a decision confirmation toast stays visible when it offers a View link. */
export const CONSENT_DECISION_FEEDBACK_MS = 6000;

export const CONSENT_DECISION_LABELS = {
  allow: "Allow",
  allowPaid: "Allow & Share",
  decline: "Decline",
  review: "Review",
  details: "Details",
  undo: "Undo",
  view: "View",
  allowing: "Allowing…",
  declining: "Declining…",
} as const;

export interface ConsentDecisionToastAction {
  label: string;
  onClick: () => void;
}

export interface ConsentDecisionViewToastOptions {
  duration: number;
  action: ConsentDecisionToastAction;
}

/**
 * Canonical destination for reviewing a pending request in the Consent request
 * sheet, preserving bundle identity and origin for back navigation.
 */
export function buildConsentRequestSheetHref(options: {
  requestId?: string | null;
  bundleId?: string | null;
  from?: string | null;
}): string {
  const requestId = String(options.requestId || "").trim() || undefined;
  const bundleId = String(options.bundleId || "").trim() || undefined;
  const from = String(options.from || "").trim() || undefined;
  return buildConsentCenterHref("pending", {
    requestId,
    bundleId,
    from,
  });
}

/** Canonical destination for an active grant created by allowing a request. */
export function buildConsentActiveAccessHref(requestId: string): string {
  return buildConsentCenterHref("active", { requestId });
}

/** Toast options linking from a completed decision to where it now lives. */
export function buildDecisionViewToastOptions(
  href: string,
): ConsentDecisionViewToastOptions {
  return {
    duration: CONSENT_DECISION_FEEDBACK_MS,
    action: {
      label: CONSENT_DECISION_LABELS.view,
      onClick: () =>
        requestInternalAppNavigation({
          href,
          scroll: false,
        }),
    },
  };
}

/** Plain confirmation when an information request is allowed. */
export function formatConsentAllowFeedback(
  shortName: string,
  labels: string[],
): string {
  const normalizedName = shortName.trim() || "Someone";
  return `${normalizedName} can now see your ${joinInformationLabels(labels)}.`;
}

/**
 * Derive the unified Allow confirmation from pending consent items when the
 * caller did not pass an explicit message (for example, Chat card approval).
 */
export function formatPendingConsentsAllowFeedback(
  consents: ReadonlyArray<{
    developer?: string | null;
    scope?: string | null;
    scopeDescription?: string | null;
    metadata?: Record<string, unknown> | null;
  }>,
): string | undefined {
  const head = consents[0];
  const requester = String(head?.developer || "").trim();
  if (!requester) return undefined;
  const isPerson = head?.metadata?.requester_actor_type === "person";
  const labels = consents.map((item) =>
    consentEntryInformationLabel({
      scope: item.scope,
      scope_description: item.scopeDescription,
      metadata: item.metadata,
    }),
  );
  return formatConsentAllowFeedback(
    requesterShortName(requester, isPerson),
    labels,
  );
}

/** Plain Undo toast line while a declined request waits inside the 5-second window. */
export function formatConsentDeclineUndoMessage(
  requesterLabel: string | null | undefined,
  isPerson = true,
): string {
  const trimmed = String(requesterLabel || "").trim();
  if (!trimmed) return "Declined the request.";
  const shortName = requesterShortName(trimmed, isPerson);
  return `Declined ${shortName}'s request.`;
}

/** Plain confirmation when a connection request is accepted. */
export function formatConnectionAllowFeedback(name: string): string {
  return `You're connected with ${name.trim() || "this person"}.`;
}

/** Plain confirmation when a connection request is declined. */
export function formatConnectionDeclineFeedback(name: string): string {
  return `Declined ${name.trim() || "this person"}'s connection request.`;
}

/** Toast options linking an accepted connection to Connect, where connections live. */
export function buildConnectionViewToastOptions(): ConsentDecisionViewToastOptions {
  return buildDecisionViewToastOptions(ROUTES.CONNECT);
}
