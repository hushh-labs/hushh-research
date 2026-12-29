"use client";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { PersonNetworkSummary } from "./person-network-summary";
import { cn } from "@/lib/utils";
import {
  consentHistoryStatusToAction,
  formatLifecycleEventLabel,
  type ConsentHistoryTrailEvent,
} from "@/components/consent/consent-history-trails";
import { formatRequestedAt, joinInformationLabels } from "@/lib/consent/consent-owner-copy";

import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useRef, useId, useSyncExternalStore } from "react";

import {
  isPeopleGraphChange,
  VoiceRefreshDeduper,
} from "@/lib/one-voice/people-voice-refresh";
import type { ToolResultPublic } from "@/lib/one-voice/protocol";
import { useVoiceToolEffects } from "@/lib/one-voice/session-store";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { buildConsentCenterHref } from "@/lib/consent/consent-sheet-route";
import { Capacitor } from "@capacitor/core";
import { usePeriodicTask } from "@/lib/perf/use-periodic-task";
import { ChevronDown, LockKeyhole, FileText, Share2, Settings, ChevronRight, CreditCard, MessageCircle, MoreHorizontal, ShieldCheck, Mail, Phone } from "@/components/icons";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";

import { AppPageShell } from "@/components/app-ui/app-page-shell";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import styles from "./person-profile-page.module.css";
import { Button } from "@hushh/morphy/ui/button";
import { navigateDirectMessage } from "@/lib/direct-messages/navigate-direct-message";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InformationRequestReviewFields } from "@/components/consent/information-request-review-fields";
import { DocumentRequestButton } from "@/components/consent/document-request-button";
import { usePersonProfilePackets } from "./person-profile-packets";
import { usePersonConnectorFeatures } from "@/lib/connections/use-person-connector-features";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { personProfileDisplay, personStatusLabel } from "./person-profile-display";
import { RequestScopeButton } from "@/components/consent/request-scope-button";
import { RequestCardsButton } from "@/components/wallet/request-cards-button";
import { usePersonInformationRequest } from "@/lib/consent/use-person-information-request";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import { FCM_MESSAGE_EVENT } from "@/lib/notifications";
import {
  SectionCard,
  StatusPill,
} from "@hushh/morphy/ui/surface-primitives";
import { PersonProfileHero, PersonProfileTaskContent } from "./person-profile-hero";
import {
  PersonRequestHistorySheet,
  PersonSharedWithYouSheet,
  type PersonHistoryBundleSummary,
} from "./person-profile-sheets";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ConsentScopeNestedList } from "@/components/consent/consent-scope-nested-list";
import { useSharedWithYouCardModel } from "@/components/agent/consent/shared-with-you-card";
import { humanSharedLabel, type SharedWithMeCardItem } from "@/lib/agent/agui-structured-experiences";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { scopeItemsFromRequestable, type ConsentScopeItem } from "@/lib/consent/consent-scope-items";
import { resolveScopePhosphorIcon } from "@/lib/consent/scope-icon-resolver";
import { selectedRequestScopes, toggleRequestScopes } from "@/lib/consent/request-scope-selection";
import { copyToClipboard } from "@/lib/utils/clipboard";
import {
  ConnectionsService,
  type ConnectionReportReason,
} from "@/lib/services/connections-service";
import { DirectMessagesService } from "@/lib/services/direct-messages-service";
import {
  PersonProfileService,
  type InformationRequestPrice,
  PersonProfileNotFoundError,
  mergePersonScopePage,
  type PublicPersonProfile,
  type ViewerPersonProfile,
  type PersonRelationship,
  type InformationRequestBundle,
  type PersonInformationRequestHistory,
  type PersonRequestHistoryPage,
} from "@/lib/services/person-profile-service";
import {
  ROUTES,
  resolvePersonRefFromProfilePathname,
  buildPersonProfileRoute,
} from "@/lib/navigation/routes";
import {
  DEFAULT_REQUEST_DURATION_HOURS,
  requestDurationLabel,
} from "@/lib/agent/action-directive-summary";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";
import { oneLocationErrorMessage } from "@/lib/one-location/error-message";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import { VOICE_CONFIRM_DATA_KEY } from "@/lib/finance/actions/voice-action-card";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { subscribeToConnectionGraphChanges } from "@/lib/connections/connection-graph-events";

type Props = { personRef: string; initialProfile: PublicPersonProfile | null; embedded?: boolean; calendarPresentation?: boolean; onNetworkReady?: () => void };


/**
 * Manage access from a person opens Consent already narrowed to that person
 * (their name in the search field), not the whole unfiltered list.
 */
export function personAccessHref(displayName: string | null | undefined, from?: string | null): string {
  return buildConsentCenterHref("active", {
    query: displayName || undefined,
    from: from || undefined,
  });
}

function renderCategoryIcon(domain: string) {
  const { Icon, tone } = resolveScopePhosphorIcon({ domain });
  return <Icon className={styles.categoryIcon} data-tone={tone} color="currentColor" weight="regular" aria-hidden="true" />;
}

function renderScopeItemIcon(item: ConsentScopeItem) {
  const { Icon, tone } = resolveScopePhosphorIcon({
    iconName: item.iconName,
    domain: item.domainKey,
    label: item.label,
    description: item.description,
    pathSegments: item.pathSegments,
  });
  return <Icon className={styles.categoryIcon} data-tone={tone} color="currentColor" weight="regular" aria-hidden="true" />;
}

/**
 * Where a request stands, in the requester's words. Localhost run 4 (S3)
 * showed the raw "granted" state as a pill and "Tax Record Domain" as a title.
 */
const HISTORY_STATUS: Record<string, string> = {
  pending: "Waiting",
  granted: "Shared",
  denied: "Declined",
  revoked: "Stopped",
  expired: "Expired",
  cancelled: "Withdrawn",
};

function historyStatusLabel(status: string): string {
  return HISTORY_STATUS[status] ?? "Check status";
}

function historyItemLabel(label: string | null | undefined): string {
  return humanSharedLabel(label) ?? "Shared information";
}

/**
 * A request's title: what it asked for when known, otherwise how many items.
 * `itemLabels` is the server's own list of the request's items (deduplicated),
 * so an older request on a later page still reads "Tax record and Portfolio"
 * rather than "2 items" (run 4, S3/U3).
 */
function historyTitle(
  labels: Array<string | null | undefined>,
  itemCount: number,
  itemLabels: readonly string[] = [],
): string {
  if (labels.length === itemCount && itemCount > 0) return joinInformationLabels(labels.map(historyItemLabel), 2);
  const named = itemLabels.filter((label) => typeof label === "string" && label.trim());
  if (named.length) return joinInformationLabels(named.map(historyItemLabel), 2);
  return `${itemCount} ${itemCount === 1 ? "item" : "items"}`;
}

function buildPersonRequestTrailEvents(params: {
  bundleId: string;
  details: InformationRequestBundle | undefined;
  singleStatus: string | null;
  itemCount: number;
  durationSeconds: number;
  createdAt: string | null | undefined;
}): ConsentHistoryTrailEvent[] {
  const { bundleId, details, singleStatus, itemCount, durationSeconds, createdAt } = params;
  const createdLabel = formatRequestedAt(createdAt);
  if (details) {
    const durationLabel = requestDurationLabel(Math.round(details.durationSeconds / 3600));
    const itemEvents: ConsentHistoryTrailEvent[] = details.items.map((entry, index) => {
      const action = consentHistoryStatusToAction(entry.status);
      const label =
        entry.status === "pending"
          ? "Waiting"
          : formatLifecycleEventLabel({ action, status: entry.status });
      return {
        key: `${bundleId}:item:${entry.requestId || index}`,
        label,
        detail: [
          historyItemLabel(entry.label),
          durationLabel,
          details.cancelled && entry.status !== "cancelled" ? "Withdrawn" : null,
        ]
          .filter(Boolean)
          .join(" · "),
        tone: entry.status,
      };
    });
    if (createdLabel) {
      itemEvents.push({
        key: `${bundleId}:requested`,
        label: "Requested",
        detail: createdLabel,
        tone: "neutral",
      });
    }
    return itemEvents;
  }

  const durationHours = Math.round(durationSeconds / 3600);
  const durationLabel = durationHours > 0 ? requestDurationLabel(durationHours) : null;
  const events: ConsentHistoryTrailEvent[] = [];
  if (singleStatus && singleStatus !== "pending") {
    const action = consentHistoryStatusToAction(singleStatus);
    events.push({
      key: `${bundleId}:outcome`,
      label: formatLifecycleEventLabel({ action, status: singleStatus }),
      detail:
        [durationLabel, itemCount > 1 ? `${itemCount} items` : null]
          .filter(Boolean)
          .join(" · ") || null,
      tone: singleStatus,
    });
  }
  if (singleStatus || createdLabel) {
    events.push({
      key: `${bundleId}:requested`,
      label: "Requested",
      detail:
        [createdLabel, durationLabel ? `For ${durationLabel}` : null]
          .filter(Boolean)
          .join(" · ") || "Waiting for response",
      tone: singleStatus === "pending" ? "pending" : "neutral",
    });
  }
  return events;
}

function actionCardContent(label: string, Icon: typeof FileText, tone: "blue" | "pink" | "lilac" | "amber") {
  return <PersonProfileTaskContent label={label} Icon={Icon} tone={tone} />;
}

export function PersonProfilePage(props: Props) {
  const { user, userId } = useAuth();
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  return <PersonProfileSession key={JSON.stringify([userId, user?.uid, generation])} {...props} />;
}

