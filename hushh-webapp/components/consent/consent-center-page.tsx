"use client";

import { createNativeWorkspaceHandles, useNativeWorkspaceHandoff } from "@/lib/capacitor/use-native-workspace-handoff";
import { isNetworkOnline } from "@/lib/runtime/network-status";


import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

import { useNativeWorkspace, useNativeWorkspacePresentation, type NativeWorkspaceContent } from "@/lib/capacitor/use-native-workspace";

import type { NativeWorkspaceChoice } from "@/lib/capacitor/native-workspace";
import type { NativeDrawerRow } from "@/lib/capacitor/native-drawers";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { nativePrivacyCanInteract, nativePrivacyObservation } from "@/lib/capacitor/session-privacy";
import { normalizeStaticExportPathname } from "@/lib/navigation/routes";

import { SessionExpiryRecovery } from "@/components/system/session-expiry-recovery";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { StaleCacheTimestamp } from "@/components/system/stale-cache-timestamp";
import Link from "next/link";
import {
  Fragment,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
  useSyncExternalStore,
  useTransition,
} from "react";
import type { ReadonlyURLSearchParams } from "next/navigation";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { buildProfileRoute } from "@/lib/navigation/profile-routes";
import {
  ScopeCommerceService,
  formatCommerceMicroUsd,
  formatCommerceMoney,
  scopeCommerceStatusCopy,
  type NegativeNetAcknowledgement,
  type NegativeNetTerms,
} from "@/lib/services/scope-commerce-service";
import { AuthService } from "@/lib/services/auth-service";
import { scheduleConsentStop } from "@/lib/consent/deferred-consent-revoke";
import { ConsentSharingRevokeDialog } from "@/components/consent/consent-sharing-revoke-dialog";
import { ExternalLink, RefreshCcw, Search, SlidersHorizontal } from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import {
  AppPageContentRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import {
  PaginatedListFooter,
  shouldRenderPaginatedListFooter,
} from "@/components/app-ui/paginated-list-footer";
import {
  SettingsDetailPanel,
  SettingsGroup,
  SettingsPresentationProvider,
  SettingsRow,
} from "@/components/app-ui/settings-ui";
import { AccessibilityStatusAnnouncer } from "@/components/system/accessibility-status-announcer";
import { ApiRetryState } from "@/components/system/api-retry-state";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { runMarketplaceDeliverySweep } from "@/lib/one-marketplace/delivery-sweep";
import {
  CONSENT_ACTION_COMPLETE_EVENT,
  CONSENT_STATE_CHANGED_EVENT,
} from "@/lib/consent/consent-events";
import {
  useConsentActions,
  useOneLocationConsentActions,
  useMarketplaceConsentActions,
  type ConsentActionState,
  type ConsentMutationDetail,
  type PendingConsent,
} from "@/lib/consent";

import { HandshakeTimeline } from "@/components/consent/handshake-timeline";
import { ConsentHistoryClearDialog } from "@/components/consent/consent-history-clear-dialog";
import { ConsentStatusPill } from "@/components/consent/consent-status-pill";
import { consentHistorySections } from "@/lib/consent/consent-history-sections";
import {
  buildConsentTrailEventItems,
  ConsentHistoryEventTrail,
  ConsentHistoryTrails,
  formatConsentHistoryStatus,
  formatLifecycleEventLabel,
  isOwnerReceiptEntry,
  sortedConsentTrails,
  sortedTrailEvents,
} from "@/components/consent/consent-history-trails";
export { formatLifecycleEventLabel };
import {
  answerRequestId,
  isAnswerRequestEntry,
  isAnswerRequestSelection,
} from "@/lib/consent/answer-request-consent";
import {
  bundleEntryToOpen,
  ConsentCounterpartAvatar,
  ConsentPendingRequestRow,
  pendingBundleSummary,
  resolveCounterpartLabel,
  type ConsentRowDecision,
} from "@/components/consent/consent-pending-row";
import { OwnerConsentUnlockPrompt } from "@/components/consent/owner-consent-unlock-prompt";
import {
  buildConnectionViewToastOptions,
  CONSENT_DECISION_LABELS,
  formatConnectionAllowFeedback,
  formatConnectionDeclineFeedback,
  formatConsentAllowFeedback,
} from "@/lib/consent/consent-decision-contract";
import { useOwnerConsentDecisionWith } from "@/lib/consent/use-owner-consent-decision";
import {
  documentShareRequestId,
  isDocumentShareEntry,
  isDocumentShareSelection,
} from "@/lib/consent/document-share-consent";
import {
  priceViewFromEntryMetadata,
  requesterPriceLine,
} from "@/lib/consent/document-request-requester-view";
import { DOCUMENT_FLOW_SURFACE_TYPE } from "@/lib/consent/document-request-flow";
import {
  driveQueryRequestId,
  isDriveQueryEntry,
  isDriveQuerySelection,
  isDriveSharingEntry,
} from "@/lib/consent/drive-query-consent";
import { consentSelectionId } from "@/lib/consent/consent-selection-id";
import {
  resolveConsentSupportingCopy,
} from "@/lib/consent/consent-display";
import {
  emailHelperConsentSummary,
  emailHelperWorkflowHref,
  isEmailHelperConsent,
} from "@/lib/consent/email-helper-consent";
import {
  isCircleMemberInviteConsent,
  isLocationConsent,
  locationConsentSummary,
  locationConsentWorkflowHref,
} from "@/lib/consent/location-consent";
import { isMarketplaceConsent } from "@/lib/consent/marketplace-consent";
import {
  isInternalAppHref,
  normalizeInternalAppHref,
} from "@/lib/consent/consent-sheet-route";
import { isConnectionRequestEntry } from "@/components/consent/connection-request-entry";
import {
  consentEntryInformationLabel,
  consentInformationLabel,
  consentListEmptyMessage,
  countItems,
  formatConsentDuration,
  formatDecideBy,
  formatRequestedAt,
  joinInformationLabels,
  plainEnglishConsentAccessExplanation,
  plainEnglishConsentTrailLabel,
  requesterShortName,
} from "@/lib/consent/consent-owner-copy";
import {
  consentEntryToPendingConsent,
  groupActiveConsentEntries,
  groupPendingConsentRequests,
  isInlineDecidableConsentEntry,
} from "@/lib/consent/owner-consent-request";
import { useConsentSharePreview } from "@/lib/consent/consent-share-preview";
import {
  ConnectionsService,
  type ConnectionPage,
} from "@/lib/services/connections-service";

import {
  CONSENT_CENTER_PAGE_SIZE,
  ConsentCenterService,
  type ConsentCenterActor,
  type ConsentCenterEntry,
  type ConsentCenterPageListResponse,
  type ConsentCenterMode,
  type ConsentCenterPageSummary,
  type ConsentCenterResponse,
  type PendingConsentLookupItem,
} from "@/lib/services/consent-center-service";
import { CACHE_KEYS } from "@/lib/services/cache-service";
import { useStaleResource } from "@/lib/cache/use-stale-resource";
import { useFeedPendingConsentRefresh } from "@/lib/feed/use-feed-live-refresh";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { Button } from "@hushh/morphy/ui/button";
import { Button as ActionButton } from "@/components/ui/button";
import { useArmedAction } from "@/lib/ui/use-armed-action";
import { buildRiaClientWorkspaceRoute, ROUTES } from "@/lib/navigation/routes";
import {
  buildConsentCenterTabRoute,
  TOP_SHELL_TAB_REGISTRY,
} from "@/lib/navigation/top-shell-tabs";
import { SegmentedControl } from "@hushh/morphy/ui/segmented-control";
import { isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { scheduleIdleSteps } from "@/lib/perf/idle-scheduler";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { cn } from "@/lib/utils";
import {
  bundleAllowLabel,
  ConsentBundleChoice,
  splitBundleChoice,
} from "@/components/consent/consent-bundle-choice";
import {
  usePublishVoiceSurfaceMetadata,
  useVoiceSurfaceControlTracking,
  type VoiceSurfaceActionDefinition,
} from "@/lib/finance/actions/voice-surface-metadata";

// Keep the sheet, including its close control, mounted during a chunk load.
// Retry only the import. A review's own errors and actions stay with that review.
function deferredReview<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  // Share code only. Each open still mounts a fresh review with current props.
  let resolved: ComponentType<Props> | null = null;
  async function warm() {
    if (!resolved) resolved = await load();
    return resolved;
  }
  function DeferredReview(props: Props) {
    const [Review, setReview] = useState<ComponentType<Props> | null>(() => resolved);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Review || failed) return;
      let active = true;
      void warm().then(
        (component) => { if (active) setReview(() => component); },
        () => { if (active) setFailed(true); },
      );
      return () => { active = false; };
    }, [Review, failed]);

    if (failed) {
      return (
        <ApiRetryState
          variant="compact"
          title="Could not open request details"
          description="Try loading the details again."
          onRetry={() => setFailed(false)}
        />
      );
    }
    if (!Review) return <p role="status">Loading request details</p>;
    return <Review {...props} />;
  }
  return Object.assign(DeferredReview, { warm, ready: () => resolved !== null });
}

const DocumentRequestReviewRouter = deferredReview(async () =>
  (await import("@/components/consent/calendar-meeting-review-card")).DocumentRequestReviewRouter,
);
const DriveQueryRequestCard = deferredReview(async () =>
  (await import("@/components/consent/drive-query-request-card")).DriveQueryRequestCard,
);
const AnswerRequestCard = deferredReview(async () =>
  (await import("@/components/consent/answer-request-card")).AnswerRequestCard,
);
const ExchangeEnvelopeOpenPanel = deferredReview(async () =>
  (await import("@/components/consent/exchange-envelope-open-panel")).ExchangeEnvelopeOpenPanel,
);

const reviews = [AnswerRequestCard, DocumentRequestReviewRouter, DriveQueryRequestCard, ExchangeEnvelopeOpenPanel];

function warmReviews() {
  let cancelled = false;
  let cancelStep: (() => void) | undefined;
  const queue = reviews.filter(review => !review.ready());
  function allowed() {
    const network = (navigator as Navigator & {
      connection?: { saveData?: boolean; metered?: boolean };
    }).connection;
    return !cancelled && !document.hidden && isNetworkOnline() && !network?.saveData && !network?.metered;
  }
  function scheduleNext() {
    if (!queue.length || !allowed()) return;
    // The scheduler spaces starts, but doesn't await promises. Queue the next
    // turn only once this import settles, including on a speculative failure.
    cancelStep = scheduleIdleSteps([() => {
      if (!allowed()) return;
      if (isMotionActive()) return scheduleNext();
      const review = queue.shift();
      if (review) void review.warm().then(scheduleNext, scheduleNext);
    }], { fallbackDelay: 120 });
  }
  function cancel() {
    cancelled = true;
    cancelStep?.();
    document.removeEventListener("visibilitychange", cancel);
  }
  if (!queue.length || !allowed()) return;
  document.addEventListener("visibilitychange", cancel);
  scheduleNext();
  return cancel;
}

type ConsentTab = "requests" | "active" | "history" | "connections";
type ConsentManagerMode = ConsentCenterMode;
type PendingNotificationAction = "review" | "approve" | "deny" | null;
type ConnectionScopeProposalPresentation = {
  scopeHandle: string;
  direction: "requested" | "offered";
  label: string;
  description: string;
  status: string;
};

function connectionScopeProposals(
  entry: ConsentCenterEntry | null,
): ConnectionScopeProposalPresentation[] {
  const raw = entry?.metadata?.scope_proposals;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const proposal = item as Partial<ConnectionScopeProposalPresentation>;
    if (
      typeof proposal.scopeHandle !== "string" ||
      (proposal.direction !== "requested" && proposal.direction !== "offered")
    ) {
      return [];
    }
    return [
      {
        scopeHandle: proposal.scopeHandle,
        direction: proposal.direction,
        label:
          typeof proposal.label === "string"
            ? proposal.label
            : "Connection capability",
        description:
          typeof proposal.description === "string" ? proposal.description : "",
        status:
          typeof proposal.status === "string" ? proposal.status : "pending",
      },
    ];
  });
}

// Labels come from the one duration wording the requester's form uses, so the
// owner reads "7 days" where the person who asked chose "7 days".
const REQUEST_DIRECTION_OPTIONS = [
  { value: "received", label: "Received" },
  { value: "sent", label: "Sent" },
];
const DURATION_OPTIONS = [24, 168, 720, 2160].map((hours) => ({
  value: String(hours),
  label: formatConsentDuration(hours) || `${hours} hours`,
}));
const LOCATION_DURATION_OPTIONS = [
  { value: "0.5", label: "30 min" },
  { value: "1", label: "1 hour" },
  { value: "4", label: "4 hours" },
  { value: "24", label: "24 hours" },
];

function normalizeTab(value: string | null): ConsentTab {
  if (value === "active") return "active";
  if (value === "history" || value === "previous") return "history";
  // Legacy ?tab=connections / ?tab=relationships links land safely on Active
  // now that Connect owns the canonical Connections directory.
  if (value === "connections" || value === "relationships")
    return "active";
  return "requests";
}

function normalizeNotificationAction(
  value: string | null,
): PendingNotificationAction {
  if (value === "review" || value === "approve" || value === "deny") {
    return value;
  }
  return null;
}

function resolveConsentTab(
  searchParams: URLSearchParams | ReadonlyURLSearchParams,
): ConsentTab {
  const tabParam = searchParams.get("tab");
  if (tabParam) {
    return normalizeTab(tabParam);
  }

  const viewParam = searchParams.get("view");
  if (
    viewParam === "pending" ||
    viewParam === "active" ||
    viewParam === "previous" ||
    viewParam === "history" ||
    viewParam === "connections" ||
    viewParam === "relationships"
  ) {
    return normalizeTab(viewParam);
  }

  return "requests";
}

function formatStatus(status?: string | null) {
  return formatConsentHistoryStatus(status);
}

/**
 * A readable time for any instant the wire carries, including the numeric
 * epoch strings the pending list sends ("Today, 1:51 PM", "Sep 26, 1:51 PM").
 */
function formatDate(value?: string | number | null) {
  return formatRequestedAt(value);
}

function parseDurationHours(value?: string | null) {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** One wording for a duration on every surface ("1 day", "7 days"). */
function formatDurationHours(value?: number | string | null) {
  return formatConsentDuration(value);
}

function durationOptionsFor(requestedDurationHours?: number | string | null) {
  const maxHours = Number(requestedDurationHours);
  if (!Number.isFinite(maxHours) || maxHours <= 0) return [];
  const options = DURATION_OPTIONS.filter(
    (option) => Number(option.value) <= maxHours,
  );
  const requestedValue = String(maxHours);
  if (!options.some((option) => option.value === requestedValue)) {
    options.push({
      value: requestedValue,
      label: formatDurationHours(maxHours) || `${maxHours} hours`,
    });
  }
  return options.sort(
    (left, right) => Number(left.value) - Number(right.value),
  );
}

function locationDurationOptionsFor(
  requestedDurationHours?: number | string | null,
) {
  const maxHours = Number(requestedDurationHours);
  if (!Number.isFinite(maxHours) || maxHours <= 0) {
    return LOCATION_DURATION_OPTIONS;
  }
  const options = LOCATION_DURATION_OPTIONS.filter(
    (option) => Number(option.value) <= maxHours,
  );
  const requestedValue = String(maxHours);
  if (!options.some((option) => option.value === requestedValue)) {
    options.push({
      value: requestedValue,
      label: formatDurationHours(maxHours) || `${maxHours} hours`,
    });
  }
  return options.sort(
    (left, right) => Number(left.value) - Number(right.value),
  );
}

function isConsentCenterHref(href?: string | null) {
  if (!href) return false;
  return href === ROUTES.CONSENTS || href.startsWith(`${ROUTES.CONSENTS}?`);
}

function isAuthConsentLoadError(error?: string | null) {
  const normalized = String(error || "").toLowerCase();
  return (
    normalized.includes("401") ||
    normalized.includes("403") ||
    normalized.includes("missing authorization") ||
    normalized.includes("invalid firebase") ||
    normalized.includes("session") ||
    normalized.includes("sign in")
  );
}

function isRevocableConsentStatus(status?: string | null) {
  return ["active", "approved", "granted"].includes(
    String(status || "").toLowerCase(),
  );
}

function lifecycleLabel(index: number) {
  return `Access ${index + 1}`;
}

function entrySummary(entry: ConsentCenterEntry) {
  if (isDocumentShareEntry(entry) && entry.metadata?.direction === "outgoing") {
    // Estimate, owner price or final price; the owner may reprice until an order exists.
    const price = priceViewFromEntryMetadata(entry.metadata);
    const line = price ? requesterPriceLine(price) : null;
    if (line) return line;
  }
  if (entry.consent_trails && entry.consent_trails.length > 0) {
    const trailCount = entry.trail_count || entry.consent_trails.length;
    const eventCount =
      entry.event_count ||
      entry.consent_trails.reduce(
        (total, trail) =>
          total + (trail.event_count || trail.events?.length || 0),
        0,
      );
    return `${eventCount} event${eventCount === 1 ? "" : "s"} across ${trailCount} request${trailCount === 1 ? "" : "s"}.`;
  }
  if (entry.metadata?.commercial_required === true) return scopeCommerceStatusCopy(entry.metadata.commerce_status);
  if (isEmailHelperConsent(entry.metadata)) {
    return emailHelperConsentSummary(entry.metadata);
  }
  if (isLocationConsent(entry.metadata, entry.scope)) {
    return locationConsentSummary(entry.metadata);
  }
  return resolveConsentSupportingCopy({
    scope: entry.scope,
    scopeDescription: entry.scope_description,

    reason: entry.reason,
    additionalAccessSummary: entry.additional_access_summary,
    kind: entry.kind,
    isScopeUpgrade: entry.is_scope_upgrade,
    existingGrantedScopes: entry.existing_granted_scopes,
  });
}

function consentEntryMatchesSelectedId(
  entry: ConsentCenterEntry,
  selectedId: string,
) {
  if (entry.id === selectedId || entry.request_id === selectedId) return true;
  if (entry.latest_request_id === selectedId) return true;
  if (entry.identifier_request_ids?.includes(selectedId)) return true;
  return Boolean(
    entry.consent_trails?.some(
      (trail) =>
        trail.id === selectedId ||
        trail.latest_request_id === selectedId ||
        trail.request_ids?.includes(selectedId) ||
        trail.events?.some(
          (event) => event.id === selectedId || event.request_id === selectedId,
        ),
    ),
  );
}

function consentEntryMatchesBundleId(
  entry: ConsentCenterEntry,
  bundleId: string,
) {
  const metadata = entry.metadata as Record<string, unknown> | undefined;
  return Boolean(metadata && metadata.bundle_id === bundleId);
}

function consentEntryMatchesScope(entry: ConsentCenterEntry, scope: string) {
  if (entry.scope === scope) return true;
  return Boolean(
    entry.consent_trails?.some(
      (trail) =>
        trail.scope === scope ||
        trail.events?.some((event) => event.scope === scope),
    ),
  );
}

/**
 * The grant a Stop names. Two people can hold the same scope, so the scope
 * stands in only for a grant that carries no request id.
 */
function stoppedGrantKey(scope: string, requestId?: string | null) {
  return requestId?.trim() || scope;
}

function connectionName(entry: ConsentCenterEntry) {
  return requesterShortName(
    resolveCounterpartLabel(entry),
    entry.counterpart_type === "person",
  );
}

function filterConsentSurfaceEntries(
  source: ConsentCenterEntry[],
  surface: "pending" | "active" | "previous" | "connections",
  locallyHandledRequestIds: Set<string>,
  stoppedGrants: Set<string>,
): ConsentCenterEntry[] {
  return source.filter((entry) => {
    // The Connections tab shows active people. Only its selected legacy
    // request deep link is an open request that can be handled locally.
    const listsOpenRequests =
      surface === "pending" ||
      (surface === "connections" && entry.kind === "connection_request");
    if (
      listsOpenRequests &&
      entry.request_id &&
      locallyHandledRequestIds.has(entry.request_id)
    ) {
      return false;
    }
    if (listsOpenRequests && locallyHandledRequestIds.has(entry.id)) {
      return false;
    }
    if (
      entry.kind === "active_grant" &&
      // Never hide by scope a grant that has its own id: it may be someone
      // else's, and still live.
      [entry.id, entry.request_id || entry.scope].some(
        (key) => key && stoppedGrants.has(key),
      )
    ) {
      return false;
    }
    return true;
  });
}

function applyConsentMutationToList(
  data: ConsentCenterPageListResponse,
  detail: ConsentMutationDetail,
): ConsentCenterPageListResponse {
  const requestId = detail.requestId?.trim();
  const scope = detail.scope?.trim();
  const nextItems = data.items.filter((entry) => {
    if (
      requestId &&
      (detail.action === "approve" || detail.action === "deny") &&
      consentEntryMatchesSelectedId(entry, requestId)
    ) {
      return false;
    }
    if (
      scope &&
      detail.action === "revoke" &&
      (requestId
        ? consentEntryMatchesSelectedId(entry, requestId)
        : consentEntryMatchesScope(entry, scope))
    ) {
      return false;
    }
    return true;
  });
  if (nextItems.length === data.items.length) return data;
  return {
    ...data,
    items: nextItems,
    total: Math.max(0, data.total - (data.items.length - nextItems.length)),
  };
}

function applyConsentMutationToSummary(
  data: ConsentCenterPageSummary,
  detail: ConsentMutationDetail,
): ConsentCenterPageSummary {
  const counts = { ...data.counts };
  if (detail.action === "approve") {
    counts.pending = Math.max(0, counts.pending - 1);
    counts.active = Math.max(0, counts.active + 1);
  } else if (detail.action === "deny") {
    counts.pending = Math.max(0, counts.pending - 1);
    counts.previous = Math.max(0, counts.previous + 1);
  } else if (detail.action === "revoke") {
    counts.active = Math.max(0, counts.active - 1);
    counts.previous = Math.max(0, counts.previous + 1);
  }
  return { ...data, counts };
}

/**
 * The Active row an Allow has just created, shown until the server's Active
 * list carries it. Measured on UAT: right after Allow the Active tab read "No
 * one currently has active access." until a manual refresh, because the list
 * it showed was the retained pre-approval page while the refetch was in flight.
 */
export function toLocallyGrantedEntry(
  entry: ConsentCenterEntry,
  durationHours: number | undefined,
  nowMs: number = Date.now(),
): ConsentCenterEntry {
  const requestId = entry.request_id || entry.id;
  const metadata = (entry.metadata || {}) as Record<string, unknown>;
  const hours = durationHours ?? (Number(metadata.expiry_hours) || undefined);
  return {
    ...entry,
    id: `local-access:${requestId}`,
    kind: "active_grant",
    status: "active",
    action: "CONSENT_GRANTED",
    request_id: requestId,
    issued_at: nowMs,
    expires_at: hours ? nowMs + hours * 60 * 60 * 1000 : null,
    approval_timeout_at: null,
    allowed_next_action: "revoke",
    bundle_items: undefined,
    bundle_complete: undefined,
  };
}

/** Local grants the server list does not show yet, ahead of the server rows. */
export function mergeLocallyGrantedEntries(
  server: ConsentCenterEntry[],
  local: ConsentCenterEntry[],
): ConsentCenterEntry[] {
  if (local.length === 0) return server;
  const pendingLocal = local.filter(
    (candidate) =>
      !server.some(
        (row) =>
          (row.request_id && row.request_id === candidate.request_id) ||
          (row.scope === candidate.scope &&
            row.counterpart_id === candidate.counterpart_id),
      ),
  );
  return pendingLocal.length ? [...pendingLocal, ...server] : server;
}

function relationshipSortValue(entry: ConsentCenterEntry) {
  const candidates = [entry.issued_at, entry.expires_at]
    .map((value) => (value ? new Date(value).getTime() : 0))
    .filter((value) => Number.isFinite(value));
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

function buildConnectionEntries(
  center: Pick<ConsentCenterResponse, "connection_requests"> | null,
  activeConnections: ConnectionPage | null,
  selectedId: string | null,
): ConsentCenterEntry[] {
  const active = (activeConnections?.items || []).map(
    (connection): ConsentCenterEntry => ({
      id: connection.connectionId,
      kind: "connection",
      status: "active",
      action: "CONNECTED",
      counterpart_type: "person",
      counterpart_id: connection.userId,
      counterpart_label: connection.displayName || "Someone",
      counterpart_email: connection.email || null,
      counterpart_image_url: connection.photoUrl || null,
      counterpart_is_ria: connection.isRia,
      counterpart_connected_from_contacts: connection.connectedFromContacts,
      issued_at: connection.createdAt,
    }),
  );
  // Keep an explicit request deep link resolvable without turning old request
  // logs into visible connections. The active relationship table owns the list.
  const selectedRequest = selectedId
    ? (center?.connection_requests || []).find((entry) =>
        consentEntryMatchesSelectedId(entry, selectedId),
      )
    : null;
  if (selectedRequest) active.push(selectedRequest);
  return active.sort(
    (left, right) => relationshipSortValue(right) - relationshipSortValue(left),
  );
}

function filterConnectionEntries(
  entries: ConsentCenterEntry[],
  query: string,
): ConsentCenterEntry[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return entries;
  return entries.filter((entry) => {
    const haystack = [
      resolveCounterpartLabel(entry),
      entry.counterpart_email,
      entry.counterpart_secondary_label,
      entry.scope,
      entry.scope_description,
      entry.additional_access_summary,
      entry.reason,
      entry.relationship_status,
      entry.relationship_state,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

function toPendingConsent(
  entry: ConsentCenterEntry,
  durationHours?: number,
): PendingConsent {
  return consentEntryToPendingConsent(entry, durationHours);
}

function pendingLookupItemToConsentEntry(
  item: PendingConsentLookupItem,
): ConsentCenterEntry {
  const requesterActorType = String(
    item.metadata?.requester_actor_type || "",
  ).trim();
  const requesterEntityId = String(
    item.metadata?.requester_entity_id || "",
  ).trim();
  const requesterLabel =
    item.requester_label || item.developer || item.agent_id || "Requester";
  return {
    id: item.request_id,
    kind: "incoming_request",
    status: "pending",
    action: "REQUESTED",
    scope: item.scope,
    scope_description: item.scope_description || null,
    counterpart_type: requesterActorType === "person" ? "person" : "developer",
    counterpart_id:
      requesterActorType === "person" && requesterEntityId
        ? requesterEntityId
        : item.agent_id || item.developer || requesterLabel,
    counterpart_label: requesterLabel,
    counterpart_image_url: item.requester_image_url || null,
    counterpart_website_url: item.requester_website_url || null,
    request_id: item.request_id,
    issued_at: item.issued_at || null,
    expires_at: item.poll_timeout_at || null,
    approval_timeout_at: item.poll_timeout_at || null,
    request_url: item.request_url || null,
    reason: item.reason || null,
    is_scope_upgrade: item.is_scope_upgrade || null,
    existing_granted_scopes: item.existing_granted_scopes || null,
    additional_access_summary: item.additional_access_summary || null,
    metadata: {
      ...(item.metadata || {}),
      ...(item.bundle_id ? { bundle_id: item.bundle_id } : {}),
      ...(item.bundle_label ? { bundle_label: item.bundle_label } : {}),
      ...(item.bundle_scope_count
        ? { bundle_scope_count: item.bundle_scope_count }
        : {}),
    },
  };
}

function activeConsentDatesSummary(entry: ConsentCenterEntry): string | null {
  const startLabel = formatDate(entry.issued_at);
  const endLabel = formatDate(entry.expires_at);
  const parts: string[] = [];
  if (startLabel) parts.push(`Started ${startLabel}`);
  if (endLabel) parts.push(`Ends ${endLabel}`);
  else if (startLabel) parts.push("No end date");
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * The quiet last line of a request or a past entry: when it happened. Received
 * and Sent are named by the control above their list; History mixes the two, so
 * a row there says when it was one the owner sent.
 */
function consentRowMoment(
  entry: ConsentCenterEntry,
  surface: "received" | "sent" | "history",
): string | null {
  const sentHistory =
    surface === "history" && entry.metadata?.direction === "outgoing";
  return (
    [sentHistory ? "Sent" : null, formatDate(entry.issued_at)]
      .filter(Boolean)
      .join(" · ") || null
  );
}

/** What a past entry was about: "Food preferences", or "Food preferences and 2 more". */
function historyInformationSummary(entry: ConsentCenterEntry): string | null {
  // A receipt's words say what happened. Its scope is only an internal name.
  if (isOwnerReceiptEntry(entry)) {
    const more = (entry.trail_count || entry.consent_trails?.length || 1) - 1;
    return more > 0
      ? `${entry.scope_description} and ${more} more`
      : entry.scope_description || null;
  }
  const labels = [
    ...new Set(
      (entry.consent_trails || [])
        .filter((trail) => trail.scope_description || trail.scope)
        .map((trail) =>
          consentEntryInformationLabel({
            ...entry,
            scope: trail.scope ?? null,
            scope_description: trail.scope_description ?? null,
          }),
        ),
    ),
  ];
  if (labels.length <= 1) return labels[0] ?? null;
  return `${labels[0]} and ${labels.length - 1} more`;
}

function ConsentEntryRow({
  entry,
  selected,
  onSelect,
  moment = null,
  showActiveLifecycle = false,
  onStop,
  stopBusy = false,
}: {
  entry: ConsentCenterEntry;
  selected: boolean;
  onSelect: () => void;
  /** "Today, 1:51 PM". Shared rows show their start and end instead. */
  moment?: string | null;
  showActiveLifecycle?: boolean;
  onStop?: (entry: ConsentCenterEntry) => void;
  stopBusy?: boolean;
}) {
  const isIdentifierHistory =
    entry.kind === "history" && Boolean(entry.consent_trails?.length);
  const scopeLabel = entry.scope ? consentEntryInformationLabel(entry) : null;
  const supportingCopy =
    (isIdentifierHistory ? historyInformationSummary(entry) : scopeLabel) ||
    entrySummary(entry);
  const activeDates =
    showActiveLifecycle || entry.kind === "active_grant"
      ? activeConsentDatesSummary(entry)
      : null;
  const canStopInline =
    Boolean(onStop) &&
    (showActiveLifecycle || entry.kind === "active_grant") &&
    !isDriveSharingEntry(entry) &&
    isRevocableConsentStatus(entry.status);
  // Two people can share a name, so a row that can end access says whose it is.
  // Elsewhere the contact is the first fact in the sheet.
  const counterpartSubtitle = canStopInline
    ? entry.counterpart_email || entry.counterpart_secondary_label || null
    : null;

  return (
    <SettingsRow
      testId="consent-entry-row"
      layout="person"
      onClick={onSelect}
      leadingInteractive={["person", "investor", "ria"].includes(entry.counterpart_type)}
      leading={<ConsentCounterpartAvatar entry={entry} />}
      title={resolveCounterpartLabel(entry)}
      description={
        entry.kind === "connection" ? (
          <span className="text-[color:var(--app-secondary-label)]">
            {formatDate(entry.issued_at)
              ? `First connected ${formatDate(entry.issued_at)}`
              : "Connected"}
          </span>
        ) : (
          <span className="flex flex-col gap-0.5">
            <span className="break-words">
              <span>{supportingCopy}</span>
              {counterpartSubtitle ? (
                <>
                  <span aria-hidden="true"> · </span>
                  <span>{counterpartSubtitle}</span>
                </>
              ) : null}
            </span>
            {activeDates ? (
              <span
                data-testid="consent-active-row-dates"
                className="text-[11.5px] leading-[16px] tabular-nums text-[color:var(--app-secondary-label)]"
              >
                {activeDates}
              </span>
            ) : moment ? (
              <span
                data-testid="consent-row-moment"
                className="text-[11.5px] leading-[16px] tabular-nums text-[color:var(--app-secondary-label)]"
              >
                {moment}
              </span>
            ) : null}
          </span>
        )
      }
      trailing={
        entry.kind === "connection" ? null : (
          <div className="flex shrink-0 items-center gap-2">
            {/* Everything here is active, so a row that can be stopped shows
                the action and not a second word saying the same thing. */}
            {canStopInline && onStop ? (
              <Button
                type="button"
                variant="plain"
                size="standard"
                disabled={stopBusy}
                data-testid="consent-active-row-stop"
                title={`Stop sharing with ${resolveCounterpartLabel(entry)}`}
                aria-label={`Stop sharing with ${resolveCounterpartLabel(entry)}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onStop(entry);
                }}
                className="min-h-11 rounded-full border border-[color:var(--app-destructive-border)] px-2.5 text-[color:var(--app-destructive-deep)] hover:bg-[color:var(--app-destructive-tint)] dark:text-[color:var(--app-destructive-bright)]"
              >
                {stopBusy ? "Stopping" : "Stop sharing"}
              </Button>
            ) : (
              <ConsentStatusPill status={entry.status} />
            )}
          </div>
        )
      }
      className={selected ? "bg-accent-surface" : undefined}
    />
  );
}

function isPaidCalendarConsentEntry(entry?: ConsentCenterEntry | null): boolean {
  if (!entry || entry.metadata?.commercial_required !== true) return false;
  const scope = String(entry.scope || "").toLowerCase();
  const domain = String(entry.metadata?.domain || "").toLowerCase();
  const kind = String(entry.kind || "").toLowerCase();
  return (
    scope.includes("calendar") ||
    domain === "calendar" ||
    kind.includes("calendar")
  );
}

/**
 * One Active row per request ("Food preferences and Dietary constraints").
 * Each item stays its own revocable access, so opening the row lists them,
 * and each opens the same sheet a single row does.
 */
function ConsentActiveRequestRow({
  label,
  members,
  selectedEntry,
  selectedId,
  onSelectEntry,
  onStopEntry,
  onStopEntries,
  isEntryStopBusy,
}: {
  label: string;
  members: ConsentCenterEntry[];
  selectedEntry: ConsentCenterEntry | null;
  selectedId: string | null;
  onSelectEntry: (entry: ConsentCenterEntry) => void;
  onStopEntry?: (entry: ConsentCenterEntry) => void;
  onStopEntries?: (entries: ConsentCenterEntry[]) => void;
  isEntryStopBusy?: (entry: ConsentCenterEntry) => boolean;
}) {
  const head = members[0]!;
  const isSelected = (entry: ConsentCenterEntry) =>
    Boolean(
      selectedEntry &&
      (selectedEntry.id === entry.id ||
        (selectedEntry.request_id &&
          selectedEntry.request_id === entry.request_id)),
    ) ||
    Boolean(selectedId && consentEntryMatchesSelectedId(entry, selectedId));
  const holdsSelection = members.some(isSelected);
  const [expanded, setExpanded] = useState(holdsSelection);
  useEffect(() => {
    if (holdsSelection) setExpanded(true);
  }, [holdsSelection]);
  const counterpartSubtitle =
    head.counterpart_email || head.counterpart_secondary_label || null;
  const activeDates = activeConsentDatesSummary(head);
  const revocableMembers = members.filter(
    (member) => !isDriveSharingEntry(member) && isRevocableConsentStatus(member.status),
  );
  const groupStopBusy = Boolean(
    isEntryStopBusy && revocableMembers.some((member) => isEntryStopBusy(member)),
  );
  return (
    <div data-testid="consent-active-request-row">
      <SettingsRow
        layout="person"
        leadingInteractive={["person", "investor", "ria"].includes(head.counterpart_type)}
        leading={<ConsentCounterpartAvatar entry={head} />}
        title={resolveCounterpartLabel(head)}
        description={
          <span className="flex flex-col gap-0.5">
            <span className="break-words">
              <span>{label}</span>
              {counterpartSubtitle ? (
                <>
                  <span aria-hidden="true"> · </span>
                  <span>{counterpartSubtitle}</span>
                </>
              ) : null}
            </span>
            {activeDates ? (
              <span
                data-testid="consent-active-row-dates"
                className="text-[11.5px] leading-[16px] tabular-nums text-[color:var(--app-secondary-label)]"
              >
                {activeDates}
              </span>
            ) : null}
          </span>
        }
        trailing={
          <div className="flex shrink-0 items-center gap-2">
            {onStopEntries && revocableMembers.length > 0 ? (
              <Button
                type="button"
                variant="plain"
                size="standard"
                disabled={groupStopBusy}
                data-testid="consent-active-row-stop"
                title={`Stop sharing with ${resolveCounterpartLabel(head)}`}
                aria-label={`Stop sharing with ${resolveCounterpartLabel(head)}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onStopEntries(revocableMembers);
                }}
                className="min-h-11 rounded-full border border-[color:var(--app-destructive-border)] px-2.5 text-[color:var(--app-destructive-deep)] hover:bg-[color:var(--app-destructive-tint)] dark:text-[color:var(--app-destructive-bright)]"
              >
                {groupStopBusy ? "Stopping" : "Stop sharing"}
              </Button>
            ) : (
              <ConsentStatusPill status={head.status} />
            )}
          </div>
        }
        onClick={() => setExpanded((value) => !value)}
        ariaLabel={`${expanded ? "Hide" : "Show"} ${label} from ${resolveCounterpartLabel(head)}`}
      />
      {expanded ? (
        <SettingsGroup embedded separatorInset>
          {members.map((member) => {
            const memberDates = activeConsentDatesSummary(member);
            const memberBusy = Boolean(isEntryStopBusy?.(member));
            const memberCanStop =
              Boolean(onStopEntry) &&
              !isDriveSharingEntry(member) &&
              isRevocableConsentStatus(member.status);
            return (
              <SettingsRow
                key={member.request_id || member.id}
                title={consentEntryInformationLabel(member)}
                description={memberDates ? `Shared · ${memberDates}` : "Shared"}
                trailing={
                  memberCanStop && onStopEntry ? (
                    <Button
                      type="button"
                      variant="plain"
                      size="standard"
                      disabled={memberBusy}
                      data-testid="consent-active-item-stop"
                      title={`Stop sharing ${consentEntryInformationLabel(member)}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        onStopEntry(member);
                      }}
                      className="min-h-11 rounded-full border border-[color:var(--app-destructive-border)] px-2.5 text-[color:var(--app-destructive-deep)] hover:bg-[color:var(--app-destructive-tint)] dark:text-[color:var(--app-destructive-bright)]"
                    >
                      {memberBusy ? "Stopping" : "Stop sharing"}
                    </Button>
                  ) : undefined
                }
                chevron
                onClick={() => onSelectEntry(member)}
                className={isSelected(member) ? "bg-accent-surface" : undefined}
                testId="consent-active-request-item"
              />
            );
          })}
        </SettingsGroup>
      ) : null}
    </div>
  );
}

/**
 * The grant a History "stop" aims at: the trail's latest request for that
 * scope, so stopping never falls back to a bare scope that several people
 * may hold.
 */
export function historyTrailRequestId(
  entry: ConsentCenterEntry | null | undefined,
  scope: string,
): string | null {
  if (!entry) return null;
  const trail = (entry.consent_trails || []).find(
    (candidate) => candidate?.scope === scope && candidate.latest_request_id,
  );
  if (trail?.latest_request_id) return String(trail.latest_request_id);
  return entry.scope === scope && entry.request_id ? entry.request_id : null;
}

function ConsentHistoryLifecycleDetails({
  entry,
  onRevokeScope,
  activeAction,
  isScopeBusy,
}: {
  entry: ConsentCenterEntry;
  onRevokeScope: (scope: string, requestId?: string) => void;
  activeAction: ConsentActionState | null;
  isScopeBusy: (scope?: string | null, requestId?: string | null) => boolean;
}) {
  const trails = sortedConsentTrails(entry);
  if (trails.length === 0) return null;

  if (isOwnerReceiptEntry(entry)) {
    return (
      <ConsentHistoryTrails
        embedded
        items={trails.map((trail) => ({
          key: String(trail.id || trail.trail_key),
          title: trail.scope_description || "",
          meta: formatDate(trail.issued_at),
          statusLabel: formatStatus(trail.status),
          statusTone: trail.status,
        }))}
      />
    );
  }

  return (
    <ConsentHistoryTrails
      embedded
      title="Access history"
      description="See how each type of access changed over time."
      items={trails.map((trail, trailIndex) => {
        const events = sortedTrailEvents(trail);
        const status = trail.status || trail.action || "history";
        const latestDate = formatDate(trail.issued_at || trail.expires_at);
        const scopeLabel =
          plainEnglishConsentTrailLabel({
            scope: trail.scope,
            label: trail.scope_description,
          }) || "Shared information";
        const canRevoke =
          Boolean(trail.scope) && isRevocableConsentStatus(trail.status);
        // latest_request_id falls back to a row id; only a real request id
        // names a grant the server can stop.
        const requestId =
          trail.events?.find(
            (event) => event.request_id === trail.latest_request_id,
          )?.request_id || undefined;
        const revokeBusy = isScopeBusy(trail.scope, requestId);
        const trailKey = String(
          trail.id ||
            trail.trail_key ||
            trail.latest_request_id ||
            `${entry.id}:${trailIndex}`,
        );
        return {
          key: trailKey,
          eyebrow: lifecycleLabel(trailIndex),
          title: scopeLabel,
          meta:
            [
              latestDate ? `Latest ${latestDate}` : null,
              requestId ? `Request ID ${requestId}` : null,
            ]
              .filter(Boolean)
              .join(" · ") || null,
          statusLabel: formatStatus(status),
          statusTone: status,
          actions: canRevoke ? (
            <ActionButton type="button" variant="danger" size="action" disabled={revokeBusy}
              onClick={() => onRevokeScope(String(trail.scope), requestId)}
            >
              {revokeBusy && activeAction?.kind === "revoke"
                ? "Stopping"
                : "Stop sharing"}
            </ActionButton>
          ) : null,
          events: buildConsentTrailEventItems(events, String(trailIndex)),
        };
      })}
    />
  );
}

/**
 * "What they'll see": the items an Allow would hand over, counted on this
 * device from the owner's own encrypted memory. The request's own labels show
 * at once; the counts (and the names inside each item) fill in when this
 * device has read them. Values stay out of the sheet, and nothing here is
 * sent anywhere.
 */
function ConsentSharePreviewRow({
  state,
  onlyLabels,
}: {
  state: ReturnType<typeof useConsentSharePreview>;
  /**
   * The items the owner has chosen to share. Each preview group carries its
   * item's label, so the preview narrows to exactly what an Allow would send.
   */
  onlyLabels?: ReadonlySet<string>;
}) {
  if (state.status === "idle" || state.status === "unavailable") return null;
  const allRows =
    state.status === "ready"
      ? state.preview.groups
      : state.status === "loading"
        ? state.labels.map((label) => ({
            label,
            count: null as number | null,
            names: undefined,
          }))
        : [];
  const rows = onlyLabels
    ? allRows.filter((group) => onlyLabels.has(group.label))
    : allRows;
  if (onlyLabels && !rows.length) return null;
  const shownTotal = rows.reduce((sum, group) => sum + (group.count ?? 0), 0);
  return (
    <div
      className="min-w-0 space-y-1 sm:col-span-2"
      data-testid="consent-share-preview"
    >
      <dt data-consent-role="fact-label" data-one-type-role="caption" className="text-one-caption font-normal leading-[18px] tracking-normal text-muted-foreground">
        What they&apos;ll see
      </dt>
      <dd
        data-consent-role="fact-value"
        className="text-sm leading-5 text-foreground"
        aria-busy={state.status === "loading"}
      >
        {state.status === "locked" ? (
          <span className="text-muted-foreground">
            Unlock to see exactly what would be shared.
          </span>
        ) : state.status === "empty" ? (
          <span>
            Nothing is saved for this yet, so nothing would be shared.
          </span>
        ) : (
          <>
            {state.status === "ready" && rows.length > 1 ? (
              <span>{countItems(shownTotal)}</span>
            ) : null}
            <ul className="space-y-0.5">
              {rows.map((group) => (
                <li key={group.label} className="[overflow-wrap:anywhere]">
                  <span>{group.label}</span>
                  {group.count !== null ? (
                    <span className="text-muted-foreground">
                      {" "}
                      · {countItems(group.count)}
                    </span>
                  ) : null}
                  {group.names?.length ? (
                    <span data-consent-role="helper" className="block text-xs text-muted-foreground">
                      {group.names.join(", ")}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </>
        )}
      </dd>
    </div>
  );
}

/** One item of a grouped request, as the decision calls name it. */
function bundleMemberRef(member: ConsentCenterEntry): string {
  return member.request_id || member.id;
}

function ConsentEntryDetail({
  actor,
  entry,
  bundleMembers = [],
  onApprove,
  onApproveBundle,
  onDeny,
  onDeclineWithUndo,
  onDecideBundle,
  onRevoke,
  onRevokeScope,
  activeAction,
  isRequestBusy,
  isScopeBusy,
}: {
  actor: ConsentCenterActor;
  entry: ConsentCenterEntry | null;
  /**
   * Every still-pending item of the request this entry arrived in. With more
   * than one, the sheet decides the whole request at once, which is how the
   * person who asked framed it.
   */
  bundleMembers?: ConsentCenterEntry[];
  onApproveBundle?: (
    members: ConsentCenterEntry[],
    durationHours?: number,
    modelProcessingAllowed?: boolean,
    negativeNetAcknowledgements?: Record<string, NegativeNetAcknowledgement>,
  ) => void;
  /** Set when this request can be declined with the shared 5 s Undo. */
  onDeclineWithUndo?: () => void;
  /**
   * Allow the chosen items of a grouped request and decline the rest. Absent,
   * the sheet decides the whole request only.
   */
  onDecideBundle?: (
    allow: ConsentCenterEntry[],
    decline: ConsentCenterEntry[],
    durationHours?: number,
    modelProcessingAllowed?: boolean,
    negativeNetAcknowledgements?: Record<string, NegativeNetAcknowledgement>,
  ) => void;
  onApprove: (
    entry: ConsentCenterEntry,
    durationHours?: number,
    scopeSelection?: {
      requestedScopeHandles: string[];
      offeredScopeHandles: string[];
    },
    modelProcessingAllowed?: boolean,
    negativeNetAcknowledgement?: NegativeNetAcknowledgement,
  ) => void;
  onDeny: (entry: ConsentCenterEntry) => void;
  onRevoke: (entry: ConsentCenterEntry) => void;
  onRevokeScope: (scope: string, requestId?: string) => void;
  activeAction: ConsentActionState | null;
  isRequestBusy: (requestId?: string | null) => boolean;
  isScopeBusy: (scope?: string | null, requestId?: string | null) => boolean;
}) {
  // `expiry_hours` is the key other consent domains use. One Location's
  // contributor writes `requested_duration_hours` (see
  // one_location_center_contributor._request_entry), so reading only the
  // first meant every location request fell through to the 1-hour default --
  // the row said "4 hours" in its title and the button granted one.
  const requestedDurationHours =
    typeof entry?.metadata?.expiry_hours === "number" ||
    typeof entry?.metadata?.expiry_hours === "string"
      ? entry.metadata.expiry_hours
      : typeof entry?.metadata?.requested_duration_hours === "number" ||
          typeof entry?.metadata?.requested_duration_hours === "string"
        ? entry.metadata.requested_duration_hours
        : null;
  const isLocationEntry = Boolean(
    entry && isLocationConsent(entry.metadata, entry.scope),
  );
  /**
   * Whether this ask is for MORE time on a share that is already running.
   *
   * It changes what the duration picker below MEANS. Approving an extension
   * adds the chosen amount to what is still live rather than replacing it
   * (#6256), so a control labelled "Access duration" holding "1 hour" would
   * read as a cap while actually granting an hour on top -- an owner narrowing
   * the number would be lengthening the share. Written by the Access
   * contributor beside the requested amount.
   */
  const isLocationExtension =
    isLocationEntry && Boolean(entry?.metadata?.is_extension);
  const parsedRequestedDuration = parseDurationHours(
    requestedDurationHours === null ? null : String(requestedDurationHours),
  );
  const defaultDuration = String(
    parsedRequestedDuration || (isLocationEntry ? 1 : ""),
  );
  const [selectedDuration, setSelectedDuration] = useState(defaultDuration);
  const [modelApproval, setModelApproval] = useState<{ review: string; epoch: number } | null>(null);
  const [negativeNetTermsByRequestId, setNegativeNetTermsByRequestId] = useState<
    Record<string, NegativeNetTerms>
  >({});
  const [acknowledgedNegativeBindings, setAcknowledgedNegativeBindings] = useState<string>("");
  useEffect(() => subscribeVaultSessionEpoch(() => setModelApproval(null)), []);
  useEffect(() => {
    setSelectedDuration(defaultDuration);
  }, [defaultDuration, entry?.id]);
  const proposals = connectionScopeProposals(entry);
  const requestedProposals = proposals.filter(
    (proposal) =>
      proposal.direction === "requested" && proposal.status === "pending",
  );
  const offeredProposals = proposals.filter(
    (proposal) =>
      proposal.direction === "offered" && proposal.status === "pending",
  );
  const [selectedRequestedScopes, setSelectedRequestedScopes] = useState<
    string[]
  >([]);
  const [selectedOfferedScopes, setSelectedOfferedScopes] = useState<string[]>(
    [],
  );
  const requestedProposalKey = requestedProposals
    .map((proposal) => proposal.scopeHandle)
    .sort()
    .join("|");
  // An information request declines with the same Undo as its row. The rest are
  // sent at once, so they take a confirming second tap (the button reads
  // "Sure?" while armed). Stop sharing confirms through the
  // stock alert dialog instead. Both reset when a different item is selected.
  const denyConfirm = useArmedAction();
  const disarmDeny = denyConfirm.disarm;
  // Every item of a grouped request starts chosen; the owner may hold some back.
  const bundleMemberKey = bundleMembers.map(bundleMemberRef).join("|");
  const [bundleChosen, setBundleChosen] = useState<{
    key: string;
    refs: ReadonlySet<string>;
  } | null>(null);
  const chosenRefs =
    bundleChosen?.key === bundleMemberKey
      ? bundleChosen.refs
      : new Set(bundleMembers.map(bundleMemberRef));
  const [revokeDialogOpen, setRevokeDialogOpen] = useState(false);
  useEffect(() => {
    // Information owners' requested scopes are selected by default; offers
    // demand a deliberate recipient opt-in.
    setSelectedRequestedScopes(
      requestedProposalKey ? requestedProposalKey.split("|") : [],
    );
    setSelectedOfferedScopes([]);
    disarmDeny();
    setRevokeDialogOpen(false);
  }, [disarmDeny, entry?.id, requestedProposalKey]);

  const { userId: previewUserId } = useAuth();
  const {
    vaultKey: previewVaultKey,
    getVaultOwnerToken: getPreviewVaultOwnerToken,
  } = useVault();
  const previewEntries =
    bundleMembers.length > 1 ? bundleMembers : entry ? [entry] : [];
  const previewEnabled = Boolean(
    entry &&
    previewEntries.length > 0 &&
    previewEntries.every(isInlineDecidableConsentEntry),
  );
  const sharePreview = useConsentSharePreview({
    userId: previewUserId,
    vaultKey: previewVaultKey,
    getVaultOwnerToken: getPreviewVaultOwnerToken,
    items: previewEnabled
      ? previewEntries.map((member) => ({
          scope: member.scope || "",
          label: consentEntryInformationLabel(member),
        }))
      : [],
    enabled: previewEnabled,
  });

  const entryAllowedNextAction = String(entry?.allowed_next_action || "").trim();
  const entryIsPendingDecision = Boolean(
    entry &&
    !isDriveSharingEntry(entry) &&
    !isCircleMemberInviteConsent(entry.metadata) &&
    (entry.kind === "incoming_request" || isConnectionRequestEntry(entry)) &&
    (entryAllowedNextAction
      ? entryAllowedNextAction === "review_request"
      : entry.status === "pending"),
  );
  const paidReviewIds = entry && entryIsPendingDecision
    ? (bundleMembers.length > 1 ? bundleMembers : [entry])
        .filter(
          (member) =>
            member.metadata?.commercial_required === true &&
            (member.request_id || member.metadata?.request_id || member.id) &&
            !(
              typeof member.metadata?.request_price_coins === "number" &&
              member.metadata.request_price_coins > 50
            ),
        )
        .map((member) => String(member.request_id || member.metadata?.request_id || member.id))
    : [];
  const paidReviewKey = paidReviewIds.join("|");
  useEffect(() => {
    let active = true;
    setNegativeNetTermsByRequestId({});
    setAcknowledgedNegativeBindings("");
    if (!paidReviewKey || typeof ScopeCommerceService?.scopeRequest !== "function") {
      return () => { active = false; };
    }
    void AuthService?.getIdToken?.()
      .then(async (firebaseToken) => {
        if (!active || !firebaseToken) return;
        const resolved = await Promise.all(
          paidReviewKey.split("|").map(async (id) => {
            const req = await ScopeCommerceService.scopeRequest(firebaseToken, id).catch(() => null);
            return req?.negative_net_acknowledgement ? ([id, req.negative_net_acknowledgement] as const) : null;
          }),
        );
        if (!active) return;
        const next: Record<string, NegativeNetTerms> = {};
        for (const item of resolved) {
          if (item) next[item[0]] = item[1];
        }
        setNegativeNetTermsByRequestId(next);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [paidReviewKey]);

  if (!entry) {
    return (
      <SettingsGroup
        embedded
        title="Select a request"
        description="Choose an item from the list to review its details and available actions."
      >
        <SettingsRow
          title="Nothing selected yet"
          description="Requests, active access, and history open here."
        />
      </SettingsGroup>
    );
  }

  const requestRoute =
    actor === "ria" &&
    entry.counterpart_id &&
    entry.allowed_next_action === "open_workspace"
      ? buildRiaClientWorkspaceRoute(entry.counterpart_id, { tab: "access" })
      : null;
  const emailHelperHref = isEmailHelperConsent(entry.metadata)
    ? normalizeInternalAppHref(emailHelperWorkflowHref(entry.metadata))
    : null;
  const locationHref = isLocationEntry
    ? normalizeInternalAppHref(locationConsentWorkflowHref(entry.metadata))
    : null;
  const isCircleMemberInvite = isCircleMemberInviteConsent(entry.metadata);
  const normalizedRequestHref = entry.request_url
    ? normalizeInternalAppHref(entry.request_url) || entry.request_url
    : null;
  const distinctRequestHref =
    normalizedRequestHref &&
    !isConsentCenterHref(normalizedRequestHref) &&
    normalizedRequestHref !== emailHelperHref &&
    normalizedRequestHref !== locationHref
      ? normalizedRequestHref
      : null;
  const relatedWorkspace = emailHelperHref
    ? {
        title: "Mail reply",
        description: "Review the request and draft a reply in Mail.",
        href: emailHelperHref,
        label: "Open Mail",
        external: false,
      }
    : locationHref
      ? {
          title: isCircleMemberInvite
            ? "Circle invitation"
            : "Location sharing",
          description: isCircleMemberInvite
            ? "Open Location to review the Circle and choose Join or Decline. This invitation gives no location access."
            : "Review this request or access in Location.",
          href: locationHref,
          label: isCircleMemberInvite ? "Open invitation" : "Open Location",
          external: false,
        }
      : distinctRequestHref
        ? {
            title: "Original request",
            description: "Go back to where this request started.",
            href: distinctRequestHref,
            label: "Open",
            external: !isInternalAppHref(distinctRequestHref),
          }
        : requestRoute
          ? {
              title: "Client workspace",
              description:
                "Review this client's access and connected accounts.",
              href: requestRoute,
              label: "Open client",
              external: false,
            }
          : null;

  const hasGroupedHistory =
    entry.kind === "history" && Boolean(entry.consent_trails?.length);
  const ownGrantEvents = (entry.consent_chain || []).filter(
    (event) => event.request_id && event.request_id === entry.request_id,
  );
  const entryRequestId = entry.request_id || entry.id;
  const requestBusy = isRequestBusy(entryRequestId);
  const approveBusy =
    requestBusy &&
    activeAction?.kind === "approve" &&
    activeAction.requestId === entryRequestId;
  const denyBusy =
    requestBusy &&
    activeAction?.kind === "deny" &&
    activeAction.requestId === entryRequestId;
  const revokeBusy = isScopeBusy(entry.scope, entry.request_id || entry.id);
  const allowedNextAction = String(entry.allowed_next_action || "").trim();
  const isPendingKind =
    entry.kind === "incoming_request" || isConnectionRequestEntry(entry);
  const isPendingDecision =
    !isDriveSharingEntry(entry) &&
    !isCircleMemberInvite &&
    isPendingKind &&
    (allowedNextAction
      ? allowedNextAction === "review_request"
      : entry.status === "pending");
  const isConnectionDecision =
    isPendingDecision && isConnectionRequestEntry(entry);
  const isBundleDecision =
    isPendingDecision &&
    !isConnectionDecision &&
    bundleMembers.length > 1 &&
    Boolean(onApproveBundle && onDeclineWithUndo);
  // One verb per action across Consent: Allow, Decline, Stop sharing.
  const denyRestingLabel = CONSENT_DECISION_LABELS.decline;
  // R5: a grouped request is chosen item by item when the page can decide part of it.
  const canChooseItems = isBundleDecision && Boolean(onDecideBundle);
  const bundleChoiceItems = canChooseItems
    ? bundleMembers.map((member) => ({
        key: bundleMemberRef(member),
        label: consentEntryInformationLabel(member),
      }))
    : [];
  const chosenCount = bundleChoiceItems.filter((item) =>
    chosenRefs.has(item.key),
  ).length;
  const partialChoice =
    canChooseItems && chosenCount < bundleChoiceItems.length;
  const toggleBundleItem = (ref: string, include: boolean) => {
    const next = new Set(chosenRefs);
    if (include) next.add(ref);
    else next.delete(ref);
    setBundleChosen({ key: bundleMemberKey, refs: next });
  };
  const isMarketplaceDecision =
    isPendingDecision && isMarketplaceConsent(entry.metadata, entry.scope);
  const fundedDuration = [entry, ...bundleMembers].some(member => member.metadata?.upfront_price_reviewed === true && member.metadata?.commercial_required === true);
  const durationOptions =
    isPendingDecision && !fundedDuration && !isConnectionDecision && !isMarketplaceDecision
      ? isLocationEntry
        ? locationDurationOptionsFor(requestedDurationHours)
        : durationOptionsFor(requestedDurationHours)
      : [];
  const showDurationChoice = durationOptions.length > 1;
  const effectiveDurationHours =
    isLocationEntry || parsedRequestedDuration
      ? parseDurationHours(selectedDuration)
      : undefined;
  const modelReviewBinding = JSON.stringify([entry?.id, entry?.scope, entry?.reason, entry?.counterpart_label, effectiveDurationHours,
    bundleMembers.map((member) => [member.id, member.scope, member.reason]), [...chosenRefs].sort()]);
  const modelProcessingApproved = () => modelApproval?.review === modelReviewBinding && isVaultSessionEpochCurrent(modelApproval.epoch);

  const requestedDurationDays =
    typeof entry.metadata?.duration_days === "number" ||
    typeof entry.metadata?.duration_days === "string"
      ? entry.metadata.duration_days
      : null;
  const requestedDurationLabel =
    formatDurationHours(requestedDurationHours) ||
    (requestedDurationDays
      ? formatDurationHours(Number(requestedDurationDays) * 24)
      : "");
  const isReceivedLocationGrant =
    isLocationEntry && entry.metadata?.section === "shared";
  const canRevokeActive =
    !isDriveSharingEntry(entry) &&
    entry.kind === "active_grant" &&
    Boolean(entry.scope) &&
    !isReceivedLocationGrant &&
    (allowedNextAction
      ? allowedNextAction === "revoke"
      : isRevocableConsentStatus(entry.status));
  const requestDeadline =
    entry.approval_timeout_at || (isPendingDecision ? entry.expires_at : null);
  const activityDateLabel =
    entry.kind === "connection"
      ? "First connected"
      : entry.kind === "active_grant"
        ? "Shared since"
        : entry.kind === "history"
          ? "Recorded"
          : "Requested";
  // The request label and the access it becomes are named by the same rule,
  // so "Food preferences" here is "Food preferences" in Active and History.
  const decisionLabels = isBundleDecision
    ? bundleMembers.map((member) => consentEntryInformationLabel(member))
    : [consentEntryInformationLabel(entry)];
  const accessValue =
    entry.kind === "connection"
      ? "Connection"
      : isConnectionDecision
        ? entry.scope_description || "Trusted connection"
        : joinInformationLabels(decisionLabels, decisionLabels.length);
  const accessExplanation =
    !isBundleDecision &&
    !isConnectionDecision &&
    entry.kind !== "connection"
      ? plainEnglishConsentAccessExplanation(entry)
      : null;
  const resolvedRequestPriceCoins =
    isBundleDecision && typeof entry.metadata?.bundle_price_coins === "number"
      ? entry.metadata.bundle_price_coins
      : typeof entry.metadata?.request_price_coins === "number"
        ? entry.metadata.request_price_coins
        : 0;
  const showRequestValue =
    entry.metadata?.upfront_price_reviewed === true &&
    Number.isSafeInteger(resolvedRequestPriceCoins) &&
    resolvedRequestPriceCoins > 0;
  const detailItems = [
    [
      "Contact",
      entry.counterpart_email ||
        entry.counterpart_secondary_label ||
        resolveCounterpartLabel(entry),
    ],
    // A choosable request names its items in the choice list instead.
    canChooseItems
      ? null
      : [
          entry.kind === "connection" || isConnectionDecision
            ? "Relationship"
            : isBundleDecision
              ? `Access · ${countItems(decisionLabels.length)}`
              : "Access",
          accessValue,
        ],
    // Omitted rather than "Unavailable" when the wire has no time at all.
    formatDate(entry.issued_at)
      ? [activityDateLabel, formatDate(entry.issued_at)!]
      : null,
    isPendingDecision && formatDecideBy(requestDeadline)
      ? ["Decide by", formatDecideBy(requestDeadline)!]
      : null,
    entry.kind === "active_grant" &&
    formatDate(
      typeof entry.metadata?.last_used_at === "string" ||
        typeof entry.metadata?.last_used_at === "number"
        ? entry.metadata.last_used_at
        : null,
    )
      ? [
          "Last used",
          formatDate(
            entry.metadata?.last_used_at as string | number,
          )!,
        ]
      : null,
    entry.kind === "active_grant" && formatDate(entry.expires_at)
      ? ["Ends", formatDate(entry.expires_at)!]
      : null,
    entry.kind === "history" && formatDate(entry.expires_at)
      ? ["Ended", formatDate(entry.expires_at)!]
      : null,
    isPendingDecision &&
    !isConnectionDecision &&
    !showDurationChoice &&
    requestedDurationLabel
      ? [
          isLocationExtension ? "Extra time requested" : "For",
          requestedDurationLabel,
        ]
      : null,
    entry.is_scope_upgrade && entry.additional_access_summary
      ? ["What changes", entry.additional_access_summary]
      : null,
    showRequestValue
      ? [
          isBundleDecision ? "Request total" : "Request value",
          formatCommerceMoney(resolvedRequestPriceCoins),
        ]
      : null,
    entry.reason ? ["Reason", entry.reason] : null,
  ].filter((item): item is [string, string] => Boolean(item));

  const activePaidMembers = isPendingDecision
    ? (isBundleDecision
        ? bundleMembers.filter((member) => chosenRefs.has(bundleMemberRef(member)))
        : [entry])
    : [];
  const activeNegativeTerms = activePaidMembers
    .map((member) => {
      const id = String(member.request_id || member.metadata?.request_id || member.id || "");
      const terms = id ? negativeNetTermsByRequestId[id] : undefined;
      return terms ? { id, terms } : null;
    })
    .filter((item): item is { id: string; terms: NegativeNetTerms } => Boolean(item));
  const negativeTermsBindingKey = activeNegativeTerms.map((item) => item.terms.binding).sort().join("|");
  const negativeTermsConfirmed =
    activeNegativeTerms.length === 0 || acknowledgedNegativeBindings === negativeTermsBindingKey;
  const negativeAcknowledgementsMap: Record<string, NegativeNetAcknowledgement> | undefined =
    activeNegativeTerms.length > 0 && negativeTermsConfirmed
      ? Object.fromEntries(
          activeNegativeTerms.map(({ id, terms }) => [
            id,
            { version: 1 as const, binding: terms.binding, acknowledged: true as const },
          ]),
        )
      : undefined;

  return (
    <div className="space-y-4">
      {!hasGroupedHistory ? (
        <dl className="grid gap-x-6 gap-y-4 px-1 py-1 sm:grid-cols-2">
          {detailItems.map(([label, value], index) => (
            <Fragment key={label}>
              <div className="min-w-0 space-y-1">
                <dt data-consent-role="fact-label" data-one-type-role="caption" className="text-one-caption font-normal leading-[18px] tracking-normal text-muted-foreground">
                  {label}
                </dt>
                <dd data-consent-role="fact-value" className="text-sm leading-5 text-foreground [overflow-wrap:anywhere]">
                  {value}
                  {label === "Access" && accessExplanation ? (
                    <p
                      data-testid="consent-access-plain-explanation"
                      className="mt-1 text-xs leading-5 text-muted-foreground"
                    >
                      {accessExplanation}
                    </p>
                  ) : null}
                </dd>
              </div>
              {index === 0 && canChooseItems ? (
                <ConsentBundleChoice
                  items={bundleChoiceItems}
                  chosen={chosenRefs}
                  onToggle={toggleBundleItem}
                  disabled={requestBusy}
                />
              ) : null}
            </Fragment>
          ))}
          {isPendingDecision && previewEnabled ? (
            <ConsentSharePreviewRow
              state={sharePreview}
              onlyLabels={
                partialChoice
                  ? new Set(
                      bundleChoiceItems
                        .filter((item) => chosenRefs.has(item.key))
                        .map((item) => item.label),
                    )
                  : undefined
              }
            />
          ) : null}
        </dl>
      ) : null}

      {isConnectionDecision && proposals.length > 0 ? (
        <div className="space-y-3">
          {requestedProposals.length > 0 ? (
            <SettingsGroup embedded title="They’re requesting">
              {requestedProposals.map((proposal) => {
                const checked = selectedRequestedScopes.includes(
                  proposal.scopeHandle,
                );
                return (
                  <SettingsRow
                    key={proposal.scopeHandle}
                    title={proposal.label}
                    description={proposal.description}
                    trailing={
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(next) =>
                          setSelectedRequestedScopes((current) =>
                            next
                              ? Array.from(
                                  new Set([...current, proposal.scopeHandle]),
                                )
                              : current.filter(
                                  (handle) => handle !== proposal.scopeHandle,
                                ),
                          )
                        }
                        aria-label={`Share ${proposal.label}`}
                      />
                    }
                  />
                );
              })}
            </SettingsGroup>
          ) : null}
          {offeredProposals.length > 0 ? (
            <SettingsGroup embedded title="They’ve offered">
              {offeredProposals.map((proposal) => {
                const checked = selectedOfferedScopes.includes(
                  proposal.scopeHandle,
                );
                return (
                  <SettingsRow
                    key={proposal.scopeHandle}
                    title={proposal.label}
                    description={proposal.description}
                    trailing={
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(next) =>
                          setSelectedOfferedScopes((current) =>
                            next
                              ? Array.from(
                                  new Set([...current, proposal.scopeHandle]),
                                )
                              : current.filter(
                                  (handle) => handle !== proposal.scopeHandle,
                                ),
                          )
                        }
                        aria-label={`Accept ${proposal.label}`}
                      />
                    }
                  />
                );
              })}
            </SettingsGroup>
          ) : null}
        </div>
      ) : null}

      {isPendingDecision ? (
        <section
          className="flex flex-wrap items-center justify-end gap-2 pt-1"
          aria-label="Consent decision"
        >
          {activeNegativeTerms.length > 0 ? (
            <label data-consent-role="disclosure" className="flex w-full items-start gap-3 pb-2 text-sm text-muted-foreground">
              <Checkbox
                checked={negativeTermsConfirmed}
                disabled={requestBusy}
                onCheckedChange={(checked) =>
                  setAcknowledgedNegativeBindings(checked === true ? negativeTermsBindingKey : "")
                }
              />
              <span>
                The estimated processing fee ({formatCommerceMicroUsd(activeNegativeTerms[0]!.terms.processing_fee_micro_usd)}) exceeds this request amount, resulting in {formatCommerceMicroUsd(activeNegativeTerms[0]!.terms.net_earnings_micro_usd)} net earnings settled from future earnings.
              </span>
            </label>
          ) : null}
          {!isConnectionDecision && !isLocationEntry && !isMarketplaceDecision && entry?.scope?.startsWith("attr.") ? (
            <label data-consent-role="disclosure" className="flex w-full items-start gap-3 pb-2 text-sm text-muted-foreground">
              <Checkbox checked={modelProcessingApproved()} disabled={requestBusy}
                onCheckedChange={(checked) => setModelApproval(checked === true ? { review: modelReviewBinding, epoch: snapshotVaultSessionEpoch() } : null)} />
              <span>Let this recipient&rsquo;s Agent One and selected model read these approved details to help with their request. Leave unchecked if only the person should view sensitive details. Never allows further sharing.</span>
            </label>
          ) : null}
          {showDurationChoice ? (
            <div className="min-w-[150px]">
              <Select
                value={selectedDuration}
                onValueChange={setSelectedDuration}
                disabled={requestBusy}
              >
                <SelectTrigger
                  className="w-[150px]"
                  aria-label={
                    isLocationExtension
                      ? "Extra time to add"
                      : "Access duration"
                  }
                >
                  <SelectValue
                    placeholder={
                      isLocationExtension ? "Time to add" : "Duration"
                    }
                  />
                </SelectTrigger>
                <SelectContent data-one-type-scale="16-14-12" className="consent-presentation-surface">
                  {durationOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <Button data-consent-role="task-action" data-one-type-role="action"
            variant="blue-gradient"
            effect="fill"
            size="sm"
            className="min-h-11"
            disabled={requestBusy || (canChooseItems && chosenCount === 0) || !negativeTermsConfirmed}
            onClick={() => {
              if (partialChoice) {
                const { allow, decline } = splitBundleChoice(
                  bundleMembers,
                  bundleMemberRef,
                  chosenRefs,
                );
                onDecideBundle!(allow, decline, effectiveDurationHours, modelProcessingApproved(), negativeAcknowledgementsMap);
                return;
              }
              return isBundleDecision
                ? onApproveBundle!(bundleMembers, effectiveDurationHours, modelProcessingApproved(), negativeAcknowledgementsMap)
                : onApprove(
                    entry,
                    isConnectionDecision || isMarketplaceDecision
                      ? undefined
                      : effectiveDurationHours,
                    isConnectionDecision
                      ? {
                          requestedScopeHandles: selectedRequestedScopes,
                          offeredScopeHandles: selectedOfferedScopes,
                        }
                      : undefined,
                    modelProcessingApproved(),
                    negativeAcknowledgementsMap?.[String(entry.request_id || entry.metadata?.request_id || entry.id || "")],
                  );
            }}
            data-voice-control-id="consent_approve"
          >
            {approveBusy
              ? CONSENT_DECISION_LABELS.allowing
              : canChooseItems
                ? bundleAllowLabel(bundleChoiceItems.length, chosenCount)
                : CONSENT_DECISION_LABELS.allow}
          </Button>
          <Button data-consent-role="task-action" data-one-type-role="action"
            variant="none"
            effect="fade"
            size="sm"
            className={cn(
              "min-h-11",
              denyConfirm.armed &&
                "bg-destructive text-destructive-foreground hover:bg-destructive/90",
            )}
            disabled={requestBusy}
            aria-label={
              denyConfirm.armed
                ? denyConfirm.ariaLabel(denyRestingLabel)
                : undefined
            }
            onClick={() =>
              onDeclineWithUndo
                ? onDeclineWithUndo()
                : denyConfirm.activate(() => onDeny(entry))
            }
            data-voice-control-id="consent_deny"
          >
            {denyBusy
              ? CONSENT_DECISION_LABELS.declining
              : denyConfirm.label(denyRestingLabel)}
          </Button>
        </section>
      ) : null}
      {isPendingDecision && denyConfirm.armed ? (
        <p
          role="status"
          data-testid="consent-decline-armed-hint"
          className="text-right type-footnote text-[color:var(--app-destructive)]"
        >
          Tap Sure? again to confirm{" "}
          {isConnectionDecision ? "declining this request" : "denying access"}.
        </p>
      ) : null}

      {canRevokeActive ? (
        // One destructive row: it said "Stop sharing" three times (group,
        // row, button) around two blurbs. The confirmation below carries the
        // consequence, so the sheet only needs the action.
        <SettingsGroup embedded>
          <ActionButton variant="destructive" size="flow"
            disabled={revokeBusy}
            onClick={() => setRevokeDialogOpen(true)}
            className="w-full"
            data-voice-control-id="consent_revoke"
          >
            {revokeBusy ? "Stopping" : "Stop sharing"}
          </ActionButton>
          <ConsentSharingRevokeDialog
            open={revokeDialogOpen}
            onOpenChange={setRevokeDialogOpen}
            counterpartLabel={resolveCounterpartLabel(entry)}
            informationLabel={consentEntryInformationLabel(entry)}
            isPaid={entry.metadata?.commercial_required === true}
            isPaidCalendar={isPaidCalendarConsentEntry(entry)}
            onConfirm={() => onRevoke(entry)}
          />
        </SettingsGroup>
      ) : null}

      {relatedWorkspace ? (
        <SettingsGroup
          embedded
          title="Related workspace"
          description="Open the app or source connected to this consent."
        >
          <SettingsRow
            title={relatedWorkspace.title}
            description={relatedWorkspace.description}
            trailing={
              <Button data-consent-role="compact-action" asChild variant="none" effect="fade" size="sm" data-consent-quiet-action="true">
                <Link
                  href={relatedWorkspace.href}
                  data-voice-control-id="consent_open_request"
                >
                  {relatedWorkspace.label}
                  {relatedWorkspace.external ? (
                    <ExternalLink className="ml-2 h-4 w-4" />
                  ) : null}
                </Link>
              </Button>
            }
          />
        </SettingsGroup>
      ) : null}

      {hasGroupedHistory ? (
        <ConsentHistoryLifecycleDetails
          entry={entry}
          onRevokeScope={onRevokeScope}
          activeAction={activeAction}
          isScopeBusy={isScopeBusy}
        />
      ) : null}

      {entry.kind === "history" &&
      !hasGroupedHistory &&
      entry.consent_chain &&
      entry.consent_chain.length > 1 ? (
        <SettingsGroup
          embedded
          title="Recent changes"
          description="The latest changes to this type of access."
        >
          <div className="px-[var(--settings-row-px)] py-[var(--settings-row-py)]">
            <ConsentHistoryEventTrail
              events={buildConsentTrailEventItems(
                entry.consent_chain,
                entry.id,
              )}
            />
          </div>
        </SettingsGroup>
      ) : null}

      {/* A live grant shows only its own steps (asked, allowed), never earlier
          grants or denials with the same person: those are History. */}
      {entry.kind === "active_grant" && ownGrantEvents.length > 0 ? (
        <SettingsGroup
          embedded
          title="Timeline"
          description="How this access started."
        >
          <div className="px-[var(--settings-row-px)] py-[var(--settings-row-py)]">
            <ConsentHistoryEventTrail
              events={buildConsentTrailEventItems(ownGrantEvents, entry.id, {
                omitScopeLabel: true,
              })}
            />
          </div>
        </SettingsGroup>
      ) : null}

      {!hasGroupedHistory && entry.request_id && !isBundleDecision ? (
        <details
          className="px-1 pt-1 text-xs text-muted-foreground"
          data-testid="consent-entry-details-disclosure"
        >
          <summary className="cursor-pointer select-none font-medium text-muted-foreground transition-colors hover:text-foreground">
            Details
          </summary>
          <dl className="mt-2 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)]/60 bg-foreground/[0.025] px-3 py-2.5 dark:bg-white/[0.035]">
            <div className="min-w-0 space-y-0.5">
              <dt
                data-consent-role="fact-label"
                data-one-type-role="caption"
                className="text-one-caption font-normal leading-[18px] tracking-normal text-muted-foreground"
              >
                Request ID
              </dt>
              <dd
                data-consent-role="fact-value"
                className="font-mono text-xs leading-5 text-foreground/85 break-all"
              >
                {entry.request_id}
              </dd>
            </div>
          </dl>
        </details>
      ) : null}

      {/* Consent handshake timeline (Issue #122). Active Access entries cover
          a single live grant, so the full historical trail (grants, denials,
          revocations across time) belongs on the History tab, not here -
          showing it in Active Access read as a duplicate/unrelated "history
          trail" attached to a currently active item. */}
      {!hasGroupedHistory &&
      entry.kind === "history" &&
      (!entry.consent_chain || entry.consent_chain.length <= 1) &&
      entry.counterpart_id &&
      entry.counterpart_type !== "self" ? (
        <SettingsGroup
          embedded
          title="Access timeline"
          description="How access changed with this connection."
        >
          <div className="px-1 py-2">
            <HandshakeTimeline
              counterpartId={entry.counterpart_id}
              counterpartLabel={resolveCounterpartLabel(entry)}
              actor={actor}
            />
          </div>
        </SettingsGroup>
      ) : null}
    </div>
  );
}

/**
 * One SwipeViews pane's list body (rows + pagination). Presentational only -
 * every pane stays mounted, so each owns its own resource one level up in
 * ConsentCenterPage; the shared announcer/session-recovery/retry banners for
 * whichever tab is actually active stay outside this component entirely.
 */
function ConsentSurfaceListSection({
  loading,
  emptyMessage,
  items,
  selectedEntry,
  selectedId,
  selectedBundleId,
  onSelectEntry,
  pagination,
  surface,
  groupByRequest = false,
  decisionFor,
  onStopEntry,
  onStopEntries,
  isEntryStopBusy,
  footer,
}: {
  loading: boolean;
  /** Null when the list could not be read: a failure is never "nothing here". */
  emptyMessage: string | null;
  items: ConsentCenterEntry[];
  selectedEntry: ConsentCenterEntry | null;
  selectedId: string | null;
  selectedBundleId?: string | null;
  onSelectEntry: (entry: ConsentCenterEntry) => void;
  /** What the pane lists: names each row's direction, and dates History. */
  surface: "received" | "sent" | "active" | "history";
  /** Active access: one row per request, not one per item. */
  groupByRequest?: boolean;
  /** Requests: the ✗ / ✓ a row carries, or null when it cannot decide inline. */
  decisionFor?: (entry: ConsentCenterEntry) => ConsentRowDecision | null;
  onStopEntry?: (entry: ConsentCenterEntry) => void;
  onStopEntries?: (entries: ConsentCenterEntry[]) => void;
  isEntryStopBusy?: (entry: ConsentCenterEntry) => boolean;
  footer?: ReactNode;
  pagination: {
    page: number;
    limit: number;
    total: number;
    hasMore: boolean;
    onPrevious: () => void;
    onNext: () => void;
  } | null;
}) {
  const momentOf = (entry: ConsentCenterEntry) =>
    surface === "active" ? null : consentRowMoment(entry, surface);
  const renderEntry = (entry: ConsentCenterEntry) => {
    const isSelected =
      // Bug: when nothing is selected, selectedEntry is null,
      // so selectedEntry?.id and selectedEntry?.request_id are
      // both undefined. Entries without their own request_id
      // (e.g. one_location_grant rows) also have
      // entry.request_id === undefined, so
      // "undefined === undefined" was true and falsely
      // highlighted that row as selected on every render -
      // this is the row that appeared to randomly "jump" to
      // a different entry on every tab switch. Require a
      // real selectedEntry (or a matching selectedId) before
      // comparing ids at all.
      Boolean(
        selectedEntry &&
        (selectedEntry.id === entry.id ||
          (selectedEntry.request_id &&
            selectedEntry.request_id === entry.request_id)),
      ) ||
      Boolean(
        selectedId &&
        consentEntryMatchesSelectedId(entry, selectedId),
      );
    if (entry.bundle_items) {
      // A grouped request is one row that opens its sheet directly;
      // the sheet names and decides every item still waiting.
      const toOpen = bundleEntryToOpen(entry);
      const holdsSelection =
        Boolean(
          selectedBundleId && selectedBundleId === entry.bundle_id,
        ) ||
        entry.bundle_items.some(
          (item) => item.request_id === selectedId,
        );
      return (
        <ConsentPendingRequestRow
          key={JSON.stringify([entry.kind, entry.id])}
          entry={entry}
          summary={pendingBundleSummary(entry)}
          moment={momentOf(entry)}
          selected={holdsSelection}
          onOpen={toOpen ? () => onSelectEntry(toOpen) : undefined}
          decision={decisionFor?.(entry) ?? null}
        />
      );
    }
    const decision = decisionFor?.(entry) ?? null;
    if (decision) {
      return (
        <ConsentPendingRequestRow
          key={JSON.stringify([entry.kind, entry.id])}
          entry={entry}
          summary={consentEntryInformationLabel(entry)}
          moment={momentOf(entry)}
          selected={isSelected}
          onOpen={() => onSelectEntry(entry)}
          decision={decision}
        />
      );
    }
    return (
      <ConsentEntryRow
        key={JSON.stringify([entry.kind, entry.id])}
        entry={entry}
        moment={momentOf(entry)}
        selected={isSelected}
        onSelect={() => onSelectEntry(entry)}
      />
    );
  };
  const renderActiveRow = (
    row: ReturnType<typeof groupActiveConsentEntries>[number],
  ) =>
    row.kind === "request" ? (
      <ConsentActiveRequestRow
        key={row.key}
        label={row.label}
        members={row.members}
        selectedEntry={selectedEntry}
        selectedId={selectedId}
        onSelectEntry={onSelectEntry}
        onStopEntry={onStopEntry}
        onStopEntries={onStopEntries}
        isEntryStopBusy={isEntryStopBusy}
      />
    ) : (
      <ConsentEntryRow
        key={JSON.stringify([row.entry.kind, row.entry.id])}
        entry={row.entry}
        selected={
          Boolean(
            selectedEntry &&
            (selectedEntry.id === row.entry.id ||
              (selectedEntry.request_id &&
                selectedEntry.request_id === row.entry.request_id)),
          ) ||
          Boolean(
            selectedId &&
            consentEntryMatchesSelectedId(row.entry, selectedId),
          )
        }
        onSelect={() => onSelectEntry(row.entry)}
        showActiveLifecycle
        onStop={onStopEntry}
        stopBusy={Boolean(isEntryStopBusy?.(row.entry))}
      />
    );
  const showPagination = Boolean(
    pagination && shouldRenderPaginatedListFooter(pagination),
  );
  return (
    // No scroller of its own: the page scrolls, so a swipe or a scroll that
    // starts on a row, between rows or below the last one is the same gesture.
    <div className="flex min-h-0 flex-col gap-4">
      <div data-consent-list-rows="true" className="flex flex-col gap-4">
        {items.length === 0 ? (
          loading || emptyMessage ? (
            <SettingsGroup embedded>
              <SettingsRow
                title={loading ? <span role="status">Loading</span> : emptyMessage}
                className="min-h-[64px] py-3"
              />
            </SettingsGroup>
          ) : null
        ) : surface === "history" ? (
          consentHistorySections(items).map((section) => (
            <SettingsGroup
              key={section.key}
              embedded
              separatorInset
              title={section.label}
              headingClassName="!mt-0"
              testId={`consent-history-${section.key}`}
            >
              {section.items.map(renderEntry)}
            </SettingsGroup>
          ))
        ) : (
          <SettingsGroup embedded separatorInset>
            {groupByRequest
              ? groupActiveConsentEntries(items).map(renderActiveRow)
              : items.map(renderEntry)}
          </SettingsGroup>
        )}
      </div>
      {showPagination && pagination ? (
        // Pagination stays in normal flow beneath the list cards so it never
        // floats over a section row (such as Earlier on History) while
        // scrolling. The page scroll root reserves --app-scroll-bottom-pad so
        // the footer clears the floating bottom dock at the end of the list.
        <div
          data-consent-pagination="flow"
          data-ui-role="grouped-card"
          className="shrink-0 overflow-hidden rounded-[var(--app-card-radius-compact,16px)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)]"
        >
          <PaginatedListFooter
            buttonSize="action"
            page={pagination.page}
            limit={pagination.limit}
            total={pagination.total}
            hasMore={pagination.hasMore}
            onPrevious={pagination.onPrevious}
            onNext={pagination.onNext}
            className="border-t-0"
          />
        </div>
      ) : null}
      {footer}
    </div>
  );
}

// useStaleResource commits snapshot metadata before transitioning the rows.
// A fresh snapshot can only authorize decisions on its own rendered data.
// Uncached responses (such as a direct request lookup) remain usable.
function consentCopyIsReadOnly(resource: {
  data: unknown;
  snapshot: { data: unknown; isStale: boolean } | null;
  invalidated: boolean;
}, displayed = resource.data) {
  return resource.invalidated || displayed !== resource.data ||
    Boolean(resource.snapshot && (resource.snapshot.isStale || resource.snapshot.data !== displayed));
}

export function ConsentCenterPage() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { user, userId, loading: authLoading } = useAuth();
  const { getVaultOwnerToken, isVaultUnlocked, vaultKey } = useVault();
  const {
    activeControlId: activeVoiceControlId,
    lastInteractedControlId: lastVoiceControlId,
  } = useVoiceSurfaceControlTracking();
  const explicitActor = searchParams.get("actor");
  const explicitView = searchParams.get("view");
  const riaOutgoingCompatibilityRoute =
    explicitActor === "ria" && explicitView === "outgoing";
  const sentDocumentRequests =
    !riaOutgoingCompatibilityRoute &&
    searchParams.get("requestView") === "sent";
  const actor: ConsentCenterActor = riaOutgoingCompatibilityRoute
    ? "ria"
    : "investor";
  const apiActor: ConsentCenterActor | undefined = riaOutgoingCompatibilityRoute
    ? "ria"
    : undefined;
  const consentScopeKey = apiActor === "ria" ? "ria" : "one";
  const mode: ConsentManagerMode = "consents";
  const [clearHistoryOpen, setClearHistoryOpen] = useState(false);
  const tab = resolveConsentTab(searchParams);
  // SwipeViews keeps every pane mounted, so each tab's resource must load only
  // once it has actually been visited (never eagerly on mount) - otherwise a
  // background Connections pane would call getCenter() on every page load.
  const [visitedSurfaces, setVisitedSurfaces] = useState<Set<ConsentTab>>(
    () => new Set([tab]),
  );
  useEffect(() => {
    setVisitedSurfaces((current) =>
      current.has(tab) ? current : new Set(current).add(tab),
    );
  }, [tab]);
  // Fast, local "which pane is showing" state for SwipeViews - the route
  // (`tab`) stays the selection authority, matching the same visible/active
  // split Kai's own SwipeViews-backed tabs already use.
  const [visibleTab, setVisibleTab] = useState<ConsentTab>(tab);
  useEffect(() => {
    setVisibleTab(tab);
  }, [tab]);
  const consentTabSet = useMemo(
    () => ({
      ...TOP_SHELL_TAB_REGISTRY.consent,
      activeValue: visibleTab,
      tabs: TOP_SHELL_TAB_REGISTRY.consent.tabs.map((tabOption) => ({
        ...tabOption,
        href: buildConsentCenterTabRoute(
          tabOption.value as ConsentTab,
          new URLSearchParams(searchParams.toString()),
        ),
      })),
    }),
    [searchParams, visibleTab],
  );
  // Same split for Received and Sent: the control moves on the press and the
  // route, which owns the list, follows.
  const [visibleSentRequests, setVisibleSentRequests] =
    useState(sentDocumentRequests);
  useEffect(() => {
    setVisibleSentRequests(sentDocumentRequests);
  }, [sentDocumentRequests]);
  const commitConsentTab = useCallback(
    (value: ConsentTab) => {
      if (value === tab) return;
      // A tab switch deliberately drops list/search/detail state - the same
      // contract the shell's tab pills and route-hop swipe already use (see
      // buildConsentCenterTabRoute), so swiping and clicking stay identical.
      router.push(buildConsentCenterTabRoute(value, searchParams), {
        scroll: false,
      });
    },
    [router, searchParams, tab],
  );
  const managerView: "incoming" | "outgoing" = riaOutgoingCompatibilityRoute
    ? "outgoing"
    : "incoming";
  const page = Math.max(1, Number(searchParams.get("page") || "1") || 1);
  // Pagination stays URL-backed only for the currently active tab (matching
  // today's single shared `page` param); background panes that are mounted
  // but not the active tab keep their own local page so swiping away and back
  // does not reset them, without entangling the URL with a tab you cannot see.
  const [pendingLocalPage, setPendingLocalPage] = useState(1);
  const [activeLocalPage, setActiveLocalPage] = useState(1);
  const [previousLocalPage, setPreviousLocalPage] = useState(1);
  const connectionsLocalPage = 1;
  const pendingPage = tab === "requests" ? page : pendingLocalPage;
  const activePage = tab === "active" ? page : activeLocalPage;
  const previousPage = tab === "history" ? page : previousLocalPage;
  const connectionsPage = tab === "connections" ? page : connectionsLocalPage;
  const commerceRequestId = /^[A-Za-z0-9_-]{1,128}$/.test(searchParams.get("commerceRequestId") || "") ? searchParams.get("commerceRequestId") : null;
  const exchangeEnvelopeId = /^(?:ie_[a-f0-9]{16,48}|env_[a-f0-9]{16,48})$/.test(searchParams.get("exchange") || "") ? searchParams.get("exchange") : null;
  const selectedId =
    searchParams.get("requestId") || searchParams.get("selected") || commerceRequestId || exchangeEnvelopeId;
  // Bundle deep links (KYC/RIA emails and backend consent URLs carry bundleId
  // without a requestId). Used as a selection fallback below.
  const selectedBundleId = searchParams.get("bundleId");
  const notificationAction = normalizeNotificationAction(
    searchParams.get("notificationAction"),
  );
  // Decouple the detail panel's visible open/close from the URL navigation.
  // Closing via setParam() -> router.replace() forces an App Router re-render of
  // this heavy route, which made the close button (and approve/deny dismissal)
  // feel laggy. We close the panel locally first, then sync the URL in a
  // transition so the navigation never blocks the close animation.
  const [panelCloseRequested, setPanelCloseRequested] = useState(false);
  const [, startPanelUrlSync] = useTransition();
  const routeQuery = searchParams.get("q") || "";
  const [searchValue, setSearchValue] = useState(routeQuery);
  const searchInputFocusedRef = useRef(false);
  const pendingRouteQueriesRef = useRef<Set<string>>(new Set());
  const deferredQuery = useDeferredValue(searchValue.trim());
  const [pendingStopDialog, setPendingStopDialog] = useState<{
    counterpartLabel: string;
    informationLabel: string | null;
    isPaid: boolean;
    isPaidCalendar: boolean;
    source: "active" | "detail";
    onConfirm: () => void;
  } | null>(null);
  const [mutationTick, setMutationTick] = useState(0);
  const retryConsentCenter = () => {
    setMutationTick((value) => value + 1);
  };
  const summaryCacheKey = userId
    ? CACHE_KEYS.CONSENT_CENTER_SUMMARY(userId, `${consentScopeKey}:${mode}`)
    : "consent_center_summary_guest";
  const listSurface =
    tab === "requests" ? "pending" : tab === "history" ? "previous" : "active";
  const listCacheKey = userId
    ? CACHE_KEYS.CONSENT_CENTER_LIST(
        userId,
        `${consentScopeKey}:${mode}${tab === "requests" && sentDocumentRequests ? ":sent" : ""}`,
        listSurface,
        deferredQuery,
        page,
        CONSENT_CENTER_PAGE_SIZE,
      )
    : "consent_center_list_guest";
  const [retainedSummary, setRetainedSummary] = useState<{
    key: string;
    data: ConsentCenterPageSummary;
  } | null>(null);
  const [retainedList, setRetainedList] = useState<{
    key: string;
    data: ConsentCenterPageListResponse;
  } | null>(null);
  const [locallyHandledRequestIds, setLocallyHandledRequestIds] = useState<
    Set<string>
  >(() => new Set());
  const [locallyRevokedGrants, setLocallyRevokedGrants] = useState<Set<string>>(
    () => new Set(),
  );
  // Stop sharing leaves Active on the confirming tap, not when the server
  // answers; a failed stop puts the row back, so the owner is never told
  // sharing stopped when it did not.
  const [stoppingGrants, setStoppingGrants] = useState<Set<string>>(
    () => new Set(),
  );
  useLayoutEffect(() => {
    setPendingStopDialog(null);
    setStoppingGrants(new Set());
    setLocallyRevokedGrants(new Set());
  }, [userId]);
  const hiddenActiveGrants = useMemo(
    () =>
      stoppingGrants.size
        ? new Set([...locallyRevokedGrants, ...stoppingGrants])
        : locallyRevokedGrants,
    [locallyRevokedGrants, stoppingGrants],
  );
  const prevTabRef = useRef(tab);
  useEffect(() => {
    if (prevTabRef.current !== tab) {
      prevTabRef.current = tab;
      searchInputFocusedRef.current = false;
      pendingRouteQueriesRef.current.clear();
      setSearchValue(routeQuery);
    }
  }, [tab, routeQuery]);

  useEffect(() => {
    const normalizedRouteQuery = routeQuery.trim();
    if (pendingRouteQueriesRef.current.has(normalizedRouteQuery)) {
      pendingRouteQueriesRef.current.delete(normalizedRouteQuery);
      return;
    }
    // Never let a stale async URL echo overwrite buffered keystrokes while the
    // search input is focused; external navigation/clears still sync when idle.
    if (searchInputFocusedRef.current) {
      return;
    }
    if (routeQuery !== searchValue) {
      setSearchValue(routeQuery);
    }
    // searchValue is intentionally omitted: local input should not be reset
    // while its deferred URL update is still pending.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeQuery]);

  useEffect(() => {
    if (searchParams.get("mode") !== "connections") return;
    const next = new URLSearchParams(searchParams.toString());
    next.delete("mode");
    const query = next.toString();
    router.replace(query ? `${ROUTES.CONSENTS}?${query}` : ROUTES.CONSENTS, {
      scroll: false,
    });
  }, [router, searchParams]);

  useEffect(() => {
    if (!explicitActor && !explicitView) return;
    if (riaOutgoingCompatibilityRoute) return;

    const next = new URLSearchParams(searchParams.toString());
    next.delete("actor");
    next.delete("view");
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, {
      scroll: false,
    });
  }, [
    explicitActor,
    explicitView,
    pathname,
    riaOutgoingCompatibilityRoute,
    router,
    searchParams,
  ]);

  // Fulfil agent-driven marketplace approvals. Agent One (A2A) and the
  // marketplace chat agent can only flip a request to `approved` server-side —
  // they have no browser/vault key to seal the encrypted slice, so the seller's
  // device must complete delivery. The unlock-warm sweep runs at most once per
  // session and usually fires before the agent approval exists, leaving slices
  // approved-but-undelivered. Opening the Consent Guardian is exactly when the
  // seller is present with an unlocked vault, so we sweep again here (guard-free
  // relative to unlock-warm, once per mount) to seal + deliver those requests.
  const marketplaceSweptRef = useRef(false);
  useEffect(() => {
    if (marketplaceSweptRef.current) return;
    if (!isVaultUnlocked || !userId || !vaultKey) return;
    const vaultOwnerToken = getVaultOwnerToken();
    if (!vaultOwnerToken) return;
    marketplaceSweptRef.current = true;
    void runMarketplaceDeliverySweep({
      userId,
      vaultKey,
      vaultOwnerToken,
    })
      .then((result) => {
        // Refresh the lists so freshly delivered grants reflect their new state.
        if (result.delivered > 0) {
          setMutationTick((value) => value + 1);
        }
      })
      .catch((error) => {
        console.warn(
          "[ConsentCenter] marketplace delivery sweep failed:",
          error,
        );
      });
  }, [getVaultOwnerToken, isVaultUnlocked, userId, vaultKey]);

  // Entries an Allow is in flight for, so a confirmed approval can show its
  // Active row at once (see toLocallyGrantedEntry).
  const approvalsInFlightRef = useRef(
    new Map<string, { entry: ConsentCenterEntry; durationHours?: number }>(),
  );
  const [locallyGrantedEntries, setLocallyGrantedEntries] = useState<
    ConsentCenterEntry[]
  >([]);
  const recordApprovalInFlight = useCallback(
    (entry: ConsentCenterEntry, durationHours?: number) => {
      approvalsInFlightRef.current.set(entry.request_id || entry.id, {
        entry,
        durationHours,
      });
    },
    [],
  );
  const handleGenericActionComplete = useCallback(
    (detail: ConsentMutationDetail) => {
      if (detail.action !== "approve" || !detail.requestId) return;
      const approved = approvalsInFlightRef.current.get(detail.requestId);
      if (!approved) return;
      approvalsInFlightRef.current.delete(detail.requestId);
      if (detail.accessPending) return;
      const granted = toLocallyGrantedEntry(
        approved.entry,
        approved.durationHours,
      );
      // Appended, so a request's items keep the order they were asked in.
      setLocallyGrantedEntries((current) => [
        ...current.filter((row) => row.request_id !== granted.request_id),
        granted,
      ]);
      // A new Allow of a scope stopped earlier on this screen is live again.
      const scope = granted.scope;
      if (scope) {
        const withoutScope = (current: Set<string>) => {
          if (!current.has(scope)) return current;
          const next = new Set(current);
          next.delete(scope);
          return next;
        };
        setLocallyRevokedGrants(withoutScope);
        setStoppingGrants(withoutScope);
      }
    },
    [],
  );
  const genericConsentActions = useConsentActions({
    userId,
    onActionComplete: handleGenericActionComplete,
  });
  const {
    handleApprove,
    handleApproveBundle,
    handleDecideBundle,
    handleDeny,
    handleRevoke,
    activeAction: genericActiveAction,
    isRequestBusy: isGenericRequestBusy,
    isScopeBusy: isGenericScopeBusy,
  } = genericConsentActions;
  // ✓ / ✗ on a Requests row: the same decision the Feed makes, over this
  // page's own actions, so an approval confirmed here still lands in Active.
  const {
    allow: allowRowRequest,
    declineWithUndo: declineRowRequest,
    unlockPrompt: rowUnlockPrompt,
  } = useOwnerConsentDecisionWith(genericConsentActions);
  // Rows answered from ✓ or ✗ leave Requests at once. A failed Allow, a failed
  // decline, or Undo brings the row back; a confirmed decision stays hidden
  // until the refetch agrees.
  const [rowDecidedIds, setRowDecidedIds] = useState<Set<string>>(
    () => new Set(),
  );
  const setRowDecided = useCallback((rowId: string, decided: boolean) => {
    setRowDecidedIds((current) => {
      if (current.has(rowId) === decided) return current;
      const next = new Set(current);
      if (decided) next.add(rowId);
      else next.delete(rowId);
      return next;
    });
  }, []);

  // One Location rows in the Access Manager are end-to-end encrypted and must go
  // through the dedicated One Location endpoints + envelope publish, NOT the
  // generic developer-consent flow. This hook mirrors the One Location page's
  // Activity actions so Allow / Don't allow / Revoke behave identically on both
  // surfaces (see lib/consent/use-one-location-consent-actions.ts).
  const {
    handleApprove: handleLocationApprove,
    handleDeny: handleLocationDeny,
    handleRevoke: handleLocationRevoke,
    activeAction: locationActiveAction,
    isRequestBusy: isLocationRequestBusy,
    isScopeBusy: isLocationScopeBusy,
  } = useOneLocationConsentActions({
    userId,
  });

  // Information Marketplace rows are end-to-end encrypted slice deliveries and
  // must go through the dedicated marketplace approve endpoint + envelope publish
  // (build safe-summary export -> seal to the buyer's recipient key -> post
  // ciphertext only), NOT the generic developer-consent flow. See
  // lib/consent/use-marketplace-consent-actions.ts.
  const {
    handleApprove: handleMarketplaceApprove,
    handleDeny: handleMarketplaceDeny,
    handleRevoke: handleMarketplaceRevoke,
    activeAction: marketplaceActiveAction,
    isRequestBusy: isMarketplaceRequestBusy,
    isScopeBusy: isMarketplaceScopeBusy,
  } = useMarketplaceConsentActions({
    userId,
  });

  const activeAction =
    genericActiveAction ?? locationActiveAction ?? marketplaceActiveAction;
  const isRequestBusy = useCallback(
    (requestId?: string | null) =>
      isGenericRequestBusy(requestId) ||
      isLocationRequestBusy(requestId) ||
      isMarketplaceRequestBusy(requestId),
    [isGenericRequestBusy, isLocationRequestBusy, isMarketplaceRequestBusy],
  );
  const isScopeBusy = useCallback(
    (scope?: string | null, requestId?: string | null) =>
      stoppingGrants.has(stoppedGrantKey(scope || "", requestId)) ||
      isGenericScopeBusy(scope, requestId) ||
      isLocationScopeBusy(scope, requestId) ||
      isMarketplaceScopeBusy(scope, requestId),
    [isGenericScopeBusy, isLocationScopeBusy, isMarketplaceScopeBusy, stoppingGrants],
  );

  // Route a consent entry to the correct backend pipeline. Location rows
  // (`metadata.request_source` starts with `one_location`, or a location-family
  // scope) use the One Location hook; everything else uses the generic flow.
  const isLocationEntry = useCallback(
    (entry: ConsentCenterEntry) =>
      isLocationConsent(entry.metadata, entry.scope),
    [],
  );
  const isMarketplaceEntry = useCallback(
    (entry: ConsentCenterEntry) =>
      isMarketplaceConsent(entry.metadata, entry.scope),
    [],
  );
  /**
   * Settle a connection request the user has just answered.
   *
   * Two separate things have to happen or the row survives its own decision.
   * The local id retires it from the connections pane straight away, and the
   * event has to carry `reconcile` — the listener ignores a bare event, so an
   * accepted request used to sit there looking unanswered until a reload.
   *
   * The event deliberately carries no `action`: the optimistic summary maths
   * behind that field counts consent rows, and a connection request is not
   * one, so claiming an approve here would knock a real pending consent off
   * the badge. The forced refetch settles the true counts a moment later.
   */
  const markConnectionRequestHandled = useCallback((requestId: string) => {
    const normalized = requestId.trim();
    if (normalized) {
      setLocallyHandledRequestIds((current) => {
        const next = new Set(current);
        next.add(normalized);
        return next;
      });
    }
    window.dispatchEvent(
      new CustomEvent(CONSENT_ACTION_COMPLETE_EVENT, {
        // Named so a listener waiting on one specific request (the voice
        // review step) ignores completions for other requests.
        detail: { reconcile: true, requestId: normalized || undefined },
      }),
    );
  }, []);
  const approveEntry = useCallback(
    (
      entry: ConsentCenterEntry,
      durationHours?: number,
      scopeSelection?: {
        requestedScopeHandles: string[];
        offeredScopeHandles: string[];
      },
      modelProcessingAllowed = false,
      negativeNetAcknowledgement?: NegativeNetAcknowledgement,
    ) => {
      // A document request or Drive question is not a PKM grant or a
      // voice-approvable action; only its own card can decide it.
      if (isDriveSharingEntry(entry)) return;
      if (isConnectionRequestEntry(entry)) {
        void (async () => {
          if (!user || !userId) return;
          const requestId = entry.request_id || entry.id;
          try {
            const idToken = await user.getIdToken();
            await ConnectionsService.accept({
              idToken,
              requestId,
              selectedRequestedScopeHandles:
                scopeSelection?.requestedScopeHandles,
              selectedOfferedScopeHandles: scopeSelection?.offeredScopeHandles,
            });
            CacheSyncService.onConnectionGraphMutated(userId);
            markConnectionRequestHandled(requestId);
            toast.success(
              formatConnectionAllowFeedback(connectionName(entry)),
              buildConnectionViewToastOptions(),
            );
          } catch (error) {
            console.error(
              "[ConsentCenter] Couldn't accept the connection request:",
              error,
            );
            toast.error("Could not allow the connection request. Try again.");
          }
        })();
        return;
      }
      if (isLocationEntry(entry)) {
        void handleLocationApprove(entry, durationHours);
        return;
      }
      if (isMarketplaceEntry(entry)) {
        void handleMarketplaceApprove(entry, durationHours);
        return;
      }
      recordApprovalInFlight(entry, durationHours);
      void handleApprove(toPendingConsent(entry, durationHours), {
        modelProcessingAllowed,
        negativeNetAcknowledgement,
        successMessage: formatConsentAllowFeedback(
          requesterShortName(
            resolveCounterpartLabel(entry),
            entry.counterpart_type === "person",
          ),
          [consentEntryInformationLabel(entry)],
        ),
      });
    },
    [
      recordApprovalInFlight,
      handleApprove,
      handleLocationApprove,
      handleMarketplaceApprove,
      isLocationEntry,
      isMarketplaceEntry,
      markConnectionRequestHandled,
      user,
      userId,
    ],
  );
  const denyEntry = useCallback(
    (entry: ConsentCenterEntry) => {
      if (isDriveSharingEntry(entry)) return;
      if (isConnectionRequestEntry(entry)) {
        void (async () => {
          if (!user || !userId) return;
          const requestId = entry.request_id || entry.id;
          try {
            const idToken = await user.getIdToken();
            await ConnectionsService.reject({
              idToken,
              requestId,
            });
            CacheSyncService.onConnectionCapabilityMutated(userId);
            markConnectionRequestHandled(requestId);
            toast.success(formatConnectionDeclineFeedback(connectionName(entry)));
          } catch (error) {
            console.error(
              "[ConsentCenter] Couldn't decline the connection request:",
              error,
            );
            toast.error("Could not decline the connection request. Try again.");
          }
        })();
        return;
      }
      if (isLocationEntry(entry)) {
        void handleLocationDeny(entry);
        return;
      }
      if (isMarketplaceEntry(entry)) {
        void handleMarketplaceDeny(entry);
        return;
      }
      void handleDeny(entry.request_id || entry.id);
    },
    [
      handleDeny,
      handleLocationDeny,
      handleMarketplaceDeny,
      isLocationEntry,
      isMarketplaceEntry,
      markConnectionRequestHandled,
      user,
      userId,
    ],
  );
  const approveBundleEntries = useCallback(
    (
      members: ConsentCenterEntry[],
      durationHours?: number,
      modelProcessingAllowed = false,
      negativeNetAcknowledgements?: Record<string, NegativeNetAcknowledgement>,
    ) => {
      const head = members[0];
      if (!head) return;
      const name = requesterShortName(
        resolveCounterpartLabel(head),
        head.counterpart_type === "person",
      );
      const labels = members.map((member) =>
        consentEntryInformationLabel(member),
      );
      for (const member of members)
        recordApprovalInFlight(member, durationHours);
      void handleApproveBundle(
        members.map((member) => toPendingConsent(member, durationHours)),
        {
          bundleId: String(head.metadata?.bundle_id || "") || undefined,
          modelProcessingAllowed,
          negativeNetAcknowledgements,
          successMessage: formatConsentAllowFeedback(name, labels),
        },
      ).catch((error: unknown) => {
        // The bundle path toasts its own failures; only the up-front refusal
        // (a locked vault) arrives here without one.
        if (error instanceof Error && error.message.startsWith("Unlock")) {
          toast.error("Unlock your vault to allow this. Nothing was shared.");
        }
      });
    },
    [handleApproveBundle, recordApprovalInFlight],
  );
  // Part of a request: the owner's chosen items are allowed, the rest declined.
  const decideBundleEntries = useCallback(
    (
      allow: ConsentCenterEntry[],
      decline: ConsentCenterEntry[],
      durationHours?: number,
      modelProcessingAllowed = false,
      negativeNetAcknowledgements?: Record<string, NegativeNetAcknowledgement>,
    ) => {
      const head = allow[0] ?? decline[0];
      if (!head) return;
      const name = requesterShortName(
        resolveCounterpartLabel(head),
        head.counterpart_type === "person",
      );
      const shared = joinInformationLabels(
        allow.map(consentEntryInformationLabel),
      );
      const held = joinInformationLabels(
        decline.map(consentEntryInformationLabel),
      );
      for (const member of allow) recordApprovalInFlight(member, durationHours);
      void handleDecideBundle(
        allow.map((member) => toPendingConsent(member, durationHours)),
        decline.map((member) => member.request_id || member.id),
        {
          bundleId: String(head.metadata?.bundle_id || "") || undefined,
          modelProcessingAllowed,
          negativeNetAcknowledgements,
          successMessage: `${name} can now see your ${shared}. ${held} ${decline.length === 1 ? "wasn't" : "weren't"} shared.`,
        },
      ).catch((error: unknown) => {
        if (error instanceof Error && error.message.startsWith("Unlock")) {
          toast.error("Unlock your vault to allow this. Nothing was shared.");
        }
      });
    },
    [handleDecideBundle, recordApprovalInFlight],
  );
  // Keep optimistic grants until the server confirms each removal, so Undo
  // and partial failures can restore the exact rows without a refetch.
  function stopSharing(entries: ConsentCenterEntry[]) {
    const first = entries[0];
    if (!first) return;
    const name = connectionName(first);
    const restore = (keys: string[]) => setStoppingGrants(current => {
      const next = new Set(current);
      for (const key of keys) next.delete(key);
      return next;
    });
    scheduleConsentStop({
      userId,
      name,
      canSend: () => Boolean(getVaultOwnerToken()),
      grants: entries.map(entry => ({
        key: stoppedGrantKey(entry.scope || entry.id, entry.request_id),
        send: async () => {
          if (isDriveSharingEntry(entry)) throw new Error("Manage this share in Drive.");
          if (isLocationEntry(entry)) return handleLocationRevoke(entry, { quiet: true });
          if (isMarketplaceEntry(entry)) return handleMarketplaceRevoke(entry, { quiet: true });
          if (!entry.scope) throw new Error("Could not identify this access. Refresh and try again.");
          return handleRevoke(entry.scope, entry.request_id || undefined, {
            quiet: true,
            counterpartId: entry.counterpart_id || null,
          });
        },
      })),
      onWaiting: keys => setStoppingGrants(current => new Set([...current, ...keys])),
      onRestore: restore,
      onStopped: keys => {
        const stopped = new Set(keys);
        setLocallyGrantedEntries(current => current.filter(row =>
          !stopped.has(stoppedGrantKey(row.scope || row.id, row.request_id)),
        ));
        setLocallyRevokedGrants(current => new Set([...current, ...keys]));
        restore(keys);
      },
      success: entries.length === 1
        ? name + " can no longer see your " + consentEntryInformationLabel(first) + "."
        : "Stopped sharing these items with " + name + ".",
    });
  }
  const idTokenLoader = async () => user?.getIdToken();

  const summaryResource = useStaleResource({
    cacheKey: summaryCacheKey,
    refreshKey: `${consentScopeKey}:${mode}`,
    enabled: Boolean(userId),
    retainOnInvalidate: true,
    load: async (options) => {
      const idToken = await idTokenLoader();
      if (!userId || !idToken) {
        throw new Error("Sign in to open Access.");
      }
      return ConsentCenterService.getSummary({
        idToken,
        userId,
        actor: apiActor,
        mode,
        force: Boolean(options?.force),
      });
    },
  });

  const centerResource = useStaleResource({
    cacheKey: userId
      ? CACHE_KEYS.CONSENT_CENTER(
          userId,
          `${actor}:${managerView}:active-connections:${deferredQuery}:${connectionsPage}:${selectedId || "list"}`,
        )
      : "consent_center_guest",
    refreshKey: `${actor}:${managerView}:active-connections:${deferredQuery}:${connectionsPage}:${selectedId || "list"}`,
    enabled: Boolean(userId) && visitedSurfaces.has("connections"),
    retainOnInvalidate: true,
    load: async (options) => {
      const idToken = await idTokenLoader();
      if (!userId || !idToken) {
        throw new Error("Sign in to open Access.");
      }
      const [center, activeConnections] = await Promise.all([
        selectedId
          ? ConsentCenterService.getCenter({
              idToken,
              userId,
              actor,
              view: managerView,
              force: Boolean(options?.force),
            })
          : Promise.resolve(null),
        ConnectionsService.listConnectionsPage({
          idToken,
          page: connectionsPage,
          limit: CONSENT_CENTER_PAGE_SIZE,
          query: deferredQuery,
          audience: "all",
        }).catch(() => null),
      ]);
      // A connection check failure is not an empty graph. Consent audit rows
      // remain independently available and the tab offers an explicit retry.
      return {
        connection_requests: center?.connection_requests || [],
        activeConnections,
      };
    },
  });

  // Requests / Active / History each get their own resource (rather than one
  // resource that swaps surface/page when `tab` changes) so all four
  // SwipeViews panes can stay mounted and independently live, matching how
  // Kai/Location's tab sets already behave under SwipeViews.
  const pendingResource = useStaleResource({
    cacheKey: userId
      ? CACHE_KEYS.CONSENT_CENTER_LIST(
          userId,
          `${consentScopeKey}:${mode}${sentDocumentRequests ? ":sent" : ""}`,
          "pending",
          deferredQuery,
          pendingPage,
          CONSENT_CENTER_PAGE_SIZE,
        )
      : "consent_center_list_guest_pending",
    refreshKey: `${consentScopeKey}:${mode}:pending:${sentDocumentRequests ? "sent" : "received"}:${deferredQuery}:${pendingPage}`,
    enabled: Boolean(userId) && visitedSurfaces.has("requests"),
    retainOnInvalidate: true,
    load: async (options) => {
      const idToken = await idTokenLoader();
      if (!userId || !idToken) {
        throw new Error("Sign in to open Access.");
      }
      return ConsentCenterService.listEntries({
        idToken,
        userId,
        actor: apiActor,
        mode,
        surface: "pending",
        requestView: sentDocumentRequests ? "sent" : "received",
        q: deferredQuery,
        page: pendingPage,
        limit: CONSENT_CENTER_PAGE_SIZE,
        force: Boolean(options?.force),
      });
    },
  });
  const activeResource = useStaleResource({
    cacheKey: userId
      ? CACHE_KEYS.CONSENT_CENTER_LIST(
          userId,
          `${consentScopeKey}:${mode}`,
          "active",
          deferredQuery,
          activePage,
          CONSENT_CENTER_PAGE_SIZE,
        )
      : "consent_center_list_guest_active",
    refreshKey: `${consentScopeKey}:${mode}:active:${deferredQuery}:${activePage}`,
    enabled: Boolean(userId) && visitedSurfaces.has("active"),
    retainOnInvalidate: true,
    load: async (options) => {
      const idToken = await idTokenLoader();
      if (!userId || !idToken) {
        throw new Error("Sign in to open Access.");
      }
      return ConsentCenterService.listEntries({
        idToken,
        userId,
        actor: apiActor,
        mode,
        surface: "active",
        q: deferredQuery,
        page: activePage,
        limit: CONSENT_CENTER_PAGE_SIZE,
        force: Boolean(options?.force),
      });
    },
  });
  const previousResource = useStaleResource({
    cacheKey: userId
      ? CACHE_KEYS.CONSENT_CENTER_LIST(
          userId,
          `${consentScopeKey}:${mode}`,
          "previous",
          deferredQuery,
          previousPage,
          CONSENT_CENTER_PAGE_SIZE,
        )
      : "consent_center_list_guest_previous",
    refreshKey: `${consentScopeKey}:${mode}:previous:${deferredQuery}:${previousPage}`,
    enabled: Boolean(userId) && visitedSurfaces.has("history"),
    retainOnInvalidate: true,
    load: async (options) => {
      const idToken = await idTokenLoader();
      if (!userId || !idToken) {
        throw new Error("Sign in to open Access.");
      }
      return ConsentCenterService.listEntries({
        idToken,
        userId,
        actor: apiActor,
        mode,
        surface: "previous",
        q: deferredQuery,
        page: previousPage,
        limit: CONSENT_CENTER_PAGE_SIZE,
        force: Boolean(options?.force),
      });
    },
  });
  // The tab actually visible right now, in the exact shape the rest of this
  // component already expects from "the one active list resource".
  const listResource =
    tab === "requests"
      ? pendingResource
      : tab === "history"
        ? previousResource
        : tab === "active"
          ? activeResource
          : null;
  const forcedMutationRefreshRef = useRef(0);

  // CacheSyncService invalidates every consent surface after a real mutation,
  // while SwipeViews deliberately keeps previously visited panes mounted.
  // A background pane therefore remains enabled after its cached data is
  // cleared. Refresh only when that pane becomes visible again and has no
  // retained resource; this avoids eager fan-out across hidden tabs while
  // preventing a stale invalidation from rendering as a false empty state.
  useEffect(() => {
    if (!userId || tab === "connections") return;
    if (
      !listResource ||
      (!listResource.invalidated && listResource.data) ||
      listResource.loading ||
      listResource.refreshing
    ) {
      return;
    }
    void listResource.refresh({ force: listResource.invalidated });
    // This is intentionally a tab-entry effect. Watching the resource's
    // transition-backed data/loading fields can observe the brief state where
    // loading has settled before React commits data, causing a redundant fetch
    // loop. Current-tab mutations already use the forced refresh effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, userId]);

  useEffect(() => {
    if (!mutationTick) return;
    if (forcedMutationRefreshRef.current === mutationTick) return;
    forcedMutationRefreshRef.current = mutationTick;

    void summaryResource.refresh({ force: true });
    if (tab === "connections") {
      void centerResource.refresh({ force: true });
    } else {
      void listResource?.refresh({ force: true });
    }
  }, [centerResource, listResource, mutationTick, summaryResource, tab]);

  // Requests reach this tab within about 10s while it is on screen, the same
  // cadence and cached resources the Feed's "Needs you" uses. There is no push
  // on the web, and this list used to refresh only on a decision made here
  // (measured 2026-09-29, O1: a new request appeared after more than 120s).
  // A consent push still refreshes at once (`reconcile`, above). These
  // background checks are quiet: no spinner every 10s.
  const [quietRefreshes, setQuietRefreshes] = useState(0);
  const refreshSummaryResource = summaryResource.refresh;
  const refreshPendingResource = pendingResource.refresh;
  const refreshRequestsQuietly = useCallback(async () => {
    setQuietRefreshes((count) => count + 1);
    try {
      await Promise.all([
        refreshSummaryResource({ force: true }),
        refreshPendingResource({ force: true }),
      ]);
    } finally {
      setQuietRefreshes((count) => Math.max(0, count - 1));
    }
  }, [refreshPendingResource, refreshSummaryResource]);
  useFeedPendingConsentRefresh(
    refreshRequestsQuietly,
    Boolean(userId) && tab === "requests",
  );

  useEffect(() => {
    if (summaryResource.data) {
      setRetainedSummary({ key: summaryCacheKey, data: summaryResource.data });
    }
  }, [summaryCacheKey, summaryResource.data]);

  useEffect(() => {
    if (listResource?.data) {
      setRetainedList({ key: listCacheKey, data: listResource.data });
    }
  }, [listCacheKey, listResource?.data]);
  const summaryData =
    summaryResource.data ??
    (retainedSummary?.key === summaryCacheKey ? retainedSummary.data : null);
  const listData =
    listResource?.data ??
    (retainedList?.key === listCacheKey ? retainedList.data : null);

  const applyConfirmedConsentMutation = useCallback(
    (detail: Partial<ConsentMutationDetail>) => {
      const action = detail.action;
      const requestId = detail.requestId?.trim();
      const scope = detail.scope?.trim();
      if (!action) return;

      if ((action === "approve" || action === "deny") && requestId) {
        setLocallyHandledRequestIds((current) => {
          const next = new Set(current);
          next.add(requestId);
          return next;
        });
      }
      if (action === "revoke" && scope) {
        setLocallyRevokedGrants((current) => {
          const next = new Set(current);
          next.add(stoppedGrantKey(scope, requestId));
          return next;
        });
      }

      const normalizedDetail: ConsentMutationDetail = {
        action,
        requestId,
        scope,
        source: "consent_actions",
      };

      setRetainedSummary((current) => {
        const base =
          current?.key === summaryCacheKey
            ? current.data
            : (summaryData ?? null);
        if (!base) return current;
        return {
          key: summaryCacheKey,
          data: applyConsentMutationToSummary(base, normalizedDetail),
        };
      });

      setRetainedList((current) => {
        const base =
          current?.key === listCacheKey ? current.data : (listData ?? null);
        if (!base) return current;
        return {
          key: listCacheKey,
          data: applyConsentMutationToList(base, normalizedDetail),
        };
      });
    },
    [listCacheKey, listData, summaryCacheKey, summaryData],
  );

  useEffect(() => {
    const handleAction = (event: Event) => {
      const detail =
        (
          event as CustomEvent<
            Partial<ConsentMutationDetail> & { reconcile?: boolean }
          >
        ).detail || {};
      applyConfirmedConsentMutation(detail);
      // CONSENT_STATE_CHANGED_EVENT is also dispatched for non-mutation
      // bookkeeping (e.g. "fcm_opened" when a request is merely opened/
      // acknowledged, "queued_pending"/"cached_pending"/"hydrated_pending"
      // on vault unlock). Those carry no `action`, but selecting any pending
      // or active row calls acknowledgePendingConsent() -> POST /pending/
      // opened -> the backend inserts a NOTIFICATION_OPENED audit event,
      // which echoes back over this same user's SSE/FCM channel as an
      // "fcm_opened" state-changed event. Forcing a full list+summary
      // refresh on that self-echo made every row click on Requests/Active
      // (both surfaces list still-pending/live rows) visibly re-render with
      // a "Refreshing..." flash. History rows are already resolved
      // (status != REQUESTED) so the backend never inserts that event and
      // never echoes back, which is why History never flickered. Only force
      // a refresh for detail.action-bearing events (approve/deny/revoke/
      // cancel), which are real state mutations.
      if (!detail.action && !detail.reconcile) return;
      setMutationTick((value) => value + 1);
    };
    window.addEventListener(CONSENT_ACTION_COMPLETE_EVENT, handleAction);
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, handleAction);
    return () => {
      window.removeEventListener(CONSENT_ACTION_COMPLETE_EVENT, handleAction);
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, handleAction);
    };
  }, [applyConfirmedConsentMutation]);

  const connectionItems = useMemo(
    () =>
      filterConnectionEntries(
        buildConnectionEntries(
          centerResource.data || null,
          centerResource.data?.activeConnections ?? null,
          selectedId,
        ),
        deferredQuery,
      ),
    [centerResource.data, deferredQuery, selectedId],
  );
  // Optimistic Active rows apply to the unfiltered first page only; a search
  // or a later page shows exactly what the server returned.
  const showLocalGrants = !deferredQuery && activePage === 1;
  const items = useMemo(
    () =>
      filterConsentSurfaceEntries(
        tab === "connections"
          ? connectionItems
          : tab === "active" && showLocalGrants
            ? mergeLocallyGrantedEntries(
                listData?.items || [],
                locallyGrantedEntries,
              )
            : listData?.items || [],
        // `listSurface` has no case for the connections tab and falls through
        // to "active"; naming the surface honestly here is what lets a just-
        // answered connection request be filtered out of the live pane.
        tab === "connections" ? "connections" : listSurface,
        locallyHandledRequestIds,
        hiddenActiveGrants,
      ),
    [
      listData?.items,
      locallyGrantedEntries,
      locallyHandledRequestIds,
      hiddenActiveGrants,
      listSurface,
      connectionItems,
      showLocalGrants,
      tab,
    ],
  );
  // Every pane stays mounted under SwipeViews, so whichever pane is NOT the
  // active tab still needs its own filtered items to render - `items` above
  // only ever reflects the currently active surface.
  const pendingItems = useMemo(
    () =>
      (tab === "requests"
        ? items
        : filterConsentSurfaceEntries(
            pendingResource.data?.items || [],
            "pending",
            locallyHandledRequestIds,
            hiddenActiveGrants,
          )
      ).filter((entry) => !rowDecidedIds.has(entry.id)),
    [
      tab,
      items,
      pendingResource.data,
      locallyHandledRequestIds,
      hiddenActiveGrants,
      rowDecidedIds,
    ],
  );
  const activeSurfaceItems = useMemo(
    () =>
      tab === "active"
        ? items
        : filterConsentSurfaceEntries(
            showLocalGrants
              ? mergeLocallyGrantedEntries(
                  activeResource.data?.items || [],
                  locallyGrantedEntries,
                )
              : activeResource.data?.items || [],
            "active",
            locallyHandledRequestIds,
            hiddenActiveGrants,
          ),
    [
      tab,
      items,
      activeResource.data,
      locallyGrantedEntries,
      showLocalGrants,
      locallyHandledRequestIds,
      hiddenActiveGrants,
    ],
  );
  const previousItems = useMemo(
    () =>
      tab === "history"
        ? items
        : filterConsentSurfaceEntries(
            previousResource.data?.items || [],
            "previous",
            locallyHandledRequestIds,
            hiddenActiveGrants,
          ),
    [
      tab,
      items,
      previousResource.data,
      locallyHandledRequestIds,
      hiddenActiveGrants,
    ],
  );
  const connectionsSurfaceItems = useMemo(
    () =>
      tab === "connections"
        ? items
        : filterConsentSurfaceEntries(
            connectionItems,
            "connections",
            locallyHandledRequestIds,
            hiddenActiveGrants,
          ),
    [tab, items, connectionItems, locallyHandledRequestIds, hiddenActiveGrants],
  );
  const selectedEntryFromList = useMemo(() => {
    if (!items.length) return null;
    if (selectedId) {
      return (
        items
          .flatMap((item) =>
            item.bundle_items
              ? item.bundle_items.flatMap((bundleItem) =>
                  bundleItem.entry ? [bundleItem.entry] : [],
                )
              : [item],
          )
          .find((item) => consentEntryMatchesSelectedId(item, selectedId)) ??
        null
      );
    }
    // Bundle deep links carry bundleId without a requestId: select the
    // matching bundle entry so backend-generated bundle URLs land somewhere.
    if (selectedBundleId) {
      return (
        items.find(
          (item) =>
            !item.bundle_items &&
            consentEntryMatchesBundleId(item, selectedBundleId),
        ) ?? null
      );
    }
    // No selectedId/selectedBundleId in the URL means no entry is actually
    // selected (the detail panel is closed - see isPanelOpen). Falling back
    // to items[0] here made the FIRST row of every tab render as visually
    // "selected" (accent border/surface) on every render, including right
    // after switching tabs, with no click and no open panel. Because items
    // differ per tab, the highlighted row appeared to jump/flicker to a
    // different, unclicked entry every time the tab changed - the reported
    // "acting funny" when switching from History to Active.
    return null;
  }, [items, selectedBundleId, selectedId]);
  const shouldLookupSelectedPending = Boolean(
    userId &&
    selectedId &&
    !isDocumentShareSelection(selectedId) &&
    !isDriveQuerySelection(selectedId) &&
    // A paid answer is read by its own card. The generic lookup does not know
    // this source and answered "missing", which hid a live request.
    !isAnswerRequestSelection(selectedId) &&
    tab === "requests" &&
    !selectedEntryFromList,
  );
  const selectedPendingLookupResource = useStaleResource({
    cacheKey:
      userId && selectedId
        ? `consent_pending_lookup:${userId}:${selectedId}`
        : "consent_pending_lookup_guest",
    refreshKey: `${selectedId || ""}:${mutationTick}:${isVaultUnlocked ? "unlocked" : "locked"}`,
    enabled: shouldLookupSelectedPending,
    load: async () => {
      const vaultOwnerToken = getVaultOwnerToken();
      if (!userId || !vaultOwnerToken) {
        throw new Error("Unlock your vault to open this consent request.");
      }
      return ConsentCenterService.lookupPendingRequests({
        vaultOwnerToken,
        userId,
        requestIds: selectedId ? [selectedId] : [],
      });
    },
  });
  const selectedLookupEntry = useMemo(() => {
    const item = selectedPendingLookupResource.data?.items?.[0];
    if (!item || locallyHandledRequestIds.has(item.request_id)) return null;
    return pendingLookupItemToConsentEntry(item);
  }, [locallyHandledRequestIds, selectedPendingLookupResource.data]);
  const activeListError =
    tab === "connections" ? centerResource.error : listResource!.error;
  const activeListLoading =
    tab === "connections" ? centerResource.loading : listResource!.loading;
  const activeListRefreshing =
    tab === "connections"
      ? centerResource.refreshing
      : listResource!.refreshing;
  // The summary is a secondary count projection used for badges and mutation
  // reconciliation. It is fetched in parallel with the visible surface and
  // can fail independently (for example while the backend is rebuilding its
  // aggregate after a new Drive request). Treating that failure as a list
  // outage made a healthy Requests tab show the blocking "Consent service is
  // unavailable" banner while its rows were still loading or already usable.
  // Only the active surface determines whether the Access itself is
  // unavailable; the header refresh still retries both resources.
  const consentLoadError = activeListError;
  const isAuthLoadError = isAuthConsentLoadError(consentLoadError);
  const hasVisibleConsentListData =
    items.length > 0 ||
    (tab === "connections" ? Boolean(centerResource.data) : Boolean(listData));
  const showCompactRetryState = Boolean(
    consentLoadError && hasVisibleConsentListData && !isAuthLoadError,
  );
  const showFullRetryState = Boolean(
    consentLoadError && !hasVisibleConsentListData && !isAuthLoadError,
  );
  const showSessionRecovery = Boolean(
    (!authLoading && !user) || (isAuthLoadError && !hasVisibleConsentListData),
  );
  const visibleSnapshot =
    tab === "connections" ? centerResource.snapshot : listResource!.snapshot;
  const quietlyRefreshing = quietRefreshes > 0;
  const isConsentActionRefreshing =
    !quietlyRefreshing &&
    (summaryResource.refreshing ||
      Boolean(listResource?.refreshing) ||
      centerResource.refreshing);
  const accessibilityStatusMessage = activeListLoading
    ? "Loading Access."
    : activeListRefreshing && !quietlyRefreshing
      ? "Refreshing Access."
      : consentLoadError
        ? "Could not refresh Access."
        : "";
  const selectedEntry = useMemo(() => {
    if (selectedId) {
      return selectedEntryFromList || selectedLookupEntry;
    }
    return selectedEntryFromList;
  }, [selectedEntryFromList, selectedId, selectedLookupEntry]);
  const pendingReadOnly = consentCopyIsReadOnly(
    pendingResource, tab === "requests" ? listData : pendingResource.data,
  );
  const activeReadOnly = consentCopyIsReadOnly(
    activeResource, tab === "active" ? listData : activeResource.data,
  );
  const detailReadOnly = selectedEntryFromList
    ? tab === "connections"
      ? consentCopyIsReadOnly(centerResource)
      : consentCopyIsReadOnly(listResource!, listData)
    : Boolean(selectedLookupEntry && consentCopyIsReadOnly(selectedPendingLookupResource));
  // A dialog or a retained callback may outlive the rows that opened it.
  const readOnly = useRef({ pending: pendingReadOnly, active: activeReadOnly, detail: detailReadOnly });
  const stopBlocked = pendingStopDialog?.source === "active" ? activeReadOnly : detailReadOnly;
  useLayoutEffect(() => {
    readOnly.current = { pending: pendingReadOnly, active: activeReadOnly, detail: detailReadOnly };
    if (pendingStopDialog && stopBlocked) setPendingStopDialog(null);
  }, [activeReadOnly, detailReadOnly, pendingReadOnly, pendingStopDialog, stopBlocked]);

  /**
   * The ✗ / ✓ a Requests row carries. Only a request the shared generic path
   * can decide gets them (the same rule the Feed uses); Location, Mail,
   * marketplace, Drive and connection requests keep their own ceremony in the
   * sheet. A grouped request still arriving decides nothing until it is whole.
   */
  const rowDecisionFor = useCallback(
    (entry: ConsentCenterEntry): ConsentRowDecision | null => {
      const [request] = groupPendingConsentRequests([entry]);
      if (!request || !request.complete) return null;
      const rowId = entry.id;
      const busy = request.members.some((member) =>
        isRequestBusy(member.request_id || member.id),
      );
      return {
        disabled: pendingReadOnly || busy,
        onAllow: () => {
          if (pendingReadOnly || readOnly.current.pending) return;
          // The requested duration, exactly as the sheet's default would be.
          const durationHours = request.durationHours ?? undefined;
          void allowRowRequest(request, durationHours, {
            onStart: () => {
              for (const member of request.members) {
                recordApprovalInFlight(member, durationHours);
              }
              setRowDecided(rowId, true);
            },
          }).catch(() => setRowDecided(rowId, false));
        },
        onDecline: () => {
          if (pendingReadOnly || readOnly.current.pending) return;
          void declineRowRequest(request, {
            onHide: () => setRowDecided(rowId, true),
            onRestore: () => setRowDecided(rowId, false),
          });
        },
      };
    },
    [
      allowRowRequest,
      declineRowRequest,
      isRequestBusy,
      pendingReadOnly,
      recordApprovalInFlight,
      setRowDecided,
    ],
  );
  // The rest of the request the selected item arrived in, so the sheet can
  // decide the whole question at once. Only pending, inline-decidable items;
  // a request still arriving decides nothing.
  const selectedRequest = useMemo(() => {
    if (!selectedEntry || selectedEntry.kind !== "incoming_request") return null;
    const requestId = selectedEntry.request_id || selectedEntry.id;
    const request =
      groupPendingConsentRequests(pendingItems).find((candidate) =>
        candidate.members.some(
          (member) => (member.request_id || member.id) === requestId,
        ),
      ) ?? groupPendingConsentRequests([selectedEntry])[0];
    if (!request?.complete) return null;
    const members = request.members.filter(
      (member) => !locallyHandledRequestIds.has(member.request_id || member.id),
    );
    return members.length ? { ...request, members } : null;
  }, [locallyHandledRequestIds, pendingItems, selectedEntry]);
  const isPanelOpen =
    Boolean(selectedId || selectedEntry) && !panelCloseRequested;
  const isQuerySelection =
    isDriveQuerySelection(selectedId) ||
    !!(selectedEntry && isDriveQueryEntry(selectedEntry));
  const selectedQueryRequestId = driveQueryRequestId(
    selectedEntry && isDriveQueryEntry(selectedEntry)
      ? selectedEntry.id
      : selectedId,
  );
  // A layout hint only; the card trusts the server's direction for its role.
  const selectedEntryDirection = selectedEntry?.metadata?.direction;
  const selectedQueryDirection =
    selectedEntryDirection === "incoming" ||
    selectedEntryDirection === "outgoing"
      ? selectedEntryDirection
      : undefined;
  // A paid answer is decided only by its own card: the generic approve path
  // would grant the scopes without ever showing the question or the price.
  const isAnswerSelection =
    isAnswerRequestSelection(selectedId) ||
    !!(selectedEntry && isAnswerRequestEntry(selectedEntry));
  const selectedAnswerRequestId = answerRequestId(
    selectedEntry && isAnswerRequestEntry(selectedEntry)
      ? selectedEntry.id
      : selectedId,
  );
  const isExchangeSelection = Boolean(
    selectedId && /^(?:ie_[a-f0-9]{16,48}|env_[a-f0-9]{16,48})$/.test(selectedId),
  );
  const selectedExchangeId = isExchangeSelection ? selectedId : null;
  const isDocumentSelection =
    !isExchangeSelection &&
    !isQuerySelection &&
    !isAnswerSelection &&
    (isDocumentShareSelection(selectedId) ||
      !!(selectedEntry && isDocumentShareEntry(selectedEntry)));
  const selectedDocumentRequestId = documentShareRequestId(
    selectedEntry && isDocumentShareEntry(selectedEntry)
      ? selectedEntry.id
      : selectedId,
  );
  // On direct entry the adaptive sheet waits for its media query. Show only
  // review feedback until its body actually mounts, without delaying list reads.
  const [waitingForSheet, setWaitingForSheet] = useState(() => {
    const review = selectedExchangeId ? ExchangeEnvelopeOpenPanel
      : selectedAnswerRequestId ? AnswerRequestCard
      : selectedQueryRequestId ? DriveQueryRequestCard
      : selectedDocumentRequestId ? DocumentRequestReviewRouter : null;
    return review ? (review.ready() ? "ready" : "loading") : null;
  });
  const sheetMounted = useCallback((node: HTMLDivElement | null) => {
    if (node) setWaitingForSheet(null);
  }, []);
  const canWarmReviews = Boolean(userId && isVaultUnlocked && hasVisibleConsentListData &&
    !activeListLoading && !activeListRefreshing && !activeListError && !isPanelOpen);
  useEffect(() => {
    if (!canWarmReviews) return;
    return warmReviews();
  }, [canWarmReviews]);
  const reconcileDocumentRequest = useCallback(() => {
    // Re-fetch authoritative buckets; HTTP acceptance does not mean shared.
    window.dispatchEvent(
      new CustomEvent(CONSENT_ACTION_COMPLETE_EVENT, {
        detail: { reconcile: true },
      }),
    );
  }, []);
  const selectedRequestMissing = Boolean(
    selectedId &&
    selectedPendingLookupResource.data?.missing_request_ids?.includes(
      selectedId,
    ),
  );
  const selectedRequestResolving = Boolean(
    selectedId &&
    !selectedEntry &&
    !selectedRequestMissing &&
    (Boolean(listResource?.loading) ||
      selectedPendingLookupResource.loading ||
      selectedPendingLookupResource.refreshing),
  );
  const selectedRequestNeedsUnlock = Boolean(
    selectedId &&
    !selectedEntry &&
    shouldLookupSelectedPending &&
    (!isVaultUnlocked ||
      selectedPendingLookupResource.error?.toLowerCase().includes("unlock")),
  );
  const listMismatchRetryRef = useRef<string | null>(null);

  useEffect(() => {
    if (tab === "connections" || !listResource) return;
    if (tab === "requests" && sentDocumentRequests) return;
    if (deferredQuery) return;
    if (listResource.loading || listResource.refreshing) return;
    if (!summaryData || !listData) return;

    const expectedCount =
      listSurface === "pending"
        ? summaryData.counts.pending
        : listSurface === "active"
          ? summaryData.counts.active
          : summaryData.counts.previous;
    if (expectedCount <= 0) return;
    if (listData.total > 0 || items.length > 0) return;

    const retryKey = `${listCacheKey}:${listSurface}:${expectedCount}:${mutationTick}`;
    if (listMismatchRetryRef.current === retryKey) return;
    listMismatchRetryRef.current = retryKey;
    void listResource.refresh({ force: true });
  }, [
    deferredQuery,
    items.length,
    listCacheKey,
    listData,
    listResource,
    listSurface,
    mutationTick,
    summaryData,
    sentDocumentRequests,
    tab,
  ]);
  const consentVoiceSurfaceMetadata = useMemo(() => {
    const tabTitle =
      TOP_SHELL_TAB_REGISTRY.consent.tabs.find(option => option.value === tab)?.label ?? "Requests";
    // Nothing here is advertised as a voice action. The only executable ids on
    // this screen are the ones the generated gateway contract carries
    // (route.consents, consent.deny, consent.revoke, ...); the search box and
    // the decision buttons are state the agent can see, not actions it can
    // claim to run. Advertising consents.* ids that no handler resolved let the
    // agent promise an approval it could never perform.
    const actions: VoiceSurfaceActionDefinition[] = [];

    return {
      screenId: "consents",
      title: "Access",
      purpose:
        "This screen is the permission workspace for reviewing pending requests, active access, and prior decisions.",
      sections: [
        {
          id: "pending",
          title: "Requests",
          purpose: "Shows consent requests waiting for a decision.",
        },
        {
          id: "active",
          title: "Shared",
          purpose: "Shows the access you are sharing right now.",
        },
        {
          id: "previous",
          title: "History",
          purpose: "Shows prior consent decisions and closed requests.",
        },
        {
          id: "consent_details",
          title: "Access details",
          purpose:
            "Shows the selected request details and next available actions.",
        },
      ],
      actions,
      controls: [
        {
          id: "consent_search",
          label: "Search access",
          purpose: "Filters the current consent list.",
          role: "input",
        },
        {
          id: "consent_detail_panel",
          label: "Access details",
          purpose: "Shows the selected consent request details and actions.",
          role: "panel",
        },
        ...(!detailReadOnly && selectedEntry?.kind === "incoming_request" &&
        !isDriveSharingEntry(selectedEntry) &&
        selectedEntry.status === "pending"
          ? [
              {
                id: "consent_approve",
                label: CONSENT_DECISION_LABELS.allow,
                purpose: "Approves the selected incoming consent request.",
                role: "button",
              },
              {
                id: "consent_deny",
                label: CONSENT_DECISION_LABELS.decline,
                purpose: "Denies the selected incoming consent request.",
                role: "button",
              },
            ]
          : []),
        ...(!detailReadOnly && selectedEntry?.kind === "active_grant" && selectedEntry.scope
          ? [
              {
                id: "consent_revoke",
                label: "Stop sharing",
                purpose: "Ends the selected access that is still active.",
                role: "button",
              },
            ]
          : []),
      ],
      concepts: [
        {
          id: "consents",
          label: "Access",
          explanation:
            "Access shows who can see your information and lets you review requests.",
          aliases: ["consents", "consent center", "consent manager"],
        },
      ],
      activeSection: tabTitle,
      activeTab: tab,
      visibleModules: [
        "Access",
        tabTitle,
        ...(selectedEntry ? ["Access details"] : []),
      ],
      focusedWidget: selectedEntry ? "Access details" : "Access",
      searchQuery: searchValue.trim() || null,
      availableActions: actions.map((action) => action.label),
      activeControlId:
        activeVoiceControlId || (selectedEntry ? "consent_detail_panel" : null),
      lastInteractedControlId: lastVoiceControlId,
      activeFilters: riaOutgoingCompatibilityRoute ? [actor, managerView] : [],
      selectedEntity: selectedEntry
        ? resolveCounterpartLabel(selectedEntry)
        : null,
      busyOperations: [
        ...(summaryResource.loading ? ["consent_summary_load"] : []),
        ...(listResource?.loading ? ["consent_list_load"] : []),
        ...(listResource?.refreshing ? ["consent_list_refresh"] : []),
      ],
      screenMetadata: {
        actor,
        tab,
        manager_view: managerView,
        pending_count: summaryData?.counts.pending ?? 0,
        active_count: summaryData?.counts.active ?? 0,
        previous_count: summaryData?.counts.previous ?? 0,
        selected_request_id:
          selectedEntry?.request_id || selectedEntry?.id || null,
        selected_status: selectedEntry?.status || null,
        selected_scope: selectedEntry?.scope || null,
        detail_open: Boolean(selectedId),
        visible_entry_count: items.length,
        total_entries: listData?.total || 0,
      },
    };
  }, [
    activeVoiceControlId,
    actor,
    detailReadOnly,
    items.length,
    lastVoiceControlId,
    listData?.total,
    listResource?.loading,
    listResource?.refreshing,
    managerView,
    riaOutgoingCompatibilityRoute,
    searchValue,
    selectedEntry,
    selectedId,
    summaryData?.counts.active,
    summaryData?.counts.pending,
    summaryData?.counts.previous,
    summaryResource.loading,
    tab,
  ]);
  usePublishVoiceSurfaceMetadata(consentVoiceSurfaceMetadata);

  // IMPORTANT: this must depend on the current searchParams/pathname/
  // riaOutgoingCompatibilityRoute so every caller always mutates the CURRENT
  // URL, never a stale snapshot from an earlier render. (A previous version
  // of closeDetailPanel captured this function once via useCallback([]) and
  // replayed page-load-time searchParams forever, which reset the active
  // tab to "requests" every time the detail panel closed - see below.)
  const setParam = useCallback(
    (updates: Record<string, string | null>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(updates)) {
        if (!value) {
          next.delete(key);
        } else {
          next.set(key, value);
        }
      }
      if (!riaOutgoingCompatibilityRoute && !("actor" in updates)) {
        next.delete("actor");
        next.delete("view");
      }
      const query = next.toString();
      // A direction button can be pressed while it is already selected (for
      // example after returning from the detail sheet). Replacing the route
      // with the same URL still asks the App Router to reconcile the page;
      // that re-runs the mounted SwipeViews/resources and makes the list rows
      // visibly shiver while nothing has changed. Treat same-state writes as
      // no-ops so navigation remains the only source of visual movement.
      if (query === searchParams.toString()) return;
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    },
    [pathname, riaOutgoingCompatibilityRoute, router, searchParams],
  );

  // One setter for the web control and the native rows. Search is kept; the page
  // and any open request belong to the list being left.
  const selectRequestDirection = useCallback(
    (sent: boolean) => {
      setVisibleSentRequests(sent);
      setParam({
        requestView: sent ? "sent" : null,
        page: null,
        requestId: null,
        selected: null,
        bundleId: null,
      });
    },
    [setParam],
  );

  // Close the detail panel instantly, then clear its URL params in a transition
  // so the route navigation never blocks the panel's close animation. Only the
  // panel-specific params are cleared; tab/page/q/actor/view are untouched, so
  // closing never changes which tab you are viewing.
  const closeDetailPanel = useCallback(() => {
    setPanelCloseRequested(true);
    startPanelUrlSync(() => {
      setParam({
        requestId: null,
        selected: null,
        bundleId: null,
        commerceRequestId: null,
        notificationAction: null,
      });
    });
  }, [setParam, startPanelUrlSync]);
  // The same Undo the row's ✗ gives, for every row this request occupies.
  // Keep the sheet open until the vault is unlocked and the Undo window starts.
  const declineSelectedRequest = () => {
    if (!selectedRequest || readOnly.current.detail) return;
    const setDecided = (decided: boolean) => {
      for (const row of pendingItems) {
        const [request] = groupPendingConsentRequests([row]);
        if (request?.key === selectedRequest.key) setRowDecided(row.id, decided);
      }
    };
    void declineRowRequest(selectedRequest, {
      onHide: () => {
        closeDetailPanel();
        setDecided(true);
      },
      onRestore: () => setDecided(false),
    });
  };

  useEffect(() => {
    const normalizedRoute = routeQuery.trim();
    if (deferredQuery === normalizedRoute) return;
    const syncUrl = () => {
      pendingRouteQueriesRef.current.add(deferredQuery);
      setParam({
        q: deferredQuery || null,
        page: "1",
        requestId: null,
        selected: null,
      });
    };
    if (!deferredQuery) {
      syncUrl();
      return;
    }
    const timer = window.setTimeout(syncUrl, 180);
    return () => window.clearTimeout(timer);
  }, [deferredQuery, routeQuery, setParam]);

  // When the selected request changes (deep link, list selection, or after the
  // URL finishes clearing), drop the local close override so the panel can open
  // again and stays in sync with the URL.
  useEffect(() => {
    setPanelCloseRequested(false);
  }, [selectedId, selectedBundleId]);

  const searchPlaceholder =
    tab === "requests"
      ? "Search requests"
      : tab === "active"
        ? "Search active access"
        : tab === "history"
          ? "Search history"
          : "Search connections";
  // Each pane names its own empty state from the same search words the
  // lists are read with, so a swiped-to pane never says "nothing yet" while a
  // search is filtering it.
  const emptyMessageFor = (
    surface: "requests" | "active" | "history" | "connections",
  ) =>
    consentListEmptyMessage({
      surface,
      query: deferredQuery,
      sentDocumentRequests: surface === "requests" && sentDocumentRequests,
    });
  // Clearing covers the owner's own history, never the adviser view, and a
  // search shows only part of it.
  const canClearHistory =
    !riaOutgoingCompatibilityRoute && !searchValue.trim() && !deferredQuery && previousItems.length > 0;
  const emptyListMessage = emptyMessageFor(
    tab === "requests" || tab === "active" || tab === "history"
      ? tab
      : "connections",
  );

  // Pagination stays URL-backed for whichever surface is the active tab (so
  // links/back-forward keep working exactly as today); a swiped-to-but-not-
  // committed background pane pages through its own local state instead.
  function buildSurfacePagination(
    surface: "requests" | "active" | "history",
    displayData: ConsentCenterPageListResponse | null,
    currentPage: number,
    setLocalPage: (value: number) => void,
  ) {
    if (!displayData) return null;
    return {
      page: displayData.page,
      limit: displayData.limit,
      total: displayData.total,
      hasMore: displayData.has_more,
      onPrevious: () => {
        const next = Math.max(1, currentPage - 1);
        if (tab === surface) setParam({ page: String(next) });
        else setLocalPage(next);
      },
      onNext: () => {
        const next = currentPage + 1;
        if (tab === surface) setParam({ page: String(next) });
        else setLocalPage(next);
      },
    };
  }

  const pendingPagination = buildSurfacePagination(
    "requests",
    tab === "requests" ? listData : pendingResource.data,
    pendingPage,
    setPendingLocalPage,
  );
  const activePagination = buildSurfacePagination(
    "active",
    tab === "active" ? listData : activeResource.data,
    activePage,
    setActiveLocalPage,
  );
  const previousPagination = buildSurfacePagination(
    "history",
    tab === "history" ? listData : previousResource.data,
    previousPage,
    setPreviousLocalPage,
  );
  // React remains the authority for routing, records, and decisions. Native
  // receives only ephemeral display rows and opaque, per-owner action handles.
  const presentation = useNativeWorkspacePresentation();
  const nativeVaultEpoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const nativeFrame = useRef<HTMLElement | null>(null);
  const nativeHandles = useMemo(() => createNativeWorkspaceHandles(String(userId)), [userId]);
  const [expandedNativeGroups, setExpandedNativeGroups] = useState<Set<string>>(() => new Set());
  const [nativeChild, setNativeChild] = useState<{ seen: boolean } | null>(null);
  const nativeSession = useMemo(() => ({ owner: userId, unlocked: isVaultUnlocked }), [userId, isVaultUnlocked]);
  const { handoff: retireForNativeChild, activationRevision: nativeActivation } = useNativeWorkspaceHandoff(presentation.retireForWeb, nativeSession);
  const nativeLatest = useRef({ userId, pathname, isVaultUnlocked, items, tab, selectedId, selectedBundleId });
  useLayoutEffect(() => { nativeLatest.current = { userId, pathname, isVaultUnlocked, items, tab, selectedId, selectedBundleId }; });
  useLayoutEffect(() => {
    setNativeChild(null);
    setExpandedNativeGroups(new Set());
  }, [userId, isVaultUnlocked]);
  useEffect(() => {
    if (!nativeChild) return;
    if (!nativeChild.seen && (selectedId || selectedBundleId || isPanelOpen)) setNativeChild({ seen: true });
    else if (nativeChild.seen && !selectedId && !selectedBundleId && !isPanelOpen) setNativeChild(null);
  }, [nativeChild, selectedId, selectedBundleId, isPanelOpen]);
  const nativeCurrent = () => {
    const current = nativeLatest.current;
    return !!userId && current.userId === userId && current.isVaultUnlocked && isVaultSessionEpochCurrent(nativeVaultEpoch) &&
      normalizeStaticExportPathname(current.pathname ?? "") === ROUTES.CONSENTS &&
      nativePrivacyCanInteract(nativePrivacyObservation().state);
  };
  const nativeHandoff = async (entry: ConsentCenterEntry) => {
    const originalItems = items;
    const originalTab = tab;
    await retireForNativeChild(nativeCurrent, () => nativeLatest.current.items === originalItems &&
      nativeLatest.current.tab === originalTab && !nativeLatest.current.selectedId && !nativeLatest.current.selectedBundleId,
    () => { setNativeChild({ seen: false }); setParam({ requestId: consentSelectionId(entry) }); });
  };
  const nativeActions = new Map<string, (choice: NativeWorkspaceChoice) => void | Promise<unknown>>();
  const nativeRows: NativeDrawerRow[] = [];
  const actionRow = (key: string, label: string, action: () => void | Promise<unknown>, detail?: string, selected?: boolean) => {
    const id = nativeHandles(key);
    nativeActions.set(id, action);
    nativeRows.push({ id, label, ...(detail ? { detail } : {}), enabled: true, ...(selected ? { selected: true } : {}) });
  };
  const nativeEntry = (entry: ConsentCenterEntry, key: string, label?: string, detail?: string) => {
    const subtitle = entry.counterpart_email || entry.counterpart_secondary_label;
    const description = entry.kind === "connection" ? (formatDate(entry.issued_at) ? `First connected ${formatDate(entry.issued_at)}` : "Connected") :
      [historyInformationSummary(entry) || (entry.scope ? consentEntryInformationLabel(entry) : entrySummary(entry)), subtitle].filter(Boolean).join(" · ");
    actionRow(key, label || resolveCounterpartLabel(entry), () => nativeHandoff(entry), detail || description);
    if (entry.kind !== "connection" && !label) nativeRows[nativeRows.length - 1]!.trailing = formatStatus(entry.status);
  };
  const nativeItems = tab === "requests" ? pendingItems : tab === "active" ? activeSurfaceItems : tab === "history" ? previousItems : connectionsSurfaceItems;
  const nativeHasInlineDecision = tab === "requests" && !sentDocumentRequests && pendingItems.some(entry => !!rowDecisionFor(entry));
  if (tab === "requests" && !riaOutgoingCompatibilityRoute) {
    actionRow("direction:received", "Received", () => selectRequestDirection(false), undefined, !sentDocumentRequests);
    actionRow("direction:sent", "Sent", () => selectRequestDirection(true), undefined, sentDocumentRequests);
  }
  actionRow("refresh", "Refresh Access", retryConsentCenter);
  if (isConsentActionRefreshing) nativeRows[nativeRows.length - 1]!.enabled = false;
  if (activeListLoading && nativeItems.length === 0) nativeRows.push({ id: nativeHandles("loading"), label: "Loading", enabled: false, readOnly: true, pending: true });
  if (!activeListLoading && nativeItems.length === 0) nativeRows.push({ id: nativeHandles("empty"), label: emptyListMessage, enabled: false, readOnly: true });
  if (tab === "active") {
    for (const group of groupActiveConsentEntries(activeSurfaceItems)) {
      if (group.kind === "single") nativeEntry(group.entry, `entry:${group.entry.kind}:${group.entry.id}`);
      else {
        const expanded = expandedNativeGroups.has(group.key);
        const head = group.members[0]!;
        actionRow(`group:${group.key}`, resolveCounterpartLabel(head), () => setExpandedNativeGroups(current => {
          const next = new Set(current); if (next.has(group.key)) next.delete(group.key); else next.add(group.key); return next;
        }), [group.label, head.counterpart_email || head.counterpart_secondary_label].filter(Boolean).join(" · "), expanded);
        nativeRows[nativeRows.length - 1]!.trailing = formatStatus(head.status);
        if (expanded) for (const member of group.members) nativeEntry(member, `group-member:${group.key}:${member.kind}:${member.id}`, consentEntryInformationLabel(member), "Shared");
      }
    }
  } else for (const entry of nativeItems) {
    const opened = entry.bundle_items ? bundleEntryToOpen(entry) : entry;
    if (opened) nativeEntry(opened, `entry:${entry.kind}:${entry.id}`, undefined, entry.bundle_items ? pendingBundleSummary(entry) : undefined);
    else nativeRows.push({ id: nativeHandles(`entry:${entry.kind}:${entry.id}`), label: resolveCounterpartLabel(entry), detail: pendingBundleSummary(entry), enabled: false, readOnly: true });
  }
  const nativePagination = tab === "requests" ? pendingPagination : tab === "active" ? activePagination : tab === "history" ? previousPagination : null;
  if (nativePagination && (nativePagination.page > 1 || nativePagination.hasMore || nativePagination.total > nativePagination.limit)) {
    nativeRows.push({ id: nativeHandles("page-status"), label: `Page ${nativePagination.page} of ${Math.max(1, Math.ceil(nativePagination.total / nativePagination.limit))}`, enabled: false, readOnly: true });
    if (nativePagination.page > 1) actionRow("previous", "Previous page", nativePagination.onPrevious);
    if (nativePagination.hasMore) actionRow("next", "Next page", nativePagination.onNext);
  }
  if (tab === "history" && canClearHistory) actionRow("clear-history", "Clear history", () => setClearHistoryOpen(true));
  const connectionsPageData = tab === "connections" ? centerResource.data?.activeConnections : null;
  if (connectionsPageData && (connectionsPageData.page > 1 || connectionsPageData.hasMore || connectionsPageData.totalCount > CONSENT_CENTER_PAGE_SIZE)) {
    nativeRows.push({ id: nativeHandles("page-status"), label: `Page ${connectionsPageData.page} of ${Math.max(1, Math.ceil(connectionsPageData.totalCount / CONSENT_CENTER_PAGE_SIZE))}`, enabled: false, readOnly: true });
    if (connectionsPageData.page > 1) actionRow("previous", "Previous page", () => setParam({ page: String(Math.max(1, connectionsPage - 1)), requestId: null }));
    if (connectionsPageData.hasMore) actionRow("next", "Next page", () => setParam({ page: String(connectionsPage + 1), requestId: null }));
  }
  const tabOptions = TOP_SHELL_TAB_REGISTRY.consent.tabs.map(option => {
    const id = nativeHandles(`tab:${option.value}`);
    nativeActions.set(id, () => commitConsentTab(option.value as ConsentTab));
    return { id, label: option.label, selected: option.value === tab };
  });
  const searchId = nativeHandles("search");
  nativeActions.set(searchId, choice => { if (typeof choice.text === "string") setSearchValue(choice.text); });
  const nativeSupported = !nativeHasInlineDecision && !showSessionRecovery && !showCompactRetryState && !showFullRetryState &&
    !(tab === "connections" && centerResource.data && centerResource.data.activeConnections == null) &&
    searchValue.length <= 256 && nativeRows.length <= 200 && nativeRows.every(row => row.label.length > 0 && row.label.length <= 4096 && (!row.detail || row.detail.length <= 4096) && (!row.trailing || row.trailing.length <= 32));
  const nativeActive = customNativePresentationEnabled() && nativeCurrent() && nativeSupported && !nativeChild &&
    !selectedId && !selectedBundleId && !isPanelOpen && !rowUnlockPrompt.open && !clearHistoryOpen;
  const nativeContent: NativeWorkspaceContent = { workspace: "consent", page: "overview", title: "Access", enabled: nativeActive, backEnabled: false,
    sections: [{ id: nativeHandles("section"), rows: nativeRows }], tabs: { label: "Access", options: tabOptions },
    search: { id: searchId, label: searchPlaceholder, query: searchValue, live: true } };
  const nativePhase = useNativeWorkspace({ owner: userId || "", content: nativeContent, actions: nativeActions, current: nativeCurrent,
    back: () => {}, active: nativeActive, presentationOwner: presentation.owner, contentFrame: nativeFrame, activationRevision: nativeActivation });
  const nativeAnchor = useCallback((node: HTMLDivElement | null) => { nativeFrame.current = node?.closest<HTMLElement>(".app-page-shell") ?? null; }, []);

  // Recovery and retry notes belong to the list being shown, so they sit in its
  // pane and move with it.
  const listNotice = showSessionRecovery || showCompactRetryState || showFullRetryState ? (
    <>
      {showSessionRecovery ? <SessionExpiryRecovery /> : null}

      {showCompactRetryState ? (
        <ApiRetryState
          variant="compact"
          title="Showing your saved list"
          description="Could not refresh. Tap Refresh to try again."
          onRetry={retryConsentCenter}
          showRetryAction={false}
        />
      ) : null}

      {showFullRetryState && !showSessionRecovery ? (
        <ApiRetryState
          title="Access is unavailable"
          description={
            consentLoadError
              ? `Could not load the latest access. ${consentLoadError}`
              : "Could not load the latest access. Tap Refresh to try again."
          }
          onRetry={retryConsentCenter}
          showRetryAction={false}
        />
      ) : null}
    </>
  ) : null;

  return (
    <AppPageShell as="main" width="agent" headerContentSpacing="compact" fitContent data-consent-presentation="workspace" data-one-type-scale="16-14-12">
      <div ref={nativeAnchor} hidden aria-hidden="true" />
      {nativePhase === "web" && !presentation.status.held && <>
      <TopBarRouteExtension width="agent" className="pb-0">
        <div className="w-full space-y-1">
          <TopShellTabs tabSet={consentTabSet} />
          <div
            data-testid="consent-toolbar"
            className="flex min-w-0 items-center gap-1.5"
          >
            <div className="relative min-w-0 flex-1">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                value={searchValue}
                onChange={(event) => {
                  setSearchValue(event.target.value);
                }}
                onFocus={() => {
                  searchInputFocusedRef.current = true;
                }}
                onBlur={() => {
                  searchInputFocusedRef.current = false;
                }}
                aria-label={searchPlaceholder}
                placeholder={searchPlaceholder}
                className="h-9 min-h-9 rounded-full border-[color:var(--app-card-border-standard)] bg-[color:var(--app-neutral-fill)] pl-8.5 text-[14px] shadow-none [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:min-h-10 [@media(pointer:coarse)]:text-[16px]"
                data-consent-input="true"
                data-voice-control-id="consent_search"
              />
            </div>
            {visibleSnapshot && activeListError && items.length > 0 ? (
              <div className="hidden sm:block">
                <StaleCacheTimestamp
                  updatedAt={visibleSnapshot.timestamp}
                  stale
                />
              </div>
            ) : null}
            <Button data-consent-role="compact-action"
              type="button"
              variant="none"
              effect="fade"
              size="sm"
              className="h-9 w-9 shrink-0 !px-0 sm:w-auto sm:!px-2.5 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:min-w-10"
              onClick={() => router.push(buildProfileRoute({ panel: "my-data", detail: "sharing" }))}
              aria-label="Memory sharing"
              title="Memory sharing"
              data-testid="consent-memory-sharing"
            >
              <SlidersHorizontal aria-hidden="true" className="!size-4 sm:mr-1.5" />
              <span className="hidden sm:inline">Memory sharing</span>
            </Button>
            <Button data-consent-role="compact-action"
              type="button"
              variant="none"
              effect="fade"
              size="sm"
              className="h-9 w-9 shrink-0 !px-0 sm:w-auto sm:!px-2.5 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:min-w-10"
              onClick={retryConsentCenter}
              aria-label="Refresh Access"
              disabled={isConsentActionRefreshing}
            >
              <RefreshCcw className="!size-4 sm:mr-1.5" />
              <span className="hidden sm:inline">Refresh</span>
            </Button>
          </div>
        </div>
      </TopBarRouteExtension>
      <SettingsPresentationProvider density="compact">
        <AppPageContentRegion>
          {waitingForSheet && isPanelOpen ? (
            waitingForSheet === "loading" ? <p role="status">Loading request details</p> : null
          ) : (
          <section data-testid="consent-manager-primary" data-top-extension-tight="true" className="min-h-0">
            <AccessibilityStatusAnnouncer message={accessibilityStatusMessage} />
            {/* The pager is the page body, edge to edge and down to the bottom
                chrome, so a swipe works from the gutters and the empty space
                below a short list. Each pane restores the page gutter.
                `relative` is load-bearing: the pager measures its stops from
                the nearest positioned box, and without one here the page's own
                left margin on a wide screen lands in the middle stop, so the
                first mouse drag moves the pane but never commits the tab. */}
            <section
              data-testid="consent-manager-list"
              className="relative"
            >
              <SwipeViews
                tabSetId={TOP_SHELL_TAB_REGISTRY.consent.id}
                activeValue={visibleTab}
                options={TOP_SHELL_TAB_REGISTRY.consent.tabs}
                onSelectionChange={(value) =>
                  setVisibleTab(value as ConsentTab)
                }
                onSelectionCommit={(value) =>
                  commitConsentTab(value as ConsentTab)
                }
                panelInset="page"
                viewportMinHeight="fill"
                heightMode="active"
                holdHeightDuringTransition={false}
              >
                <div
                  data-testid="consent-request-direction"
                  data-request-direction={
                    sentDocumentRequests ? "sent" : "received"
                  }
                  className="space-y-2.5"
                >
                  {tab === "requests" ? listNotice : null}
                  {!riaOutgoingCompatibilityRoute ? (
                    // The control tracks its own sideways drag, so the pager
                    // leaves gestures that start on it alone.
                    <div data-swipe-views-horizontal-scroll="true">
                      <SegmentedControl
                        ariaLabel="Request direction"
                        value={visibleSentRequests ? "sent" : "received"}
                        options={REQUEST_DIRECTION_OPTIONS}
                        onValueChange={(value) =>
                          selectRequestDirection(value === "sent")
                        }
                        className="h-9 w-full sm:w-64 [&>button]:h-full"
                      />
                    </div>
                  ) : null}
                  <ConsentSurfaceListSection
                    key={sentDocumentRequests ? "sent" : "received"}
                    surface={
                      sentDocumentRequests || riaOutgoingCompatibilityRoute
                        ? "sent"
                        : "received"
                    }
                    loading={pendingResource.loading}
                    emptyMessage={
                      showFullRetryState && tab === "requests"
                        ? null
                        : emptyMessageFor("requests")
                    }
                    items={pendingItems}
                    selectedEntry={selectedEntry}
                    selectedId={selectedId}
                    selectedBundleId={selectedBundleId}
                    onSelectEntry={(entry) =>
                      setParam({
                        requestId: consentSelectionId(entry),
                      })
                    }
                    pagination={pendingPagination}
                    decisionFor={
                      sentDocumentRequests ? undefined : rowDecisionFor
                    }
                  />
                </div>
                <div className="space-y-3">
                  {tab === "active" ? listNotice : null}
                  <ConsentSurfaceListSection
                    surface="active"
                    loading={activeResource.loading}
                    emptyMessage={
                      showFullRetryState && tab === "active"
                        ? null
                        : emptyMessageFor("active")
                    }
                    items={activeSurfaceItems}
                    selectedEntry={selectedEntry}
                    selectedId={selectedId}
                    onSelectEntry={(entry) =>
                      setParam({ requestId: consentSelectionId(entry) })
                    }
                    onStopEntry={activeReadOnly ? undefined : (entry) =>
                      setPendingStopDialog({
                        source: "active",
                        counterpartLabel: resolveCounterpartLabel(entry),
                        informationLabel: consentEntryInformationLabel(entry),
                        isPaid: entry.metadata?.commercial_required === true,
                        isPaidCalendar: isPaidCalendarConsentEntry(entry),
                        onConfirm: () => {
                          setPendingStopDialog(null);
                          stopSharing([entry]);
                        },
                      })
                    }
                    onStopEntries={activeReadOnly ? undefined : (entries) => {
                      const head = entries[0];
                      if (!head) return;
                      setPendingStopDialog({
                        source: "active",
                        counterpartLabel: resolveCounterpartLabel(head),
                        informationLabel: entries
                          .map(consentEntryInformationLabel)
                          .join(", "),
                        isPaid: entries.some(
                          (member) =>
                            member.metadata?.commercial_required === true,
                        ),
                        isPaidCalendar: entries.some(
                          isPaidCalendarConsentEntry,
                        ),
                        onConfirm: () => {
                          setPendingStopDialog(null);
                          stopSharing(entries);
                        },
                      });
                    }}
                    isEntryStopBusy={(entry) =>
                      Boolean(
                        (entry.scope &&
                          (stoppingGrants.has(
                            stoppedGrantKey(entry.scope, entry.request_id),
                          ) ||
                            isScopeBusy(
                              entry.scope,
                              entry.request_id || entry.id,
                            ))) ||
                          isRequestBusy(entry.request_id || entry.id),
                      )
                    }
                    pagination={activePagination}
                    groupByRequest
                  />
                </div>
                <div className="space-y-3">
                  {tab === "history" ? listNotice : null}
                  <ConsentSurfaceListSection
                    surface="history"
                    loading={previousResource.loading}
                    emptyMessage={
                      showFullRetryState && tab === "history"
                        ? null
                        : emptyMessageFor("history")
                    }
                    items={previousItems}
                    selectedEntry={selectedEntry}
                    selectedId={selectedId}
                    onSelectEntry={(entry) =>
                      setParam({ requestId: consentSelectionId(entry) })
                    }
                    pagination={previousPagination}
                    footer={canClearHistory ? (
                      <div className="flex justify-center py-1">
                        <ActionButton
                          type="button"
                          variant="ghost"
                          size="action"
                          className="min-h-11 text-[color:var(--app-secondary-label)]"
                          onClick={() => setClearHistoryOpen(true)}
                        >
                          Clear history
                        </ActionButton>
                      </div>
                    ) : null}
                  />
                </div>
              </SwipeViews>
            </section>
          </section>
          )}
        </AppPageContentRegion>

        <SettingsDetailPanel
          taskSize="detail"
          open={isPanelOpen}
          onOpenChange={(open) => {
            if (!open) {
              closeDetailPanel();
            }
          }}
          title={isAnswerSelection ? "Request scope" : (
            <span className="contents" data-one-type-scale="16-14-12">
              <span data-one-type-role="title">
                {isQuerySelection
                  ? "Drive question"
                  : isDocumentSelection
                    ? "Document request"
                    : selectedEntry
                      ? resolveCounterpartLabel(selectedEntry)
                      : isExchangeSelection
                        ? "Shared information"
                        : "Request details"}
              </span>
            </span>
          )}
          description={
            <span className="contents" data-one-type-scale="16-14-12">
              <span data-one-type-role="caption">
                {isAnswerSelection
                  ? "Memory"
                  : isQuerySelection
                    ? "A question about Google Drive."
                    : isDocumentSelection
                      ? "Google Drive"
                      : selectedEntry
                        ? selectedEntry.kind === "connection"
                          ? "Connection details"
                          : selectedEntry.kind === "active_grant"
                            ? selectedEntry.metadata?.commercial_required === true &&
                              ["awaiting_payment", "approved_awaiting_payment", "reserved", "preparing"].includes(
                                String(selectedEntry.metadata?.commerce_status || ""),
                              )
                              ? scopeCommerceStatusCopy(selectedEntry.metadata?.commerce_status)
                              : "Active access"
                            : selectedEntry.kind === "history"
                              ? isOwnerReceiptEntry(selectedEntry)
                                ? "What was deleted, stopped or removed"
                                : selectedEntry.status === "pod_access_allowed" ||
                                  String(selectedEntry.counterpart_id || "").toLowerCase() === "personal_agent"
                                ? "Automatic agent check-in"
                                : formatStatus(selectedEntry.status)
                              : selectedEntry.status === "pending"
                                ? "Waiting for your decision"
                                : formatStatus(selectedEntry.status)
                        : isExchangeSelection
                          ? "Information exchange"
                          : selectedRequestMissing
                            ? "This request is no longer available."
                            : selectedRequestResolving
                              ? "Loading request"
                              : "Choose a request from the list."}
              </span>
            </span>
          }
          mobilePresentation="sheet"
          // A document request uses the header scale of every dialog in its flow.
          surfaceClassName={cn("consent-presentation-surface", isDocumentSelection && DOCUMENT_FLOW_SURFACE_TYPE)}
          // Grouped background: the request's actionable sections read as cards.
          bodyClassName={
            isDocumentSelection
              ? "bg-[color:var(--app-grouped-background)]"
              : undefined
          }
        >
          <div ref={waitingForSheet ? sheetMounted : undefined} className="contents" data-one-type-scale="16-14-12">
          {!isDocumentSelection &&
          !isQuerySelection &&
          !isAnswerSelection &&
          notificationAction &&
          selectedEntry?.status === "pending" ? (
            <div
              role="status"
              data-one-type-role="caption"
              className="mb-4 rounded-[var(--app-card-radius-compact)] border border-accent-border bg-accent-surface px-4 py-3 text-one-caption text-foreground"
            >
              <span data-one-type-role="caption">
                {notificationAction === "review"
                  ? "Opened from a notification. Review the request below."
                  : notificationAction === "approve"
                    ? "Allow was selected in the notification. Access changes only when you choose Allow below."
                    : "Decline was selected in the notification. Nothing changes until you decide below."}
              </span>
            </div>
          ) : null}
          {detailReadOnly ? (
            <SettingsRow
              title="Saved details"
              description="Changes are available once the latest access is confirmed."
            />
          ) : isExchangeSelection ? (
            selectedExchangeId ? (
              <ExchangeEnvelopeOpenPanel
                key={`${userId}:${selectedExchangeId}`}
                envelopeId={selectedExchangeId}
                onChanged={reconcileDocumentRequest}
              />
            ) : (
              <SettingsRow
                title="Invalid information exchange"
                description="Open this exchange link again."
              />
            )
          ) : isAnswerSelection ? (
            selectedAnswerRequestId ? (
              <AnswerRequestCard
                key={`${userId}:${selectedAnswerRequestId}`}
                requestId={selectedAnswerRequestId}
                onClose={closeDetailPanel}
              />
            ) : (
              <SettingsRow
                title="Invalid answer request"
                description="Open this question from the list again."
              />
            )
          ) : isQuerySelection ? (
            selectedQueryRequestId ? (
              <DriveQueryRequestCard
                requestId={selectedQueryRequestId}
                direction={selectedQueryDirection}
              />
            ) : (
              <SettingsRow
                title="Invalid Drive question"
                description="Open this question from the list again."
              />
            )
          ) : isDocumentSelection ? (
            selectedDocumentRequestId ? (
              <DocumentRequestReviewRouter
                requestId={selectedDocumentRequestId}
                onChanged={reconcileDocumentRequest}
                counterpartLabel={selectedEntry?.counterpart_label ?? null}
              />
            ) : (
              <SettingsRow
                title="Invalid document request"
                description="Open this request from the list again."
              />
            )
          ) : selectedId && !selectedEntry ? (
            <SettingsGroup
              embedded
              title="Request status"
            >
              {selectedRequestResolving ? (
                <SettingsRow
                  title="Loading request"
                  description="Fetching the latest details."
                />
              ) : selectedRequestNeedsUnlock ? (
                <SettingsRow
                  title="Unlock vault to review"
                  description="Unlock your vault to load this request securely."
                />
              ) : selectedPendingLookupResource.error ? (
                <SettingsRow
                  title="Could not load request"
                  description="Refresh the list and try opening the request again."
                />
              ) : selectedRequestMissing ? (
                <SettingsRow
                  title="Request not found"
                  description="It may already be allowed, declined, or expired. Check Active or History."
                  trailing={
                    <Button data-consent-role="compact-action"
                      type="button"
                      variant="none"
                      effect="fade"
                      size="sm"
                      onClick={closeDetailPanel}
                      data-consent-quiet-action="true"
                    >
                      View list
                    </Button>
                  }
                  stackTrailingOnMobile
                />
              ) : (
                <SettingsRow
                  title="Nothing to review here"
                  description="This was already handled. History shows what happened."
                  trailing={
                    <Button data-consent-role="compact-action"
                      type="button"
                      variant="none"
                      effect="fade"
                      size="sm"
                      onClick={() => {
                        closeDetailPanel();
                        commitConsentTab("history");
                      }}
                      data-consent-quiet-action="true"
                    >
                      Open History
                    </Button>
                  }
                  stackTrailingOnMobile
                />
              )}
            </SettingsGroup>
          ) : (
            <ConsentEntryDetail
              actor={actor}
              entry={selectedEntry}
              bundleMembers={selectedRequest?.members}
              onApproveBundle={(members, durationHours, modelProcessingAllowed, negativeNetAcknowledgements) => {
                if (readOnly.current.detail) return;
                closeDetailPanel();
                approveBundleEntries(members, durationHours, modelProcessingAllowed, negativeNetAcknowledgements);
              }}
              onDeclineWithUndo={
                selectedRequest ? declineSelectedRequest : undefined
              }
              onDecideBundle={(allow, decline, durationHours, modelProcessingAllowed, negativeNetAcknowledgements) => {
                if (readOnly.current.detail) return;
                closeDetailPanel();
                decideBundleEntries(allow, decline, durationHours, modelProcessingAllowed, negativeNetAcknowledgements);
              }}
              onApprove={(entry, durationHours, scopeSelection, modelProcessingAllowed, negativeNetAcknowledgement) => {
                if (readOnly.current.detail) return;
                // Dismiss the panel immediately; the list already optimistically
                // removes the row and any failure surfaces via toast.
                closeDetailPanel();
                approveEntry(entry, durationHours, scopeSelection, modelProcessingAllowed, negativeNetAcknowledgement);
              }}
              onDeny={(entry) => {
                if (readOnly.current.detail) return;
                closeDetailPanel();
                denyEntry(entry);
              }}
              onRevoke={(entry) => {
                if (readOnly.current.detail) return;
                closeDetailPanel();
                stopSharing([entry]);
              }}

              onRevokeScope={(scope, requestId) => {
                if (readOnly.current.detail) return;
                const counterpart = selectedEntry
                  ? resolveCounterpartLabel(selectedEntry)
                  : "this person";
                const isPaid =
                  selectedEntry?.metadata?.commercial_required === true;
                const isPaidCalendar =
                  isPaid &&
                  (String(scope).toLowerCase().includes("calendar") ||
                    isPaidCalendarConsentEntry(selectedEntry));
                setPendingStopDialog({
                  source: "detail",
                  counterpartLabel: counterpart,
                  informationLabel: consentInformationLabel({ scope }),
                  isPaid,
                  isPaidCalendar,
                  onConfirm: () => {
                    setPendingStopDialog(null);
                    if (!selectedEntry) return;
                    closeDetailPanel();
                    stopSharing([{
                      ...selectedEntry,
                      scope,
                      scope_description: consentInformationLabel({ scope }),
                      request_id: requestId ?? historyTrailRequestId(selectedEntry, scope),
                    }]);
                  },
                });
              }}
              activeAction={activeAction}
              isRequestBusy={isRequestBusy}
              isScopeBusy={isScopeBusy}
            />
          )}
          </div>
        </SettingsDetailPanel>
        <ConsentSharingRevokeDialog
          open={Boolean(pendingStopDialog && !stopBlocked)}
          onOpenChange={(open) => {
            if (!open) setPendingStopDialog(null);
          }}
          counterpartLabel={pendingStopDialog?.counterpartLabel ?? "this person"}
          informationLabel={pendingStopDialog?.informationLabel ?? null}
          isPaid={pendingStopDialog?.isPaid ?? false}
          isPaidCalendar={pendingStopDialog?.isPaidCalendar ?? false}
          onConfirm={() => {
            if (pendingStopDialog && !readOnly.current[pendingStopDialog.source]) {
              pendingStopDialog.onConfirm();
            }
          }}
        />
        <OwnerConsentUnlockPrompt prompt={rowUnlockPrompt} />
        <ConsentHistoryClearDialog
          open={clearHistoryOpen}
          onOpenChange={setClearHistoryOpen}
          onCleared={() => {
            setParam({ page: null });
            reconcileDocumentRequest();
          }}
        />
      </SettingsPresentationProvider>
      </>}
    </AppPageShell>
  );
}