function PersonProfileSession({ personRef, initialProfile, embedded = false, calendarPresentation = false, onNetworkReady }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const { user, userId, loading: authLoading } = useAuth();
  const { vaultOwnerToken, isVaultUnlocked } = useVault();
  const connectorFeatures = usePersonConnectorFeatures(userId ?? undefined, vaultOwnerToken, isVaultUnlocked);
  const packetCatalogAvailable = connectorFeatures.availability.status === "ready"
    && (connectorFeatures.availability.agentPackages || connectorFeatures.availability.periodPackets);
  const resolvedPersonRef = useMemo(() => {
    const isNativeIOS =
      Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
    if (!isNativeIOS || embedded) return personRef;
    return resolvePersonRefFromProfilePathname(pathname) || personRef;
  }, [pathname, personRef, embedded]);
  const displayCopy = useMemo(() => userId && user?.uid ? personProfileDisplay(userId, resolvedPersonRef) : null,
    [userId, user?.uid, resolvedPersonRef]);
  const unlockedRef = useRef(isVaultUnlocked);
  unlockedRef.current = isVaultUnlocked;
  const visibleCopy = !authLoading && isVaultUnlocked ? displayCopy : null;
  const saved = useSyncExternalStore(
    visibleCopy?.subscribe ?? (() => () => {}),
    visibleCopy?.peek ?? (() => undefined),
    () => undefined,
  );
  const [profileState, setProfileState] = useState<{
    personRef: string;
    profile: PublicPersonProfile | null;
    missing?: boolean;
  }>(() => ({ personRef: resolvedPersonRef, profile: initialProfile?.personRef === resolvedPersonRef ? initialProfile : PersonProfileService.peekPublic?.(resolvedPersonRef) ?? null }));
  const profile = profileState.personRef === resolvedPersonRef
    ? profileState.profile ?? (profileState.missing ? null : saved ?? null)
    : initialProfile?.personRef === resolvedPersonRef ? initialProfile
      : PersonProfileService.peekPublic?.(resolvedPersonRef) ?? saved ?? null;
  const profileMissing = profileState.personRef === resolvedPersonRef && profileState.missing === true;
  const [connectConfirmOpen, setConnectConfirmOpen] = useState(false);
  const [connectPrivacyDetailsOpen, setConnectPrivacyDetailsOpen] = useState(false);
  const [safetySelection, setSafetySelection] = useState<{ target: string; action: "report" | "block" } | null>(null);
  const [blockingUser, setBlockingUser] = useState(false);
  const [reportReason, setReportReason] = useState("spam");
  const [reportingUser, setReportingUser] = useState(false);
  const [publicReadFailed, setPublicReadFailed] = useState(false);
  const publicProfileUnavailable = profileMissing || publicReadFailed;
  const nativeTestDataState = profile
    ? "loaded"
    : publicProfileUnavailable
      ? "unavailable-valid"
      : "loading";
  const [publicReloadToken, setPublicReloadToken] = useState(0);
  const publicReadGeneration = useRef(0);
  const availabilityInstance = useId();
  const [viewerLoadError, setViewerLoadError] = useState<{
    personRef: string; viewerUid: string;
  } | null>(null);
  const viewerUnavailable = viewerLoadError?.personRef === resolvedPersonRef
    && viewerLoadError.viewerUid === user?.uid;
  const [viewerProfileState, setViewerProfileState] = useState<{
    personRef: string;
    viewerUid: string | null;
    profile: ViewerPersonProfile | null;
  }>({ personRef: resolvedPersonRef, viewerUid: user?.uid ?? null, profile: null });
  const viewerProfile =
    viewerProfileState.personRef === resolvedPersonRef && viewerProfileState.viewerUid === user?.uid
      ? viewerProfileState.profile
      : null;
  // Never merge an old display copy into the authority for a fresh page.
  const liveProfileRef = useRef(viewerProfile);
  liveProfileRef.current = viewerProfile;
  const displayViewerProfile = viewerProfile ?? saved;
  const [relationshipState, setRelationshipState] = useState<{ personRef: string; viewerUid: string; value: PersonRelationship } | null>(null);
  const relationshipReadGeneration = useRef(0);
  // The complete response computes relationship last, after its slower reads.
  // Use the lightweight projection while waiting, then converge on that full
  // snapshot so independent response timing cannot split badge and contacts.
  const relationship = viewerProfile?.relationship ?? (relationshipState?.personRef === resolvedPersonRef && relationshipState.viewerUid === user?.uid
    ? relationshipState.value : undefined);
  const canRequest = relationship?.status === "connected";
  const showRequestActions = !relationship || canRequest;
  const recentHistoryGroups = useMemo(() => {
    const groups = new Map<string, { first: PersonInformationRequestHistory; items: PersonInformationRequestHistory[] }>();
    for (const item of displayViewerProfile?.requestHistory ?? []) {
      const key = item.bundleId || item.requestId;
      const group = groups.get(key);
      if (group) group.items.push(item);
      else groups.set(key, { first: item, items: [item] });
    }
    return [...groups.entries()].map(([bundleId, group]) => ({ bundleId, ...group }));
  }, [displayViewerProfile?.requestHistory]);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyCursors, setHistoryCursors] = useState<Array<string | null>>([null]);
  const [historyState, setHistoryState] = useState<{
    personRef: string; viewerUid: string; page: number; result: PersonRequestHistoryPage | null; failed: boolean;
  } | null>(null);
  const currentHistory = historyState?.personRef === resolvedPersonRef
    && historyState.viewerUid === user?.uid && historyState.page === historyPage ? historyState : null;
  const [networkReady, setNetworkReady] = useState(false);
  const markNetworkReady = useCallback(() => setNetworkReady(true), []);
  useEffect(() => {
    const terminalUnavailable = !profile && publicProfileUnavailable;
    const bodyReady = terminalUnavailable || (profile && !authLoading
      && (!user || ((viewerProfile || viewerUnavailable) && (currentHistory?.result || currentHistory?.failed))));
    if (bodyReady && (networkReady || terminalUnavailable)) onNetworkReady?.();
  }, [profile, publicProfileUnavailable, authLoading, user, viewerProfile, viewerUnavailable, currentHistory, networkReady, onNetworkReady]);
  const historyGroups = currentHistory?.result?.bundles.map((summary) => {
    const recent = recentHistoryGroups.find((group) => group.bundleId === summary.bundleId);
    return {
      bundleId: summary.bundleId,
      first: recent?.first ?? null,
      items: recent?.items ?? [],
      itemCount: summary.itemCount,
      itemLabels: Array.isArray(summary.itemLabels) ? summary.itemLabels : [],
      durationSeconds: summary.durationSeconds,
      cancelled: summary.cancelled,
      purpose: summary.purpose,
      createdAt: summary.createdAt,
    };
  }) ?? recentHistoryGroups.slice((historyPage - 1) * 8, historyPage * 8).map((group) => ({
    ...group,
    itemCount: group.items.length,
    itemLabels: [] as string[],
    durationSeconds: group.first.durationSeconds,
    cancelled: group.items.every((item) => item.status === "cancelled"),
    purpose: group.first.purpose,
    createdAt: group.first.createdAt,
  }));
  const visibleHistoryGroups = historyGroups;
  const visibleHistoryPage = historyPage;
  const historyPageCount = Math.max(1, Math.ceil(recentHistoryGroups.length / 8));
  const [selectedScopeRefs, setSelectedScopeRefs] = useState<Set<string>>(new Set());
  const [reviewOpen, setReviewOpen] = useState(false);
  const [purpose, setPurpose] = useState("");
  const [durationHours, setDurationHours] = useState<number>(DEFAULT_REQUEST_DURATION_HOURS);
  const [bundleDetailsState, setBundleDetailsState] = useState<{
    personRef: string;
    viewerUid: string | null;
    details: Record<string, InformationRequestBundle>;
  }>({ personRef: resolvedPersonRef, viewerUid: user?.uid ?? null, details: {} });
  const bundleDetails = bundleDetailsState.personRef === resolvedPersonRef
    && bundleDetailsState.viewerUid === user?.uid ? bundleDetailsState.details : {};
  const [loadingBundleId, setLoadingBundleId] = useState<string | null>(null);
  const searchParams = useSearchParams();
  // /connect and the agent's discovery card land here with ?request=1: bring
  // the requestable catalog into view instead of the identity header.
  const requestIntent = !embedded && searchParams?.get("request") === "1";
  const sharedIntent = !embedded && searchParams?.get("section") === "shared";
  const availableSectionRef = useRef<HTMLElement | null>(null);
  const sharedSectionRef = useRef<HTMLElement | null>(null);
  const requestScopeReturnFocusRef = useRef<HTMLButtonElement | null>(null);
  const [showUnlockDialog, setShowUnlockDialog] = useState(false);
  const request = usePersonInformationRequest(resolvedPersonRef);
  const [requestPrice, setRequestPrice] = useState<InformationRequestPrice | null>(null);
  const requesting = request.pending;
  const requestGeneration = useRef(0);
  const viewerReadGeneration = useRef(0);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  const catalogInFlight = useRef(false);
  useEffect(() => {
    requestGeneration.current += 1;
    catalogInFlight.current = false;
    setCatalogLoading(false);
    setCatalogError(false);
    return () => {
      requestGeneration.current += 1;
    };
  }, [resolvedPersonRef, user?.uid, isVaultUnlocked]);
  const [relationshipBusy, setRelationshipBusy] = useState(false);
  const [cancellingBundleId, setCancellingBundleId] = useState<string | null>(null);

  const retireProfile = useCallback(() => {
    publicReadGeneration.current += 1;
    requestGeneration.current += 1;
    viewerReadGeneration.current += 1;
    relationshipReadGeneration.current += 1;
    displayCopy?.forget();
    setProfileState({ personRef: resolvedPersonRef, profile: null, missing: true });
    setViewerProfileState((current) => ({ ...current, profile: null }));
    setRelationshipState(null);
    setSelectedScopeRefs(new Set());
    catalogInFlight.current = false;
    setCatalogLoading(false);
    setCatalogError(false);
    setReviewOpen(false);
  }, [resolvedPersonRef, displayCopy]);

  const revalidatePublicProfile = useCallback(async () => {
    const generation = ++publicReadGeneration.current;
    const isCurrent = () => publicReadGeneration.current === generation;
    setPublicReadFailed(false);
    await PersonProfileService.getPublic(resolvedPersonRef)
      .then((value) => {
        if (isCurrent()) setProfileState({ personRef: resolvedPersonRef, profile: value });
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        if (error instanceof PersonProfileNotFoundError) {
          retireProfile();
          return;
        }
        setPublicReadFailed(true);
      });
  }, [resolvedPersonRef, retireProfile]);

  useEffect(() => {
    if (initialProfile?.personRef !== resolvedPersonRef || publicReloadToken !== 0) {
      void revalidatePublicProfile();
    }
    return () => {
      publicReadGeneration.current += 1;
    };
  }, [resolvedPersonRef, publicReloadToken, initialProfile, revalidatePublicProfile]);

  // A public visitor may have no relationship to receive a targeted graph
  // event. Repair that open profile without rereading the private catalog.
  usePeriodicTask(`person-profile-availability:${resolvedPersonRef}:${availabilityInstance}`, 30_000, async () => {
    if (isNetworkOnline()) await revalidatePublicProfile();
  }, { enabled: !profileMissing });

  const [viewerReloadToken, setViewerReloadToken] = useState(0);
  const unlock = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, () => 0);
  const priorUnlock = useRef({ unlock, isVaultUnlocked });
  useLayoutEffect(() => {
    const changed = priorUnlock.current.unlock !== unlock;
    const locked = priorUnlock.current.isVaultUnlocked && !isVaultUnlocked;
    priorUnlock.current = { unlock, isVaultUnlocked };
    if (!changed && !locked) return;
    if (locked) displayCopy?.forget();
    // Recheck the signed-in profile across a lock or key change. Renewal of
    // credentials alone keeps the same unlock and does not disturb the view.
    setViewerProfileState((current) => ({ ...current, profile: null }));
    setRelationshipState(null);
    setHistoryState(null);
    if (!isVaultUnlocked) {
      setSharedSheetOpen(false);
      setHistorySheetOpen(false);
      setReviewOpen(false);
      setSelectedScopeRefs(new Set());
      setPurpose("");
      setBundleDetailsState((current) => ({ ...current, details: {} }));
    }
    if (changed) {
      viewerReadGeneration.current += 1;
      requestGeneration.current += 1;
      relationshipReadGeneration.current += 1;
      setViewerReloadToken((value) => value + 1);
    }
  }, [unlock, isVaultUnlocked, displayCopy]);
  useEffect(() => {
    if (authLoading || !user) return;
    let current = true;
    const generation = ++relationshipReadGeneration.current;
    setRelationshipState(null);
    void user.getIdToken().then((token) => PersonProfileService.getRelationship(resolvedPersonRef, token))
      .then((value) => { if (current && generation === relationshipReadGeneration.current) setRelationshipState({ personRef: resolvedPersonRef, viewerUid: user.uid, value }); })
      .catch((error: unknown) => {
        if (current && generation === relationshipReadGeneration.current && error instanceof PersonProfileNotFoundError) retireProfile();
        // A transient failure may still be resolved by the full response.
      });
    return () => { current = false; };
  }, [authLoading, resolvedPersonRef, user, viewerReloadToken, retireProfile]);
  useEffect(() => {
    if (authLoading || !user) return;
    let active = true;
    const cursor = historyCursors[historyPage - 1];
    if (historyPage > 1 && !cursor) return;
    setHistoryState({ personRef: resolvedPersonRef, viewerUid: user.uid, page: historyPage, result: null, failed: false });
    void user.getIdToken()
      .then((idToken) => PersonProfileService.getRequestHistory({
        personRef: resolvedPersonRef, idToken, cursor: cursor || undefined, limit: 8,
      }))
      .then((result) => {
        if (active) setHistoryState({ personRef: resolvedPersonRef, viewerUid: user.uid, page: historyPage, result, failed: false });
      })
      .catch(() => {
        if (active) setHistoryState({ personRef: resolvedPersonRef, viewerUid: user.uid, page: historyPage, result: null, failed: true });
      });
    return () => { active = false; };
  }, [authLoading, resolvedPersonRef, user, historyPage, historyCursors, viewerReloadToken]);
  useEffect(() => {
    if (authLoading || !user) return;
    requestGeneration.current += 1;
    const generation = ++viewerReadGeneration.current;
    const save = unlockedRef.current ? displayCopy?.beginRead() : undefined;
    catalogInFlight.current = false;
    setCatalogLoading(false);
    setCatalogError(false);
    let active = true;
    setViewerLoadError(null);
    void user
      .getIdToken()
      .then((token) => PersonProfileService.getViewer(resolvedPersonRef, token, { page: 1 }))
      .then((value) => {
        if (active && generation === viewerReadGeneration.current) {
          const previous = liveProfileRef.current;
          const sameCatalog = previous?.personRef === value.personRef && previous.scopeCatalog && value.scopeCatalog
            && previous.scopeCatalog.catalogRevision === value.scopeCatalog.catalogRevision && !value.scopeCatalog.paginationReset;
          const retainedTail = sameCatalog ? previous.requestableScopes : [];
          const scopes = new Map(retainedTail.map((scope) => [scope.scopeRef, scope]));
          value.requestableScopes.forEach((scope) => scopes.set(scope.scopeRef, scope));
          const next = { ...value, requestableScopes: [...scopes.values()],
            ...(sameCatalog && previous.scopeCatalog!.page > value.scopeCatalog!.page
              ? { scopeCatalog: { ...value.scopeCatalog!, page: previous.scopeCatalog!.page, nextPage: previous.scopeCatalog!.nextPage, hasMore: previous.scopeCatalog!.hasMore } } : {}) };
          setViewerProfileState({
            personRef: resolvedPersonRef,
            viewerUid: user.uid,
            profile: next,
          });
          if (unlockedRef.current) save?.(next);
          const availableRefs = new Set(next.requestableScopes.map((scope) => scope.scopeRef));
          setSelectedScopeRefs((selected) => new Set([...selected].filter((ref) => availableRefs.has(ref))));
        }
      })
      .catch((error: unknown) => {
        if (active && generation === viewerReadGeneration.current) {
          if (error instanceof PersonProfileNotFoundError) {
            retireProfile();
            return;
          }
          setViewerLoadError({ personRef: resolvedPersonRef, viewerUid: user.uid });
          // Do not present an older eligibility catalog as current authority.
          setViewerProfileState({ personRef: resolvedPersonRef, viewerUid: user.uid, profile: null });
        }
      });
    return () => {
      active = false;
    };
  }, [authLoading, resolvedPersonRef, user, viewerReloadToken, retireProfile, displayCopy]);

  // One Voice changed a relationship: re-read this profile's relationship
  // state from the server rather than trusting the spoken outcome. The two
  // frames the relay sends for one confirmed action collapse to one reload.
  const voiceRefreshDedupe = useRef(new VoiceRefreshDeduper());
  const reloadAfterVoice = useCallback(
    (tool: string | null, result: ToolResultPublic | null) => {
      if (!isPeopleGraphChange(tool, result)) return;
      if (!voiceRefreshDedupe.current.shouldRefresh(result)) return;
      requestGeneration.current += 1;
      viewerReadGeneration.current += 1;
      relationshipReadGeneration.current += 1;
      setRelationshipState(null);
      setViewerProfileState((current) => current.personRef === resolvedPersonRef && current.viewerUid === user?.uid
        ? { ...current, profile: null } : current);
      setViewerReloadToken((token) => token + 1);
    },
    [resolvedPersonRef, user?.uid],
  );
  useVoiceToolEffects({
    onToolResult: (tool, result) => reloadAfterVoice(tool, result),
    onPendingResolved: (_id, status, result) => {
      if (status !== "executed") return;
      reloadAfterVoice(null, result);
    },
  });

  const [sharedSheetOpen, setSharedSheetOpen] = useState(false);
  const [historySheetOpen, setHistorySheetOpen] = useState(false);
  const pendingUnlockIntentRef = useRef<"shared" | "review" | null>(null);

  useEffect(() => {
    setSelectedScopeRefs(new Set());
    setReviewOpen(false);
    setSharedSheetOpen(false);
    setHistorySheetOpen(false);
    pendingUnlockIntentRef.current = null;
    setPurpose("");
    setDurationHours(DEFAULT_REQUEST_DURATION_HOURS);
    setBundleDetailsState({ personRef: resolvedPersonRef, viewerUid: user?.uid ?? null, details: {} });
    setHistoryPage(1);
    setHistoryCursors([null]);
    setHistoryState(null);
  }, [resolvedPersonRef, user?.uid]);

  useEffect(() => {
    if (!user || !userId) return;
    const refresh = () => {
      requestGeneration.current += 1;
      viewerReadGeneration.current += 1;
      relationshipReadGeneration.current += 1;
      setRelationshipState(null);
      setViewerProfileState((current) => current.personRef === resolvedPersonRef && current.viewerUid === user.uid
        ? { ...current, profile: null } : current);
      setViewerReloadToken((value) => value + 1);
    };
    const unsubscribe = subscribeToConnectionGraphChanges((event) => {
      if (event.userId !== userId) return;
      publicReadGeneration.current += 1;
      setPublicReloadToken((value) => value + 1);
      refresh();
    });
    const onPush = (event: Event) => {
      const detail = (event as CustomEvent<{ data?: { type?: string } }>).detail;
      if (["consent_resolved", "shared_information_updated"].includes(String(detail?.data?.type || ""))) refresh();
    };
    const onConsentChanged = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      // Pending-count hydration is bookkeeping, not a change to this person's
      // requestable information. Do not discard an in-progress request for it.
      // Explicit mutations, reconciliation requests and unknown legacy events
      // still invalidate the catalog before another request can be submitted.
      if (!detail?.action && detail?.reconcile !== true
        && ["cached_pending", "queued_pending", "hydrated_pending", "fallback_reconciled", "fcm_opened"].includes(String(detail?.source || ""))) return;
      // A changed grant invalidates the reviewed terms immediately, including
      // while the replacement catalog is still loading.
      setReviewOpen(false);
      setSelectedScopeRefs(new Set());
      setPurpose("");
      setDurationHours(DEFAULT_REQUEST_DURATION_HOURS);
      displayCopy?.forget();
      refresh();
    };
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, onConsentChanged);
    window.addEventListener(FCM_MESSAGE_EVENT, onPush);
    return () => {
      unsubscribe();
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, onConsentChanged);
      window.removeEventListener(FCM_MESSAGE_EVENT, onPush);
    };
  }, [resolvedPersonRef, user, userId, displayCopy]);

  useEffect(() => {
    if (!requestIntent || !viewerProfile) return;
    const node = availableSectionRef.current;
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [requestIntent, viewerProfile]);

  useEffect(() => {
    if (!sharedIntent || !viewerProfile) return;
    const node = sharedSectionRef.current;
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    if (!isVaultUnlocked) {
      pendingUnlockIntentRef.current = "shared";
      setShowUnlockDialog(true);
    } else if ((viewerProfile.grants || []).length > 0) {
      setSharedSheetOpen(true);
    }
  }, [sharedIntent, viewerProfile, isVaultUnlocked]);

  const allScopes = useMemo(() => displayViewerProfile?.requestableScopes || [], [displayViewerProfile]);

  async function loadMoreScopes() {
    const catalog = viewerProfile?.scopeCatalog;
    if (!user || !viewerProfile || !catalog?.nextPage || catalogInFlight.current) return;
    const generation = requestGeneration.current;
    const current = viewerProfile;
    const save = unlockedRef.current ? displayCopy?.beginRead() : undefined;
    catalogInFlight.current = true;
    setCatalogLoading(true);
    setCatalogError(false);
    try {
      const token = await user.getIdToken();
      const next = await PersonProfileService.getViewer(resolvedPersonRef, token, {
        page: catalog.nextPage, revision: catalog.catalogRevision,
      });
      if (generation !== requestGeneration.current) return;
      const merged = mergePersonScopePage(current, next);
      if (next.scopeCatalog?.paginationReset || next.scopeCatalog?.catalogRevision !== catalog.catalogRevision) {
        setSelectedScopeRefs(new Set());
        setReviewOpen(false);
      }
      setViewerProfileState({ personRef: resolvedPersonRef, viewerUid: user.uid, profile: merged });
      if (unlockedRef.current) save?.(merged);
    } catch (error: unknown) {
      if (generation === requestGeneration.current) {
        if (error instanceof PersonProfileNotFoundError) retireProfile();
        else setCatalogError(true);
      }
    } finally {
      if (generation === requestGeneration.current) {
        catalogInFlight.current = false;
        setCatalogLoading(false);
      }
    }
  }

  const grantedScopeRefs = useMemo(() => {
    const direct = new Set(
      (viewerProfile?.grants || [])
        .map((grant) => grant.scopeRef)
        .filter((ref): ref is string => Boolean(ref)),
    );
    const grantedLabels = new Set(
      (viewerProfile?.grants || [])
        .map((grant) => grant.label.trim().toLowerCase())
        .filter(Boolean),
    );
    const expanded = new Set(direct);
    const grantedParents = allScopes.filter(
      (scope) => scope.wildcard && direct.has(scope.scopeRef),
    );
    for (const scope of allScopes) {
      if (expanded.has(scope.scopeRef)) continue;
      if (scope.label && grantedLabels.has(scope.label.trim().toLowerCase())) {
        expanded.add(scope.scopeRef);
        continue;
      }
      if (
        grantedParents.some(
          (parent) =>
            parent.domain &&
            parent.domain === scope.domain &&
            (!parent.pathSegments?.length ||
              parent.pathSegments.every((seg, idx) => scope.pathSegments?.[idx] === seg)),
        )
      ) {
        expanded.add(scope.scopeRef);
      }
    }
    return expanded;
  }, [allScopes, viewerProfile?.grants]);

  const pendingScopeRefs = useMemo(() => {
    const direct = new Set(
      (viewerProfile?.requestHistory || [])
        .filter((item) => item.status === "pending" && Boolean(item.scopeRef))
        .map((item) => item.scopeRef)
        .filter((ref) => !grantedScopeRefs.has(ref)),
    );
    const expanded = new Set(direct);
    const pendingParents = allScopes.filter(
      (scope) => scope.wildcard && direct.has(scope.scopeRef),
    );
    for (const scope of allScopes) {
      if (expanded.has(scope.scopeRef) || grantedScopeRefs.has(scope.scopeRef)) continue;
      if (
        pendingParents.some(
          (parent) =>
            parent.domain &&
            parent.domain === scope.domain &&
            (!parent.pathSegments?.length ||
              parent.pathSegments.every((seg, idx) => scope.pathSegments?.[idx] === seg)),
        )
      ) {
        expanded.add(scope.scopeRef);
      }
    }
    return expanded;
  }, [allScopes, grantedScopeRefs, viewerProfile?.requestHistory]);

  const lockedScopeRefs = useMemo(
    () => new Set([...grantedScopeRefs, ...pendingScopeRefs]),
    [grantedScopeRefs, pendingScopeRefs],
  );

  /**
   * The catalogue in the one shape every scope surface reads.
   */
  const scopeItems = useMemo(
    () =>
      scopeItemsFromRequestable(allScopes).map((item) =>
        lockedScopeRefs.has(item.id) ? { ...item, disabled: true } : item,
      ),
    [allScopes, lockedScopeRefs],
  );

  const selectedScopes = useMemo(
    () =>
      selectedRequestScopes(allScopes, selectedScopeRefs).filter(
        (scope) => !lockedScopeRefs.has(scope.scopeRef),
      ),
    [allScopes, selectedScopeRefs, lockedScopeRefs],
  );

  const openRequestReview = () => {
    if (!selectedScopes.length) {
      toast.error("Choose at least one item before reviewing the request.");
      return false;
    }
    if (!isVaultUnlocked) {
      pendingUnlockIntentRef.current = "review";
      setShowUnlockDialog(true);
      return false;
    }
    if (!request.available) {
      toast.error("Your vault is still getting ready. Try again in a moment.");
      return false;
    }
    setReviewOpen(true);
    return true;
  };

  const submitRequest = async () => {
    if (!viewerProfile || !requestPrice || requestPrice.shortfallCoins) return;
    const sent = await request.submit({ scopeRefs: selectedScopes.map(scope => scope.scopeRef), purpose, durationHours, priceBinding: requestPrice.binding });
    if (sent) {
      setReviewOpen(false);
      setSelectedScopeRefs(new Set());
      setPurpose("");
      toast.success("Request sent for review");
      // Refresh failure must not misreport a successful write or invite a duplicate.
      setHistoryPage(1);
      setHistoryCursors([null]);
      setViewerReloadToken((value) => value + 1);
    }
  };

  const loadBundleDetails = async (bundleId: string) => {
    if (!vaultOwnerToken || bundleDetails[bundleId] || loadingBundleId) return;
    setLoadingBundleId(bundleId);
    try {
      const bundle = await PersonProfileService.getInformationRequest({ bundleId, vaultOwnerToken });
      if (bundle.personRef !== resolvedPersonRef || bundle.bundleId !== bundleId) {
        throw new Error("Request details did not match this person.");
      }
      setBundleDetailsState((current) => ({
        personRef: resolvedPersonRef,
        viewerUid: user?.uid ?? null,
        details: {
          ...(current.personRef === resolvedPersonRef && current.viewerUid === user?.uid ? current.details : {}),
          [bundleId]: bundle,
        },
      }));
    } catch (reason) {
      toast.error(oneLocationErrorMessage(reason, "Request details are unavailable right now."));
    } finally {
      setLoadingBundleId(null);
    }
  };

  const updateRelationship = async (
    action: "connect" | "cancel" | "remove" | "accept" | "decline",
  ): Promise<boolean> => {
    if (!user || !userId || (!viewerProfile && action !== "connect")) return false;
    setRelationshipBusy(true);
    try {
      const idToken = await user.getIdToken();
      let relationship: PersonRelationship;
      if (action === "connect") {
        relationship = await PersonProfileService.connect(resolvedPersonRef, idToken);
      } else if (action === "cancel") {
        relationship = await PersonProfileService.cancelConnectionRequest(
          resolvedPersonRef,
          idToken,
        );
      } else if (action === "accept") {
        const requestId = viewerProfile?.relationship.requestId;
        if (!requestId) return false;
        await ConnectionsService.accept({ idToken, requestId });
        relationship = await PersonProfileService.getRelationship(
          resolvedPersonRef,
          idToken,
        );
      } else if (action === "decline") {
        const requestId = viewerProfile?.relationship.requestId;
        if (!requestId) return false;
        await ConnectionsService.reject({ idToken, requestId });
        relationship = {
          status: "none",
          connectionId: null,
          connectedAt: null,
          requestId: null,
        };
      } else {
        relationship = await PersonProfileService.removeConnection(
          resolvedPersonRef,
          idToken,
        );
      }
      requestGeneration.current += 1;
      viewerReadGeneration.current += 1;
      relationshipReadGeneration.current += 1;
      catalogInFlight.current = false;
      setCatalogLoading(false);
      setCatalogError(false);
      if (action === "remove" || action === "accept") {
        CacheSyncService.onConnectionGraphMutated(userId);
      } else {
        CacheSyncService.onConnectionCapabilityMutated(userId);
      }
      setRelationshipState({ personRef: resolvedPersonRef, viewerUid: user.uid, value: relationship });
      setViewerProfileState((current) =>
        current.personRef === resolvedPersonRef && current.viewerUid === user.uid && current.profile
          ? {
              personRef: resolvedPersonRef,
              viewerUid: user.uid,
              profile: {
                ...current.profile,
                relationship,
                ...(relationship.status !== "connected" ? { contactEmail: null, contactPhoneNumber: null } : {}),
              },
            }
          : current,
      );
      if (action === "accept" || action === "decline") {
        setViewerReloadToken((value) => value + 1);
      }
      toast.success(
        action === "connect"
          ? "Connection request sent"
          : action === "cancel"
            ? "Connection request cancelled"
            : action === "accept"
              ? "Connection accepted"
              : action === "decline"
                ? "Connection request declined"
                : "Connection removed",
      );
      return true;
    } catch (reason) {
      toast.error(oneLocationErrorMessage(reason, "Connection could not be updated. Try again."));
      return false;
    } finally {
      setRelationshipBusy(false);
    }
  };

  const incomingRequestId = viewerProfile?.relationship.status === "pending_incoming"
    ? viewerProfile.relationship.requestId
    : null;

  const canBlockPerson = Boolean(incomingRequestId) || viewerProfile?.relationship.status === "connected";

  const safetyTarget = JSON.stringify([userId, resolvedPersonRef, incomingRequestId, viewerProfile?.relationship.connectionId]);
  const selectedSafetyAction = safetySelection?.target === safetyTarget ? safetySelection.action : null;

  const handleReportPerson = async () => {
    if (!user || !userId || !incomingRequestId || reportingUser) return;
    setReportingUser(true);
    try {
      const idToken = await user.getIdToken();
      await ConnectionsService.report({
        idToken,
        requestId: incomingRequestId,
        reason: reportReason as ConnectionReportReason,
      });
      CacheSyncService.onConnectionGraphMutated(userId);
      setSafetySelection(null);
      toast.success("Report submitted. Their request is declined and they are blocked.");
      setViewerReloadToken((value) => value + 1);
    } catch (reason) {
      toast.error(oneLocationErrorMessage(reason, "Could not submit report. Try again."));
    } finally {
      setReportingUser(false);
    }
  };

  const handleBlockPerson = async () => {
    if (!user || !userId || !canBlockPerson || blockingUser) return;
    setBlockingUser(true);
    try {
      const idToken = await user.getIdToken();
      if (incomingRequestId) {
        await ConnectionsService.reject({ idToken, requestId: incomingRequestId, block: true });
      } else {
        const receipt = await DirectMessagesService.blockUser({ idToken, blockedPersonRef: resolvedPersonRef });
        if (receipt.blocked !== true) throw new Error("Could not verify the block.");
      }
      CacheSyncService.onConnectionGraphMutated(userId);
      setSafetySelection(null);
      toast.success(`${profile?.displayName || "This person"} has been blocked.`);
      setViewerReloadToken((value) => value + 1);
    } catch (reason) {
      toast.error(oneLocationErrorMessage(reason, "Could not block this person. Try again."));
    } finally {
      setBlockingUser(false);
    }
  };

  const allGrants = useMemo(() => viewerProfile?.grants || [], [viewerProfile?.grants]);

  const sharedCardItems = useMemo<SharedWithMeCardItem[]>(() => allGrants.map((grant, index) => {
    const history = viewerProfile?.requestHistory.find((item) => item.requestId === grant.requestId);
    const declared = String(history?.sensitivity ?? "").toLowerCase();
    const iso = (ms: number | null | undefined) =>
      typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
    return {
      key: grant.requestId || grant.scopeRef || `shared-${index}`,
      grantRef: grant.requestId,
      bundleId: grant.bundleId || history?.bundleId || null,
      requestId: grant.requestId,
      label: humanSharedLabel(grant.label) ?? "Shared information",
      sensitivity: declared === "standard" ? "standard" : declared ? "sensitive" : null,
      domain: grant.domain,
      fieldOutline: [],
      sharedAt: iso(grant.issuedAt),
      accessEndsAt: iso(grant.expiresAt),
      purpose: history?.purpose?.trim() || null,
      status: "granted",
      ...(typeof grant.exportRevision === "number" ? { exportRevision: grant.exportRevision } : {}),
    };
  }), [allGrants, viewerProfile?.requestHistory]);

  const sharedLabels = viewerProfile
    ? sharedCardItems.map((item) => item.label)
    : saved?.sharedLabels.map((label) => humanSharedLabel(label) ?? "Shared information");
  const sharedPerson = useMemo(
    () => ({
      personRef: viewerProfile?.personRef ?? resolvedPersonRef,
      displayName: viewerProfile?.displayName ?? profile?.displayName ?? "Hussh member",
      photoUrl: viewerProfile?.photoUrl ?? profile?.photoUrl ?? null,
    }),
    [profile?.displayName, profile?.photoUrl, resolvedPersonRef, viewerProfile?.displayName, viewerProfile?.personRef, viewerProfile?.photoUrl],
  );
  const sharedModel = useSharedWithYouCardModel({
    person: sharedPerson,
    items: sharedCardItems,
    active: Boolean(viewerProfile && sharedCardItems.length > 0),
  });

  const cancelInformationRequest = async (bundleId: string) => {
    if (!user || !userId || !vaultOwnerToken) {
      toast.error("Unlock your vault to cancel this request.");
      return;
    }
    setCancellingBundleId(bundleId);
    try {
      await PersonProfileService.cancelInformationRequest({ bundleId, vaultOwnerToken });
      CacheSyncService.onConsentMutated(userId);
      setBundleDetailsState((current) => ({ ...current, details: Object.fromEntries(
        Object.entries(current.details).filter(([id]) => id !== bundleId),
      ) }));
      setViewerReloadToken((value) => value + 1);
      toast.success("Information request cancelled");
    } catch (reason) {
      toast.error(oneLocationErrorMessage(reason, "The request could not be cancelled. Try again."));
    } finally {
      setCancellingBundleId(null);
    }
  };

  useLocalOnboardingActionHandler("people.profile.connect", async () => ({
    status: (await updateRelationship("connect")) ? "succeeded" : "failed",
    summary: "Connection request processing finished.",
  }), { enabled: viewerProfile?.relationship.status === "none" });
  useLocalOnboardingActionHandler("people.profile.cancel_connection_request", async () => ({
    status: (await updateRelationship("cancel")) ? "succeeded" : "failed",
    summary: "Connection request cancellation finished.",
  }), { enabled: viewerProfile?.relationship.status === "pending_outgoing" });
  useLocalOnboardingActionHandler("people.profile.remove_connection", async (_slots, context) => {
    const displayName = profile?.displayName || "this person";
    if (!context?.directiveId && !context?.humanConfirmationToken) {
      return {
        status: "blocked" as const,
        summary: `Removing your connection with ${displayName} needs a confirmation.`,
        data: {
          [VOICE_CONFIRM_DATA_KEY]: {
            actionId: "people.profile.remove_connection",
            slots: {},
            prompt: `Remove your connection with ${displayName}?`,
            subject: { name: displayName, detail: null },
            consequence:
              "Ends the connection with this person. Existing consent remains governed separately.",
            confirmLabel: "Remove",
          },
        },
      };
    }
    return {
      status: (await updateRelationship("remove")) ? "succeeded" : "failed",
      summary: "Connection removal finished.",
    };
  }, { enabled: viewerProfile?.relationship.status === "connected" });
  useLocalOnboardingActionHandler("people.profile.review_information_request", async () => {
    return openRequestReview()
      ? { status: "succeeded", summary: "Information request review opened." }
      : { status: "blocked", summary: "The request review is not ready yet." };
  }, { enabled: Boolean(viewerProfile) });
  useLocalOnboardingActionHandler("people.profile.manage_consent", async () => {
    router.push(personAccessHref(profile?.displayName, pathname));
    return { status: "started", summary: "Opening access for this person." };
  }, { enabled: Boolean(viewerProfile) });
  const packets = usePersonProfilePackets({ signedIn: Boolean(user), personRef: resolvedPersonRef,
    ownerName: profile?.displayName || "this person", relationship: relationship?.status,
    privateCatalog: viewerProfile?.relationship.status === "connected" && isVaultUnlocked && packetCatalogAvailable,
    connecting: relationshipBusy, onConnect: async () => { setConnectConfirmOpen(true); }, onUnlock: () => setShowUnlockDialog(true) });

  const surfaceActions = useMemo(() => {
    if (!viewerProfile) return [];
    const actions = [
      {
        id: "manage-consent",
        label: "Manage consent",
        actionId: "people.profile.manage_consent",
        purpose: "Review access independently from the social connection.",
      },
      {
        id: "review-information-request",
        label: "Review information request",
        actionId: "people.profile.review_information_request",
        purpose: "Review what you chose before asking for it.",
      },
    ];
    if (viewerProfile.relationship.status === "none") {
      actions.push({ id: "connect", label: "Connect", actionId: "people.profile.connect", purpose: "Send a separate social connection request." });
    } else if (viewerProfile.relationship.status === "pending_outgoing") {
      actions.push({ id: "cancel-connection", label: "Cancel request", actionId: "people.profile.cancel_connection_request", purpose: "Withdraw the pending social connection request." });
    } else if (viewerProfile.relationship.status === "connected") {
      actions.push({ id: "request-card", label: "Request cards", actionId: "people.profile.request_card", purpose: "Review a request for this person to choose and share a card." });
      actions.push({ id: "remove-connection", label: "Remove connection", actionId: "people.profile.remove_connection", purpose: "End the social connection without silently changing consent." });
    }
    return actions;
  }, [viewerProfile]);

  usePublishVoiceSurfaceMetadata(
    profile && viewerProfile && !embedded
      ? {
          screenId: "one_person_profile",
          title: "Person profile",
          purpose: "Review a person's relationship, requestable information, shared access, and request history.",
          primaryEntity: null,
          spokenSubject: null,
          sections: [
            { id: "shared", title: "Shared with you", summary: `${viewerProfile.grants.length} active` },
            { id: "requestable", title: "Available to request", summary: `${viewerProfile.scopeCatalog?.totalCount ?? viewerProfile.requestableScopes.length} items you can ask for` },
            { id: "history", title: "Request history", summary: `${historyGroups.length} ${historyGroups.length === 1 ? "request" : "requests"}` },
          ],
          actions: surfaceActions,
          availableActions: surfaceActions.flatMap((action) => action.actionId ? [action.actionId] : []),
          screenMetadata: {
            profile_reference_present: true,
            relationship_state: viewerProfile.relationship.status,
            selected_scope_count: selectedScopeRefs.size,
          },
        }
      : null,
    { role: embedded ? "interaction_layer" : "route", routeKey: embedded ? undefined : "/people/[personRef]" },
  );

  usePublishVoiceSurfaceMetadata(
    profile && reviewOpen
      ? {
          screenId: "one_person_profile",
          title: "Review information request",
          interactionLayer: {
            schemaVersion: "voice_interaction_layer.v1",
            id: "person_information_request_review",
            kind: "information_request_review",
            modality: "modal",
            lifecycle: "open",
            dismissible: true,
            dismissActionId: null,
            visibleActionIds: [],
            visibleControlIds: ["person-profile-request-confirm", "person-profile-request-cancel"],
            options: [],
            returnFocusControlId: "person-profile-review-information",
            blocksUnderlyingActions: true,
            agentContinuity: "suppressed",
          },
        }
      : null,
    { role: "interaction_layer", routeKey: embedded ? undefined : "/people/[personRef]" },
  );

  if (!profile) {
    return (
      <AppPageShell
        as={embedded ? "div" : "main"}
        className={embedded ? "!p-0" : undefined}
        width="agent"
        fitContent
        nativeTest={{
          routeId: "/people/[personRef]",
          marker: "native-route-person-profile",
          authState: "public",
          dataState: nativeTestDataState,
        }}
      >
        <div
          className={embedded ? "flex flex-col items-start gap-2" : "flex min-h-[50vh] flex-col items-center justify-center gap-2"}
          data-native-route="native-route-person-profile"
        >
          <p className="text-one-body text-muted-foreground" role={publicProfileUnavailable ? "alert" : "status"}>
            {publicProfileUnavailable ? "This profile is unavailable." : "Loading profile…"}
          </p>
          {publicProfileUnavailable && !profileMissing ? <Button type="button" variant="none" onClick={() => setPublicReloadToken((value) => value + 1)}>Try again</Button> : null}
        </div>
      </AppPageShell>
    );
  }

  return (
    <AppPageShell
      as={embedded ? "div" : "main"}
      className={embedded ? "!p-0" : undefined}
      width="agent"
      fitContent
      nativeTest={{
        routeId: "/people/[personRef]",
        marker: "native-route-person-profile",
        authState: "public",
        dataState: nativeTestDataState,
      }}
    >
      <div className={cn(styles.page, embedded && "!pb-0")} data-calendar-profile={calendarPresentation || undefined} data-native-route="native-route-person-profile">
        <PersonProfileHero
          profile={profile}
          network={<PersonNetworkSummary personRef={resolvedPersonRef} onReady={markNetworkReady} />}
          shareOnly={!viewerProfile}
          status={relationship?.status === "connected" && viewerProfile?.relationship.status === "connected" ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <ShellActionSurface variant="pill" className={styles.connectionMenu} data-profile-role="action" aria-label="Connected, connection options">
                  Connected
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                </ShellActionSurface>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem variant="destructive" className="text-one-label [@media(max-width:767px),(any-pointer:coarse)]:min-h-11" disabled={relationshipBusy} onSelect={() => void updateRelationship("remove")} data-voice-control-id="person-profile-remove-connection">
                  Remove connection
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" className="text-one-label [@media(max-width:767px),(any-pointer:coarse)]:min-h-11" disabled={blockingUser} onSelect={() => setSafetySelection({ target: safetyTarget, action: "block" })} data-testid="person-profile-block-user">
                  Block user
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : relationship ? (
            <>
              <StatusPill className={styles.status} tone={relationship.status === "connected" ? "ready" : "neutral"}>
                {personStatusLabel(relationship.status)}
              </StatusPill>
              {user && incomingRequestId ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" variant="plain" size="icon-touch" aria-label="Safety and profile options" data-testid="person-profile-safety-menu">
                      <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem variant="destructive" className="text-one-label [@media(max-width:767px),(any-pointer:coarse)]:min-h-11" disabled={blockingUser} onSelect={() => setSafetySelection({ target: safetyTarget, action: "block" })} data-testid="person-profile-block-user">
                      Block user
                    </DropdownMenuItem>
                    <DropdownMenuItem className="text-one-label [@media(max-width:767px),(any-pointer:coarse)]:min-h-11" onSelect={() => setSafetySelection({ target: safetyTarget, action: "report" })} data-testid="person-profile-report-user">
                      Report user
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </>
          ) : saved && !viewerProfile ? (
            <StatusPill className={styles.status} tone="neutral">{saved.statusLabel}</StatusPill>
          ) : user ? <span role="status" className="text-sm text-muted-foreground">Checking connection…</span> : null}
          contacts={<>
            {viewerProfile?.relationship.status === "connected" && viewerProfile.contactEmail ? (
            <a href={`mailto:${viewerProfile.contactEmail}`}>
              <Mail aria-hidden="true" /><span dir="auto">{viewerProfile.contactEmail}</span>
            </a>
          ) : null}
          {viewerProfile?.relationship.status === "connected" && /^\+[1-9][0-9]{1,14}$/.test(viewerProfile.contactPhoneNumber ?? "") ? (
            <a href={`tel:${viewerProfile.contactPhoneNumber}`}>
              <Phone aria-hidden="true" /><span dir="auto">{viewerProfile.contactPhoneNumber}</span>
            </a>
          ) : null}
          </>}
          primaryActions={<>
            {Boolean(profile.advisorDetails || /advisor|ria/i.test(profile.verifiedRole ?? "")) && !embedded ? (
              <Button
                type="button"
                size="prominent"
                variant="blue-gradient"
                effect="fill"
                className="h-[50px] min-h-[50px]"
                data-testid="person-profile-request-portfolio-review"
                onClick={() => router.push(`${ROUTES.KAI_PORTFOLIO_ANALYSIS}?focus=advisors`)}
              >
                <ShieldCheck className="size-5" aria-hidden="true" />
                Request portfolio review
              </Button>
            ) : null}
            {canRequest && !embedded ? (
              <Button type="button" size="prominent" variant="blue-gradient" effect="fill"
                className="h-[50px] min-h-[50px]"
                onClick={() => void navigateDirectMessage(router, { personRef: resolvedPersonRef })}>
                <MessageCircle className="size-5" aria-hidden="true" />
                Message
              </Button>
            ) : null}
            {viewerProfile ? (
              <Button type="button" size="standard" variant={canRequest && !embedded ? "none" : "blue-gradient"}
                effect={canRequest && !embedded ? "fade" : "fill"} className="min-h-11" aria-label="Browse available information" onClick={() => availableSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}>
                <FileText className="h-5 w-5" aria-hidden="true" />
                Browse
              </Button>
            ) : null}
            <Button
              type="button"
              size="compact"
              variant="none"
              effect="fade"
              className={styles.share}
              ref={requestScopeReturnFocusRef}
              aria-label="Share profile"
              onClick={() => {
                void copyToClipboard(new URL(buildPersonProfileRoute(resolvedPersonRef), window.location.origin).href)
                  .then((copied) => {
                    if (copied) toast.success("Profile link copied");
                    else toast.error("Could not copy the profile link. Try again.");
                  });
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Share2 className="h-5 w-5" aria-hidden="true" />
                <span>Share</span>
              </span>
            </Button>
          </>}
          tasks={user ? (
              <>
                  <DocumentRequestButton
                    returnFocusRef={requestScopeReturnFocusRef}
                    key={`files:${userId}:${resolvedPersonRef}`}
                    canRequest={canRequest}
                    showTrigger={showRequestActions}
                    availability={connectorFeatures.availability}
                    onAvailabilityRetry={connectorFeatures.retry}
                    personRef={resolvedPersonRef}
                    personName={profile.displayName || "this person"}
                    renderTrigger={(label) => actionCardContent(label, label === "Request files" ? FileText : MessageCircle, label === "Request files" ? "blue" : "pink")}
                  />
                {/* Stay mounted while authority refreshes so accepted confirmation survives. */}
                <RequestScopeButton
                  key={`question:${userId}:${resolvedPersonRef}`}
                  personRef={resolvedPersonRef}
                  personName={profile.displayName || "this person"}
                  canRequest={canRequest}
                  showTrigger={showRequestActions}
                  returnFocusRef={requestScopeReturnFocusRef}
                  renderTrigger={(label) => actionCardContent(label, ShieldCheck, "lilac")}
                />
                  <RequestCardsButton
                    returnFocusRef={requestScopeReturnFocusRef}
                    key={`card:${userId}:${resolvedPersonRef}`}
                    personRef={resolvedPersonRef}
                    personName={profile.displayName || "this person"}
                    canRequest={canRequest}
                    showTrigger={showRequestActions}
                    renderTrigger={(label) => actionCardContent(label, CreditCard, "amber")}
                  />
              </>
            ) : null}
          footer={<>
            {viewerProfile ? (
              <>
                <Button type="button" size="compact" variant="none" effect="fade" className={styles.manage} data-voice-control-id="person-profile-manage-consent" onClick={() => router.push(personAccessHref(profile.displayName, pathname))}>
                  <Settings className="h-5 w-5" aria-hidden="true" />
                  <span>Manage access</span>
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </Button>
                {viewerProfile.relationship.status === "none" ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="blue-gradient"
                    effect="fill"
                    disabled={relationshipBusy}
                    onClick={() => setConnectConfirmOpen(true)}
                    data-voice-control-id="person-profile-connect"
                    className={styles.relationship}
                  >
                    Connect
                  </Button>
                ) : null}
                {viewerProfile.relationship.status === "pending_outgoing" ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="none"
                    effect="fade"
                    disabled={relationshipBusy}
                    onClick={() => void updateRelationship("cancel")}
                    data-voice-control-id="person-profile-cancel-connection"
                    className={styles.relationship}
                  >
                    Cancel request
                  </Button>
                ) : null}
                {incomingRequestId ? (
                  <>
                    <Button
                      type="button"
                      size="compact"
                      variant="blue-gradient"
                      effect="fill"
                      disabled={relationshipBusy}
                      onClick={() => void updateRelationship("accept")}
                      data-testid="person-profile-accept-connection"
                      className={styles.relationship}
                    >
                      Accept
                    </Button>
                    <Button
                      type="button"
                      size="compact"
                      variant="none"
                      effect="fade"
                      disabled={relationshipBusy}
                      onClick={() => void updateRelationship("decline")}
                      data-testid="person-profile-decline-connection"
                      className={styles.relationship}
                    >
                      Decline
                    </Button>
                  </>
                ) : null}
              </>
            ) : null}
          </>}
        />

        {packets.content}

        <Dialog open={connectConfirmOpen} onOpenChange={setConnectConfirmOpen}>
          <DialogContent className="sm:max-w-md" data-testid="person-profile-connect-confirm-dialog">
            <DialogHeader className="pr-8 text-left">
              <DialogTitle className="[overflow-wrap:anywhere]">Review connection request</DialogTitle>
              <DialogDescription>
                Confirm before sending a connection request to{" "}
                <strong>{profile.displayName || "this person"}</strong>.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>
                Sending this request shares only your profile name so you can connect. Your
                portfolio and private vault records are never shared unless you separately review
                and approve sharing them.
              </p>
              <button
                type="button"
                aria-expanded={connectPrivacyDetailsOpen}
                data-testid="person-profile-privacy-answer-toggle"
                onClick={() => setConnectPrivacyDetailsOpen((open) => !open)}
                className="inline-flex min-h-11 items-center text-left text-[12px] font-medium text-[color:var(--app-accent)] underline underline-offset-4 hover:opacity-85"
              >
                What will {profile.displayName || "this person"} see?
              </button>
              {connectPrivacyDetailsOpen ? (
                <p
                  data-testid="person-profile-privacy-answer-body"
                  className="rounded-xl border border-border/60 bg-muted/40 px-3 py-2 text-[12px] leading-relaxed text-muted-foreground"
                >
                  {profile.displayName || "This person"} will see your display name, profile photo,
                  and that you requested to connect. Nothing private (mail, calendar, location, or
                  vault files) is shared unless you approve it later.
                </p>
              ) : null}
              {relationshipBusy ? (
                <p role="status" className="text-[12px] text-muted-foreground">
                  Sending your connection request…
                </p>
              ) : null}
            </div>
            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                type="button"
                variant="none"
                effect="fade"
                size="compact"
                onClick={() => setConnectConfirmOpen(false)}
              >
                Don&apos;t send
              </Button>
              <Button
                type="button"
                variant="blue-gradient"
                effect="fill"
                size="compact"
                disabled={relationshipBusy}
                data-testid="person-profile-connect-confirm-send"
                onClick={() => {
                  setConnectConfirmOpen(false);
                  void updateRelationship("connect");
                }}
              >
                Send request
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={selectedSafetyAction === "block"} onOpenChange={open => { if (!open) setSafetySelection(null); }}>
          <DialogContent className="sm:max-w-md" data-testid="person-profile-block-confirm-dialog">
            <DialogHeader className="pr-8 text-left">
              <DialogTitle>Block {profile.displayName || "this person"}?</DialogTitle>
              <DialogDescription>
                {incomingRequestId
                  ? "Blocking declines this request and stops new connection requests from this account."
                  : "Blocking stops new messages between you in direct chats and shared Circles. History and location sharing stay unchanged."}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="gap-2 sm:gap-2">
              <Button type="button" variant="none" effect="fade" size="compact" disabled={blockingUser} onClick={() => setSafetySelection(null)}>
                Cancel
              </Button>
              <Button type="button" variant="destructive" size="compact" disabled={blockingUser || !canBlockPerson} data-testid="person-profile-block-confirm" onClick={() => void handleBlockPerson()}>
                {blockingUser ? "Blocking…" : "Block"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={selectedSafetyAction === "report"} onOpenChange={open => { if (!open) setSafetySelection(null); }}>
          <DialogContent className="sm:max-w-md" data-testid="person-profile-report-dialog">
            <DialogHeader className="pr-8 text-left">
              <DialogTitle>Report {profile.displayName || "user"}</DialogTitle>
              <DialogDescription>
                Choose a reason. Reporting notifies Hussh, declines their request and blocks this account.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              {(
                [
                  ["spam", "Spam or unsolicited messages"],
                  ["impersonation", "Impersonation or fake identity"],
                  ["harassment", "Harassment or abusive behavior"],
                ] as const
              ).map(([value, label]) => (
                <label key={value} className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-border/60 px-3 text-sm">
                  <input type="radio" name="report-reason" checked={reportReason === value} onChange={() => setReportReason(value)} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            <DialogFooter className="gap-2 sm:gap-2">
              <Button type="button" variant="none" effect="fade" size="compact" onClick={() => setSafetySelection(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="blue-gradient"
                effect="fill"
                size="compact"
                data-testid="person-profile-report-submit"
                disabled={reportingUser || !incomingRequestId}
                onClick={() => void handleReportPerson()}
              >
                {reportingUser ? "Submitting…" : "Submit report"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {!user && !authLoading ? (
          <SectionCard className={styles.signIn}>
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="font-semibold">Connect through Hussh</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Sign in to see requestable information and consented access.
                </p>
              </div>
              <Button asChild size="compact" variant="blue-gradient" effect="fill">
                <Link href="/login">Sign in</Link>
              </Button>
            </div>
          </SectionCard>
        ) : null}

        {displayViewerProfile && viewerUnavailable ? <div role="status" className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
          <span>Showing saved details. Couldn&rsquo;t refresh.</span>
          <Button type="button" variant="none" size="compact" onClick={() => setViewerReloadToken((value) => value + 1)}>Try again</Button>
        </div> : null}
        {user && !displayViewerProfile && !viewerUnavailable ? <section aria-label="Loading profile details" aria-busy="true" className="space-y-6">
          {["Shared with you", "Available to request", "Request history"].map((label) => <div key={label} className={styles.section}>
            <h2 className={styles.heading}>{label}</h2><Skeleton className="h-20 w-full rounded-2xl" />
          </div>)}
        </section> : null}
        {displayViewerProfile ? (
          <>
            <section
              id="shared-with-you"
              aria-labelledby="shared-with-you-heading"
              className={styles.section}
              ref={sharedSectionRef}
            >
              <h2 id="shared-with-you-heading" className={styles.heading}>Shared with you</h2>
              <p className="sr-only">End-to-end encrypted information shared with your account, opened on this device only.</p>

              {!sharedLabels ? <p role="status" className="text-sm text-muted-foreground">Checking shared information…</p> : sharedLabels.length ? (
                <SettingsGroup density="compact" separatorInset>
                  <SettingsRow
                    density="compact"
                    testId="person-profile-shared-summary-row"
                    ariaLabel="Open shared information"
                    title={sharedLabels.length === 1 ? "1 item shared" : `${sharedLabels.length} items shared`}
                    description={joinInformationLabels(sharedLabels, 2)}
                    disabled={!viewerProfile}
                    chevron
                    onClick={() => {
                      if (!isVaultUnlocked) {
                        pendingUnlockIntentRef.current = "shared";
                        setShowUnlockDialog(true);
                        return;
                      }
                      setSharedSheetOpen(true);
                    }}
                    trailing={
                      <StatusPill tone={sharedModel.status === "locked" ? "neutral" : "ready"}>
                        {sharedModel.status === "locked" ? "Locked" : "Shared"}
                      </StatusPill>
                    }
                  />
                </SettingsGroup>
              ) : (
                <SectionCard className={styles.empty}>
                  <span className={styles.emptyIcon} aria-hidden="true"><LockKeyhole /></span>
                  <p className="text-one-body text-muted-foreground">Nothing shared yet</p>
                  <p className="sr-only">Information this person shares with you appears here.</p>
                </SectionCard>
              )}
            </section>

            <section
              aria-labelledby="available-to-request"
              className={`${styles.section} ${styles.available}`}
              ref={availableSectionRef}
              data-testid="person-profile-available"
            >
              <h2 id="available-to-request" className={styles.heading}>Available to request</h2>
              <p className="text-[12px] text-muted-foreground" data-testid="person-profile-available-explainer">
                Needs {profile.displayName || "their"} approval first. Paid items are only charged if they accept.
              </p>
              <fieldset disabled={!viewerProfile} className="min-w-0">
              <ConsentScopeNestedList
                items={scopeItems}
                renderDomainLeading={renderCategoryIcon}
                renderItemLeading={renderScopeItemIcon}
                searchPlaceholder="Search categories"
                showDomainFilter
                categorySelectionInDetail
                rootLabel="All"
                emptyText="Nothing available yet."
                testIdPrefix="person-profile-scope"
                selection={{
                  selectedIds: selectedScopeRefs,
                  grantedIds: grantedScopeRefs,
                  pendingIds: pendingScopeRefs,
                  onToggleMany: (ids, select) =>
                    setSelectedScopeRefs((current) => toggleRequestScopes(
                      allScopes, current, ids.filter((id) => !lockedScopeRefs.has(id)), select,
                    )),
                }}
              />
              </fieldset>
              {displayViewerProfile.scopeCatalog?.hasMore ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <p className="text-muted-foreground">{allScopes.length} of {displayViewerProfile.scopeCatalog.totalCount} loaded. Search covers loaded items.</p>
                  <Button type="button" size="compact" variant="none" effect="fade" disabled={!viewerProfile || catalogLoading}
                    onClick={() => void loadMoreScopes()}>
                    {catalogLoading ? "Loading more…" : catalogError ? "Try again" : "Load more"}
                  </Button>
                </div>
              ) : null}
              {allScopes.length ? (
                <div className={styles.review}>
                  <Button
                    type="button"
                    size="compact"
                    variant="blue-gradient"
                    effect="fill"
                    disabled={!viewerProfile || !selectedScopes.length}
                    onClick={openRequestReview}
                    data-voice-control-id="person-profile-review-information"
                  >
                    Review request{selectedScopes.length ? ` (${selectedScopes.length})` : ""}
                  </Button>
                </div>
              ) : null}
            </section>

            <section aria-labelledby="request-history" className={`${styles.section} ${styles.history}`}>
              <h2 id="request-history" className={styles.heading}>Request history</h2>
              {currentHistory?.failed ? (
                <p role="status" className="text-sm text-muted-foreground">Couldn&rsquo;t load older requests. Showing recent ones.</p>
              ) : null}
              {historyGroups.length ? (() => {
                const latestGroup = visibleHistoryGroups[0] ?? historyGroups[0]!;
                const latestDetails = bundleDetails[latestGroup.bundleId];
                const latestStatusItems =
                  latestDetails?.items ??
                  (latestGroup.items.length === latestGroup.itemCount ? latestGroup.items : []);
                const latestGrantedCount = latestStatusItems.filter((item) => item.status === "granted").length;
                const latestStatuses = new Set(latestStatusItems.map((item) => item.status));
                const latestStatusLabel = !latestStatusItems.length
                  ? latestGroup.cancelled
                    ? "Withdrawn"
                    : "Check status"
                  : latestStatuses.size === 1
                    ? historyStatusLabel(latestStatusItems[0]!.status)
                    : `${latestGrantedCount} of ${latestGroup.itemCount} shared`;
                const latestTitle = historyTitle(
                  latestStatusItems.length
                    ? latestStatusItems.map((item) => item.label)
                    : latestGroup.first
                      ? [latestGroup.first.label]
                      : [],
                  latestGroup.itemCount,
                  latestGroup.itemLabels,
                );
                const latestWhen = formatRequestedAt(latestGroup.createdAt);
                const totalRequestsCount = historyGroups.length;
                return (
                  <SettingsGroup density="compact" separatorInset>
                    <SettingsRow
                      density="compact"
                      testId="person-profile-history-summary-row"
                      ariaLabel="Open request history"
                      title={totalRequestsCount === 1 ? "1 request" : `${totalRequestsCount} requests`}
                      description={[`Latest: ${latestTitle}`, latestWhen].filter(Boolean).join(" · ")}
                      chevron
                      disabled={!viewerProfile}
                      onClick={() => setHistorySheetOpen(true)}
                      trailing={
                        <StatusPill
                          tone={
                            latestStatusItems.length === latestGroup.itemCount &&
                            latestGrantedCount === latestGroup.itemCount &&
                            latestGroup.itemCount > 0
                              ? "ready"
                              : "neutral"
                          }
                        >
                          {latestStatusLabel}
                        </StatusPill>
                      }
                    />
                  </SettingsGroup>
                );
              })() : (
                <SectionCard className={styles.empty}>
                  <span className={styles.emptyIcon} aria-hidden="true"><FileText /></span>
                  <p className="text-one-body text-muted-foreground">No requests yet</p>
                </SectionCard>
              )}
            </section>
          </>
        ) : viewerUnavailable && user ? (
          <SectionCard className={styles.signIn}>
            <div role="alert" className="flex flex-col items-center justify-center space-y-2">
              <p className="text-sm font-semibold text-foreground">
                Couldn&rsquo;t load your connection with {profile.displayName}.
              </p>
              <p className="sr-only">
                Your connection status, what you can request, and anything shared with you will appear here once this loads.
              </p>
              <Button
                type="button"
                size="compact"
                variant="none"
                effect="fade"
                onClick={() => setViewerReloadToken((token) => token + 1)}
              >
                Try again
              </Button>
            </div>
          </SectionCard>
        ) : null}
      </div>
      <Dialog modal open={reviewOpen} onOpenChange={setReviewOpen}>
        <DialogContent
          className="consent-presentation-surface w-[calc(100%-2rem)] max-w-[30rem] max-h-[min(32rem,calc(100dvh-2rem-var(--app-safe-area-top-effective,0px)-env(safe-area-inset-bottom,0px)))] gap-3 overflow-hidden p-4 sm:max-w-[30rem]"
        >
          <DialogHeader className="shrink-0 pr-8 text-left">
            <DialogTitle className="[overflow-wrap:anywhere]">Request information from {profile.displayName}</DialogTitle>
            <DialogDescription>
              They&rsquo;ll see what you request, why, and for how long.
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain pr-1">
            <InformationRequestReviewFields scopes={selectedScopes} purpose={purpose} durationHours={durationHours}
              onPurposeChange={setPurpose} onDurationChange={setDurationHours} disabled={requesting}
              personRef={resolvedPersonRef} onPriceChange={setRequestPrice} />
            {request.error ? <p role="alert" className="text-sm text-destructive">{request.error}</p> : null}
            {!viewerProfile ? <div role="status" className="text-sm text-muted-foreground">
              {viewerUnavailable ? <>Connection details could not refresh. Your review is kept. <Button type="button" size="compact" variant="none" data-consent-quiet-action="true" onClick={() => setViewerReloadToken((value) => value + 1)}>Try again</Button></> : "Checking connection. Your review is kept."}
            </div> : null}
          </div>
          <DialogFooter className="shrink-0 flex-row items-center justify-end border-t border-border/60 pt-3">
            <Button type="button" variant="none" effect="fade" data-consent-quiet-action="true" data-consent-action-context="task" data-voice-control-id="person-profile-request-cancel" onClick={() => setReviewOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="blue-gradient"
              effect="fill"
              disabled={!requestPrice || requestPrice.shortfallCoins > 0 || !viewerProfile || requesting || purpose.trim().length < 8 || !selectedScopes.length || selectedScopes.length > 50 || !request.available}
              onClick={() => void submitRequest()}
              data-voice-control-id="person-profile-request-confirm"
            >
              {requesting ? "Sending…" : "Send request"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <PersonSharedWithYouSheet
        open={sharedSheetOpen && sharedCardItems.length > 0}
        onOpenChange={setSharedSheetOpen}
        person={sharedPerson}
        items={sharedCardItems}
        model={sharedModel}
        onUnlock={
          user
            ? () => {
                pendingUnlockIntentRef.current = "shared";
                setShowUnlockDialog(true);
              }
            : undefined
        }
        backPathname={pathname ?? buildPersonProfileRoute(resolvedPersonRef)}
      />
      <PersonRequestHistorySheet
        open={historySheetOpen}
        onOpenChange={setHistorySheetOpen}
        personName={profile.displayName || "this person"}
        returnFromPath={buildPersonProfileRoute(resolvedPersonRef)}
        backPathname={pathname ?? buildPersonProfileRoute(resolvedPersonRef)}
        onLoadBundleDetails={(bundleId) => void loadBundleDetails(bundleId)}
        onCancelBundle={(bundleId) => void cancelInformationRequest(bundleId)}
        bundles={visibleHistoryGroups.map<PersonHistoryBundleSummary>(
          ({
            bundleId,
            first,
            items,
            itemCount,
            itemLabels,
            durationSeconds,
            cancelled,
            purpose: requestPurpose,
            createdAt,
          }) => {
            const details = bundleDetails[bundleId];
            const statusItems = details?.items ?? (items.length === itemCount ? items : []);
            const statuses = new Set(statusItems.map((item) => item.status));
            const grantedCount = statusItems.filter((item) => item.status === "granted").length;
            const hasPending = statusItems.some((item) => item.status === "pending");
            const singleStatus =
              statuses.size === 1 ? statusItems[0]!.status : cancelled ? "cancelled" : null;
            const statusLabel = !statusItems.length
              ? cancelled
                ? "Withdrawn"
                : "Check status"
              : statuses.size === 1
                ? historyStatusLabel(statusItems[0]!.status)
                : `${grantedCount} of ${itemCount} shared`;
            const title = historyTitle(
              statusItems.length
                ? statusItems.map((item) => item.label)
                : first
                  ? [first.label]
                  : [],
              itemCount,
              itemLabels,
            );
            const createdLabel = formatRequestedAt(createdAt);
            const primaryRequestId =
              statusItems.find((item) => /^[A-Za-z0-9_-]{1,128}$/.test(item.requestId))
                ?.requestId ??
              (first && /^[A-Za-z0-9_-]{1,128}$/.test(first.requestId) ? first.requestId : null);
            const consentTab = hasPending
              ? "pending"
              : grantedCount > 0
                ? "active"
                : "previous";
            return {
              bundleId,
              title,
              subtitle: requestPurpose,
              meta: createdLabel ? `Latest ${createdLabel}` : null,
              statusLabel,
              statusTone:
                statusItems.length === itemCount && grantedCount === itemCount && itemCount > 0
                  ? "ready"
                  : "neutral",
              consentTab,
              primaryRequestId,
              hasPending,
              detailsLoaded: Boolean(details),
              loadingDetails: loadingBundleId === bundleId,
              cancelling: cancellingBundleId === bundleId,
              events: buildPersonRequestTrailEvents({
                bundleId,
                details,
                singleStatus,
                itemCount,
                durationSeconds,
                createdAt,
              }),
            };
          },
        )}
        pagination={
          currentHistory?.result?.nextCursor ||
          historyPage > 1 ||
          (!currentHistory?.result && recentHistoryGroups.length > 8) ? (
            <div className={styles.pagination}>
              <Button
                type="button"
                size="compact"
                variant="none"
                effect="fade"
                disabled={visibleHistoryPage <= 1}
                onClick={() => setHistoryPage((page) => Math.max(1, page - 1))}
              >
                Previous
              </Button>
              <span className="text-muted-foreground">
                {currentHistory?.result
                  ? `Page ${visibleHistoryPage}`
                  : `${visibleHistoryPage} of ${historyPageCount}`}
              </span>
              <Button
                type="button"
                size="compact"
                variant="none"
                effect="fade"
                disabled={
                  currentHistory?.result
                    ? !currentHistory.result.nextCursor
                    : visibleHistoryPage >= historyPageCount
                }
                onClick={() => {
                  if (currentHistory?.result?.nextCursor) {
                    setHistoryCursors((cursors) => [
                      ...cursors.slice(0, historyPage),
                      currentHistory.result!.nextCursor,
                    ]);
                  }
                  setHistoryPage((page) => page + 1);
                }}
              >
                Next
              </Button>
            </div>
          ) : undefined
        }
      />
      {user ? (
        <VaultUnlockDialog
          user={user}
          open={showUnlockDialog}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) pendingUnlockIntentRef.current = null;
            setShowUnlockDialog(nextOpen);
          }}
          onSuccess={() => {
            const intent = pendingUnlockIntentRef.current;
            pendingUnlockIntentRef.current = null;
            setShowUnlockDialog(false);
            if (intent === "shared") setSharedSheetOpen(true);
            else if (intent === "review") setReviewOpen(true);
          }}
          title="Unlock your vault"
          description="To view what they shared with you." presentationClassName="consent-presentation-surface"
        />
      ) : null}
    </AppPageShell>
  );
}
