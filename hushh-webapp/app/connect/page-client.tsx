"use client";

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { NativeConnectWorkspace, type NativeConnectModel, type NativeConnectPerson } from "@/components/connect/native-connect-workspace";
import { navigateDirectMessage } from "@/lib/direct-messages/navigate-direct-message";

import { memo, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { VaultContext } from "@/lib/vault/vault-context";
import { useRouter, useSearchParams } from "next/navigation";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import {
  ArrowRight,
  ContactsBookIcon,
  Check,
  ChevronDown,
  Loader2,
  RefreshCw,
  MoreHorizontal,
  Users,
} from "@/components/icons";
import {
  InviteFriendsProfileIcon,
  LockedRowIcon,
  QualifiedRowIcon,
} from "@/components/icons/agents";

import {
  AppPageContentRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { useRetainedTabActive } from "@/components/app-ui/retained-tab-activity-context";
import { NearbyDirectories } from "@/components/connect/nearby-directories";
import { MutualConnectionsList } from "@/components/connect/mutual-connections-list";
import { openPersonProfilePreview, PERSON_PROFILE_PREVIEW_EVENT } from "@/lib/connections/person-profile-preview";
import { getAuthSessionGeneration, snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { markFeedRequestSettled } from "@/lib/feed/settled-requests";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { preloadNetworkDiscovery } from "@/lib/connect/network-page-cache";
import { loadNetworkPreviewList } from "@/components/connect/network-preview-list-loader";
import { readConnectListMemory, saveConnectListMemory, connectListScrollTop, restoreConnectListScroll } from "@/lib/connect/connect-list-memory";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SectionLabel } from "@/components/app-ui/typography";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import {
  SettingsGroup,
  SettingsPresentationProvider,
  SettingsRow,
} from "@/components/app-ui/settings-ui";
import { CONNECT_ROW_ACTION_CLASSNAME, CONNECT_ROW_ACTION_PILL_CLASSNAME } from "@/components/connect/connect-row-action";
import { ConnectCirclesTab } from "@/components/connect/circles/connect-circles-tab";
import {
  ConnectDirectoryPersonRow,
  ConnectPersonRow,
  ConnectPersonRowSkeleton,
  DirectoryMutualLine,
} from "@/components/connect/connect-person-row";
import { ProfilePaneMessageIcon } from "@/components/profile/profile-pane-icons";
import { useLivingConnections } from "@/components/connect/living-connections";
import { CircleDiscoveryCardBody, useCircleDiscoveryCardModel } from "@/components/connect/circle-discovery-card";
import {
  EMPTY_CIRCLES_SNAPSHOT,
  type ConnectCirclesSnapshot,
} from "@/components/connect/circle-discovery";
import { SurfaceStack } from "@/components/app-ui/surfaces";
import { buildInviteToOneShare } from "@/lib/connect/invite-to-one";
import {
  isShareCancellationError,
  ShareUnavailableError,
  shareLink,
} from "@/lib/share/share-link";
import {
  useLocalOnboardingActionHandler,
  type LocalActionPreparer,
} from "@/lib/agent/local-onboarding-actions";
import {
  getAppScrollRoot,
  useScrollReset,
} from "@/lib/navigation/use-scroll-reset";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog";
import { ConnectSearchField, CONNECT_SEARCH_MAX_LENGTH } from "./connect-search-field";
import { CONNECT_SEARCH_PLACEHOLDER } from "./connect-search-layout";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useRequireAuth } from "@/hooks/use-auth";
import { ContactSyncResultsSheet } from "@/components/one-location/contact-sync-results-sheet";
import { ContactDiscoverabilityConsentDialog } from "@/components/connections/contact-discoverability-consent-dialog";
import { useContactSync } from "@/lib/contacts/use-contact-sync";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { isNative } from "@/lib/capacitor/platform";
import { buildConsentCenterHref } from "@/lib/consent/consent-sheet-route";
import {
  buildPersonProfileRoute,
  ROUTES,
} from "@/lib/navigation/routes";
import {
  CONNECT_CONNECTION_VIEW_PARAM,
  CONNECT_CONNECTIONS_LIST_HREF,
  CONNECT_DIRECTORY_PARAM,
  CONNECT_MUTUALS_PARAM,
  connectDirectoryReturnHref,
  connectMutualsHref,
  CONNECT_CIRCLE_ACTION_PARAM,
  CONNECT_CIRCLE_ID_PARAM,
  CONNECT_SEARCH_QUERY_PARAM,
  CONNECT_REVIEW_PERSON_PARAM,
  CONNECT_SURFACE_PARAM,
  connectCircleTaskTitle,
  isFocusedConnectCircleTask,
  readConnectCircleAction,
  readConnectSurface,
  type ConnectSurface,
} from "@/lib/navigation/connect-routes";
import { CONSENT_STATE_CHANGED_EVENT } from "@/lib/consent/consent-events";
import {
  DIRECTORY_PASSIVE_REFRESH_AFTER_MS,
  directoryRetryDelayMs,
  isDirectoryRateLimited,
  readSavedDirectoryFirstPage,
  saveDirectoryFirstPage,
} from "@/lib/connect/directory-first-page-cache";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import {
  CACHE_KEYS,
  CACHE_TTL,
  CacheService,
} from "@/lib/services/cache-service";
import { subscribeToConnectionGraphChanges } from "@/lib/connections/connection-graph-events";
import { usePeriodicTask } from "@/lib/perf/use-periodic-task";
import { useOutgoingRequestResolutionWatch } from "@/lib/connections/use-outgoing-request-resolution-watch";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { Button } from "@hushh/morphy/ui/button";
import { FilterChip, FilterChipRow } from "@hushh/morphy/ui/filter-chip";
import { FlowActionGroup } from "@/components/app-ui/flow-actions";
import {
  ConnectionsService,
  ConnectionsServiceRequestError,
  type ConnectionAudience,
  type ConnectionPage,
  type ConnectionRelationship,
  type ConnectionRequest,
  type ConnectionScopeCatalog,
  type ConnectionSummaryEntry,
  type DirectoryAudience,
  type DirectoryPerson,
} from "@/lib/services/connections-service";
import { DirectMessagesService } from "@/lib/services/direct-messages-service";
import { relationshipCta } from "@/lib/connections/relationship-label";
import { connectPersonName } from "@/lib/connections/person-label";
import { connectUnifiedTabs, TOP_SHELL_TAB_REGISTRY } from "@/lib/navigation/top-shell-tabs";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { beginRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";
import {
  VOICE_CONFIRM_DATA_KEY,
  VOICE_DISAMBIGUATION_DATA_KEY,
} from "@/lib/finance/actions/voice-action-card";
import { getKaiActionById } from "@/lib/finance/actions/finance-action-gateway";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { ConnectionStatusBadges } from "@/components/connections/connection-status-badges";
import {
  CONNECT_DIRECTORY_CONTENT_CLASSNAME,
  CONNECT_PAGER_BUTTON_CLASSNAME,
} from "./connect-search-layout";
import {
  CONNECT_DIRECTORY_MENU_CLASSNAME,
  CONNECT_WEB_DIRECTORY_POPOVER_CLASSNAME,
} from "./connect-surface-layout";
import { cn } from "@/lib/utils";
import styles from "@/components/connect/connect-workspace.module.css";
import { useConnectionSearch } from "@/components/connect/use-connection-search";
import {
  CONNECT_PAGE_CONTENT_CLASSNAME,
  CONNECT_SECTION_HEADING_CLASSNAME,
  CONNECT_SWIPE_CLIP_GUARD_CLASSNAME,
  CONNECT_SWIPE_PANE_INSET_CLASSNAME,
  CONNECT_WRAPPING_TEXT_CLASSNAME,
} from "./connect-surface-layout";

type ConnectTab = "people" | "advisors" | "nearby";
let lastConnectTab: {
  authGeneration: number;
  unlockGeneration: number;
  surface: ConnectSurface;
  view: "connections" | "discover";
  directory: ConnectTab;
} | null = null;

type DirectoryNavigationSnapshot = {
  query: string; tab: ConnectTab; searchFilter: DirectorySearchFilterMode; people: DirectoryPerson[];
  page: number; hasMore: boolean; scrollTop: number;
};

/**
 * "RIAs" rather than "Advisors", which is the plainer word.
 *
 * Around you already owns a sub-tab called Advisors, and both strips are on
 * screen together whenever that tab is open -- two controls with one name, a
 * few pixels apart, meaning different things: every registered adviser on
 * Hussh, and the advisers near this phone right now. The regulatory term is the
 * one thing that cannot be confused with "advisers nearby", and it is the word
 * the people who hold these profiles use for themselves.
 */
/**
 * The route-level axis: the directory hub, or the groups people belong to.
 *
 * Carried in `?tab=` because a circle detail is a place you can be sent, and a
 * hub tab that only exists in `useState` cannot be linked to or returned to.
 */
const CONNECT_SEARCH_QUERY_STORAGE_KEY = "hushh:connect:people-search-query";

// The People search box is local state, not URL state (unlike surface/
// circle flow, which live in the query string) -- typing never adds browser
// history entries. A profile/list return link captures the current query.
// Leaving to a person's detail
// screen and using the shared back control, which remounts this page, used
// to drop it: the box came back empty even though the person had just been
// searching. sessionStorage survives the remount without turning a keystroke
// into a navigable state. Split out as named functions (rather than inline
// in the component) so the storage contract is unit-testable without
// rendering the full page.
export function readStoredConnectSearchQuery(): string {
  if (typeof window === "undefined") return "";
  try {
    return (
      window.sessionStorage.getItem(CONNECT_SEARCH_QUERY_STORAGE_KEY) ?? ""
    );
  } catch {
    return "";
  }
}

export function writeStoredConnectSearchQuery(query: string): void {
  if (typeof window === "undefined") return;
  try {
    if (query) {
      window.sessionStorage.setItem(CONNECT_SEARCH_QUERY_STORAGE_KEY, query);
    } else {
      window.sessionStorage.removeItem(CONNECT_SEARCH_QUERY_STORAGE_KEY);
    }
  } catch {
    // Best-effort: a blocked sessionStorage (private mode) just means the
    // query is not restored later, not a broken search.
  }
}

/**
 * The pinned header: the Connect hub strip, and nothing else.
 *
 * The strip pins to the SOLID edge of the top chrome, not the end of its fade.
 * Pinning to `--top-shell-live-height` left the whole fade tail as dead space
 * above the tabs. On a moving list that space also exposed whichever row was
 * passing underneath, making the navigation look detached from the app bar.
 * `--top-shell-mask-solid-height` follows the same collapse value as the bar,
 * but lets the tab surface itself sit behind the fade so the two read as one
 * continuous piece of chrome.
 *
 * The negative inline margin is what makes the background reach the page
 * gutters. Without it, rows scroll past visibly in the 16-24px either side of a
 * header that is supposed to be covering them.
 *
 * `bg-background`, at full opacity, NOT `bg-background/85`. Fifteen percent of a
 * roster row is still a roster row: names and avatars read straight through the
 * strips at phone width, which is the "list scrolls behind the header" this
 * fixes. The blur went with it -- it has nothing left to blur, and it cost a
 * compositing layer on every scroll frame.
 *
 * Held by e2e/connect-sticky-header.layout.spec.ts.
 */
const CONNECT_STICKY_HEADER_CLASSNAME =
  "flex w-full flex-col gap-2.5 bg-background pb-2";

/**
 * Search bar pinned directly beneath the unified Connect switcher inside the
 * shared layout-level TopBarRouteExtension slot (opaque shell mask above).
 */
const CONNECT_STICKY_SEARCH_CLASSNAME =
  "relative z-10 w-full";

/** Short, unambiguous date in the viewer's local calendar. */
function formatConnectedDate(date: Date): string {
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getMonth()];
  return `${date.getDate()} ${month}`;
}

const CONNECTION_AVATAR_TONES = [
  "bg-[color:var(--app-accent)]",
  "bg-[color:var(--app-purple)]",
  "bg-[color:var(--app-destructive)]",
] as const;

function connectionAvatarTone(userId: string | null | undefined): string {
  const safeId = userId ?? "";
  const hash = [...safeId].reduce((value, char) => (value * 31 + char.charCodeAt(0)) >>> 0, 0);
  return CONNECTION_AVATAR_TONES[hash % CONNECTION_AVATAR_TONES.length] ?? CONNECTION_AVATAR_TONES[0];
}

function countDirectorySearchAlnum(value: string): number {
  return Array.from(value.normalize("NFKC")).filter((char) =>
    /[\p{L}\p{N}]/u.test(char),
  ).length;
}

const CONNECT_TAB_LABEL: Record<ConnectTab, string> = {
  people: "People",
  advisors: "RIAs",
  nearby: "Around you",
};

const CONNECT_SURFACE_TAB_DEFINITION = TOP_SHELL_TAB_REGISTRY.connect;

const CONNECT_DIRECTORY_TABS = (["people", "advisors", "nearby"] as const).map(
  (value) => ({ value, label: CONNECT_TAB_LABEL[value] }),
);

/**
 * Which directory audience each tab pages through.
 *
 * People searches the full directory, including verified RIAs. RIAs narrows
 * that directory on the server before pagination; filtering a rendered page
 * could leave later advisers unreachable.
 */
const CONNECT_TAB_AUDIENCE: Record<ConnectTab, DirectoryAudience> = {
  people: "all",
  advisors: "ria",
  // Around you runs its own directories; the value is never used for it.
  nearby: "all",
};

/**
 * How many directory reads or connection writes may be in flight at once.
 *
 * A bulk action of 10 people is 10 catalog reads and then up to 10 writes, and
 * each write holds a database connection for its whole transaction. The pool is
 * 5 connections with 10 overflow, and production runs a smaller instance than
 * UAT does, so an unbounded Promise.all is the shape that exhausts it. Three at
 * a time keeps the action quick without ever being the reason a request fails.
 */
const CONNECT_REQUEST_CONCURRENCY = 3;

/** Run `task` over `items`, at most `limit` at a time, preserving order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      for (;;) {
        const index = cursor++;
        const item = items[index];
        if (index >= items.length || item === undefined) return;
        results[index] = await task(item, index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/** Fetch one small batch at a time as browsing or search reaches the list end. */
const DEFAULT_PAGE_SIZE = 20;
const CONNECT_INLINE_BUTTON_CLASSNAME =
  "ui-text-compact-button-label h-11 min-h-11 rounded-xl px-2.5 text-[12px] leading-4";
const CONNECT_SECTION_CONTROL_LABEL_CLASSNAME = styles.utilityLabel;

/** Maximum number of connection requests the People bulk action can send. */
const MAX_BULK_CONNECTION_REQUESTS = 10;

/**
 * Bounds on resolving ONE spoken name against the directory.
 *
 * Wide enough that the answer is about the person rather than about where
 * they happened to land in a result set, and bounded because the directory is
 * every account on Hussh — a runaway loop here would be worse than a refusal.
 * 250 rows for a single queried name is far past the point where a name is
 * still identifying anyway; beyond that, ambiguity is the honest answer.
 */
const DIRECTORY_RESOLVE_PAGE_SIZE = 50;
const DIRECTORY_RESOLVE_MAX_PAGES = 5;
const CONNECTION_PAGE_SIZE = 50;
const CONNECTION_RESOLVE_MAX_PAGES = 5;

/**
 * Match a spoken name against a list the server just returned.
 *
 * Deliberately more forgiving than `connect.send_request`'s exact
 * `localeCompare`, and deliberately narrower than the Location composer's
 * search. Someone says "Sarah", not "Sarah Chen", and refusing that is a
 * refusal the person cannot act on -- they said the name they know. But
 * matching on anything other than the NAME (headline, relationship, any other
 * recommendation text) is how a search returns a person nobody asked for.
 *
 * Exact wins outright. Only when nothing matches exactly does a prefix or
 * word-boundary match count, and every candidate is returned so the caller can
 * refuse an ambiguous one rather than picking. Nothing here decides; it
 * reports how many the words could mean.
 */
/**
 * The button one duplicate gets in the disambiguation card.
 *
 * Two rows sharing a display name are routinely in different relationship
 * states -- the screenshot that prompted this had one "Connect" and one
 * "Cancel request" -- so a single fixed label would offer at least one of them
 * an action guaranteed to be refused the moment it ran.
 *
 * Labels come from `relationshipCta`, the same source the Connect list uses, so
 * the card and the list behind it can never disagree about what a person's
 * state is called.
 *
 * Only a genuine `connect` is tappable here. `respond` is deliberately not:
 * answering someone else's invitation is a different action on a different
 * screen, and `connect.send_request` refuses it anyway -- offering it would
 * spend the person's tap to earn a refusal.
 */
function connectCandidateAffordance(relationship: ConnectionRelationship): {
  actionLabel: string;
  disabledReason: string | null;
} {
  const cta = relationshipCta(relationship);
  if (cta.action === "connect") {
    return { actionLabel: cta.label, disabledReason: null };
  }
  if (relationship === "connected") {
    return { actionLabel: cta.label, disabledReason: "Already connected" };
  }
  if (relationship === "pending_outgoing") {
    return { actionLabel: cta.label, disabledReason: "Waiting on them" };
  }
  if (relationship === "pending_incoming") {
    return { actionLabel: cta.label, disabledReason: "They asked you first" };
  }
  return { actionLabel: cta.label, disabledReason: "Not available" };
}

function matchByName<T>(
  rows: readonly T[],
  spoken: string,
  nameOf: (row: T) => string | null | undefined,
): T[] {
  const normalize = (value: string) =>
    value
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      // Punctuation out, so an initial is just a letter. Directories store
      // "Abdul R." and "Abdul R" and "Abdul R,"; nobody says the full stop,
      // and leaving it in means "r." can never be recognised as the start of
      // "rashid".
      // \p{M} is kept deliberately: Devanagari and Arabic vowel signs are
      // marks, not letters, so dropping them shreds "परिवार" into "पर व र" and
      // a name written in an Indic script can never match itself.
      .replace(/[^\p{L}\p{N}\p{M}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  const target = normalize(spoken);
  if (!target) return [];
  const named = rows.filter(
    (row) => normalize(String(nameOf(row) ?? "")).length > 0,
  );

  const exact = named.filter(
    (row) => normalize(String(nameOf(row))) === target,
  );
  if (exact.length > 0) return exact;

  const contains = named.filter((row) => {
    const name = normalize(String(nameOf(row)));
    return name.startsWith(`${target} `) || name.split(" ").includes(target);
  });
  if (contains.length > 0) return contains;

  // Last tier: every word of the shorter name accounted for in the longer.
  //
  // Names are not stored the way people say them. Someone says "Abdul
  // Rashid" and the directory holds "Abdul R."; someone says "Abdul" and it
  // holds "Abdul Kumar Rashid". Neither is exact, neither is a prefix, and
  // neither contains the other as a whole word -- so both failed, about a
  // person visible on screen.
  //
  // Word-level and prefix-wise, so "r" matches "rashid" and an initial does
  // its job, but "abdul" can never match "abdullah" as a whole spoken name
  // because the tiers above would have claimed a better candidate first.
  const targetWords = target.split(" ").filter(Boolean);
  return named.filter((row) => {
    const nameWords = normalize(String(nameOf(row)))
      .split(" ")
      .filter(Boolean);
    const [shorter, longer] =
      targetWords.length <= nameWords.length
        ? [targetWords, nameWords]
        : [nameWords, targetWords];
    if (shorter.length === 0) return false;
    const remaining = [...longer];
    return shorter.every((word) => {
      const hit = remaining.findIndex(
        (candidate) => candidate.startsWith(word) || word.startsWith(candidate),
      );
      if (hit === -1) return false;
      // Consumed, so two spoken words cannot both claim the same stored one.
      remaining.splice(hit, 1);
      return true;
    });
  });
}

async function resolveConnectionForVoice({
  idToken,
  spokenName,
  connectionId,
}: {
  idToken: string;
  spokenName: string;
  connectionId: string;
}): Promise<{ matches: ConnectionSummaryEntry[]; complete: boolean }> {
  const rows: ConnectionSummaryEntry[] = [];
  for (let page = 1; page <= CONNECTION_RESOLVE_MAX_PAGES; page += 1) {
    const result = await ConnectionsService.listConnectionsPage({
      idToken,
      page,
      limit: CONNECTION_PAGE_SIZE,
      query: spokenName,
      audience: "all",
    });
    rows.push(...result.items);
    if (connectionId) {
      const exact = rows.find((row) => row.connectionId === connectionId);
      if (exact)
        return {
          matches:
            !spokenName ||
            matchByName([exact], spokenName, (entry) => entry.displayName)
              .length === 1
              ? [exact]
              : [],
          complete: true,
        };
    }
    if (!result.hasMore) {
      return {
        matches: connectionId
          ? []
          : matchByName(rows, spokenName, (entry) => entry.displayName),
        complete: true,
      };
    }
  }
  // A name may have another duplicate beyond the bounded window. Choosing one
  // would make pagination an authority decision, so voice refuses safely.
  return { matches: [], complete: false };
}

type DirectorySearchFilterMode = "all" | "name" | "mail";

function tokenizeDirectoryQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.replace(/[^a-z0-9@._+-]/g, ""))
    .filter((token) => token.length >= 2);
}

function findClosePeopleMatches(
  query: string,
  candidates: readonly DirectoryPerson[],
): DirectoryPerson[] {
  if (query.includes("@")) return [];
  const tokens = tokenizeDirectoryQuery(query);
  if (tokens.length === 0 || candidates.length === 0) return [];
  const scored: Array<{ person: DirectoryPerson; score: number }> = [];
  const seen = new Set<string>();
  for (const person of candidates) {
    if (seen.has(person.userId)) continue;
    seen.add(person.userId);
    const haystack = person.displayName?.toLowerCase();
    if (!haystack) continue;
    const matchCount = tokens.filter((token) => haystack.includes(token)).length;
    if (matchCount > 0) {
      scored.push({ person, score: matchCount });
    }
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((entry) => entry.person);
}

const EMPTY_REQUEST_IDS: Record<string, string> = {};

function refreshAfterMotion(refresh: () => void) {
  let cancel: (() => void) | undefined;
  const resume = () => {
    if (isMotionActive()) cancel = afterMotion(resume);
    else refresh();
  };
  resume();
  return () => cancel?.();
}

function connectAccessEnded(error: unknown): boolean {
  return error instanceof ConnectionsServiceRequestError && [401, 403, 410].includes(error.status);
}

/** Ended access answers with nothing. Any other failure has no answer. */
function requestsAfterFailure(error: unknown): ConnectionRequest[] | null {
  return connectAccessEnded(error) ? [] : null;
}

// A cached ConnectionPage is plain owner/audience-scoped JSON. It can
// paint the roster, but only a live result enables actions and pagination.
function readRosterPreview(key: string | null) {
  return key ? CacheService.getInstance().peek<ConnectionPage>(key)?.data ?? null : null;
}

type SavedConnectionActions = {
  preview: boolean;
  savedProfileHref: (personRef: string) => string;
  blockingConnection: boolean;
  onRemove: (connection: ConnectionSummaryEntry) => void;
  handleBlockConnection: (connection: ConnectionSummaryEntry) => Promise<void>;
};

// A route reveal reconnects the toolbar, directory and request effects
// independently. Only a changed person or action needs a new row and menu.
const SavedConnections = memo(function SavedConnections({
  sortedConnections, ...actions
}: SavedConnectionActions & { sortedConnections: readonly ConnectionSummaryEntry[] }) {
  return sortedConnections.map((connection) => (
    <SavedConnectionRow {...connection} {...actions} key={connection.connectionId} />
  ));
});

// Summary entries contain scalar fields. Compare the values through React.memo
// so a fresh page object does not invalidate every unchanged row.
const SavedConnectionRow = memo(function SavedConnectionRow({
  preview, savedProfileHref, blockingConnection, onRemove, handleBlockConnection, ...connection
}: SavedConnectionActions & ConnectionSummaryEntry) {
  const router = useRouter();
  const connectionName = connectPersonName(connection);
  return (
    <ConnectPersonRow
      leading={
        <ConnectionPersonAvatar
          size="compact"
          className="!size-9 max-[350px]:!size-8"
          fallbackClassName={cn("text-[12px] font-semibold text-white", connectionAvatarTone(connection.userId))}
          photoUrl={connection.photoUrl ?? null}
          label={connectionName}
          verified={connection.isRia === true}
          fromContacts={connection.connectedFromContacts === true}
          showBadgeDetails
        />
      }
      leadingInteractive={connection.isRia === true || connection.connectedFromContacts === true}
      title={connectionName}
      description={
        connection.createdAt &&
        !Number.isNaN(
          Date.parse(connection.createdAt),
        )
          ? `Connected ${formatConnectedDate(new Date(connection.createdAt))}`
          : undefined
      }
      voiceLabel={connectionName}
      openLabel={`Open ${connectionName}'s profile`}
      onOpen={
        !preview && connection.publicPersonRef
          ? () => router.push(savedProfileHref(connection.publicPersonRef!))
          : undefined
      }
      trailing={
        <span className="flex shrink-0 items-center justify-end gap-1 whitespace-nowrap [&_button>.morphy-ripple-host]:inset-1.5">
          {connection.publicPersonRef ? (
            <Button
              type="button"
              variant="plain"
              size="icon-touch"
              className="size-11 disabled:opacity-100"
              disabled={preview}
              aria-label={`Message ${connectionName}`}
              title={`Message ${connectionName}`}
              onClick={() => {
                void navigateDirectMessage(router, { personRef: connection.publicPersonRef });
              }}
            >
              <ProfilePaneMessageIcon size={22} strokeWidth={1.65} />
            </Button>
          ) : <span className="size-11 shrink-0" aria-hidden="true" />}
          <DropdownMenu>
            <DropdownMenuTrigger asChild disabled={preview}>
              <Button
                type="button"
                variant="plain"
                size="icon-touch"
                className="size-11 disabled:opacity-100"
                aria-label={`Options for ${connectionName}`}
              >
                <MoreHorizontal aria-hidden="true" className="size-5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              data-testid="connect-row-options-menu"
            >
              {connection.publicPersonRef ? (
                <DropdownMenuItem
                  className="min-h-11 px-3"
                  onSelect={() => router.push(savedProfileHref(connection.publicPersonRef!))}
                >
                  View profile
                </DropdownMenuItem>
              ) : null}
              {connection.publicPersonRef ? (
                <DropdownMenuItem
                  className="min-h-11 px-3"
                  onSelect={() => {
                    void navigateDirectMessage(router, {
                      personRef: connection.publicPersonRef,
                    });
                  }}
                >
                  Message
                </DropdownMenuItem>
              ) : null}
              {connection.publicPersonRef ? (
                <DropdownMenuSeparator />
              ) : null}
              <DropdownMenuItem
                className="min-h-11 px-3"
                variant="destructive"
                onSelect={() => onRemove(connection)}
              >
                Remove connection
              </DropdownMenuItem>
              <DropdownMenuItem
                className="min-h-11 px-3"
                variant="destructive"
                disabled={blockingConnection}
                onSelect={() => {
                  void handleBlockConnection(connection);
                }}
              >
                Block user
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      }
    />
  );
});

export default function ConnectPageClient() {
  useInterfaceRevision();
  const { user: owner, userId, loading: authLoading, sessionVerificationRequired, phoneNumber, resolveVerifiedPhoneNumber } = useRequireAuth();
  const rechecking = authLoading || sessionVerificationRequired;
  const user = rechecking ? null : owner;
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const authGeneration = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, getAuthSessionGeneration);
  const unlockGeneration = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, snapshotVaultUnlockGeneration);
  const validatedOwner = snapshotValidatedAuthSessionOwner();
  const locked = vault?.isVaultUnlocked === false || !userId || !validatedOwner;
  const rememberTab = !locked && validatedOwner.userId === userId;
  const router = useRouter();

  const searchParams = useSearchParams();
  const [directoryMemory] = useState(() => readConnectListMemory<DirectoryNavigationSnapshot>(userId, "directory"));
  const commandReviewPerson = searchParams.get(CONNECT_REVIEW_PERSON_PARAM);
  const openedCommandReview = useRef<string | null>(null);
  const connectOwnerRef = useRef(userId);
  connectOwnerRef.current = userId;
  const mutualResolutionRef = useRef(0);
  const mutualSource = searchParams.toString();
  useEffect(() => {
    const requests = mutualResolutionRef;
    requests.current++;
    return () => { requests.current++; };
  }, [userId, mutualSource]);
  useEffect(() => {
    const retire = () => { mutualResolutionRef.current++; };
    window.addEventListener(PERSON_PROFILE_PREVIEW_EVENT, retire);
    return () => window.removeEventListener(PERSON_PROFILE_PREVIEW_EVENT, retire);
  }, []);
  /**
   * The route-backed Connect surface, from `?tab=`.
   *
   * Anything unrecognised reads as "all" rather than throwing a 404 at
   * somebody who mistyped a link, and the default is not written to the URL on
   * mount -- that would eat one `router.back()` step for every arrival.
   */
  const routeSurface: ConnectSurface = readConnectSurface(
    searchParams.get(CONNECT_SURFACE_PARAM),
  );
  // OwnTabAddress drops the query while Connect is retained offscreen.
  const bareEntry = !mutualSource;
  const remembered = bareEntry && rememberTab && lastConnectTab?.authGeneration === authGeneration &&
    lastConnectTab.unlockGeneration === unlockGeneration ? lastConnectTab : null;
  const [surface, setSurface] = useState<ConnectSurface>(remembered?.surface ?? routeSurface);
  const [batchPrivacyDetailsOpen, setBatchPrivacyDetailsOpen] = useState(false);
  const requestedSurfaceRef = useRef<ConnectSurface | null>(null);
  const requestedSurfaceTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (customNativePresentationEnabled() && routeSurface !== readConnectSurface(
      new URLSearchParams(window.location.search).get(CONNECT_SURFACE_PARAM),
    )) return;
    if (
      requestedSurfaceTimerRef.current !== null &&
      requestedSurfaceRef.current !== null &&
      routeSurface !== requestedSurfaceRef.current
    ) {
      return;
    }
    requestedSurfaceRef.current = null;
    if (requestedSurfaceTimerRef.current !== null) {
      window.clearTimeout(requestedSurfaceTimerRef.current);
      requestedSurfaceTimerRef.current = null;
    }
    if (!bareEntry) setSurface(routeSurface);
  }, [bareEntry, routeSurface]);
  useEffect(() => () => {
    if (requestedSurfaceTimerRef.current !== null) {
      window.clearTimeout(requestedSurfaceTimerRef.current);
      requestedSurfaceTimerRef.current = null;
    }
  }, []);
  const mutualPersonRef = surface === "all" ? searchParams.get(CONNECT_MUTUALS_PARAM)?.trim() || null : null;
  /** Which Circle flow, if any, the URL is asking for. Part of the scroll key
   *  below, because opening one is a new screen even though the path is not. */
  const circleFlowAction = readConnectCircleAction(
    searchParams.get(CONNECT_CIRCLE_ACTION_PARAM),
  );
  const [createCircleDialogOpen, setCreateCircleDialogOpen] = useState(false);
  const searchQueryParam = (searchParams.get(CONNECT_SEARCH_QUERY_PARAM) ?? "")
    .trim()
    .slice(0, 160);
  const explicitViewParam = searchParams.get(CONNECT_CONNECTION_VIEW_PARAM);
  const connectionEntryView =
    explicitViewParam === "discover" ||
    (explicitViewParam !== "connections" &&
      Boolean(
        searchParams.get(CONNECT_DIRECTORY_PARAM) ||
          searchParams.get(CONNECT_MUTUALS_PARAM) ||
          searchQueryParam,
      ))
      ? "discover"
      : "connections";
  const [connectionView, setConnectionView] = useState<"connections" | "discover">(
    remembered?.view ?? connectionEntryView,
  );
  const [circleSearchHost, setCircleSearchHost] = useState<HTMLDivElement | null>(null);
  const [circleSearchActive, setCircleSearchActive] = useState(false);
  const circleFlowId = searchParams.get(CONNECT_CIRCLE_ID_PARAM) ?? "";
  const isFocusedCircleTask = isFocusedConnectCircleTask(
    surface,
    circleFlowAction,
    circleFlowId,
  );
  useEffect(() => {
    if (
      user &&
      userId &&
      connectionView === "discover" &&
      !isFocusedCircleTask &&
      !mutualPersonRef &&
      isNetworkOnline()
    ) {
      void loadNetworkPreviewList().catch(() => {});
      preloadNetworkDiscovery(userId, () => user.getIdToken());
    }
  }, [user, userId, connectionView, isFocusedCircleTask, mutualPersonRef]);

  // Every navigation on this page passes `scroll: false`, because the surface
  // strip and the Circle flows are query-only states that must not jump the
  // page. The cost is that nothing resets scroll either: the shell keys its
  // own reset on the pathname, which never changes here, so a long people list
  // scrolled halfway down handed that offset to the circles list, and to every
  // Circle flow opened after it. The Location hub hit this and fixed it the
  // same way.
  useScrollReset(`${surface}:${connectionView}:${circleFlowAction ?? ""}:${circleFlowId}:${mutualPersonRef ?? ""}`, {
    afterLayout: true,
    behavior: "auto",
  });

  const directoryEntry = searchParams.get(CONNECT_DIRECTORY_PARAM);
  const entryDirectory: ConnectTab = directoryEntry === "advisors" || directoryEntry === "nearby" ? directoryEntry : "people";
  const [tab, setTab] = useState<ConnectTab>(
    bareEntry ? remembered?.directory ?? "people" : directoryEntry ? entryDirectory : directoryMemory?.tab ?? "people",
  );
  useEffect(() => { if (directoryEntry) setTab(entryDirectory); }, [directoryEntry, entryDirectory]);
  const [connectionsSearchDraft, setConnectionsSearchDraft] = useState({ ownerId: userId, query: connectionEntryView === "connections" ? searchQueryParam.slice(0, CONNECT_SEARCH_MAX_LENGTH) : "" });
  const connectionsQuery = connectionsSearchDraft.ownerId === userId ? connectionsSearchDraft.query : "";
  const setConnectionsQuery = useCallback((value: string) => {
    const query = value.slice(0, CONNECT_SEARCH_MAX_LENGTH);
    setConnectionsSearchDraft(current =>
      current.ownerId === userId && current.query === query ? current : { ownerId: userId, query });
  }, [userId]);
  const debouncedConnectionsDraft = useDebouncedValue(connectionsSearchDraft, 300);
  const debouncedConnectionsQuery = debouncedConnectionsDraft.ownerId === userId ? debouncedConnectionsDraft.query : "";
  useEffect(() => {
    if (!bareEntry) setConnectionView(connectionEntryView);
    setConnectionsQuery(connectionEntryView === "connections" ? searchQueryParam : "");
  }, [bareEntry, connectionEntryView, searchQueryParam, setConnectionsQuery, userId]);
  /**
   * What the Circles tab is doing, reported up.
   *
   * The native audit and the voice layer both describe "the screen", and the
   * screen is whichever surface is showing. Deriving either from the directory
   * while Circles is open would report an empty directory as the state of a
   * tab that is not rendering one.
   */
  // Bumped whenever something outside the Circles tab changes a Circle or a
  // relationship, so an open roster re-reads instead of waiting for a manual
  // refresh -- the request sent from a member row is the case that showed.
  const [circleRefreshToken, setCircleRefreshToken] = useState(0);
  const [circlesState, setCirclesState] = useState<ConnectCirclesSnapshot>(
    EMPTY_CIRCLES_SNAPSHOT,
  );
  const updateCircles = useCallback((next: ConnectCirclesSnapshot) => {
    setCirclesState(current =>
      current.ownerId === next.ownerId && current.available === next.available &&
      current.loading === next.loading && current.error === next.error &&
      current.count === next.count && (!next.count || current.circles === next.circles)
        ? current : next,
    );
  }, []);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const nativeInterface = customNativePresentationEnabled();
  const connectStackRef = useRef<HTMLDivElement | null>(null);
  const directoryMenuRef = useRef<HTMLDivElement | null>(null);
  const directoryMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const [directoryMenuOpen, setDirectoryMenuOpen] = useState(false);
  const [searchFilterMode, setSearchFilterMode] = useState<DirectorySearchFilterMode>(
    directoryMemory?.searchFilter ?? "all",
  );
  const useWebDirectoryPopover = !isNative();
  const [query, setQueryState] = useState<string>(
    () =>
      (connectionEntryView === "connections"
        ? readStoredConnectSearchQuery()
        : directoryMemory && directoryMemory.query.trim().slice(0, CONNECT_SEARCH_MAX_LENGTH) === searchQueryParam
          ? directoryMemory.query
          : searchQueryParam || directoryMemory?.query || readStoredConnectSearchQuery()
      ).slice(0, CONNECT_SEARCH_MAX_LENGTH),
  );
  const setQuery = useCallback((next: React.SetStateAction<string>) => {
    setQueryState((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      return resolved.slice(0, CONNECT_SEARCH_MAX_LENGTH);
    });
  }, []);
  const appliedSearchQueryParamRef = useRef(searchQueryParam || null);
  useEffect(() => { mutualResolutionRef.current++; }, [query]);
  useEffect(() => {
    if (
      connectionEntryView !== "connections" && searchQueryParam &&
      !mutualPersonRef &&
      appliedSearchQueryParamRef.current !== searchQueryParam
    ) {
      appliedSearchQueryParamRef.current = searchQueryParam;
      setConnectionView("discover");
      setQuery((current) => current.trim().slice(0, CONNECT_SEARCH_MAX_LENGTH) === searchQueryParam ? current : searchQueryParam);
    }
  }, [searchQueryParam, connectionEntryView, mutualPersonRef, setQuery]);
  useEffect(() => {
    writeStoredConnectSearchQuery(query);
  }, [query]);
  const draftDirectoryQuery = query.trim().slice(0, CONNECT_SEARCH_MAX_LENGTH);
  const [trimmedQuery, setDirectoryQuery] = useState(draftDirectoryQuery);
  const directoryQueryPending = draftDirectoryQuery !== trimmedQuery;
  useEffect(() => {
    if (!directoryQueryPending) return;
    const timer = window.setTimeout(() => setDirectoryQuery(draftDirectoryQuery), 300);
    return () => window.clearTimeout(timer);
  }, [draftDirectoryQuery, directoryQueryPending]);

  // The last People list this session showed, painted at once and replaced by
  // the refresh below. It also stays on screen when that refresh is refused, so
  // people already known are never swapped for an error. Browse only: a typed
  // search is a different result set.
  const [initialDirectory] = useState(() => {
    if (locked) return null;
    if (directoryMemory?.tab === tab && directoryMemory.query === trimmedQuery && directoryMemory.searchFilter === searchFilterMode) return directoryMemory;
    if (trimmedQuery || tab === "nearby") return null;
    const saved = readSavedDirectoryFirstPage(userId, CONNECT_TAB_AUDIENCE[tab]);
    return saved ? { people: saved.items, page: saved.page, hasMore: saved.hasMore } : null;
  });
  const restoreDirectoryReadRef = useRef((initialDirectory?.page ?? 1) > 1);
  const [directoryPreview, setDirectoryPreview] = useState(Boolean(initialDirectory));
  const [directoryResolved, setDirectoryResolved] = useState(Boolean(initialDirectory));
  const [people, setPeople] = useState<DirectoryPerson[]>(initialDirectory?.people ?? []);
  const knownDirectoryPeopleRef = useRef<DirectoryPerson[]>(
    tab === "advisors" ? [] : (initialDirectory?.people ?? []),
  );
  const listScope = JSON.stringify([userId, authGeneration, unlockGeneration, locked]);
  const [listSession, setListSession] = useState(listScope);
  const sessionChanged = listSession !== listScope;
  if (sessionChanged) {
    setListSession(listScope);
    setSurface(routeSurface);
    setConnectionView(connectionEntryView);
    setTab(entryDirectory);
  }
  const peopleCountRef = useRef(people.length);
  peopleCountRef.current = people.length;
  // When the directory was last read, for any reason. Passive triggers (focus,
  // reconnect) reread only once this is old enough; see
  // `DIRECTORY_PASSIVE_REFRESH_AFTER_MS`.
  const lastDirectoryReadAtRef = useRef(0);
  // The last first page this session saw, painted on the first render and
  // replaced by the refresh below. Until either exists the list is unknown,
  // not empty: it opened on "My connections (0) · No connections yet" and
  // then jumped when nine connections landed (Galaxy S24 Ultra, 2026-09-22).
  const directoryAudience = CONNECT_TAB_AUDIENCE[tab];
  const connectionAudience: ConnectionAudience = tab === "advisors" ? "ria" : "all";
  const rosterKey = userId && !locked ? CACHE_KEYS.CONNECTIONS_FIRST_PAGE(userId, connectionAudience) : null;
  const [rosterState, setRosterState] = useState(() => ({
    key: rosterKey, page: readRosterPreview(rosterKey), live: false, error: false,
  }));
  // Reset on the render that switches owners or audiences, before paint.
  if (rosterState.key !== rosterKey || sessionChanged) {
    setRosterState({ key: rosterKey, page: sessionChanged ? null : readRosterPreview(rosterKey), live: false, error: false });
  }
  const verifiedConnectionsFirstPage = useRef<ConnectionPage | null>(null);
  const connections = useMemo(() => rosterState.page?.items ?? [], [rosterState.page]);
  const connectionsPage = rosterState.page?.page ?? 1;
  const connectionsHasMore = rosterState.live && Boolean(rosterState.page?.hasMore);
  const connectionsTotalCount = rosterState.page?.totalCount ?? 0;
  const connectionsRefreshError = rosterState.error;
  const connectionsLoaded = Boolean(rosterState.page) || connectionsRefreshError;
  // Open by default: My connections is the first thing a person opens
  // Connect to see, and a collapsed panel hid the list (and its only retry
  // affordance on refresh failure) behind one more tap.
  const [connectionsLoadingMore, setConnectionsLoadingMore] = useState(false);
  const [connectionsRefreshingFirstPage, setConnectionsRefreshingFirstPage] =
    useState(false);
  const connectionsRequestRef = useRef(0);
  const connectionsFirstPageRequestRef = useRef<number | null>(null);
  const connectionReconcileInFlightRef = useRef<Promise<void> | null>(null);
  const connectionReconcileQueuedRef = useRef(false);
  const connectionVerificationQueuedRef = useRef(false);
  const directoryReconcileQueuedRef = useRef(false);
  const lastForegroundReconcileAtRef = useRef(0);
  const suppressNextLocalGraphEventRef = useRef(false);
  const [outgoingRequestIds, setOutgoingRequestIds] = useState<
    Record<string, string>
  >(EMPTY_REQUEST_IDS);
  const [outgoingRequests, setOutgoingRequests] = useState<ConnectionRequest[]>(
    [],
  );
  const [incomingRequests, setIncomingRequests] = useState<ConnectionRequest[]>(
    [],
  );
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);
  const [blockingConnection, setBlockingConnection] = useState(false);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(initialDirectory?.hasMore ?? false);
  const [currentPage, setCurrentPage] = useState(initialDirectory?.page ?? 1);
  const directoryAppending = loading && currentPage > 1 && !restoreDirectoryReadRef.current;
  const directoryLoading = directoryQueryPending || loading && !directoryResolved;
  useEffect(() => {
    if (mutualPersonRef) return;
    const saved = readConnectListMemory<DirectoryNavigationSnapshot>(userId, "directory");
    if (saved && saved.query === query && saved.tab === tab) return restoreConnectListScroll(saved.scrollTop);
    return undefined;
    // Restore only on entry/return, never on a keystroke or a filter change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mutualPersonRef, userId]);
  const directoryLoadMoreRef = useRef<HTMLDivElement | null>(null);
  const directoryRequestPendingRef = useRef(false);
  const directoryReadGenerationRef = useRef(0);
  const [directoryRetryNonce, setDirectoryRetryNonce] = useState(0);
  const pageSize = DEFAULT_PAGE_SIZE;
  const [error, setError] = useState<string | null>(null);
  const [errorRateLimited, setErrorRateLimited] = useState(false);
  // The last browse read of the first page was refused, so a quiet retry is
  // owed (see the effect below).
  const [directoryRefused, setDirectoryRefused] = useState(false);
  const directoryRetryAttemptRef = useRef(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const tabActive = useRetainedTabActive();
  useLayoutEffect(() => {
    if (!tabActive) return;
    lastConnectTab = !rememberTab || authGeneration === null ? null : {
      authGeneration, unlockGeneration, surface, view: connectionView, directory: tab,
    };
  }, [tabActive, rememberTab, authGeneration, unlockGeneration, surface, connectionView, tab]);
  const [pendingRemoveTarget, setPendingRemoveTarget] = useState<{ ownerId: string; generation: number; connection: ConnectionSummaryEntry } | null>(null);
  if (!tabActive && pendingRemoveTarget) setPendingRemoveTarget(null);
  const requestRemoval = useCallback((connection: ConnectionSummaryEntry) => {
    setPendingRemoveTarget(userId
      ? { ownerId: userId, generation: batchDraftGenerationRef.current, connection }
      : null);
  }, [userId]);
  const pendingRemoveId = pendingRemoveTarget?.connection.connectionId ?? null;
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  // The Circles search sticks beneath the header. Observe its actual portal
  // lifetime so retained tab reveals need no state update or forced layout.
  const observeStickyHeader = useCallback((header: HTMLDivElement | null) => {
    if (!header) return;
    const publish = ([entry]: ResizeObserverEntry[]) => {
      const stack = connectStackRef.current;
      if (!stack || !entry) return;
      const height = entry.borderBoxSize?.[0]?.blockSize ?? header.getBoundingClientRect().height;
      const value = `${Math.ceil(height)}px`;
      if (stack.style.getPropertyValue("--connect-sticky-header-height") !== value) {
        stack.style.setProperty("--connect-sticky-header-height", value);
      }
    };
    const observer = new ResizeObserver(publish);
    observer.observe(header, { box: "border-box" });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (useWebDirectoryPopover) return;
    if (!directoryMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const menu = directoryMenuRef.current;
      if (!menu || !(event.target instanceof Node)) return;
      if (!menu.contains(event.target)) setDirectoryMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setDirectoryMenuOpen(false);
      directoryMenuButtonRef.current?.focus();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [directoryMenuOpen, useWebDirectoryPopover]);
  /**
   * The people picked for a bulk request, held whole rather than by id.
   *
   * This was a Set of ids read back against the rendered page, which meant a
   * selection only existed while its own page was on screen: picking four on
   * page one and two on page two sent two requests, and the counter said 2/8.
   * Paging is not deselecting, so the row is kept, not just its id.
   */
  const [selectedPeople, setSelectedPeople] = useState<
    Map<string, DirectoryPerson>
  >(new Map());
  const [isConnectingMultiple, setIsConnectingMultiple] = useState(false);
  /** Which open of the review sheet is allowed to write its catalogs back. */
  const batchDraftGenerationRef = useRef(0);
  const batchSendingRef = useRef(false);
  const [batchConnectDraft, setBatchConnectDraft] = useState<{
    ownerId: string;
    people: DirectoryPerson[];
    /** Per person: what THEY can be asked for. Absent until loaded. */
    catalogs: Record<string, ConnectionScopeCatalog>;
    /** Per person, because a handle is only valid for its own owner. */
    requestedHandles: Record<string, string[]>;
    /** Not per person: these are the caller's own, identical to everyone. */
    offeredHandles: string[];
    loadingCatalogs: boolean;
  } | null>(null);
  const [showLimitBanner, setShowLimitBanner] = useState(false);

  useEffect(() => {
    setBatchConnectDraft(null);
    setBusyId(null);
    setPendingRemoveTarget(null);
    setSelectedPeople(current => current.size ? new Map() : current);
    setIsConnectingMultiple(false);
    batchSendingRef.current = false;
    openedCommandReview.current = null;
    return () => {
      batchDraftGenerationRef.current += 1;
    };
  }, [userId]);

  useEffect(() => {
    // A new requested person invalidates the previous review even when the
    // new relationship is already connected/pending and opens no new draft.
    batchDraftGenerationRef.current += 1;
    setBatchConnectDraft(null);
    setIsConnectingMultiple(false);
    batchSendingRef.current = false;
    openedCommandReview.current = null;
  }, [commandReviewPerson]);

  const closeBatchConnectDraft = useCallback(() => {
    if (batchSendingRef.current) return;
    batchDraftGenerationRef.current += 1;
    setBatchConnectDraft(null);
    openedCommandReview.current = null;
    if (commandReviewPerson) {
      const next = new URLSearchParams(searchParams.toString());
      next.delete(CONNECT_REVIEW_PERSON_PARAM);
      router.replace(`${ROUTES.CONNECT}${next.size ? `?${next}` : ""}`);
    }
  }, [commandReviewPerson, router, searchParams]);

  const getIdToken = useCallback(
    async () => (user ? await user.getIdToken() : null),
    [user],
  );

  const connectionAudienceRef = useRef(connectionAudience);
  connectionAudienceRef.current = connectionAudience;

  const loadConnectionsPage = useCallback(
    async (
      page: number,
      audience: ConnectionAudience,
      query = "",
      accountCheck?: "observe" | "reconcile",
    ): Promise<ConnectionPage | null> => {
      if (!user) return null;
      const requestId = connectionsRequestRef.current;
      try {
        const idToken = await user.getIdToken();
        return await ConnectionsService.listConnectionsPage({
          idToken,
          page,
          limit: CONNECTION_PAGE_SIZE,
          query,
          audience,
          ...(accountCheck ? { accountCheck } : {}),
        });
      } catch (error) {
        if (userId && requestId === connectionsRequestRef.current &&
            connectAccessEnded(error)) {
          // A denied read supersedes pending refreshes and append requests.
          ++connectionsRequestRef.current;
          verifiedConnectionsFirstPage.current = null;
          const key = CACHE_KEYS.CONNECTIONS_FIRST_PAGE(userId, audience);
          CacheService.getInstance().invalidate(key);
          setRosterState({ key, page: null, live: false, error: true });
          setPendingRemoveTarget(null);
          setConnectionsLoadingMore(false);
        }
        // Non-fatal: the directory below remains available.
        return null;
      }
    },
    [user, userId],
  );

  const requestsGeneration = useRef(0);
  const clearRequests = useCallback(() => {
    ++requestsGeneration.current;
    setIncomingRequests(current => current.length ? [] : current);
    setOutgoingRequests(current => current.length ? [] : current);
    setOutgoingRequestIds(EMPTY_REQUEST_IDS);
  }, []);

  const loadOutgoingRequestIds = useCallback(async () => {
    if (!user || locked) return;
    const generation = ++requestsGeneration.current;
    const idToken = await user.getIdToken().catch(() => null);
    if (!idToken) return;
    // Each direction settles alone. A bad network keeps its last answer, so
    // Requested never turns back into Connect. Only ended access clears it.
    const [outgoing, incoming] = await Promise.all([
      ConnectionsService.listRequests({ idToken, direction: "outgoing" }).catch(requestsAfterFailure),
      typeof ConnectionsService.listIncomingRequests === "function"
        ? ConnectionsService.listIncomingRequests({ idToken }).catch(requestsAfterFailure)
        : null,
    ]);
    if (generation !== requestsGeneration.current) return;
    if (incoming) setIncomingRequests(current => incoming.length || current.length ? incoming : current);
    if (!outgoing) return;
    setOutgoingRequests(current => outgoing.length || current.length ? outgoing : current);
    setOutgoingRequestIds(outgoing.length
      ? Object.fromEntries(outgoing.map(request => [request.counterpartUserId, request.id]))
      : EMPTY_REQUEST_IDS);
  }, [user, locked]);

  const refreshConnectionsFirstPage = useCallback(
    async ({
      audience,
      removedConnection = false,
      background = false,
      quiet = false,
      restoreThrough = 1,
      accountCheck = background ? "observe" : undefined,
    }: {
      audience: ConnectionAudience;
      removedConnection?: boolean;
      background?: boolean;
      quiet?: boolean;
      restoreThrough?: number;
      accountCheck?: "observe" | "reconcile";
    }) => {
      if (locked || rechecking) return false;
      const requestId = background
        ? connectionsRequestRef.current
        : ++connectionsRequestRef.current;
      if (!background) {
        connectionsFirstPageRequestRef.current = requestId;
        // A first-page refresh supersedes any append already in flight.
        setConnectionsLoadingMore(false);
        setConnectionsRefreshingFirstPage(!quiet);
      }
      const cacheKey = userId
        ? CACHE_KEYS.CONNECTIONS_FIRST_PAGE(userId, audience)
        : null;
      try {
        const result = await loadConnectionsPage(1, audience, "", accountCheck);
        if (requestId !== connectionsRequestRef.current) return false;
        if (result && (background || quiet) &&
            JSON.stringify(result) === JSON.stringify(verifiedConnectionsFirstPage.current)) {
          // An unchanged first page does not invalidate later pages on reveal.
          setRosterState(current => current.error ? { ...current, error: false } : current);
          if (cacheKey && !background) CacheService.getInstance().set(cacheKey, result, CACHE_TTL.MEDIUM);
          return true;
        }
        if (background) {
          if (!result) return false;
          ++connectionsRequestRef.current;
          setConnectionsLoadingMore(false);
          setDirectoryRefreshNonce((nonce) => nonce + 1);
        }

        if (result) {
          // A changed first page shifts offsets. Re-read only the depth already
          // visible to this owner, then swap once so the scroll range never
          // collapses between pages. A failed continuation remains retryable.
          let last = result;
          const items = restoreThrough > 1 && result.hasMore
            ? new Map(result.items.map(row => [row.connectionId, row]))
            : null;
          for (let page = 2; items && page <= restoreThrough && last.hasMore; page++) {
            const next = await loadConnectionsPage(page, audience);
            if (requestId !== connectionsRequestRef.current) return false;
            if (!next || next.page !== page) break;
            for (const row of next.items) items.set(row.connectionId, row);
            last = next;
          }
          verifiedConnectionsFirstPage.current = result;
          setRosterState({ key: cacheKey, live: true, error: false,
            page: items ? { ...last, items: Array.from(items.values()) } : result });
          if (cacheKey) {
            CacheService.getInstance().set(cacheKey, result, CACHE_TTL.MEDIUM);
          }
        } else if (removedConnection) {
          verifiedConnectionsFirstPage.current = null;
          // The cached page still holds the removed row.
          if (cacheKey) CacheService.getInstance().invalidate(cacheKey);
          // Do not keep a page-2 cursor over a shifted server list: the next
          // offset would skip the row that moved across the boundary. This
          // fallback is generation-guarded above, so a superseded removal read
          // cannot erase a newer audience or mutation refresh.
          setRosterState(current => ({ key: cacheKey, live: true, error: true,
            page: { items: [], page: 0, hasMore: true, audience, totalCount: Math.max(0, (current.page?.totalCount ?? 0) - 1) } }));
        } else {
          setRosterState(current => ({ ...current, error: true }));
        }
        return true;
      } finally {
        if (!background && connectionsFirstPageRequestRef.current === requestId) {
          connectionsFirstPageRequestRef.current = null;
          setConnectionsRefreshingFirstPage(false);
        }
      }
    },
    [loadConnectionsPage, userId, locked, rechecking],
  );

  const reconcileConnectionSurfaces = useCallback(
    ({
      ensureAfterCurrent = false,
      refreshDirectory = true,
      verifyAccounts = false,
    }: {
      ensureAfterCurrent?: boolean;
      refreshDirectory?: boolean;
      verifyAccounts?: boolean;
    } = {}) => {
      if (!user) return Promise.resolve();
      if (verifyAccounts) connectionVerificationQueuedRef.current = true;
      if (refreshDirectory) directoryReconcileQueuedRef.current = true;
      const active = connectionReconcileInFlightRef.current;
      if (active) {
        if (ensureAfterCurrent) connectionReconcileQueuedRef.current = true;
        return active;
      }

      const run = async () => {
        do {
          connectionReconcileQueuedRef.current = false;
          const verifyAccounts = connectionVerificationQueuedRef.current;
          connectionVerificationQueuedRef.current = false;
          await Promise.allSettled([
            refreshConnectionsFirstPage({
              audience: connectionAudienceRef.current,
              accountCheck: verifyAccounts ? "reconcile" : undefined,
            }),
            loadOutgoingRequestIds(),
          ]);
          if (directoryReconcileQueuedRef.current) {
            directoryReconcileQueuedRef.current = false;
            setDirectoryRefreshNonce((nonce) => nonce + 1);
          }
          setCircleRefreshToken((token) => token + 1);
        } while (connectionReconcileQueuedRef.current);
      };
      const task = run().finally(() => {
        if (connectionReconcileInFlightRef.current === task) {
          connectionReconcileInFlightRef.current = null;
        }
      });
      connectionReconcileInFlightRef.current = task;
      return task;
    },
    [loadOutgoingRequestIds, refreshConnectionsFirstPage, user],
  );

  // Provider-only changes have no app deletion transaction. Reconcile an
  // open Connect tab even when a live event was missed or has not been emitted.
  usePeriodicTask(
    `connect-account-availability:${userId ?? ""}`,
    30_000,
    async () => {
      if (isNative() && appInteractionCoordinator.getLifecycleSnapshot().state !== "active") return;
      if (connectionsLoadingMore || connectionsFirstPageRequestRef.current !== null) return;
      await refreshConnectionsFirstPage({ audience: connectionAudience, background: true });
    },
    { enabled: Boolean(user && userId && surface === "all" && !mutualPersonRef) },
  );

  // The same contact sync the One Location agent offers, on the screen whose
  // whole job is finding people. It is one implementation, not a second one:
  // everything about reading an address book, hashing numbers and matching
  // them lives in the hook, and this surface supplies only what is its own --
  // which list to refresh afterwards, and which route the analytics belong to.
  //
  // `onInviteShareStarted` is deliberately not passed. On Location it records
  // the acquisition source for that journey, and first touch wins inside it,
  // so calling it from here would not merely file a wrong row -- it would
  // consume the slot and leave a later, genuine Location touch unrecorded.
  const contactSync = useContactSync({
    routeId: "connect",
    // `user ? getIdToken : null`, not `getIdToken`. The option is nullable so
    // the hook can check sign-in SYNCHRONOUSLY, before it asks GIS for a token
    // -- a token fetch in front of that call spends the tap's transient
    // activation and Safari blocks the popup. `getIdToken` here is a
    // useCallback, so it is always truthy and resolves to null when signed
    // out; passing it raw made the guard dead code and let the Google consent
    // popup open for a signed-out visitor. This restores the predicate the
    // Location page used.
    getIdToken: user ? getIdToken : null,
    // AuthContext hydrates the verified backend phone independently for
    // native/UAT verification paths where Firebase User.phoneNumber is empty.
    accountPhoneNumber: phoneNumber ?? user?.phoneNumber,
    accountEmail: user?.email,
    resolveVerifiedAccountPhoneNumber: resolveVerifiedPhoneNumber,
    userId,
    // Await the display refresh. A failed read preserves the successful sync
    // and exposes a retry beside the list rather than repeating the import.
    //
    // The audience is read from a ref rather than captured. A sync is long
    // enough to switch tabs under, and the hook snapshots its options once at
    // the start; a captured value would refresh the People audience into the
    // RIAs group and repaint it with the wrong people.
    onConnectionGraphChanged: async () => {
      // The contact-sync hook publishes the graph event before invoking this
      // callback. Join the subscriber's in-flight reconciliation instead of
      // starting a second identical read.
      await reconcileConnectionSurfaces();
    },
  });

  const clearLists = useCallback((roster: boolean, directory: boolean) => {
    if (roster) {
      clearRequests();
      ++connectionsRequestRef.current;
      verifiedConnectionsFirstPage.current = null;
      setRosterState({ key: rosterKey, page: null, live: false, error: false });
      setPendingRemoveTarget(null);
      setConnectionsLoadingMore(false);
    }
    if (directory) {
      ++directoryReadGenerationRef.current;
      directoryRequestPendingRef.current = false;
      knownDirectoryPeopleRef.current = [];
      setPeople([]);
      setDirectoryResolved(false);
      setLoading(false);
      setHasMore(false);
      setSelectedPeople(new Map());
      saveConnectListMemory(userId, "directory", null);
    }
  }, [clearRequests, rosterKey, userId]);

  useEffect(() => {
    if (!rosterKey || !userId) return;
    const directoryKey = CACHE_KEYS.CONNECT_DIRECTORY_FIRST_PAGE(userId, directoryAudience);
    return CacheService.getInstance().subscribeRemoval(matches => {
      if (!suppressNextLocalGraphEventRef.current) clearLists(matches(rosterKey), matches(directoryKey));
    });
  }, [clearLists, directoryAudience, rosterKey, userId]);

  // Appending a page must not trigger a new first-page request.
  const visibleConnectionDepth = useEffectEvent(() => connectionsPage);
  const rosterScope = listScope + connectionAudience;
  const verifiedRosterKey = useRef(rosterScope);
  useEffect(() => {
    // Coming back to the same list keeps the pages already read.
    if (verifiedRosterKey.current !== rosterScope) verifiedConnectionsFirstPage.current = null;
    verifiedRosterKey.current = rosterScope;
    if (!rosterKey || rechecking) return;
    const generation = connectionsRequestRef.current;
    const cancel = refreshAfterMotion(() => {
      if (generation !== connectionsRequestRef.current) return;
      void refreshConnectionsFirstPage({
        audience: connectionAudience,
        quiet: true,
        restoreThrough: visibleConnectionDepth(),
      });
    });
    return () => {
      cancel();
      connectionsRequestRef.current += 1;
    };
  }, [connectionAudience, refreshConnectionsFirstPage, rosterKey, rosterScope, rechecking]);

  useEffect(() => {
    if (!userId || locked || rechecking) return;
    const requests = requestsGeneration;
    const generation = requests.current;
    const cancel = refreshAfterMotion(() => {
      if (generation === requestsGeneration.current) void loadOutgoingRequestIds();
    });
    return () => {
      cancel();
      ++requests.current;
    };
  }, [loadOutgoingRequestIds, userId, locked, listScope, rechecking]);

  useEffect(() => {
    const handleStateChanged = (event: Event) => {
      const detail =
        (event as CustomEvent<{ action?: unknown; reconcile?: unknown }>)
          .detail || {};
      // Only re-fetch for real mutations (`action`) or explicit reconcile
      // requests, not bookkeeping echoes like "fcm_opened" that would
      // otherwise flash the list on every notification read.
      if (!detail.action && !detail.reconcile) return;
      void reconcileConnectionSurfaces({ ensureAfterCurrent: true });
    };
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, handleStateChanged);
    return () => {
      window.removeEventListener(
        CONSENT_STATE_CHANGED_EVENT,
        handleStateChanged,
      );
    };
  }, [reconcileConnectionSurfaces]);

  useEffect(() => {
    if (!userId) return;

    const unsubscribeGraph = subscribeToConnectionGraphChanges((detail) => {
      if (detail.userId !== userId) return;
      if (suppressNextLocalGraphEventRef.current) {
        suppressNextLocalGraphEventRef.current = false;
        return;
      }
      // A prior read can still be in flight against a worker with a warm
      // account-status cache. Reject it and recheck provider authority.
      ++connectionsRequestRef.current;
      ++directoryReadGenerationRef.current;
      // Directory reads must be fenced immediately too: roster or outgoing
      // reconciliation can be slow while an older directory page completes.
      setDirectoryRefreshNonce((nonce) => nonce + 1);
      void reconcileConnectionSurfaces({ ensureAfterCurrent: true, verifyAccounts: true, refreshDirectory: false });
    });
    const directoryIsDueForPassiveRefresh = () =>
      Date.now() - lastDirectoryReadAtRef.current >=
      DIRECTORY_PASSIVE_REFRESH_AFTER_MS;
    const refreshWhenActive = (ensureAfterCurrent = false) => {
      if (document.visibilityState === "hidden") return;
      if (connectionReconcileInFlightRef.current) {
        if (ensureAfterCurrent) {
          void reconcileConnectionSurfaces({
            ensureAfterCurrent: true,
            refreshDirectory: directoryIsDueForPassiveRefresh(),
          });
        }
        return;
      }
      const now = Date.now();
      if (
        !ensureAfterCurrent &&
        now - lastForegroundReconcileAtRef.current < 750
      ) {
        return;
      }
      lastForegroundReconcileAtRef.current = now;
      void reconcileConnectionSurfaces({
        ensureAfterCurrent,
        // Coming back to the screen repairs the connections list, which is
        // cheap. The directory is reread only if it has gone stale, so a
        // person switching windows does not spend the directory's request
        // budget on every return.
        refreshDirectory: directoryIsDueForPassiveRefresh(),
      });
    };
    const refreshOnFocus = () => refreshWhenActive();
    const refreshOnOnline = () => refreshWhenActive(true);

    window.addEventListener("focus", refreshOnFocus);
    window.addEventListener("online", refreshOnOnline);
    document.addEventListener("visibilitychange", refreshOnFocus);
    const removeLifecycleListener =
      appInteractionCoordinator.subscribeLifecycle(() => {
        if (
          appInteractionCoordinator.getLifecycleSnapshot().state === "active"
        ) {
          refreshWhenActive(true);
        }
      });

    return () => {
      unsubscribeGraph();
      window.removeEventListener("focus", refreshOnFocus);
      window.removeEventListener("online", refreshOnOnline);
      document.removeEventListener("visibilitychange", refreshOnFocus);
      removeLifecycleListener();
    };
  }, [reconcileConnectionSurfaces, userId]);

  useLayoutEffect(() => {
    if (!tabActive || !userId || surface === "circles") return;
    // A remote graph push is the immediate path. Keep a bounded repair read
    // while Connect remains visible, since FCM and SSE are best-effort.
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        // Idle repair reads must not spend the person's directory search
        // allowance. Mutations, push, focus and outgoing-resolution events
        // still refresh the directory through the normal reconciliation path.
        void reconcileConnectionSurfaces({
          ensureAfterCurrent: true,
          refreshDirectory: false,
        });
      }
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [reconcileConnectionSurfaces, surface, tabActive, userId]);

  // Push is the primary "your request was accepted" signal, but native has no
  // SSE fallback. While a sent request is pending and this screen is visible,
  // confirm it every few seconds so an acceptance lands without a refresh.
  const pendingOutgoingRequestIds = useMemo(
    () => Object.values(outgoingRequestIds),
    [outgoingRequestIds],
  );
  const readPendingOutgoingRequestIds = useMemo(
    () =>
      user
        ? async () => {
            const idToken = await user.getIdToken();
            const requests = await ConnectionsService.listRequests({
              idToken,
              direction: "outgoing",
            });
            return requests.map((request) => request.id);
          }
        : null,
    [user],
  );
  useOutgoingRequestResolutionWatch({
    pendingRequestIds: pendingOutgoingRequestIds,
    readPendingRequestIds: readPendingOutgoingRequestIds,
    onChanged: () => {
      void reconcileConnectionSurfaces({ ensureAfterCurrent: true });
    },
  });

  // Both browsing and search load the directory in bounded server batches.
  // Scrolling appends the next batch without replacing people already visible.
  const hasQuery = trimmedQuery.length > 0;
  const isShortDirectoryQuery =
    hasQuery && countDirectorySearchAlnum(trimmedQuery) < 2;

  // A new query, or a new page size, is a new result set: go back to page one
  // rather than asking for page 4 of something the reader has just redefined.
  //
  // Adjusted during render rather than in an effect. As an effect this reset
  // landed one render too late: the fetch below runs in the same commit and
  // would already have requested page 3 of the new query, then re-run and
  // request page 1 of it -- two round trips per keystroke for anyone who had
  // paged, with the discarded one free to resolve last and paint a page the
  // reader never asked for. React re-renders on a state change made during
  // render before running effects, so the stale page is never requested.
  //
  // The audience is part of the key: switching People <-> Advisors is a new
  // result set, and asking for page 3 of a list the reader has just swapped is
  // the same mistake as asking for page 3 of a query they just retyped.
  const isAdvisorTab = tab === "advisors";
  // No count until the list has answered: "(0)" is a claim, not a placeholder.
  const connectionsHeadingLabel = isAdvisorTab ? "My RIAs" : "My connections";
  const handleRefreshConnections = useCallback(() => {
    if (connectionsRefreshingFirstPage) return;
    if (connectionsFirstPageRequestRef.current !== null) {
      // A quiet initial load is still in flight; surface active refresh state
      // instead of ignoring the click until that request settles.
      setConnectionsRefreshingFirstPage(true);
      return;
    }
    void refreshConnectionsFirstPage({ audience: connectionAudience });
  }, [
    connectionAudience,
    connectionsRefreshingFirstPage,
    refreshConnectionsFirstPage,
  ]);
  // An unmatched name can be a typo or someone who has not joined. Offer a
  // shareable invite on People, without claiming the person lacks an account.
  // An unmatched RIA or nearby search says nothing about membership, so an
  // invite would be especially misleading there.
  //
  // Resolved once, not inside the handler: an invite the build cannot produce
  // a working link for is not offered at all, rather than rendered as a button
  // that fails when tapped.
  const inviteToOneShare = useMemo(() => buildInviteToOneShare(), []);
  const canInviteToOne = tab === "people" && inviteToOneShare !== null;

  // A share sheet is modal but not instant: on iOS it animates in, and the
  // promise does not settle until it is dismissed. Two taps in that window
  // asked the platform to present a second sheet over the first, which iOS
  // rejects outright -- the person got an error toast for tapping twice. The
  // guard is a ref rather than state because the sheet is its own feedback;
  // re-rendering a row to disable it would only make the list flicker under
  // the sheet that just covered it.
  const invitingRef = useRef(false);

  const handleInviteToOne = useCallback(async () => {
    if (!inviteToOneShare || invitingRef.current) return;
    invitingRef.current = true;
    try {
      const delivery = await shareLink(inviteToOneShare);
      // Only the clipboard fallback needs saying out loud. The native sheet and
      // Web Share both show the person their own send, so a toast on top of
      // that reports something they just watched happen.
      if (delivery === "copied") toast.success("Link copied.", { className: connectTypography.toast });
    } catch (error) {
      // Dismissing the sheet is a decision, not a failure.
      if (isShareCancellationError(error)) return;
      toast.error(
        error instanceof ShareUnavailableError
          ? // Nothing to retry: no sheet, no Web Share, and the clipboard was
            // refused. Saying "could not share" would invite a second tap that
            // cannot go anywhere either.
            "This browser cannot share links."
          : // The channel exists and something went wrong inside it, so the
            // copy stays neutral about which rung failed.
            "Could not share the invite.", { className: connectTypography.toast },
      );
    } finally {
      invitingRef.current = false;
    }
  }, [inviteToOneShare]);

  const [directoryRefreshNonce, setDirectoryRefreshNonce] = useState(0);
  usePeriodicTask(`connect-directory-availability:${userId ?? ""}`, 30_000, () => {
    if (!isNetworkOnline() || directoryRequestPendingRef.current) return;
    if (isNative() && appInteractionCoordinator.getLifecycleSnapshot().state !== "active") return;
    if (Date.now() - lastDirectoryReadAtRef.current < DIRECTORY_PASSIVE_REFRESH_AFTER_MS) return;
    ++directoryReadGenerationRef.current;
    setDirectoryRefreshNonce((nonce) => nonce + 1);
  }, { enabled: Boolean(user && userId && surface === "all" && connectionView === "discover" && !mutualPersonRef && tab !== "nearby") });
  const directorySearchFilter = trimmedQuery ? searchFilterMode : "all";
  const directoryScopeKey = `${locked ? "" : userId ?? ""}:${directoryAudience}:${pageSize}:${directorySearchFilter}:${trimmedQuery}`;
  const resultSetKey = `${directoryScopeKey}:${directoryRefreshNonce}`;
  const [renderedDirectoryScopeKey, setRenderedDirectoryScopeKey] =
    useState(directoryScopeKey);
  const [renderedResultSetKey, setRenderedResultSetKey] =
    useState(resultSetKey);
  if (renderedResultSetKey !== resultSetKey || sessionChanged) {
    setRenderedResultSetKey(resultSetKey);
    if (mutualPersonRef && renderedDirectoryScopeKey === directoryScopeKey) {
      restoreDirectoryReadRef.current = true;
    } else setCurrentPage(1);
    // Background graph refresh keeps useful cards visible until replacements
    // arrive. A different owner, audience, or search must clear stale results.
    if (renderedDirectoryScopeKey !== directoryScopeKey || sessionChanged) {
      setRenderedDirectoryScopeKey(directoryScopeKey);
      restoreDirectoryReadRef.current = false;
      // The saved list for the new audience, when there is one; otherwise
      // empty, so rows from the old audience never sit under the new heading.
      const saved = sessionChanged || locked || trimmedQuery ? null : readSavedDirectoryFirstPage(userId, directoryAudience);
      setPeople(
        (saved?.items ?? []).filter(
          (person) => person.relationship !== "connected",
        ),
      );
      setDirectoryPreview(Boolean(saved));
      setDirectoryResolved(Boolean(saved));
      setHasMore(saved?.hasMore ?? false);
    }
    setError(null);
    setErrorRateLimited(false);
    setLoading(true);
  }

  // Activity disconnects subscriptions while hidden. Catch missed removals before paint.
  const lastListScope = useRef(listScope);
  const resumeLists = useEffectEvent(() => {
    const lostRoster = Boolean(rosterState.page && !readRosterPreview(rosterKey));
    const lostDirectory = directoryResolved && !readSavedDirectoryFirstPage(userId, directoryAudience);
    if (lostRoster || lostDirectory) clearLists(lostRoster, lostDirectory);
    if (!lostDirectory && directoryResolved) restoreDirectoryReadRef.current = currentPage > 1;
  });
  useLayoutEffect(() => {
    if (lastListScope.current !== listScope) {
      lastListScope.current = listScope;
      knownDirectoryPeopleRef.current = [];
      clearRequests();
    }
    resumeLists();
  }, [clearRequests, listScope]);

  const needsDirectoryLoading = useEffectEvent(() =>
    !directoryResolved || (currentPage > 1 && !restoreDirectoryReadRef.current),
  );
  useEffect(() => {
    let cancelled = false;
    const generation = ++directoryReadGenerationRef.current;
    const isCurrent = () => !cancelled && generation === directoryReadGenerationRef.current;
    if (locked || !user || !userId || isFocusedCircleTask || tab === "nearby" || mutualPersonRef) return;
    directoryRequestPendingRef.current = true;
    const run = async () => {
      try {
        if (needsDirectoryLoading()) setLoading(true);
        setError(null);
        setErrorRateLimited(false);
        setDirectoryRefused(false);
        lastDirectoryReadAtRef.current = Date.now();
        const idToken = await user.getIdToken();
        if (!isCurrent()) return;
        const firstPage = restoreDirectoryReadRef.current ? 1 : currentPage;
        const restoredPeople: DirectoryPerson[] = [];
        let page;
        for (let index = firstPage; index <= currentPage; index++) {
          page = await ConnectionsService.searchDirectory({ idToken, query: trimmedQuery,
            page: index, limit: pageSize, audience: directoryAudience,
            excludeConnected: true,
            ...(trimmedQuery ? { typedSearch: true } : {}),
            ...(directorySearchFilter === "name" ? { nameOnly: true } : {}),
            ...(directorySearchFilter === "mail" ? { mailOnly: true } : {}),
          });
          restoredPeople.push(
            ...page.items.filter(
              (person) => person.relationship !== "connected",
            ),
          );
          if (!page.hasMore || !isCurrent()) break;
        }
        if (!page) return;
        const pageUnconnectedItems = page.items.filter(
          (person) => person.relationship !== "connected",
        );
        if (isCurrent()) {
          restoreDirectoryReadRef.current = false;
          setDirectoryPreview(false);
          setDirectoryResolved(true);
          if (!trimmedQuery && tab !== "advisors" && restoredPeople.length > 0) {
            knownDirectoryPeopleRef.current = [
              ...new Map(
                [...restoredPeople, ...knownDirectoryPeopleRef.current].map((person) => [
                  person.userId,
                  person,
                ]),
              ).values(),
            ];
          }
          // Keep server order and a single row per user when an offset page
          // overlaps after a directory update. Page one replaces the generation.
          setPeople((previous) =>
            firstPage === 1
              ? [...new Map(restoredPeople.map((person) => [person.userId, person])).values()]
              : [
                  ...new Map(
                    [...previous, ...pageUnconnectedItems].map((person) => [
                      person.userId,
                      person,
                    ]),
                  ).values(),
                ],
          );
          setHasMore(page.hasMore && page.items.length > 0);
          if (currentPage === 1) {
            directoryRetryAttemptRef.current = 0;
            if (!trimmedQuery) {
              saveDirectoryFirstPage(userId, directoryAudience, page);
            }
          }
          // Selections deliberately survive this. They used to be pruned to
          // whoever the new page happened to show, on the reasoning that a
          // count the reader cannot see is a promise the surface can't account
          // for -- but the promise was real and the pruning silently broke it:
          // four picked on page one became zero on arriving at page two, and
          // two more picked there read as "2 selected". The count is now backed by
          // the rows themselves, and the sheet lists every one of them by name
          // before anything is sent, so nothing is promised unseen.
        }
      } catch (loadError) {
        if (isCurrent()) {
          if (connectAccessEnded(loadError)) {
            CacheService.getInstance().invalidate(CACHE_KEYS.CONNECT_DIRECTORY_FIRST_PAGE(userId, directoryAudience));
            saveConnectListMemory(userId, "directory", null);
            knownDirectoryPeopleRef.current = [];
            setPeople([]);
            setHasMore(false);
            setSelectedPeople(new Map());
            setDirectoryResolved(false);
            setError("People are unavailable.");
            return;
          }
          // A refused or failed refresh of a list that is already on screen
          // changes nothing the person can see: the people they were shown are
          // still the best answer, and an error row (or a retry button to
          // press again and again) would only take them away. Only a list with
          // nothing to show, or a later page that did not arrive, reports it.
          const keepsKnownPeople =
            currentPage === 1 && peopleCountRef.current > 0;
          const rateLimited = isDirectoryRateLimited(loadError);
          // A refused browse read is retried quietly, whatever is on screen.
          if (currentPage === 1 && !trimmedQuery && rateLimited) {
            setDirectoryRefused(true);
          }
          if (!keepsKnownPeople) {
            setErrorRateLimited(rateLimited);
            setError(
              rateLimited
                ? "We'll keep trying and show everyone here as soon as they're ready."
                : loadError instanceof Error
                  ? loadError.message
                  : "Failed to load people",
            );
          }
        }
      } finally {
        if (isCurrent()) {
          directoryRequestPendingRef.current = false;
          setLoading(false);
        }
      }
    };
    const cancel = refreshAfterMotion(() => { if (isCurrent()) void run(); });
    return () => {
      cancelled = true;
      cancel();
      directoryRequestPendingRef.current = false;
    };
  }, [
    user,
    userId,
    listScope,
    trimmedQuery,
    currentPage,
    pageSize,
    locked,
    directoryAudience,
    directorySearchFilter,
    // A contact sync can connect people who are sitting in this list right
    // now. Their rows carry a `relationship` the server decided before the
    // sync ran, so without this the directory keeps offering "Connect" to
    // somebody it just connected you to, and the request that follows is
    // refused. Bumping the nonce starts a fresh first-page generation.
    directoryRefreshNonce,
    directoryRetryNonce,
    isFocusedCircleTask,
    tab,
    mutualPersonRef,
  ]);

  // A rate limit is not something the person can fix by pressing a button, so
  // there is no button: the read is retried on its own, with growing pauses,
  // until it succeeds.
  useEffect(() => {
    if (!directoryRefused) return;
    const timer = window.setTimeout(
      () => {
        directoryRetryAttemptRef.current += 1;
        setDirectoryRetryNonce((nonce) => nonce + 1);
      },
      directoryRetryDelayMs(directoryRetryAttemptRef.current),
    );
    return () => window.clearTimeout(timer);
  }, [directoryRefused]);

  const selectSurface = useCallback(
    (next: ConnectSurface) => {
      if (bareEntry && next === "all" && !requestedSurfaceRef.current) {
        setSurface(next);
        return;
      }
      const committedSurface = requestedSurfaceRef.current ?? routeSurface;
      // Selection changes at swipe snap, before the route commit. A late
      // reverse swipe must supersede the prior request even when the visible
      // pane and the last acknowledged URL already agree.
      const canRetry = requestedSurfaceTimerRef.current === null && next !== routeSurface;
      if (!canRetry && next === committedSurface && next === surface) return;
      requestedSurfaceRef.current = next;
      if (requestedSurfaceTimerRef.current !== null) {
        window.clearTimeout(requestedSurfaceTimerRef.current);
        requestedSurfaceTimerRef.current = null;
      }
      if (typeof window !== "undefined") {
        // End stale-echo suppression, but retain the submitted destination
        // until the route acknowledges it or another selection supersedes it.
        requestedSurfaceTimerRef.current = window.setTimeout(() => {
          requestedSurfaceTimerRef.current = null;
        }, 1200);
      }
      setSurface(next);
      const params = new URLSearchParams(searchParams.toString());
      // The default is written out explicitly. The App Router refuses a
      // navigation whose only change is that the whole query string
      // disappears -- measured on UAT and recorded in
      // `lib/navigation/top-shell-breadcrumbs.ts` -- so `?tab=all` is what
      // makes "back to People" a control that actually moves.
      params.set(CONNECT_SURFACE_PARAM, next);
      // A Circle you had open is not where "Circles" should take you next.
      // These params outlived the surface switch, so leaving for People
      // and tapping Circles again dropped you back inside the same roster
      // rather than at the list with New circle and Join with code on it.
      params.delete("action");
      params.delete("circleId");
      params.delete("code");
      // Leaving the people list discards a selection armed against it. A
      // six-person batch still primed under a list nobody can see is worse
      // than losing the picks: the button that sends it is on the other tab.
      if (next !== "all") {
        setIsSelectionMode(false);
        setSelectedPeople(new Map());
        setShowLimitBanner(false);
        setPendingRemoveTarget(null);
      }
      const href = `${ROUTES.CONNECT}?${params.toString()}`;
      if (customNativePresentationEnabled()) {
        // Both tabs are views of this document. Commit the URL with the
        // selection so a delayed router transition cannot undo the next tap.
        window.history.pushState(null, "", href);
      } else {
        beginRouteTransition(href, () => router.push(href, { scroll: false }), "programmatic", "contextual");
      }
    },
    [bareEntry, routeSurface, router, searchParams, surface],
  );

  const loadNextDirectoryBatch = useCallback(() => {
    if (
      surface === "circles" ||
      tab === "nearby" ||
      loading ||
      directoryRequestPendingRef.current ||
      (!hasMore && !error)
    )
      return;
    // Lock synchronously: multiple observer notifications may arrive before
    // React commits loading state. A failed batch retries its own page.
    directoryRequestPendingRef.current = true;
    if (error) setDirectoryRetryNonce((nonce) => nonce + 1);
    else setCurrentPage((page) => page + 1);
  }, [error, hasMore, loading, surface, tab]);

  useEffect(() => {
    const sentinel = directoryLoadMoreRef.current;
    if (
      !sentinel ||
      !hasMore ||
      loading ||
      error ||
      surface === "circles" ||
      tab === "nearby" ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadNextDirectoryBatch();
        }
      },
      { root: getAppScrollRoot(), rootMargin: "240px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [error, hasMore, loading, loadNextDirectoryBatch, surface, tab]);

  const sendConnectionRequest = useCallback(
    async (
      person: DirectoryPerson,
      requestedScopeHandles: string[] = [],
      offeredScopeHandles: string[] = [],
    ): Promise<boolean> => {
      if (!user || !userId) return false;
      const ownerId = userId;
      const directoryRead = directoryReadGenerationRef.current;
      const generation = batchDraftGenerationRef.current;
      const isCurrent = () =>
        connectOwnerRef.current === ownerId &&
        batchDraftGenerationRef.current === generation;
      try {
        setBusyId(person.userId);
        const idToken = await user.getIdToken();
        if (!isCurrent()) return false;
        const request = await ConnectionsService.sendRequest({
          idToken,
          addresseeUserId: person.userId,
          requestedScopeHandles,
          offeredScopeHandles,
        });
        if (!isCurrent()) return false;
        if (request.status !== "pending")
          throw new Error(
            "The request state changed. Refresh Connect before trying again.",
          );
        // A return read started before this send cannot undo the confirmed request.
        ++requestsGeneration.current;
        if (directoryRequestPendingRef.current && directoryReadGenerationRef.current === directoryRead) {
          ++directoryReadGenerationRef.current;
          directoryRequestPendingRef.current = false;
          setLoading(false);
        }
        const outgoing = request.requesterUserId === ownerId;
        setPeople((prev) =>
          prev.map((p) =>
            p.userId === person.userId
              ? {
                  ...p,
                  relationship: outgoing
                    ? "pending_outgoing"
                    : "pending_incoming",
                }
              : p,
          ),
        );
        if (outgoing)
          setOutgoingRequestIds((current) => ({
            ...current,
            [person.userId]: request.id,
          }));
        CacheSyncService.onConnectionCapabilityMutated(userId);
        // A Circle roster open behind this sheet is now stale: the row that
        // said "Connect" should say "Requested". Re-read rather than patch.
        toast.success(
          outgoing
            ? "Connection request sent"
            : "This person already asked to connect. Review their request.",
          { className: connectTypography.toast },
        );
        if (!outgoing)
          router.push(
            buildConsentCenterHref("pending", { requestId: request.id }),
          );
        return true;
      } catch (sendError) {
        if (!isCurrent()) return false;
        toast.error(
          sendError instanceof Error
            ? sendError.message
            : "Failed to send request", { className: connectTypography.toast },
        );
        return false;
      } finally {
        if (isCurrent()) setBusyId(null);
      }
    },
    [user, userId, router],
  );

  const sendConnectRequest = useCallback(
    async (person: DirectoryPerson) => {
      await sendConnectionRequest(person);
    },
    [sendConnectionRequest],
  );

  /**
   * A match from the results sheet follows the same one-tap request path as a
   * directory row. Connect no longer opens an extra capability dialog here.
   */
  const requestConnectionFromContactMatch = useCallback(
    async (matchUserId: string) => {
      const match = contactSync.result?.matches.find(
        (candidate) => candidate.userId === matchUserId,
      );
      contactSync.setResultsOpen(false);
      await sendConnectRequest({
        userId: matchUserId,
        displayName: match?.displayName ?? null,
        photoUrl: null,
        email: null,
        relationship: "none",
      });
    },
    [contactSync, sendConnectRequest],
  );

  const handleConnect = useCallback(
    (person: DirectoryPerson) => {
      if (!user || isSelectionMode) return;
      const cta = relationshipCta(person.relationship);
      if (cta.action === "respond") {
        router.push(buildConsentCenterHref("pending"));
        return;
      }
      if (cta.action === "connect") void sendConnectRequest(person);
    },
    [isSelectionMode, router, sendConnectRequest, user],
  );

  const handleRemove = useCallback(
    async (connection: ConnectionSummaryEntry) => {
      if (!user || !userId) return;
      const generation = batchDraftGenerationRef.current;
      const isCurrent = () => connectOwnerRef.current === userId && batchDraftGenerationRef.current === generation;
      try {
        setBusyId(connection.connectionId);
        const idToken = await user.getIdToken();
        if (!isCurrent()) return;
        await ConnectionsService.removeConnection({
          idToken,
          connectionId: connection.connectionId,
        });
        if (!isCurrent()) return;
        await refreshConnectionsFirstPage({
          audience: connectionAudienceRef.current,
          removedConnection: true,
        });
        if (!isCurrent()) return;
        setCircleRefreshToken((token) => token + 1);
        suppressNextLocalGraphEventRef.current = true;
        CacheSyncService.onConnectionGraphMutated(userId);
        // Let the directory offer "Connect" again for this person.
        setPeople((prev) =>
          prev.map((p) =>
            p.userId === connection.userId ? { ...p, relationship: "none" } : p,
          ),
        );
        toast.success("Connection removed", { className: connectTypography.toast });
      } catch (removeError) {
        if (!isCurrent()) return;
        toast.error(
          removeError instanceof Error
            ? removeError.message
            : "Failed to remove connection", { className: connectTypography.toast },
        );
      } finally {
        if (isCurrent()) { setBusyId(null); setPendingRemoveTarget(null); }
      }
    },
    [refreshConnectionsFirstPage, user, userId],
  );

  const handleLoadMoreConnections = useCallback(async () => {
    if (
      connectionsFirstPageRequestRef.current !== null ||
      connectionsLoadingMore ||
      !connectionsHasMore
    ) {
      return;
    }
    const requestId = ++connectionsRequestRef.current;
    setConnectionsLoadingMore(true);
    try {
      const result = await loadConnectionsPage(
        connectionsPage + 1,
        connectionAudience,
      );
      if (requestId !== connectionsRequestRef.current || !result) return;
      setRosterState(current => {
        const merged = new Map((current.page?.items ?? []).map(row => [row.connectionId, row]));
        for (const row of result.items) merged.set(row.connectionId, row);
        return { ...current, page: { ...result, items: Array.from(merged.values()) } };
      });
    } finally {
      if (requestId === connectionsRequestRef.current) {
        setConnectionsLoadingMore(false);
      }
    }
  }, [
    connectionAudience,
    connectionsHasMore,
    connectionsLoadingMore,
    connectionsPage,
    loadConnectionsPage,
  ]);

  // The per-connection "Scopes" viewer is deliberately absent. It opened a
  // read-only dialog of raw scope handles with every row disabled — no action,
  // no explanation, and mostly the internal handle string itself. Connect
  // currently carries a single real capability, so the list told people
  // nothing they could act on. Bring it back with the surface it describes.

  /**
   * The (person, capability) pairs a bulk request can ask for.
   *
   * Flattened here rather than in the sheet so the empty case is one check
   * instead of a nested search through every person's catalog.
   */
  const batchRequestableRows = useMemo(() => {
    if (!batchConnectDraft) return [];
    return batchConnectDraft.people.flatMap((person) => {
      const catalog = batchConnectDraft.catalogs[person.userId];
      if (!catalog) return [];
      return catalog.items.map((item) => ({
        userId: person.userId,
        title: connectPersonName(person),
        item,
      }));
    });
  }, [batchConnectDraft]);

  /**
   * What the caller can offer. Identical for every counterpart, because these
   * handles belong to the caller, so the sheet asks once rather than per person.
   */
  const batchOfferableItems = useMemo(() => {
    if (!batchConnectDraft) return [];
    const byHandle = new Map<string, ConnectionScopeCatalog["items"][number]>();
    for (const catalog of Object.values(batchConnectDraft.catalogs)) {
      for (const item of catalog.offerableItems) {
        if (!byHandle.has(item.handle)) byHandle.set(item.handle, item);
      }
    }
    return [...byHandle.values()];
  }, [batchConnectDraft]);

  /**
   * Open the review sheet for a bulk request, and load what each person can be
   * asked for.
   *
   * The catalog is per counterpart, and its handles are per owner: the same
   * capability has a different handle for every person. A bulk send that reused
   * one person's handle for another would not fail -- the server drops an
   * unrecognised handle and returns success -- so the reader would be told
   * eight advisors had been asked for Picks when only one had been.
   */
  const openBatchConnectDraft = useCallback(
    async (people: DirectoryPerson[]) => {
      if (!user || !userId || people.length === 0) return;
      // Close the sheet, change the selection, reopen: the first load is still
      // in flight and would land on the second draft, clearing its loading flag
      // before its own catalogs arrive. That un-holds Send with no handles
      // collected -- a send reported as a success that asked for nothing, which
      // is the failure this whole sheet exists to end. Only the newest open
      // gets to write.
      const generation = batchDraftGenerationRef.current + 1;
      batchDraftGenerationRef.current = generation;
      const ownerId = userId;
      const isCurrent = () =>
        batchDraftGenerationRef.current === generation &&
        connectOwnerRef.current === ownerId;
      setBatchConnectDraft({
        ownerId,
        people,
        catalogs: {},
        requestedHandles: {},
        offeredHandles: [],
        loadingCatalogs: true,
      });
      try {
        const idToken = await user.getIdToken();
        if (!isCurrent()) return;
        const loaded = await mapWithConcurrency(
          people,
          CONNECT_REQUEST_CONCURRENCY,
          async (person) => {
            try {
              if (!isCurrent()) return null;
              return await ConnectionsService.getScopeCatalog({
                idToken,
                counterpartUserId: person.userId,
              });
            } catch {
              // One person's catalog being unavailable is not a reason to
              // refuse the other seven. They are shown with nothing to ask
              // for, which is what a scopeless request already means.
              return null;
            }
          },
        );
        const catalogs: Record<string, ConnectionScopeCatalog> = {};
        loaded.forEach((catalog, index) => {
          const person = people[index];
          if (catalog && person) catalogs[person.userId] = catalog;
        });
        if (!isCurrent()) return;
        setBatchConnectDraft((current) =>
          current === null
            ? current
            : { ...current, catalogs, loadingCatalogs: false },
        );
      } catch {
        if (!isCurrent()) return;
        setBatchConnectDraft((current) =>
          current === null ? current : { ...current, loadingCatalogs: false },
        );
      }
    },
    [user, userId],
  );

  useEffect(() => {
    if (!user || !userId || !commandReviewPerson || commandReviewPerson.length > 128)
      return;
    const key = `${userId}:${commandReviewPerson}`;
    if (openedCommandReview.current === key) return;
    let cancelled = false;
    void (async () => {
      try {
        const idToken = await user.getIdToken();
        if (cancelled) return;
        const result = await ConnectionsService.getPersonContext({
          idToken,
          counterpartUserId: commandReviewPerson,
        });
        if (cancelled) return;
        openedCommandReview.current = key;
        if (
          result.person.relationship === "pending_incoming" &&
          result.request?.direction === "incoming"
        ) {
          router.push(
            buildConsentCenterHref("pending", {
              requestId: result.request.id,
              from: `${ROUTES.CONNECT}?${new URLSearchParams({ [CONNECT_REVIEW_PERSON_PARAM]: commandReviewPerson })}`,
            }),
          );
        } else if (result.person.relationship === "none") {
          await openBatchConnectDraft([result.person]);
        } else {
          toast.info(
            result.person.relationship === "connected"
              ? "This connection is active. Continue your Location task to check its requirements."
              : "Your connection request is still pending. Nothing has been sent again.", { className: connectTypography.toast },
          );
        }
      } catch {
        if (!cancelled)
          toast.error(
            "This connection could not be checked. Refresh Connect or cancel the task.", { className: connectTypography.toast },
          );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, userId, commandReviewPerson, openBatchConnectDraft, router]);

  const toggleBatchRequestedHandle = useCallback(
    (userId: string, handle: string, checked: boolean) => {
      setBatchConnectDraft((current) => {
        if (!current) return current;
        const existing = current.requestedHandles[userId] ?? [];
        const next = checked
          ? [...new Set([...existing, handle])]
          : existing.filter((candidate) => candidate !== handle);
        return {
          ...current,
          requestedHandles: { ...current.requestedHandles, [userId]: next },
        };
      });
    },
    [],
  );

  const toggleBatchOfferedHandle = useCallback(
    (handle: string, checked: boolean) => {
      setBatchConnectDraft((current) => {
        if (!current) return current;
        const next = checked
          ? [...new Set([...current.offeredHandles, handle])]
          : current.offeredHandles.filter((candidate) => candidate !== handle);
        return { ...current, offeredHandles: next };
      });
    },
    [],
  );

  const handleConnectMultiple = useCallback(async () => {
    if (
      !user ||
      !userId ||
      !batchConnectDraft ||
      batchConnectDraft.ownerId !== userId ||
      batchConnectDraft.loadingCatalogs ||
      batchSendingRef.current ||
      batchConnectDraft.people.length === 0
    )
      return;
    const draft = batchConnectDraft;
    const draftPeople = draft.people;
    const ownerId = userId;
    const generation = batchDraftGenerationRef.current;
    const isCurrent = () =>
      connectOwnerRef.current === ownerId &&
      batchDraftGenerationRef.current === generation;

    // Keep the dispatch boundary bounded even if selection state is restored or
    // changed outside the row controls.
    if (draftPeople.length > MAX_BULK_CONNECTION_REQUESTS) {
      toast.error(
        `Select no more than ${MAX_BULK_CONNECTION_REQUESTS} people at a time.`, { className: connectTypography.toast },
      );
      return;
    }

    batchSendingRef.current = true;
    setIsConnectingMultiple(true);
    const successfulUserIds = new Set<string>();

    try {
      const idToken = await user.getIdToken();
      if (!isCurrent()) return;

      // Anyone already asked is skipped: a pending request in either direction
      // makes the server return the existing one and discard the scopes, so
      // including them would report a send that attached nothing.
      const sendable = draftPeople.filter(
        (person) => person.relationship === "none",
      );

      const results = await mapWithConcurrency(
        sendable,
        CONNECT_REQUEST_CONCURRENCY,
        async (person) => {
          try {
            if (!isCurrent()) return { success: false, person } as const;
            const request = await ConnectionsService.sendRequest({
              idToken,
              addresseeUserId: person.userId,
              // This person's own handles, never another's.
              requestedScopeHandles:
                draft.requestedHandles[person.userId] ?? [],
              offeredScopeHandles: draft.offeredHandles,
            });
            if (request.status !== "pending")
              return { success: false, person } as const;
            return { success: true, person, request } as const;
          } catch (sendError) {
            console.error(
              `Failed to send request to ${person.userId}`,
              sendError,
            );
            return { success: false, person } as const;
          }
        },
      );
      if (!isCurrent()) return;

      const outgoing: Record<string, string> = {};
      const incoming = new Set<string>();
      for (const result of results) {
        if (result.success) {
          if (result.request.requesterUserId === ownerId)
            outgoing[result.person.userId] = result.request.id;
          else incoming.add(result.person.userId);
          successfulUserIds.add(result.person.userId);
        }
      }
      if (successfulUserIds.size > 0) {
        setOutgoingRequestIds((current) => ({ ...current, ...outgoing }));
      }

      setPeople((prev) =>
        prev.map((p) =>
          successfulUserIds.has(p.userId) && p.relationship === "none"
            ? {
                ...p,
                relationship: incoming.has(p.userId)
                  ? "pending_incoming"
                  : "pending_outgoing",
              }
            : p,
        ),
      );

      const failedCount = sendable.length - successfulUserIds.size;
      if (successfulUserIds.size > 0) {
        CacheSyncService.onConnectionCapabilityMutated(userId);
        // Report what happened rather than only what worked. A partial send
        // that says "Sent 6 requests" leaves two people quietly unasked.
        const sentCount = Object.keys(outgoing).length;
        toast.success(
          [
            sentCount
              ? `Sent ${sentCount} connection request${sentCount === 1 ? "" : "s"}.`
              : "",
            incoming.size
              ? `${incoming.size} incoming request${incoming.size === 1 ? " needs" : "s need"} your review.`
              : "",
            failedCount ? `${failedCount} couldn't be sent.` : "",
          ]
            .filter(Boolean)
            .join(" "), { className: connectTypography.toast },
        );
        if (incoming.size === 1 && sendable.length === 1) {
          const response = results.find(
            (result) => result.success && incoming.has(result.person.userId),
          );
          if (response?.success)
            router.push(
              buildConsentCenterHref("pending", {
                requestId: response.request.id,
              }),
            );
        }
      } else if (sendable.length === 0) {
        toast.error("Already asked.", { className: connectTypography.toast });
      } else {
        toast.error("Couldn't send. Try again.", { className: connectTypography.toast });
      }

      // Only the people who were actually sent leave the selection. Anyone who
      // failed stays picked, so retrying does not mean finding them again --
      // which, now that picks survive paging, could otherwise mean paging back
      // through the directory to rebuild a selection that already existed.
      setSelectedPeople((current) => {
        if (successfulUserIds.size === 0 && sendable.length > 0) return current;
        const next = new Map(current);
        // Nobody sendable means nothing here is still actionable, so the whole
        // selection goes rather than leaving rows checked that cannot be sent.
        if (sendable.length === 0) return new Map();
        successfulUserIds.forEach((userId) => next.delete(userId));
        return next;
      });
      if (successfulUserIds.size === sendable.length) {
        setIsSelectionMode(false);
        setBatchConnectDraft(null);
      } else {
        setBatchConnectDraft((current) =>
          current === null
            ? current
            : {
                ...current,
                people: current.people.filter(
                  (person) => !successfulUserIds.has(person.userId),
                ),
              },
        );
      }
    } catch {
      if (isCurrent()) toast.error("Couldn't send. Try again.", { className: connectTypography.toast });
    } finally {
      if (isCurrent()) {
        batchSendingRef.current = false;
        setIsConnectingMultiple(false);
      }
    }
  }, [user, userId, batchConnectDraft, router]);

  const cancelConnectionRequest = useCallback(
    async (person: DirectoryPerson) => {
      if (!user || !userId) return;
      const requestId = outgoingRequestIds[person.userId] || person.userId;
      try {
        setBusyId(person.userId);
        const idToken = await user.getIdToken();
        await ConnectionsService.cancel({ idToken, requestId });
        setPeople((current) =>
          current.map((candidate) =>
            candidate.userId === person.userId
              ? { ...candidate, relationship: "none" }
              : candidate,
          ),
        );
        setOutgoingRequests((current) =>
          current.filter((item) => item.id !== requestId && item.counterpartUserId !== person.userId),
        );
        setOutgoingRequestIds((current) => {
          const { [person.userId]: _cancelled, ...remaining } = current;
          return remaining;
        });
        CacheSyncService.onConnectionCapabilityMutated(userId);
        setCircleRefreshToken((token) => token + 1);
      } catch (cancelError) {
        toast.error(
          cancelError instanceof Error
            ? cancelError.message
            : "Failed to cancel connection request", { className: connectTypography.toast },
        );
      } finally {
        setBusyId(null);
      }
    },
    [outgoingRequestIds, user, userId],
  );

  const handleRespondIncoming = useCallback(
    async (request: ConnectionRequest, decision: "accept" | "reject") => {
      if (!user || !userId || pendingActionId) return;
      // A lock or another account while this waits ends it.
      const current = () => authGeneration === getAuthSessionGeneration() &&
        unlockGeneration === snapshotVaultUnlockGeneration();
      try {
        setPendingActionId(request.id);
        const idToken = await user.getIdToken();
        if (!current()) return;
        if (decision === "accept") {
          await ConnectionsService.accept({ idToken, requestId: request.id });
          if (!current()) return;
          toast.success(
            `Connected with ${connectPersonName({ displayName: request.counterpartDisplayName }, "Connection")}`,
            { className: connectTypography.toast },
          );
        } else {
          await ConnectionsService.reject({ idToken, requestId: request.id });
          if (!current()) return;
        }
        // A hidden Feed must not offer this again while it reads.
        markFeedRequestSettled(userId, request.id);
        setIncomingRequests((current) => current.filter((item) => item.id !== request.id));
        CacheSyncService.onConnectionGraphMutated(userId);
        void loadOutgoingRequestIds();
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Could not update request. Try again.",
          { className: connectTypography.toast },
        );
      } finally {
        setPendingActionId(null);
      }
    },
    [authGeneration, loadOutgoingRequestIds, pendingActionId, unlockGeneration, user, userId],
  );

  const handleCancelPendingOutgoing = useCallback(
    async (request: ConnectionRequest) => {
      if (!user || !userId || pendingActionId) return;
      try {
        setPendingActionId(request.id);
        const idToken = await user.getIdToken();
        await ConnectionsService.cancel({ idToken, requestId: request.id });
        setOutgoingRequests((current) => current.filter((item) => item.id !== request.id));
        setOutgoingRequestIds((current) => {
          const { [request.counterpartUserId]: _removed, ...rest } = current;
          return rest;
        });
        CacheSyncService.onConnectionCapabilityMutated(userId);
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Failed to cancel connection request",
          { className: connectTypography.toast },
        );
      } finally {
        setPendingActionId(null);
      }
    },
    [pendingActionId, user, userId],
  );

  const handleBlockConnection = useCallback(
    async (connection: ConnectionSummaryEntry) => {
      if (!user || !userId || blockingConnection) return;
      try {
        setBlockingConnection(true);
        const idToken = await user.getIdToken();
        await DirectMessagesService.blockUser({
          idToken,
          blockedUserId: connection.userId,
          ...(connection.publicPersonRef ? { blockedPersonRef: connection.publicPersonRef } : {}),
        });
        setPendingRemoveTarget(null);
        toast.success(
          `${connectPersonName(connection, "This person")} has been blocked.`,
          { className: connectTypography.toast },
        );
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Could not block this user. Try again.",
          { className: connectTypography.toast },
        );
      } finally {
        setBlockingConnection(false);
      }
    },
    [blockingConnection, user, userId],
  );

  // Present connections in a stable, predictable order: alphabetical by the
  // name the user sees (case-insensitive), falling back to the userId when a
  // display name is absent. Locale compare keeps accented names sensibly placed.
  // The server owns matching, ranking and order; this renders the page it
  // returned, unchanged.
  //
  // It used to re-filter here -- keep only rows whose name starts with the
  // query -- on top of a server that matched any substring. Filtering AFTER
  // the server has already applied LIMIT/OFFSET can only subtract from a page
  // that was chosen by the wrong rule, and it did: typing "n" asked for 8
  // rows, got the 8 alphabetically-first names merely CONTAINING an n (Anand,
  // Ankit, Arun...), and hid every one of them. The list rendered empty while
  // Nilesh and Nirmal sat pages deeper in a result set the reader could not
  // walk to, and "Next" stayed lit because `hasMore` described the rows the
  // server sent rather than the rows that survived. No amount of client
  // cleverness fixes that; the query itself had to select the right page.
  //
  // Both tiers the filter used to approximate now live in the SQL, so "n"
  // returns every N person A-Z and "rashid" still finds "Abdul Rashid",
  // ranked below the first-name matches rather than mixed in with them.
  //
  // Re-sorting here would reintroduce the same class of bug in a quieter
  // form: a client sort can only order the current page, so a name on page 2
  // could sort ahead of one on page 1 and the A-Z index would be a lie at
  // every boundary. One ordering, applied where the paging happens.
  //
  // `people` is therefore rendered directly, and there is deliberately no
  // second derived list. The original bug needed two: the empty state counted
  // one and the rows came from the other, so "8 rows, all hidden" was
  // indistinguishable from "8 rows" to every guard on the screen. With one
  // list there is nothing left to disagree.

  // ONE list, for the same reason the search results above are one list: the
  // heading's count, the empty state, and the rows must all be counting the
  // same thing. The RIAs tab used to render this list unfiltered, so it
  // repeated the People tab exactly -- someone who had not finished RIA
  // onboarding was listed under "RIAs", which is the one claim this tab makes.
  //
  // Filter before sort, and read `isRia` rather than the tab: a row says what
  // it is, so a connection the server has not annotated is simply not an
  // advisor, instead of becoming one by sitting under the advisor tab.
  const connectionSearch = useConnectionSearch({ ownerId: rosterState.live && userId && !locked ? listScope : null, query: debouncedConnectionsQuery, audience: connectionAudience, loadPage: loadConnectionsPage, revision: connections });
  const rosterPreview = !connectionSearch.active && !rosterState.live;
  const sortedConnections = useMemo(() => {
    if (connectionSearch.active) return connectionSearch.items;
    return [...connections].sort((a, b) => {
      const aTime = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
      const bTime = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
      const aValid = Number.isFinite(aTime);
      const bValid = Number.isFinite(bTime);
      if (aValid && bValid) return bTime - aTime;
      if (aValid) return -1;
      if (bValid) return 1;
      return 0;
    });
  }, [connectionSearch.active, connectionSearch.items, connections]);
  const pendingRemoveConnection = pendingRemoveTarget?.ownerId === userId && pendingRemoveTarget?.generation === batchDraftGenerationRef.current ? pendingRemoveTarget.connection : null;
  const removeDescription = pendingRemoveConnection
    ? `Remove ${connectPersonName(pendingRemoveConnection, "this person")} from your connections? Information sharing stays active until it expires unless you stop it in Access`
    : "";
  // Loaded, nothing to show, nothing failed: a new person with no network yet.
  const connectionsEmptyForNewPerson = connectionsLoaded && !connectionsRefreshError && !connectionsRefreshingFirstPage &&
    !connectionSearch.active && !connectionSearch.loading && !isAdvisorTab &&
    connectionsTotalCount === 0 && sortedConnections.length === 0;
  const circleIdeas = useCircleDiscoveryCardModel(useLivingConnections({
    currentUserId: userId, circlesState, ownerName: connectPersonName({ displayName: user?.displayName }), ownerPhotoUrl: user?.photoURL,
    connections: sortedConnections, totalCount: connectionsTotalCount,
    loading: !connectionsRefreshError && (!connectionsLoaded || connectionsRefreshingFirstPage) && sortedConnections.length === 0,
    error: Boolean(connectionsRefreshError), onFindPeople: () => { setConnectionView("discover"); setTab("people"); commitSurface("all"); },
    onCreateCircle: () => setCreateCircleDialogOpen(true), onRetry: handleRefreshConnections, onRetryCircles: () => setCircleRefreshToken(value => value + 1),
  }));


  const commitSurface = useCallback((value: string) => {
    if (value === "all" || value === "circles") selectSurface(value);
  }, [selectSurface]);
  const activeUnifiedConnectTab =
    surface === "circles" ? "circles" : connectionView;
  const unifiedConnectTabOptions = useMemo(
    () => connectUnifiedTabs("connections", "Connections").tabs,
    [],
  );
  const unifiedConnectTabSet = useMemo(
    () => ({
      id: "connect-views" as const,
      label: "Connection views",
      queryParam: null,
      activeValue: activeUnifiedConnectTab,
      tabs: unifiedConnectTabOptions,
    }),
    [activeUnifiedConnectTab, unifiedConnectTabOptions],
  );
  const handleUnifiedConnectTab = useCallback(
    (value: string) => {
      if (value === "circles") {
        commitSurface("circles");
        return;
      }
      const nextView = value === "discover" ? "discover" : "connections";
      setConnectionView(nextView);
      if (
        surface === "circles" ||
        requestedSurfaceRef.current === "circles" ||
        routeSurface === "circles"
      ) {
        commitSurface("all");
      }
    },
    [commitSurface, routeSurface, surface],
  );
  const handleUnifiedConnectSwipeChange = useCallback((value: string) => {
    if (value === "circles") {
      setSurface("circles");
      return;
    }
    setConnectionView(value === "discover" ? "discover" : "connections");
    setSurface("all");
  }, []);

  const rosterOrigin = useRef({ tab, connectionsQuery });
  useLayoutEffect(() => {
    rosterOrigin.current = { tab, connectionsQuery };
  }, [tab, connectionsQuery]);
  const savedProfileHref = useCallback((personRef: string) => {
    const { tab, connectionsQuery } = rosterOrigin.current;
    const params = new URLSearchParams({ [CONNECT_DIRECTORY_PARAM]: tab });
    const search = connectionsQuery.trim();
    if (search) params.set(CONNECT_SEARCH_QUERY_PARAM, search);
    return buildPersonProfileRoute(personRef, { from: `${CONNECT_CONNECTIONS_LIST_HREF}&${params}` });
  }, []);

  // Voice surface for Connect. Until this existed the route derived the
  // generic "app" screen, so One knew a person was somewhere in the app and
  // nothing more -- and Connect could not be named as a destination, which is
  // why an empty people list elsewhere had nowhere to send anyone.
  const connectVoiceSurfaceMetadata = useMemo(() => {
    if (mutualPersonRef) return {
      screenId: "connect", title: "Mutual connections",
      purpose: "View the people you and another person are both connected to. Open a person's profile, then return to this list. Back returns to Find people.",
      primaryEntity: null, selectedEntity: null, spokenSubject: "Mutual connections",
      sections: [], actions: [], controls: [], availableActions: [],
      activeSection: "Mutual connections", visibleModules: ["Mutual connections"],
      screenMetadata: { connect_surface: "all", mutual_connections_open: true },
    };
    const circleTaskTitle = connectCircleTaskTitle(circleFlowAction);
    if (isFocusedCircleTask && circleTaskTitle) {
      return {
        screenId: "connect.circle_task",
        title: circleTaskTitle,
        purpose:
          circleFlowAction === "create-circle"
            ? "This screen names a Circle and chooses its type."
            : "This screen reviews a Circle invite code before joining.",
        primaryEntity: null,
        selectedEntity: null,
        spokenSubject: circleTaskTitle,
        sections: [
          {
            id: "circle_task",
            title: circleTaskTitle,
            purpose:
              circleFlowAction === "create-circle"
                ? "Create one Circle, then add people after it exists."
                : "Enter a 12-character invite code and review the Circle before joining.",
          },
        ],
        actions: [
          {
            id:
              circleFlowAction === "create-circle"
                ? "connect.circle_create"
                : "connect.circle_review",
            actionId:
              circleFlowAction === "create-circle"
                ? "connect.circle_create"
                : "connect.circle_review",
            label:
              circleFlowAction === "create-circle"
                ? "Create Circle"
                : "Review Circle",
            purpose:
              circleFlowAction === "create-circle"
                ? "Create the named Circle."
                : "Review the invite code.",
          },
        ],
        controls: [],
        concepts: [],
        activeSection: circleTaskTitle,
        activeTab: "circles",
        visibleModules: [circleTaskTitle],
        focusedWidget: circleTaskTitle,
        availableActions: [
          circleFlowAction === "create-circle"
            ? "Create Circle"
            : "Review Circle",
        ],
        activeControlId: null,
        lastInteractedControlId: null,
        busyOperations: loading ? ["connect_circle_task_load"] : [],
        screenMetadata: {
          connect_surface: surface,
          circle_action: circleFlowAction,
          searching: false,
        },
      };
    }

    return {
      screenId: "connect",
      title: "Connect",
      purpose:
        "This screen finds people, sends connection requests, and manages who you are connected to.",
      // The subjects here are people, by name. None of that is safe
      // to say aloud, so this screen names only itself.
      primaryEntity: null,
      selectedEntity: null,
      spokenSubject:
        surface === "circles"
          ? "Connect, Circles tab"
          : `Connect, ${CONNECT_TAB_LABEL[tab]} tab`,
      sections: [
        {
          id: "circles",
          title: "Circles",
          purpose:
            "See the groups you are in -- Trusted is manually managed, the SMS Circle gets your SMS -- and open one to manage who is in it.",
        },
        {
          id: "people",
          title: "People",
          purpose:
            "Search One profiles by name, and manage existing connections.",
        },
        {
          id: "advisors",
          title: "Advisors",
          purpose:
            "Search only people whose registered investment adviser profile is verified.",
        },
        {
          id: "nearby",
          title: "Around you",
          purpose:
            "Find verified advisors and insurance agents, and businesses, near your current location.",
        },
      ],
      actions: [
        { id: "connect.open_connections", actionId: "connect.open_connections", label: "Open My connections", purpose: "Show accepted connections and their separate search." },
        {
          id: "connect.open_people",
          actionId: "connect.open_people",
          label: "Open Connect people",
          purpose: "Show Find people and the people directory.",
        },
        {
          id: "connect.open_nearby",
          actionId: "connect.open_nearby",
          label: "Open advisors around you",
          purpose: "Show advisors near you.",
        },
        {
          id: "connect.search_people",
          actionId: "connect.search_people",
          label: "Search for someone to connect with",
          purpose: "Search the directory by name or mail.",
        },
        {
          id: "connect.send_request",
          actionId: "connect.send_request",
          label: "Send a connection request",
          purpose:
            "Send a request to one exact name after the person confirms by voice.",
        },
      ],
      // Only the search box carries a `data-voice-control-id` anchor. The tab
      // strip is the shared TopShellTabs, which has no per-option control id,
      // so claiming one here would describe a hook that does not exist.
      controls: surface === "all" && connectionView === "discover" && tab !== "nearby" ? [
        {
          id: "one-connect-search",
          label: "Search people",
          purpose: "Search the directory by name or mail.",
          actionId: "connect.search_people",
          role: "textbox",
        },
      ] : [],
      concepts: [
        {
          id: "connection",
          label: "Connection",
          explanation:
            "A connection is a person who has accepted your request. Connections are who you can share things with, including your location.",
          aliases: ["connection", "connections", "connected people"],
        },
      ],
      activeSection: surface === "circles" ? "Circles" : connectionView === "connections" ? "My connections" : CONNECT_TAB_LABEL[tab],
      activeTab: surface === "circles" ? "circles" : connectionView === "connections" ? "connections" : tab,
      visibleModules:
        surface === "circles" ? ["Your circles", "Joined circles", "Circle ideas"] : connectionView === "connections" ? ["My connections"] : tab === "nearby"
          ? [
              "Advisors near you",
              "Insurance agents near you",
              "Places near you",
            ]
          : tab === "advisors"
            ? ["Your connections", "Verified advisers directory"]
            : ["Your connections", "People directory"],
      focusedWidget:
        surface === "circles" ? "Circles tab" : `${CONNECT_TAB_LABEL[tab]} tab`,
      availableActions: [
        "Open Connect people",
        "Open advisors around you",
        "Search for someone to connect with",
        "Open your circles",
      ],
      activeControlId: null,
      lastInteractedControlId: null,
      busyOperations: connectionView === "connections" ? (connectionSearch.active ? connectionSearch.loading : connectionsRefreshingFirstPage) ? ["connect_connections_load"] : [] : loading ? ["connect_directory_load"] : [],
      // Counts only -- never who.
      screenMetadata: {
        connect_tab: tab,
        // The outer axis, reported separately: `connect_tab` has always
        // meant which directory, and reusing it for a different question
        // would silently change what every existing reading of it meant.
        connect_surface: surface,
        connection_view: connectionView,
        circle_count: circlesState.count,
        connection_count: connectionsTotalCount,
        has_load_error: connectionView === "connections" ? (connectionSearch.active ? connectionSearch.error : connectionsRefreshError) : Boolean(error),
        searching: connectionView === "connections" ? connectionsQuery.trim().length > 0 : query.trim().length > 0,
      },
    };
  }, [
    mutualPersonRef,
    circleFlowAction,
    circlesState.count,
    connectionsTotalCount,
    connectionSearch.active,
    connectionSearch.loading,
    connectionSearch.error,
    connectionsRefreshingFirstPage,
    connectionsRefreshError,
    connectionView,
    connectionsQuery,
    error,
    isFocusedCircleTask,
    loading,
    query,
    surface,
    tab,
  ]);
  usePublishVoiceSurfaceMetadata(connectVoiceSurfaceMetadata);

  // Each of these brings the directory surface forward before touching the hub
  // tab. `setTab` alone moves a control that is not active while Circles is
  // showing, so "open people" reported success and did nothing --
  // and a voice action that lies about what happened is worse than one that
  // refuses, because the person stops watching for the result.
  useLocalOnboardingActionHandler("connect.open_people", () => {
    selectSurface("all");
    setConnectionView("discover");
    setTab("people");
    return { status: "succeeded", summary: "Connect people opened." };
  });
  useLocalOnboardingActionHandler("connect.explore_network", () => {
    const opened = openPersonProfilePreview({ networkList: "discovery" });
    return { status: opened ? "succeeded" : "blocked", summary: opened ? "Your network opened." : "Open Connect and try again." };
  });
  useLocalOnboardingActionHandler("connect.open_connections", () => {
    selectSurface("all");
    setTab("people");
    setConnectionView("connections");
    return { status: "succeeded", summary: "My connections opened." };
  });
  useLocalOnboardingActionHandler("connect.open_nearby", () => {
    selectSurface("all");
    setConnectionView("discover");
    setTab("nearby");
    return { status: "succeeded", summary: "Advisors around you opened." };
  });
  useLocalOnboardingActionHandler("connect.search_people", (slots) => {
    // The model provides only the words it heard. This mounted surface resolves
    // those words against the directory it already holds; no account id or
    // contact information crosses the voice boundary.
    const person = typeof slots.person === "string" ? slots.person.trim() : "";
    if (!person) {
      return {
        status: "blocked",
        summary: "Say the name to search for in Connect.",
      };
    }
    selectSurface("all");
    setConnectionView("discover");
    setTab("people");
    setSearchFilterMode("all");
    setQuery(person);
    setDirectoryQuery(person.slice(0, CONNECT_SEARCH_MAX_LENGTH));
    searchInputRef.current?.focus();
    return {
      status: "succeeded",
      summary: "Searching Connect for the name you gave.",
    };
  });
  const prepareConnection =
    (remove: boolean): LocalActionPreparer =>
    async (slots, chosenResourceId) => {
      if (!user || !userId)
        return {
          status: "blocked",
          gate: "permission",
          summary: "Sign in to manage connections.",
        };
      const person =
        typeof slots.person === "string" ? slots.person.trim() : "";
      const key = remove ? "connectionId" : "userId";
      const selected = Object.prototype.hasOwnProperty.call(slots, key)
        ? slots[key]
        : chosenResourceId;
      if (
        selected !== undefined &&
        (typeof selected !== "string" ||
          !selected.trim() ||
          selected.length > 256)
      ) {
        return {
          status: "blocked",
          gate: "input",
          summary: "Choose one person again.",
        };
      }
      if (!person)
        return {
          status: "blocked",
          gate: "input",
          summary: "Who is this for?",
        };
      try {
        const idToken = await user.getIdToken();
        if (remove) {
          const result = await resolveConnectionForVoice({
            idToken,
            spokenName: person,
            connectionId: String(selected ?? ""),
          });
          if (!result.complete || result.matches.length !== 1)
            return {
              status: "blocked",
              gate: "input",
              summary: "Choose one current connection.",
            };
          const row = result.matches[0]!;
          return {
            status: "ready",
            binding: {
              owner: userId,
              connectionId: row.connectionId,
              person: row.displayName,
            },
            summary: `Remove your connection with ${connectPersonName(row)}?`,
          };
        }
        const candidates: DirectoryPerson[] = [];
        const query =
          person.split(/\s+/).sort((a, b) => b.length - a.length)[0] ?? person;
        let complete = false;
        for (let page = 1; page <= DIRECTORY_RESOLVE_MAX_PAGES; page += 1) {
          const result = await ConnectionsService.searchDirectory({
            idToken,
            query,
            page,
            limit: DIRECTORY_RESOLVE_PAGE_SIZE,
            nameOnly: true,
          });
          candidates.push(...result.items);
          if (!result.hasMore) {
            complete = true;
            break;
          }
        }
        const matches = matchByName(
          candidates,
          person,
          (row) => row.displayName,
        ).filter((row) => selected === undefined || row.userId === selected);
        if (
          (!complete && selected === undefined) ||
          matches.length !== 1 ||
          matches[0]!.relationship !== "none"
        ) {
          return {
            status: "blocked",
            gate: "input",
            summary: "Choose one person who can receive a new request.",
          };
        }
        const row = matches[0]!;
        return {
          status: "ready",
          binding: {
            owner: userId,
            userId: row.userId,
            person: row.displayName,
          },
          summary: `Send a connection request to ${connectPersonName(row)}?`,
        };
      } catch {
        return {
          status: "blocked",
          gate: "permission",
          summary: "Connections could not be checked. Try again.",
        };
      }
    };

  useLocalOnboardingActionHandler(
    "connect.send_request",
    async (slots, context) => {
      if (
        context?.preparedBinding &&
        !context.directiveId &&
        !context.humanConfirmationToken
      ) {
        return {
          status: "blocked",
          summary: "Confirm the connection request in the app first.",
        };
      }
      if (context?.preparedBinding)
        slots = { ...slots, ...context.preparedBinding };
      const spokenName =
        typeof slots.person === "string" ? slots.person.trim() : "";
      // Set only by the disambiguation card, which resolves a name the person
      // already saw into the one account they pointed at. It skips the matcher
      // entirely rather than re-running it: the ambiguity has been settled by a
      // human, and re-deriving it from the same words would just fail the same
      // way and bounce the card straight back.
      const chosenUserId =
        typeof slots.userId === "string" ? slots.userId.trim() : "";
      if (
        Object.prototype.hasOwnProperty.call(slots, "userId") &&
        (!chosenUserId || chosenUserId.length > 256)
      ) {
        return { status: "blocked", summary: "Choose the person again." };
      }
      if (!user) {
        return {
          status: "blocked",
          summary: "Sign in before sending a connection request.",
        };
      }
      if (!spokenName && !chosenUserId) {
        return {
          status: "blocked",
          summary: "Say the person's full name before sending a request.",
        };
      }

      try {
        const idToken = await user.getIdToken();
        // Read the whole result set for this name, not its first three rows.
        //
        // This searched page 1 at limit 3 and refused outright whenever
        // `hasMore` was true, so it could never tell "no such person" from "not
        // on the first page" -- and it answered both with "I could not identify
        // one exact person by that name", about people who were plainly there.
        // Bounded, because a directory is unbounded and a runaway loop here
        // would be worse than a refusal.
        // Search on ONE word, then match the full name here.
        //
        // The server predicate is a single substring test --
        // `LOWER(display_name) LIKE '%' || query || '%'` -- so passing the whole
        // spoken name makes the whole name have to appear, contiguously, exactly
        // as stored. "Abdul Rashid" then finds nobody when the directory holds
        // "Abdul R.", and "Abdul" finds nobody when it holds "Abdul Kumar
        // Rashid". Reported as voice being unable to find people plainly visible
        // in the list, which is exactly what it was: the query could not reach
        // them, so there was never a candidate for the matcher to consider.
        //
        // One token maximises what comes back; deciding WHICH person stays here,
        // where the whole name is available. Longest word rather than first,
        // because it is the most selective and least likely to be a title or
        // initial.
        const searchTerm =
          spokenName
            .split(/\s+/)
            .filter(Boolean)
            .sort((left, right) => right.length - left.length)[0] ?? spokenName;
        const candidates: DirectoryPerson[] = [];
        for (
          let pageNumber = 1;
          pageNumber <= DIRECTORY_RESOLVE_MAX_PAGES;
          pageNumber += 1
        ) {
          const page = await ConnectionsService.searchDirectory({
            idToken,
            query: searchTerm,
            page: pageNumber,
            limit: DIRECTORY_RESOLVE_PAGE_SIZE,
            nameOnly: true,
          });
          candidates.push(...page.items);
          if (!page.hasMore) break;
        }
        // Same matcher the cancel and remove actions use: exact wins outright,
        // and only when nothing is exact does a prefix or whole-word match
        // count, so "Sarah" finds "Sarah Chen" without "Chen" matching every
        // Chen. Requiring full-name equality made the person say a name the way
        // the directory happens to store it, which is not something they can
        // know.
        // A resolved id wins outright: the person has already pointed at a row.
        const exactMatches = chosenUserId
          ? candidates.filter(
              (c) =>
                c.userId === chosenUserId &&
                (!spokenName ||
                  matchByName([c], spokenName, (entry) => entry.displayName)
                    .length === 1),
            )
          : matchByName(candidates, spokenName, (c) => c.displayName);
        if (exactMatches.length === 0) {
          return {
            status: "blocked",
            summary: chosenUserId
              ? "That person is no longer in the directory."
              : `I could not find anyone called ${spokenName} in Connect.`,
          };
        }
        if (exactMatches.length > 1) {
          // Show them instead of asking. Naming the candidates aloud was already
          // better than "be more specific", but it cannot resolve the ordinary
          // case where two accounts share a display name -- there is no utterance
          // that separates them, so the person is asked for something they cannot
          // give. What tells them apart is the handle under the name, so it has
          // to be seen.
          return {
            status: "blocked",
            summary: `${exactMatches.length} people are called ${spokenName}. Pick the right one.`,
            data: {
              [VOICE_DISAMBIGUATION_DATA_KEY]: {
                actionId: "connect.send_request",
                resolveSlot: "userId",
                slots: { person: spokenName },
                prompt: `${exactMatches.length} people are called ${spokenName}.`,
                candidates: exactMatches.map((c) => ({
                  id: c.userId,
                  name: connectPersonName(c, "Someone"),
                  // Match the name-only directory; contact identifiers stay out
                  // of visible result cards as well as the list.
                  detail: null,
                  ...connectCandidateAffordance(c.relationship),
                })),
              },
            },
          };
        }
        const person = exactMatches[0];
        if (!person) {
          return {
            status: "blocked",
            summary: "I could not identify one exact person by that name.",
          };
        }
        const personName = connectPersonName(person);
        // The backend already distinguishes these four, and collapsing them lost
        // the only part the person needed. "A new connection request is not
        // available" was returned when they were ALREADY connected -- which is
        // success -- and equally when the other party had yet to accept, when
        // the person had an invitation of their own sitting unread, and when
        // something had genuinely gone wrong. Reported as One saying it needed
        // approval for something already done.
        //
        // Only `none` sends. The rest each mean something specific and are said
        // plainly, because two of them are not problems at all.
        if (person.relationship === "connected") {
          return {
            // `succeeded`, not `blocked`. The person asked to be connected to
            // someone they are already connected to: the thing they wanted is
            // true, so anything that sounds like a refusal is a lie about their
            // own account. (A local handler has no `noop`; the settlement enum
            // does, but this layer only speaks started/succeeded/blocked/failed.)
            status: "succeeded",
            summary: `You are already connected to ${personName}, so there was nothing to send.`,
          };
        }
        if (person.relationship === "pending_outgoing") {
          return {
            status: "blocked",
            // The honest boundary: nothing the app or One can do advances this.
            summary: `You already asked ${personName} to connect, and it is waiting on them to accept. Nobody here can move that along.`,
          };
        }
        if (person.relationship === "pending_incoming") {
          return {
            status: "blocked",
            summary: `${personName} has already asked to connect with you. Open Connect and accept request instead of sending one back.`,
          };
        }
        if (person.relationship !== "none") {
          return {
            status: "blocked",
            summary:
              "A new connection request is not available for that person.",
          };
        }
        const sent = await sendConnectionRequest(person);
        if (!sent) {
          return {
            status: "failed",
            summary: "Could not send the connection request.",
          };
        }
        return {
          status: "succeeded",
          summary: `Connection request sent to ${personName}.`,
          data: {
            subject: {
              name: connectPersonName(person, "Someone"),
              detail: null,
            },
          },
        };
      } catch (error) {
        return {
          status: "failed",
          summary:
            error instanceof Error
              ? error.message
              : "Could not send the connection request.",
        };
      }
    },
    { prepare: prepareConnection(false) },
  );

  useLocalOnboardingActionHandler("connect.cancel_request", async (slots) => {
    const spokenName =
      typeof slots.person === "string" ? slots.person.trim() : "";
    if (!user || !userId) {
      return {
        status: "blocked",
        summary: "Sign in before cancelling a request.",
      };
    }
    if (!spokenName) {
      return {
        status: "blocked",
        summary: "Say whose request you want to cancel.",
      };
    }
    try {
      const idToken = await user.getIdToken();
      // Ask the server for the outgoing requests rather than matching against
      // whatever the directory happens to be showing. `connect.send_request`
      // resolves through a page-1/limit-3 search, which cannot tell "no such
      // person" from "not on the first page"; cancelling the wrong request, or
      // refusing to cancel a real one, are both worse than a slower lookup.
      const outgoing = await ConnectionsService.listRequests({
        idToken,
        direction: "outgoing",
      });
      const matches = matchByName(
        outgoing,
        spokenName,
        (request) => request.counterpartDisplayName,
      );
      if (matches.length === 0) {
        return {
          status: "blocked",
          summary: `You have no pending request to ${spokenName}.`,
        };
      }
      if (matches.length > 1) {
        return {
          status: "blocked",
          summary: `More than one pending request matches that name: ${matches
            .map((request) => connectPersonName({ displayName: request.counterpartDisplayName }, "someone"))
            .join(", ")}. Say which one.`,
        };
      }
      const request = matches[0]!;
      await ConnectionsService.cancel({ idToken, requestId: request.id });
      CacheSyncService.onConnectionCapabilityMutated(userId);
      await loadOutgoingRequestIds();
      return {
        status: "succeeded",
        summary: `Cancelled your connection request to ${connectPersonName({ displayName: request.counterpartDisplayName }, "someone")}.`,
      };
    } catch (error) {
      return {
        status: "failed",
        summary:
          error instanceof Error
            ? error.message
            : "Could not cancel that request.",
      };
    }
  });

  useLocalOnboardingActionHandler(
    "connect.remove_connection",
    async (slots, context) => {
      if (context?.preparedBinding)
        slots = { ...slots, ...context.preparedBinding };
      const spokenName =
        typeof slots.person === "string" ? slots.person.trim() : "";
      const chosenConnectionId =
        typeof slots.connectionId === "string" ? slots.connectionId.trim() : "";
      if (
        Object.prototype.hasOwnProperty.call(slots, "connectionId") &&
        (!chosenConnectionId || chosenConnectionId.length > 256)
      ) {
        return { status: "blocked", summary: "Choose the connection again." };
      }
      if (!user || !userId) {
        return {
          status: "blocked",
          summary: "Sign in before removing a connection.",
        };
      }
      if (!spokenName && !chosenConnectionId) {
        return { status: "blocked", summary: "Say who you want to remove." };
      }
      try {
        const idToken = await user.getIdToken();
        const resolved = await resolveConnectionForVoice({
          idToken,
          spokenName,
          connectionId: chosenConnectionId,
        });
        if (!resolved.complete) {
          return {
            status: "blocked",
            summary:
              "Too many connections match that name to remove one safely. Open Connect and choose the person.",
          };
        }
        const matches = resolved.matches;
        if (matches.length === 0) {
          return {
            status: "blocked",
            summary: chosenConnectionId
              ? "That connection is no longer there."
              : `${spokenName} is not one of your connections.`,
          };
        }
        if (matches.length > 1) {
          // Same picker as sending a request. Removing the wrong person because
          // two share a name is the worst version of this bug, not a milder one.
          return {
            status: "blocked",
            summary: `${matches.length} connections are called ${spokenName}. Pick the right one.`,
            data: {
              [VOICE_DISAMBIGUATION_DATA_KEY]: {
                actionId: "connect.remove_connection",
                resolveSlot: "connectionId",
                slots: { person: spokenName },
                prompt: `${matches.length} connections are called ${spokenName}.`,
                candidates: matches.map((entry) => ({
                  id: entry.connectionId,
                  name: connectPersonName(entry, "Someone"),
                  detail: null,
                  actionLabel: "Remove",
                })),
              },
            },
          };
        }
        const connection = matches[0]!;
        if (!context?.directiveId && !context?.humanConfirmationToken) {
          // Ask before, not after. A name misheard once is a connection gone
          // with no undo, and this is the one action here where being wrong
          // cannot be walked back.
          const displayName = connectPersonName(connection, "this person");
          return {
            status: "blocked",
            summary: `Removing ${displayName} needs a confirmation.`,
            data: {
              [VOICE_CONFIRM_DATA_KEY]: {
                actionId: "connect.remove_connection",
                slots: {
                  person: spokenName,
                  connectionId: connection.connectionId,
                },
                prompt: `Remove your connection with ${displayName}?`,
                subject: {
                  name: displayName,
                  detail: null,
                },
                // The action's own words from the generated contract, so what
                // the person is warned about cannot drift from what happens.
                consequence:
                  getKaiActionById("connect.remove_connection")?.meaning ??
                  null,
                confirmLabel: "Remove",
              },
            },
          };
        }
        await ConnectionsService.removeConnection({
          idToken,
          connectionId: connection.connectionId,
        });
        await refreshConnectionsFirstPage({
          audience: connectionAudience,
          removedConnection: true,
        });
        suppressNextLocalGraphEventRef.current = true;
        CacheSyncService.onConnectionGraphMutated(userId);
        return {
          status: "succeeded",
          // Say the consequence, not just the fact. Removing a connection also
          // removes them from everywhere that connection was the prerequisite --
          // Location sharing above all -- and someone who only meant to tidy a
          // list should hear that before they discover it.
          summary: `Removed ${connectPersonName(connection, "this person")}. They can no longer be picked for location sharing.`,
        };
      } catch (error) {
        return {
          status: "failed",
          summary:
            error instanceof Error
              ? error.message
              : "Could not remove that connection.",
        };
      }
    },
    { prepare: prepareConnection(true) },
  );

  const directoryMenuItems = CONNECT_DIRECTORY_TABS.map((option) => {
    const active = tab === option.value;
    return (
      <button
        key={option.value}
        type="button"
        role="menuitemradio"
        aria-checked={active}
        className={cn(
          "flex min-h-11 w-full items-center justify-between px-3 text-left font-sans text-[length:var(--type-section-label-size)] leading-[var(--type-section-label-line)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]",
          useWebDirectoryPopover ? "rounded-[12px]" : "rounded-[10px]",
          active
            ? "font-semibold text-[color:var(--app-accent)]"
            : "font-normal text-[color:var(--app-primary-label)] hover:bg-[color:var(--app-secondary-fill)]",
        )}
        onClick={() => {
          setTab(option.value);
          setDirectoryMenuOpen(false);
          window.requestAnimationFrame(() =>
            directoryMenuButtonRef.current?.focus(),
          );
        }}
      >
        <span>{option.label}</span>
        {active ? <Check className="h-4 w-4" aria-hidden="true" /> : null}
      </button>
    );
  });

  const directorySelector = (
    <div
      ref={directoryMenuRef}
      data-testid="connect-directory-menu-anchor"
      // The 44px tap target centres a ~20px label, so 12px of it is blank
      // below "People". Pull the description up by 8px, leaving a 4px breath;
      // the hit area is unchanged.
      className="relative"
    >
      {useWebDirectoryPopover ? (
        <Popover open={directoryMenuOpen} onOpenChange={setDirectoryMenuOpen}>
          <PopoverTrigger asChild>
            <button
              ref={directoryMenuButtonRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={directoryMenuOpen}
              aria-label={`Current directory: ${CONNECT_TAB_LABEL[tab]}`}
              className={cn(styles.directoryTrigger, "inline-flex max-w-full items-center gap-1.5 bg-[color:var(--app-primary-surface)] text-left transition-colors hover:bg-[color:var(--app-neutral-fill)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]")}
            >
              <SectionLabel
                as="span"
                className={CONNECT_SECTION_CONTROL_LABEL_CLASSNAME}
              >
                {CONNECT_TAB_LABEL[tab]}
              </SectionLabel>
              <ChevronDown
                className="h-4 w-4 text-[color:var(--app-secondary-label)]"
                aria-hidden
              />
            </button>
          </PopoverTrigger>
          <PopoverContent
            role="menu"
            data-testid="connect-directory-menu"
            align="start"
            side="bottom"
            sideOffset={6}
            collisionPadding={16}
            className={CONNECT_WEB_DIRECTORY_POPOVER_CLASSNAME}
          >
            {directoryMenuItems}
          </PopoverContent>
        </Popover>
      ) : (
        <>
          <button
            ref={directoryMenuButtonRef}
            type="button"
            aria-haspopup="menu"
            aria-expanded={directoryMenuOpen}
            aria-label={`Current directory: ${CONNECT_TAB_LABEL[tab]}`}
            className={cn(styles.directoryTrigger, "inline-flex max-w-full items-center gap-1.5 bg-[color:var(--app-primary-surface)] text-left transition-colors hover:bg-[color:var(--app-neutral-fill)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]")}
            onClick={() => setDirectoryMenuOpen((current) => !current)}
          >
            <SectionLabel
              as="span"
              className={CONNECT_SECTION_CONTROL_LABEL_CLASSNAME}
            >
              {CONNECT_TAB_LABEL[tab]}
            </SectionLabel>
            <ChevronDown
              className="h-4 w-4 text-[color:var(--app-secondary-label)]"
              aria-hidden
            />
          </button>
          {directoryMenuOpen ? (
            <div
              role="menu"
              data-testid="connect-directory-menu"
              className={CONNECT_DIRECTORY_MENU_CLASSNAME}
            >
              {directoryMenuItems}
            </div>
          ) : null}
        </>
      )}
    </div>
  );

  const exploreNetworkAction = (
    <div className="flex justify-center py-2">
      <Button
        type="button"
        variant="link"
        size="compact"
        disableHoverRipple
        className="min-h-11 rounded-none bg-transparent px-1 font-medium text-[color:var(--app-accent)] underline decoration-[color:var(--app-accent)]/60 underline-offset-4 hover:bg-transparent hover:text-[color:var(--app-accent-hover)] hover:decoration-[color:var(--app-accent-hover)]"
        aria-haspopup="dialog"
        data-voice-control-id="connect-explore-network"
        onClick={(event) => openPersonProfilePreview({ networkList: "discovery" }, event.currentTarget)}
      >
        Explore the network
        <ArrowRight aria-hidden="true" className="ml-1 size-3.5 shrink-0" />
      </Button>
    </div>
  );

  if (mutualPersonRef) return <MutualConnectionsList key={`${userId}:${mutualPersonRef}`} personRef={mutualPersonRef} href={`${ROUTES.CONNECT}?${searchParams.toString()}`} />;

  const rememberDirectory = () => !directoryPreview && directoryResolved && !directoryQueryPending && saveConnectListMemory(userId, "directory", {
    query: trimmedQuery, tab, searchFilter: searchFilterMode, people, page: currentPage, hasMore, scrollTop: connectListScrollTop(),
  } satisfies DirectoryNavigationSnapshot);

  const openDirectoryMutual = async (person: DirectoryPerson) => {
    if (!person.publicPersonRef || !user || isSelectionMode) return;
  const request = ++mutualResolutionRef.current;
  rememberDirectory();
  if (person.mutualConnectionCount === 1 && !person.mutualConnectionPreview?.publicPersonRef && user) {
    const generation = getAuthSessionGeneration();
    try {
      const result = await ConnectionsService.listMutualConnections({ idToken: await user.getIdToken(), personRef: person.publicPersonRef!, page: 1 });
      if (request !== mutualResolutionRef.current || connectOwnerRef.current !== userId || generation !== getAuthSessionGeneration()) return;
      if (result.totalCount > 1) router.push(connectMutualsHref(person.publicPersonRef!, searchParams, query, tab), { scroll: false });
      else if (result.items[0]) openPersonProfilePreview({ personRef: result.items[0].publicPersonRef, presentation: "connect" });
      else toast.info("This mutual connection’s profile is unavailable.", { className: connectTypography.toast });
    } catch { if (request === mutualResolutionRef.current && connectOwnerRef.current === userId && generation === getAuthSessionGeneration()) toast.error("Could not open this mutual connection. Please try again.", { className: connectTypography.toast }); }
    return;
  }
  router.push((person.mutualConnectionCount ?? 0) > 1
    ? connectMutualsHref(person.publicPersonRef!, searchParams, query, tab)
    :
    buildPersonProfileRoute(
      person.mutualConnectionPreview!.publicPersonRef!,
        { from: connectDirectoryReturnHref(searchParams, query, tab) },
    ),
    { scroll: false },
  );
  };

  const renderPage = (circleBody?: React.ReactNode) => (
    <AppPageShell
      as="main"
      data-connect-page=""
      // Connect owns its role scale; Profile typography stays scoped to Profile.
      data-connect-type-scale="page"
      fitContent
      width="agent"
      className={cn("relative isolate", styles.workspace)}
      nativeTest={{
        routeId: "/one/connect",
        marker: "native-route-connect",
        authState: owner ? "authenticated" : "pending",
        dataState:
          surface === "circles"
            ? circlesState.error
              ? "unavailable-valid"
              : circlesState.loading
                ? "loading"
                : circlesState.count === 0
                  ? "empty-valid"
                  : "loaded"
            : connectionView === "connections"
              ? (connectionSearch.active ? connectionSearch.error : connectionsRefreshError)
                ? "unavailable-valid"
                : (connectionSearch.active ? connectionSearch.loading && !sortedConnections.length : !connectionsLoaded)
                  ? "loading"
                  : sortedConnections.length ? "loaded" : "empty-valid"
              : error
              ? "unavailable-valid"
              : directoryLoading
                ? "loading"
                : people.length === 0
                  ? "empty-valid"
                  : "loaded",
        errorCode:
          surface === "circles"
            ? circlesState.error
              ? "connect_circles_unavailable"
              : null
            : connectionView === "connections"
              ? (connectionSearch.active ? connectionSearch.error : connectionsRefreshError) ? "connect_connections_unavailable" : null
              : error
              ? "connect_directory_unavailable"
              : null,
        errorMessage: surface === "circles" ? circlesState.error : connectionView === "connections" ? (connectionSearch.active ? connectionSearch.error : connectionsRefreshError) ? "Connections are unavailable right now." : null : error,
      }}
    >
      <SettingsPresentationProvider density="compact">
        {isFocusedCircleTask || (surface === "circles" && nativeInterface) ? (
          <AppPageContentRegion className={CONNECT_PAGE_CONTENT_CLASSNAME}>
            <div className={cn("mx-auto w-full", circleFlowAction !== "circle-detail" && "max-w-[560px]")}>
              {circleBody ?? <ConnectCirclesTab
                onStateChange={updateCircles}
                currentUserId={userId}
                isActive={surface === "circles"}
                onRequestConnection={sendConnectRequest}
                onCancelConnectionRequest={cancelConnectionRequest}
                refreshToken={circleRefreshToken}
              />}
            </div>
          </AppPageContentRegion>
        ) : (
          <>
            {/* No in-body header: the shared top bar owns the single Connect
                title, the same way Feed does (top-shell-breadcrumbs.ts). */}
            <AppPageContentRegion className={CONNECT_PAGE_CONTENT_CLASSNAME}>
              <SurfaceStack compact>
                <div
                  ref={connectStackRef}
                  className="relative space-y-3 sm:space-y-4"
                >
                  <TopBarRouteExtension width="connect" className="pb-0">
                    <div
                      ref={observeStickyHeader}
                      data-testid="connect-sticky-header"
                      data-top-chrome-collapse-consumer=""
                      className={CONNECT_STICKY_HEADER_CLASSNAME}
                    >
                      <TopShellTabs
                        tabSet={unifiedConnectTabSet}
                        onValueChange={handleUnifiedConnectTab}
                      />
                    </div>
                  </TopBarRouteExtension>

                  {/* All three views live in one unified 120fps GPU pager so
                      Connections, Find people, and Circles glide seamlessly. */}
                  <SwipeViews
                    className={cn(
                      CONNECT_SWIPE_CLIP_GUARD_CLASSNAME,
                      // The shell owns bottom padding. Keep focused rows above its floating bar.
                      "[&_button]:scroll-mb-[var(--app-scroll-bottom-pad,96px)]",
                    )}
                    tabSetId={unifiedConnectTabSet.id}
                    activeValue={activeUnifiedConnectTab}
                    options={unifiedConnectTabOptions}
                    onSelectionChange={handleUnifiedConnectSwipeChange}
                    onSelectionCommit={handleUnifiedConnectTab}
                    panelInset="none"
                    viewportMinHeight="fill"
                    heightMode="active"
                  >
                    <div
                      data-connect-surface="all"
                      id="top-shell-connect-views-panel-connections"
                      aria-labelledby="top-shell-connect-views-tab-connections"
                      aria-label={connectionsHeadingLabel}
                      className={CONNECT_SWIPE_PANE_INSET_CLASSNAME}
                    >
                      <div className="mb-3">
                        {connectionsEmptyForNewPerson ? (
                          <ConnectSearchField
                            label={CONNECT_SEARCH_PLACEHOLDER}
                            placeholder={CONNECT_SEARCH_PLACEHOLDER}
                            value={query}
                            onChange={(value) => {
                              setSearchFilterMode("all");
                              setQuery(value);
                            }}
                            onSubmit={setDirectoryQuery}
                          />
                        ) : (
                          <ConnectSearchField
                            label="Search my connections by name or mail"
                            placeholder="Search your connections"
                            value={connectionsQuery}
                            onChange={setConnectionsQuery}
                          />
                        )}
                      </div>
                      {incomingRequests.length > 0 && !connectionSearch.active ? (
                        <SettingsGroup
                          className="mb-5 bg-transparent"
                          titleControl={
                            <span className={styles.listMeta}>
                              Requests ({incomingRequests.length})
                            </span>
                          }
                          separatorInset={false}
                          headingClassName="items-center !mt-0 !mb-1 !px-0"
                          shellClassName="!overflow-visible !rounded-none !border-0 !bg-transparent !shadow-none"
                          contentClassName="!divide-y-0"
                          testId="connect-incoming-requests-group"
                        >
                          {incomingRequests.map((req) => {
                            const reqName = connectPersonName(
                              {
                                displayName: req.counterpartDisplayName,
                              },
                              "Connection",
                            );
                            return (
                              <ConnectPersonRow
                                key={`incoming-${req.id}`}
                                leading={
                                  <ConnectionPersonAvatar
                                    size="compact"
                                    className="!size-9"
                                    fallbackClassName={cn("text-[11px] font-semibold text-white", connectionAvatarTone(req.counterpartUserId ?? req.id))}
                                    photoUrl={req.counterpartPhotoUrl ?? null}
                                    label={reqName}
                                  />
                                }
                                title={reqName}
                                voiceLabel={reqName}
                                trailing={
                                  <span className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                                    <Button
                                      type="button"
                                      variant="plain"
                                      size="compact"
                                      data-profile-role="action"
                                      data-relationship="none"
                                      className={CONNECT_ROW_ACTION_CLASSNAME}
                                      disabled={pendingActionId === req.id}
                                      onClick={() => void handleRespondIncoming(req, "accept")}
                                      data-testid={`connect-accept-incoming-${req.id}`}
                                    >
                                      <span data-slot="connect-row-action-pill" className={CONNECT_ROW_ACTION_PILL_CLASSNAME}>
                                        Accept
                                      </span>
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="plain"
                                      size="compact"
                                      data-profile-role="action"
                                      data-relationship="pending_outgoing"
                                      className={CONNECT_ROW_ACTION_CLASSNAME}
                                      disabled={pendingActionId === req.id}
                                      onClick={() => void handleRespondIncoming(req, "reject")}
                                      data-testid={`connect-decline-incoming-${req.id}`}
                                    >
                                      <span data-slot="connect-row-action-pill" className={CONNECT_ROW_ACTION_PILL_CLASSNAME}>
                                        Decline
                                      </span>
                                    </Button>
                                  </span>
                                }
                              />
                            );
                          })}
                        </SettingsGroup>
                      ) : null}
                      <SettingsGroup
                        className="bg-transparent"
                        titleControl={
                          connectionsEmptyForNewPerson ? undefined : (
                            <span className={styles.listMeta}>
                              {connectionsLoaded
                                ? connectionSearch.active
                                  ? `${sortedConnections.length} of ${connectionsTotalCount} ${isAdvisorTab ? connectionsTotalCount === 1 ? "RIA" : "RIAs" : connectionsTotalCount === 1 ? "connection" : "connections"}`
                                  : `${connectionsTotalCount} ${isAdvisorTab ? connectionsTotalCount === 1 ? "RIA" : "RIAs" : connectionsTotalCount === 1 ? "connection" : "connections"}`
                                : "Connections"}
                            </span>
                          )
                        }
                        titleAction={connectionsEmptyForNewPerson ? undefined :
                          <span className="flex shrink-0 items-center gap-2">
                            {sortedConnections.length > 0 ? (
                              <Button
                                type="button"
                                variant="link"
                                size="compact"
                                disableHoverRipple
                                aria-label="Explore the network"
                                aria-haspopup="dialog"
                                data-voice-control-id="connect-explore-network"
                                onClick={(event) => openPersonProfilePreview({ networkList: "discovery" }, event.currentTarget)}
                                className="min-h-11 rounded-none bg-transparent px-1 font-medium text-[color:var(--app-accent)] underline decoration-[color:var(--app-accent)]/60 underline-offset-4 hover:bg-transparent hover:text-[color:var(--app-accent-hover)] hover:decoration-[color:var(--app-accent-hover)]"
                              >
                                Explore Network
                                <ArrowRight aria-hidden="true" className="ml-1 size-3.5 shrink-0" />
                              </Button>
                            ) : null}
                            <Button type="button" variant="plain" size="compact"
                              aria-label="Refresh contacts" title="Check for newly accepted connections" aria-busy={connectionsRefreshingFirstPage}
                              disabled={connectionsRefreshingFirstPage} onClick={handleRefreshConnections}
                              className="min-h-11 rounded-full">
                              <RefreshCw aria-hidden="true" className={cn("mr-1.5 size-4 shrink-0", connectionsRefreshingFirstPage && "animate-spin")} />
                              Refresh
                            </Button>
                          </span>
                        }
                        separatorInset={false}
                        headingClassName="items-center !mt-0 !mb-1 !px-0"
                        contentId="connect-my-connections-panel"
                        shellClassName={cn(
                          "!overflow-visible !rounded-none !border-0 !bg-transparent !shadow-none",
                        )}
                        contentClassName="!divide-y-0"
                        testId="connect-my-connections-group"
                      >
                        {(connectionsRefreshError || connectionSearch.error) && (
                          <SettingsRow
                            title="Could not refresh connections"
                            description="Your list may be out of date. Tap to retry."
                            // Search has no owner until the list itself is live again.
                            onClick={connectionSearch.active && rosterState.live ? connectionSearch.retry : handleRefreshConnections}
                            disabled={connectionsRefreshingFirstPage || connectionSearch.loading}
                            density="compact"
                          />
                        )}
                        {sortedConnections.length === 0 &&
                        (!connectionsLoaded || connectionSearch.loading) ? (
                          <div role="status" aria-label="Loading connections">
                            {Array.from({ length: 4 }, (_, index) => (
                              <ConnectPersonRowSkeleton key={`connection-placeholder-${index}`} />
                            ))}
                          </div>
                        ) : connectionsEmptyForNewPerson ? (
                          // Empty centered + Suggested: user's approved centered hero
                          // with 1-line privacy note and suggested people below.
                          <div data-testid="connect-connections-empty" className="flex flex-col gap-5 py-2">
                            <div className={styles.emptyCentered}>
                              <div className={styles.emptyCenteredBadge} aria-hidden="true">
                                <Users aria-hidden="true" className="size-7" />
                              </div>
                              <p className={styles.emptyCenteredTitle}>Build your connections</p>
                              <p className={styles.emptyCenteredSubtitle}>
                                Share location, circles, and updates with people you trust.
                              </p>
                              <div className={styles.emptyCenteredActions}>
                                {contactSync.available ? (
                                  <Button type="button" size="compact" className="min-h-11 rounded-full" disabled={contactSync.syncing}
                                    aria-label="Sync contacts"
                                    aria-busy={contactSync.syncing}
                                    onClick={() => void contactSync.sync()}>
                                    <ContactsBookIcon aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />
                                    {contactSync.syncing ? "Syncing" : "Sync contacts"}
                                  </Button>
                                ) : null}
                                {canInviteToOne ? (
                                  <Button
                                    type="button"
                                    variant="plain"
                                    size="compact"
                                    className="min-h-11 text-[color:var(--app-accent)]"
                                    onClick={() => void handleInviteToOne()}
                                  >
                                    Share invite link
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="plain"
                                    size="compact"
                                    className="min-h-11 text-[color:var(--app-accent)]"
                                    data-voice-control-id="connect-empty-find-people"
                                    onClick={() => { setConnectionView("discover"); setTab("people"); commitSurface("all"); }}
                                  >
                                    Explore people
                                  </Button>
                                )}
                              </div>
                            </div>
                            {activeUnifiedConnectTab !== "connections" ? null : hasQuery ? (
                              directoryLoading ? (
                                <SettingsGroup
                                  title="Results"
                                  headingClassName={cn(CONNECT_SECTION_HEADING_CLASSNAME, "mb-1")}
                                  separatorInset
                                >
                                  <SettingsRow title="Finding people" density="compact" disabled />
                                </SettingsGroup>
                              ) : isShortDirectoryQuery ? (
                                <SettingsGroup
                                  title="Results"
                                  headingClassName={cn(CONNECT_SECTION_HEADING_CLASSNAME, "mb-1")}
                                  separatorInset
                                >
                                  <SettingsRow
                                    title="Type at least 2 characters to search people."
                                    density="compact"
                                    disabled
                                  />
                                </SettingsGroup>
                              ) : people.length > 0 ? (
                                <SettingsGroup
                                  title="Results"
                                  testId="connect-empty-search-results"
                                  headingClassName={cn(CONNECT_SECTION_HEADING_CLASSNAME, "mb-1")}
                                  separatorInset
                                >
                                  {people.slice(0, 8).map((person) => {
                                    const title = connectPersonName(person);
                                    const cta = relationshipCta(person.relationship);
                                    return (
                                      <SettingsRow
                                        key={person.userId}
                                        density="compact"
                                        leading={
                                          <ConnectionPersonAvatar
                                            size="compact"
                                            className="!size-9 shrink-0"
                                            fallbackClassName={cn("text-[12px] font-semibold text-white", connectionAvatarTone(person.userId))}
                                            photoUrl={person.photoUrl}
                                            label={title}
                                          />
                                        }
                                        title={title}
                                        description="On One"
                                        trailing={
                                          <Button
                                            type="button"
                                            variant="muted"
                                            size="compact"
                                            className="min-h-11 shrink-0"
                                            disabled={directoryPreview || cta.disabled || busyId === person.userId}
                                            onClick={() => void handleConnect(person)}
                                          >
                                            {busyId === person.userId ? "Sending" : cta.label}
                                          </Button>
                                        }
                                      />
                                    );
                                  })}
                                </SettingsGroup>
                              ) : (
                                (() => {
                                  const closeMatches = isAdvisorTab
                                    ? []
                                    : findClosePeopleMatches(trimmedQuery, knownDirectoryPeopleRef.current);
                                  return (
                                    <div className="space-y-3">
                                      {closeMatches.length > 0 ? (
                                        <SettingsGroup
                                          title="Closest matches"
                                          testId="connect-empty-close-matches"
                                          headingClassName={cn(CONNECT_SECTION_HEADING_CLASSNAME, "mb-1")}
                                          separatorInset
                                        >
                                          {closeMatches.map((person) => {
                                            const title = connectPersonName(person);
                                            const cta = relationshipCta(person.relationship);
                                            return (
                                              <SettingsRow
                                                key={person.userId}
                                                density="compact"
                                                leading={
                                                  <ConnectionPersonAvatar
                                                    size="compact"
                                                    className="!size-9 shrink-0"
                                                    fallbackClassName={cn("text-[12px] font-semibold text-white", connectionAvatarTone(person.userId))}
                                                    photoUrl={person.photoUrl}
                                                    label={title}
                                                  />
                                                }
                                                title={title}
                                                description="Close match"
                                                trailing={
                                                  <Button
                                                    type="button"
                                                    variant="muted"
                                                    size="compact"
                                                    className="min-h-11 shrink-0"
                                                    disabled={directoryPreview || cta.disabled || busyId === person.userId}
                                                    onClick={() => void handleConnect(person)}
                                                  >
                                                    {busyId === person.userId ? "Sending" : cta.label}
                                                  </Button>
                                                }
                                              />
                                            );
                                          })}
                                        </SettingsGroup>
                                      ) : null}
                                      <SettingsGroup
                                        title="Results"
                                        headingClassName={cn(CONNECT_SECTION_HEADING_CLASSNAME, "mb-1")}
                                        separatorInset
                                      >
                                        <SettingsRow
                                          title={`No one matches "${trimmedQuery}"`}
                                          description="Try a name or mail address."
                                          density="compact"
                                          disabled
                                        />
                                        {canInviteToOne ? (
                                          <SettingsRow
                                            icon={InviteFriendsProfileIcon}
                                            iconTone="capability"
                                            title="Invite them to One"
                                            description="Share an invite link with them."
                                            density="compact"
                                            trailing={
                                              <Button
                                                type="button"
                                                variant="blue"
                                                size="compact"
                                                className="min-h-11 shrink-0 rounded-full px-3"
                                                onClick={(event) => {
                                                  event.stopPropagation();
                                                  void handleInviteToOne();
                                                }}
                                              >
                                                Invite
                                              </Button>
                                            }
                                            onClick={() => {
                                              void handleInviteToOne();
                                            }}
                                            testId="connect-empty-invite-to-one"
                                          />
                                        ) : null}
                                      </SettingsGroup>
                                    </div>
                                  );
                                })()
                              )
                            ) : people.length > 0 ? (
                              <SettingsGroup
                                title="Suggested people"
                                testId="connect-suggested-people"
                                headingClassName={cn(CONNECT_SECTION_HEADING_CLASSNAME, "mb-1")}
                                separatorInset
                              >
                                {people.slice(0, 3).map((person) => {
                                  const title = connectPersonName(person);
                                  const cta = relationshipCta(person.relationship);
                                  return (
                                    <SettingsRow
                                      key={person.userId}
                                      density="compact"
                                      leading={
                                        <ConnectionPersonAvatar
                                          size="compact"
                                          className="!size-9 shrink-0"
                                          fallbackClassName={cn("text-[12px] font-semibold text-white", connectionAvatarTone(person.userId))}
                                          photoUrl={person.photoUrl}
                                          label={title}
                                        />
                                      }
                                      title={title}
                                      description="On One"
                                      trailing={
                                        <Button
                                          type="button"
                                          variant="muted"
                                          size="compact"
                                          className="min-h-11 shrink-0"
                                          disabled={directoryPreview || cta.disabled || busyId === person.userId}
                                          onClick={() => void handleConnect(person)}
                                        >
                                          {busyId === person.userId ? "Sending" : cta.label}
                                        </Button>
                                      }
                                    />
                                  );
                                })}
                              </SettingsGroup>
                            ) : null}
                          </div>
                        ) : sortedConnections.length === 0 ? (
                          connectionSearch.active ? (
                            <div
                              data-testid="connect-connections-no-matches"
                              className="flex flex-col gap-2 py-2"
                            >
                              <p className="text-[14px] font-medium text-foreground">
                                No matches found
                              </p>
                              <p className="text-[12px] text-muted-foreground">
                                Try another spelling, clear your search, or look in Find people.
                              </p>
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  type="button"
                                  size="compact"
                                  variant="muted"
                                  className="min-h-11"
                                  onClick={() => setConnectionsQuery("")}
                                >
                                  Clear search
                                </Button>
                                <Button
                                  type="button"
                                  size="compact"
                                  className="min-h-11"
                                  onClick={() => {
                                    setConnectionView("discover");
                                    setTab("people");
                                    commitSurface("all");
                                  }}
                                >
                                  Find people
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <SettingsRow
                              title={isAdvisorTab ? "No RIAs yet" : "No connections yet"}
                              density="compact"
                              disabled
                            />
                          )
                        ) : (
                          <SavedConnections
                            preview={rosterPreview}
                            sortedConnections={sortedConnections}
                            savedProfileHref={savedProfileHref}
                            blockingConnection={blockingConnection}
                            onRemove={requestRemoval}
                            handleBlockConnection={handleBlockConnection}
                          />
                        )}
                      </SettingsGroup>
                      {(connectionSearch.active ? connectionSearch.hasMore : connectionsHasMore) ? (
                        <div className="mt-3 flex justify-center">
                          <Button
                            type="button"
                            variant="plain"
                            size="compact"
                            className={CONNECT_PAGER_BUTTON_CLASSNAME}
                            disabled={
                              connectionsLoadingMore || connectionSearch.loading ||
                              connectionsRefreshingFirstPage
                            }
                            onClick={() => void (connectionSearch.active ? connectionSearch.loadMore() : handleLoadMoreConnections())}
                          >
                            {connectionsLoadingMore || connectionSearch.loading
                              ? <span role="status">Loading</span>
                              : "Load more connections"}
                          </Button>
                        </div>
                      ) : null}
                      {outgoingRequests.length > 0 && !connectionSearch.active ? (
                        <SettingsGroup
                          className="mt-6 bg-transparent"
                          titleControl={
                            <span className={styles.listMeta}>
                              Pending requests ({outgoingRequests.length})
                            </span>
                          }
                          separatorInset={false}
                          headingClassName="items-center !mt-0 !mb-1 !px-0"
                          shellClassName="!overflow-visible !rounded-none !border-0 !bg-transparent !shadow-none"
                          contentClassName="!divide-y-0"
                          testId="connect-pending-requests-group"
                        >
                          {outgoingRequests.map((req) => {
                            const reqName = connectPersonName(
                              {
                                displayName: req.counterpartDisplayName,
                              },
                              "Connection",
                            );
                            return (
                              <ConnectPersonRow
                                key={`outgoing-${req.id}`}
                                leading={
                                  <ConnectionPersonAvatar
                                    size="compact"
                                    className="!size-9"
                                    fallbackClassName={cn("text-[11px] font-semibold text-white", connectionAvatarTone(req.counterpartUserId ?? req.id))}
                                    photoUrl={req.counterpartPhotoUrl ?? null}
                                    label={reqName}
                                  />
                                }
                                title={reqName}
                                description="Request sent"
                                voiceLabel={reqName}
                                trailing={
                                  <Button
                                    type="button"
                                    variant="plain"
                                    size="compact"
                                    data-profile-role="action"
                                    data-relationship="pending_outgoing"
                                    className={CONNECT_ROW_ACTION_CLASSNAME}
                                    disabled={pendingActionId === req.id}
                                    onClick={() => void handleCancelPendingOutgoing(req)}
                                    data-testid={`connect-cancel-outgoing-${req.id}`}
                                  >
                                    <span data-slot="connect-row-action-pill" className={CONNECT_ROW_ACTION_PILL_CLASSNAME}>
                                      Cancel
                                    </span>
                                  </Button>
                                }
                              />
                            );
                          })}
                        </SettingsGroup>
                      ) : null}
                    </div>
                    <div
                      data-connect-surface="discover"
                      id="top-shell-connect-views-panel-discover"
                      aria-labelledby="top-shell-connect-views-tab-discover"
                      aria-label="Find people"
                      className={CONNECT_SWIPE_PANE_INSET_CLASSNAME}
                    >
                      <div
                        data-testid="connect-search-row"
                        hidden={tab === "nearby"}
                        aria-hidden={tab === "nearby" || undefined}
                        inert={tab === "nearby"}
                        className={cn(
                          CONNECT_STICKY_SEARCH_CLASSNAME,
                          "mb-3",
                          tab !== "nearby" ? "block" : "hidden",
                        )}
                      >
                        <ConnectSearchField
                          inputRef={searchInputRef}
                          label="Search people"
                          voiceControlId="one-connect-search"
                          value={query}
                          onChange={setQuery}
                          onSubmit={setDirectoryQuery}
                          placeholder={
                            searchFilterMode === "name"
                              ? "Search by name"
                              : searchFilterMode === "mail"
                                ? "Search by mail"
                                : CONNECT_SEARCH_PLACEHOLDER
                          }
                        />
                        <div role="group" aria-label="Filter people search" className="mt-1.5">
                          <FilterChipRow className={styles.filters}>
                            {([
                              { id: "all", label: "All" },
                              { id: "name", label: "Name" },
                              { id: "mail", label: "Mail" },
                            ] as const).map(option => (
                              <FilterChip
                                key={option.id}
                                active={searchFilterMode === option.id}
                                onClick={() => {
                                  setSearchFilterMode(option.id);
                                  setDirectoryQuery(draftDirectoryQuery);
                                }}
                              >
                                {option.label}
                              </FilterChip>
                            ))}
                          </FilterChipRow>
                        </div>
                      </div>
                          {tab === "nearby" ? <div className="space-y-3"><div>{directorySelector}</div><NearbyDirectories getIdToken={getIdToken} />{exploreNetworkAction}</div> : (
                            <>
                            <SettingsGroup
                              testId="connect-directory-group"
                              headingClassName={cn(
                                CONNECT_SECTION_HEADING_CLASSNAME,
                                "!mt-0 !mb-1",
                              )}
                              titleControl={directorySelector}
                              description={
                                isSelectionMode ? (
                                  <span id="connect-selection-limit">
                                    Pick up to {MAX_BULK_CONNECTION_REQUESTS}, across pages.
                                  </span>
                                ) : undefined
                              }
                              shellClassName="!overflow-visible !rounded-none !border-0 !bg-transparent !shadow-none"
                              contentClassName={CONNECT_DIRECTORY_CONTENT_CLASSNAME}
                              separatorInset
                            >
                              {directoryLoading ? (
                                <div role="status" aria-label="Finding people">
                                  {Array.from({ length: 4 }, (_, index) => (
                                    <ConnectPersonRowSkeleton key={`directory-placeholder-${index}`} />
                                  ))}
                                </div>
                              ) : error && people.length === 0 ? (
                                <SettingsRow
                                  title={
                                    errorRateLimited
                                      ? isAdvisorTab
                                        ? "Advisors are taking a moment"
                                        : "People are taking a moment"
                                      : isAdvisorTab
                                        ? "Advisors are unavailable"
                                        : "People are unavailable"
                                  }
                                  description={error}
                                  trailing={
                                    errorRateLimited ? undefined : (
                                      <Button
                                        type="button"
                                        variant="plain"
                                        size="compact"
                                        className={
                                          CONNECT_INLINE_BUTTON_CLASSNAME
                                        }
                                        onClick={loadNextDirectoryBatch}
                                      >
                                        Try again
                                      </Button>
                                    )
                                  }
                                  density="compact"
                                  tone={
                                    errorRateLimited ? "default" : "destructive"
                                  }
                                />
                              ) : (() => {
                                return people.length === 0 ? (
                                hasQuery ? (
                                  isShortDirectoryQuery ? (
                                    <SettingsRow
                                      title="Type at least 2 characters to search people."
                                      density="compact"
                                      disabled
                                    />
                                  ) : (
                                    (() => {
                                      const closeMatches = isAdvisorTab || searchFilterMode === "mail"
                                        ? []
                                        : findClosePeopleMatches(trimmedQuery, knownDirectoryPeopleRef.current);
                                      return (
                                        <>
                                          {closeMatches.length > 0 ? (
                                            <SettingsGroup
                                              title="Closest matches"
                                              testId="connect-close-matches"
                                              headingClassName={cn(CONNECT_SECTION_HEADING_CLASSNAME, "mb-1")}
                                              className="py-2"
                                              separatorInset
                                            >
                                              {closeMatches.map((person) => {
                                                const title = connectPersonName(person);
                                                const cta = relationshipCta(person.relationship);
                                                return (
                                                  <SettingsRow
                                                    key={person.userId}
                                                    density="compact"
                                                    leading={
                                                      <ConnectionPersonAvatar
                                                        size="compact"
                                                        className="!size-9 shrink-0"
                                                        fallbackClassName={cn("text-[12px] font-semibold text-white", connectionAvatarTone(person.userId))}
                                                        photoUrl={person.photoUrl}
                                                        label={title}
                                                      />
                                                    }
                                                    title={title}
                                                    description="Close match"
                                                    trailing={
                                                      <Button
                                                        type="button"
                                                        variant="muted"
                                                        size="compact"
                                                        className="min-h-11 shrink-0"
                                                        disabled={directoryPreview || cta.disabled || busyId === person.userId}
                                                        onClick={() => void handleConnect(person)}
                                                      >
                                                        {busyId === person.userId ? "Sending" : cta.label}
                                                      </Button>
                                                    }
                                                  />
                                                );
                                              })}
                                            </SettingsGroup>
                                          ) : null}
                                          <SettingsRow
                                            title={`No one matches "${trimmedQuery}"`}
                                            description={
                                              isAdvisorTab
                                                ? "Try People, or another name."
                                                : "Try a name or mail address."
                                            }
                                            density="compact"
                                            disabled
                                          />
                                          {canInviteToOne ? (
                                            <SettingsRow
                                              icon={InviteFriendsProfileIcon}
                                              iconTone="capability"
                                              title="Invite them to One"
                                              description="Share an invite link with them."
                                              density="compact"
                                              trailing={
                                                <Button
                                                  type="button"
                                                  variant="blue"
                                                  size="compact"
                                                  className="min-h-11 shrink-0 rounded-full px-3"
                                                  onClick={(event) => {
                                                    event.stopPropagation();
                                                    void handleInviteToOne();
                                                  }}
                                                >
                                                  Invite
                                                </Button>
                                              }
                                              onClick={() => {
                                                void handleInviteToOne();
                                              }}
                                              testId="connect-invite-to-one"
                                            />
                                          ) : null}
                                        </>
                                      );
                                    })()
                                  )
                                ) : (
                                  <SettingsRow
                                    title={
                                      isAdvisorTab
                                        ? "No advisors yet"
                                        : "No people yet"
                                    }
                                    description="Find by name or mail."
                                    density="compact"
                                    disabled
                                  />
                                )
                              ) : (
                                people.map((person) => {
                                  const cta = relationshipCta(
                                    person.relationship,
                                  );
                                  const title = connectPersonName(person);
                                  const isSelected = selectedPeople.has(
                                    person.userId,
                                  );
                                  return (
                                    <ConnectDirectoryPersonRow
                                      key={person.userId}
                                      person={person}
                                      testId="directory-person-row"
                                      leading={
                                        <ConnectionPersonAvatar
                                          size="compact"
                                          className="!size-9 max-[350px]:!size-8"
                                          fallbackClassName={cn("text-[12px] font-semibold text-white", connectionAvatarTone(person.userId))}
                                          photoUrl={person.photoUrl}
                                          label={title}
                                        />
                                      }
                                      openLabel={`Open ${title}'s profile`}
                                      onOpen={
                                        !isSelectionMode &&
                                        person.publicPersonRef
                                          ? () => {
                                              mutualResolutionRef.current++;
                                              rememberDirectory();
                                              router.push(
                                                buildPersonProfileRoute(
                                                  person.publicPersonRef!,
                                                    { from: connectDirectoryReturnHref(searchParams, query, tab) },
                                                ),
                                              ); }
                                          : undefined
                                      }
                                      supplement={
                                        <DirectoryMutualLine
                                          person={person}
                                          onOpenMutual={
                                            !isSelectionMode &&
                                            (person.mutualConnectionCount ?? 0) > 0 && person.publicPersonRef
                                              ? () => openDirectoryMutual(person)
                                              : undefined
                                          }
                                        />
                                      }
                                      trailing={
                                        isSelectionMode ? (
                                          // A disabled checkbox alone said nothing about WHY.
                                          // Someone already connected, already asked, or
                                          // already asking you looked identical to someone
                                          // selection had simply run out of room for -- both
                                          // rendered as the same greyed box with a
                                          // not-allowed cursor and no visible text. A row
                                          // ineligible because of its relationship isn't a
                                          // choice at all, so it gets no checkbox -- just the
                                          // reason, standing in its place. The limit case
                                          // stays a real (disabled) checkbox, since it flips
                                          // back to selectable the moment the reader frees a
                                          // slot, and it already has a persistent explanation
                                          // in the section description above the list.
                                          person.relationship !== "none" ? (
                                            <span
                                              className="text-xs font-medium text-emerald-700 dark:text-emerald-300"
                                              aria-label={`${title}: ${cta.label}, not selectable`}
                                            >
                                              {cta.label}
                                            </span>
                                          ) : (
                                            <Checkbox
                                              checked={isSelected}
                                              disabled={
                                                directoryPreview || (!isSelected && selectedPeople.size >= MAX_BULK_CONNECTION_REQUESTS)
                                              }
                                              // The default unchecked border (border-input)
                                              // reads as near-invisible on this row's light
                                              // background -- readers couldn't tell an
                                              // eligible, clickable checkbox from empty
                                              // space. A darker, thicker border only changes
                                              // that idle state; data-[state=checked] still
                                              // wins once picked.
                                              className="border-2 border-foreground/50"
                                              aria-describedby="connect-selection-limit"
                                              onCheckedChange={(checked) => {
                                                if (
                                                  checked &&
                                                  selectedPeople.size >=
                                                    MAX_BULK_CONNECTION_REQUESTS
                                                ) {
                                                  toast.error(
                                                    `You can select up to ${MAX_BULK_CONNECTION_REQUESTS} people.`, { className: connectTypography.toast },
                                                  );
                                                  setShowLimitBanner(true);
                                                  return;
                                                }
                                                setSelectedPeople((current) => {
                                                  const next = new Map(current);
                                                  if (checked) {
                                                    // The whole row, not the id: this person
                                                    // has to survive the reader turning the
                                                    // page away from them.
                                                    next.set(
                                                      person.userId,
                                                      person,
                                                    );
                                                  } else {
                                                    next.delete(person.userId);
                                                    if (
                                                      next.size <
                                                      MAX_BULK_CONNECTION_REQUESTS
                                                    ) {
                                                      setShowLimitBanner(false);
                                                    }
                                                  }
                                                  return next;
                                                });
                                              }}
                                              aria-label={`Select ${title}`}
                                            />
                                          )
                                        ) : person.relationship ===
                                          "pending_outgoing" ? (
                                          <Button
                                            type="button"
                                            variant="plain"
                                            size="compact"
                                            // One word at the width of every other action in
                                            // this column. "Cancel request" plus a 100px
                                            // floor sized for "Cancelling…" made the widest
                                            // control on the screen the one belonging to the
                                            // least common row state -- 116px of a 375px row,
                                            // against 72px for Connect directly above it. The
                                            // in-flight state is a spinner in the same box
                                            // rather than a longer word, so the row never
                                            // reflows mid-tap. `loading` also sets aria-busy.
                                            data-profile-role="action"
                                            data-relationship={person.relationship}
                                            className={CONNECT_ROW_ACTION_CLASSNAME}
                                            disabled={directoryPreview}
                                            loading={busyId === person.userId}
                                            aria-label={`Cancel your request to ${title}`}
                                            onClick={(event) => {
                                              event.stopPropagation();
                                              void cancelConnectionRequest(
                                                person,
                                              );
                                            }}
                                          >
                                            <span data-slot="connect-row-action-pill" className={CONNECT_ROW_ACTION_PILL_CLASSNAME}>
                                              {busyId === person.userId ? (
                                                <Loader2
                                                  className="h-4 w-4 animate-spin"
                                                  aria-hidden="true"
                                                />
                                              ) : (
                                                "Cancel"
                                              )}
                                            </span>
                                          </Button>
                                        ) : person.relationship === "connected" ? (
                                          <span className={styles.relationship}><Check aria-hidden="true" className="size-3.5" />Connected</span>
                                        ) : (
                                          <Button
                                            type="button"
                                            variant="plain"
                                            size="compact"
                                            data-profile-role="action"
                                            data-relationship={person.relationship}
                                            className={CONNECT_ROW_ACTION_CLASSNAME}
                                            disabled={
                                              directoryPreview || cta.disabled ||
                                              busyId === person.userId
                                            }
                                            onClick={(event) => {
                                              event.stopPropagation();
                                              void handleConnect(person);
                                            }}
                                          >
                                            <span data-slot="connect-row-action-pill" className={CONNECT_ROW_ACTION_PILL_CLASSNAME}>
                                              {busyId === person.userId
                                                ? "Sending"
                                                : cta.label}
                                            </span>
                                          </Button>
                                        )
                                      }
                                    />
                                  );
                                })
                                );
                              })()}
                              {!directoryQueryPending && people.length > 0 &&
                              (hasMore || directoryAppending || error) ? (
                                <div
                                  ref={directoryLoadMoreRef}
                                  className="flex min-h-14 items-center justify-center border-t border-[color:var(--app-card-border-standard)] px-4 py-2"
                                  data-testid="connect-load-more-row"
                                >
                                  {directoryAppending ? (
                                    <span
                                      role="status"
                                      className="inline-flex items-center gap-2"
                                    >
                                      <Loader2
                                        className="h-3.5 w-3.5 animate-spin"
                                        aria-hidden="true"
                                      />
                                      <SectionLabel as="span" compact>
                                        Loading
                                      </SectionLabel>
                                    </span>
                                  ) : (
                                    <Button
                                      type="button"
                                      variant="plain"
                                      size="compact"
                                      className={CONNECT_PAGER_BUTTON_CLASSNAME}
                                      disabled={loading}
                                      onClick={loadNextDirectoryBatch}
                                    >
                                      {error
                                        ? "Retry loading people"
                                        : "Load more people"}
                                    </Button>
                                  )}
                                </div>
                              ) : !directoryQueryPending && people.length > 0 ? (
                                <span className="sr-only" role="status">
                                  All people loaded
                                </span>
                              ) : null}
                              {isSelectionMode &&
                                selectedPeople.size > 0 &&
                                batchConnectDraft === null && (
                                  <div className="flex justify-center border-t border-[color:var(--app-card-border-standard)] px-3 py-4">
                                    <Button
                                      type="button"
                                      variant="blue"
                                      effect="fill"
                                      size="prominent"
                                      disabled={isConnectingMultiple}
                                      onClick={() => {
                                        // Everyone picked, not everyone picked who is still on
                                        // screen. Reading the selection back off the rendered
                                        // page is what dropped page one's picks on reaching
                                        // page two.
                                        void openBatchConnectDraft([
                                          ...selectedPeople.values(),
                                        ]);
                                      }}
                                    >
                                      {`Review ${selectedPeople.size}`}
                                    </Button>
                                  </div>
                                )}
                            </SettingsGroup>
                            {exploreNetworkAction}
                            </>
                          )}
                    </div>
                    <div
                      data-connect-surface="circles"
                      className={cn(CONNECT_SWIPE_PANE_INSET_CLASSNAME, "space-y-3 sm:space-y-4")}
                    >
                      {/* Activity detaches refs when Connect hides. Only own a portal
                          while the Circles field can actually use it. */}
                      {activeUnifiedConnectTab === "circles" && vaultOwnerToken && !circleBody ? (
                        <div ref={setCircleSearchHost} />
                      ) : null}

                      {circleBody ?? <ConnectCirclesTab
                        searchHost={circleSearchHost}
                        onSearchActiveChange={setCircleSearchActive}
                        createDialogOpen={createCircleDialogOpen}
                        onCreateDialogOpenChange={setCreateCircleDialogOpen}
                        onStateChange={updateCircles}
                        currentUserId={userId}
                        isActive={surface === "circles"}
                        // Use the existing exact-person, no-scope connection action.
                        onRequestConnection={sendConnectRequest}
                        onCancelConnectionRequest={cancelConnectionRequest}
                        refreshToken={circleRefreshToken}
                      />}
                      <div hidden={circleSearchActive}><CircleDiscoveryCardBody model={circleIdeas} /></div>
                    </div>
                  </SwipeViews>
                </div>
              </SurfaceStack>
            </AppPageContentRegion>
          </>
        )}

        <Dialog
          modal
          open={
            batchConnectDraft !== null &&
            batchConnectDraft.ownerId === userId
          }
          onOpenChange={(open) => {
            if (!open && !isConnectingMultiple) closeBatchConnectDraft();
          }}
        >
          <DialogContent className="gap-5 max-h-[85vh] flex flex-col overflow-hidden bg-[color:var(--app-card-surface-default-solid)]">
            <div className="shrink-0 space-y-5">
              <DialogHeader className="text-left">
                <DialogTitle>Send connection requests</DialogTitle>
                {/*
                This said "This only sends a connection request." That was true
                while the bulk path could not carry capabilities. It can now, so
                the sentence became a promise the sheet no longer keeps whenever
                a Pick is ticked below. Matches the one-person sheet's wording,
                which is accurate either way.
              */}
                <DialogDescription>
                  Start safe. Add sharing only if you choose.
                </DialogDescription>
                <div className="pt-1">
                  <button
                    type="button"
                    aria-expanded={batchPrivacyDetailsOpen}
                    data-testid="connect-batch-privacy-answer-toggle"
                    onClick={() => setBatchPrivacyDetailsOpen((open) => !open)}
                    className="inline-flex min-h-11 items-center text-left text-[12px] font-medium text-[color:var(--app-accent)] underline underline-offset-4 hover:opacity-85"
                  >
                    What will they see?
                  </button>
                  {batchPrivacyDetailsOpen ? (
                    <p
                      data-testid="connect-batch-privacy-answer-body"
                      className="mt-1 rounded-xl border border-border/60 bg-muted/40 px-3 py-2 text-[12px] leading-relaxed text-muted-foreground"
                    >
                      They will see your display name, profile photo, and your connection request. Your private mail, calendar, location, and vault records stay private unless you explicitly approve sharing them.
                    </p>
                  ) : null}
                </div>
              </DialogHeader>
            </div>

            {batchConnectDraft && batchConnectDraft.ownerId === userId ? (
              <div className="space-y-4 overflow-y-auto min-h-0 flex-1 px-1 pb-2">
                <SettingsGroup title="Selected people" separatorInset>
                  {batchConnectDraft.people.map((person) => {
                    const title = connectPersonName(person);
                    return (
                      <SettingsRow
                        key={`batch-${person.userId}`}
                        layout="person"
                        leading={
                          <ConnectionPersonAvatar
                            size="list"
                            photoUrl={person.photoUrl}
                            label={title}
                          />
                        }
                        title={
                          <span className={CONNECT_WRAPPING_TEXT_CLASSNAME}>
                            {title}
                          </span>
                        }
                        description={person.isRia === true ? <ConnectionStatusBadges riaVerified /> : undefined}
                        density="compact"
                        trailing={
                          <Button
                            type="button"
                            variant="plain"
                            size="compact"
                            disabled={isConnectingMultiple}
                            onClick={() => {
                              setBatchConnectDraft((current) => {
                                if (!current) return current;
                                const updated = current.people.filter(
                                  (p) => p.userId !== person.userId,
                                );
                                if (updated.length === 0) {
                                  return null;
                                }
                                const {
                                  [person.userId]: _dropped,
                                  ...remainingHandles
                                } = current.requestedHandles;
                                return {
                                  ...current,
                                  people: updated,
                                  requestedHandles: remainingHandles,
                                };
                              });
                              // Keep the underlying selection synchronized so the UI
                              // doesn't show them checked if the dialog is closed.
                              setSelectedPeople((current) => {
                                const next = new Map(current);
                                next.delete(person.userId);
                                return next;
                              });
                            }}
                            className={cn(CONNECT_INLINE_BUTTON_CLASSNAME, "text-destructive")}
                          >
                            Remove
                          </Button>
                        }
                      />
                    );
                  })}
                </SettingsGroup>

                {batchConnectDraft.loadingCatalogs ? (
                  <SettingsGroup title="Connection access" separatorInset>
                    <SettingsRow
                      title="Checking what they can share"
                      density="compact"
                      disabled
                    />
                  </SettingsGroup>
                ) : batchRequestableRows.length > 0 ? (
                  // One row per person per capability, because a handle is only
                  // valid for its own owner. Asking four advisors for Picks is
                  // four separate asks, and each is shown as one.
                  <SettingsGroup
                    title="Ask from them"
                    description="Optional. Each person can decline."
                    separatorInset
                  >
                    {batchRequestableRows.map((row) => (
                      <SettingsRow
                        key={`batch-request-${row.userId}-${row.item.handle}`}
                        icon={QualifiedRowIcon}
                        iconTone="capability"
                        title={
                          <span className={CONNECT_WRAPPING_TEXT_CLASSNAME}>
                            {row.title}
                          </span>
                        }
                        description={row.item.label}
                        density="compact"
                        trailing={
                          <Checkbox
                            checked={(
                              batchConnectDraft.requestedHandles[row.userId] ??
                              []
                            ).includes(row.item.handle)}
                            disabled={isConnectingMultiple}
                            className="border-2 border-foreground/50"
                            onCheckedChange={(checked) =>
                              toggleBatchRequestedHandle(
                                row.userId,
                                row.item.handle,
                                checked === true,
                              )
                            }
                            aria-label={`Ask ${row.title} for ${row.item.label}`}
                          />
                        }
                      />
                    ))}
                  </SettingsGroup>
                ) : null}

                {!batchConnectDraft.loadingCatalogs &&
                batchOfferableItems.length > 0 ? (
                  // Not per person: these handles are the caller's own, so one
                  // choice is the same offer to everyone selected.
                  <SettingsGroup
                    title="Offer now"
                    description="Offered to everyone selected. They approve first."
                    separatorInset
                  >
                    {batchOfferableItems.map((item) => (
                      <SettingsRow
                        key={`batch-offer-${item.handle}`}
                        title={item.label}
                        description={item.description}
                        density="compact"
                        trailing={
                          <Checkbox
                            checked={batchConnectDraft.offeredHandles.includes(
                              item.handle,
                            )}
                            disabled={isConnectingMultiple}
                            className="border-2 border-foreground/50"
                            onCheckedChange={(checked) =>
                              toggleBatchOfferedHandle(
                                item.handle,
                                checked === true,
                              )
                            }
                            aria-label={`Offer ${item.label}`}
                          />
                        }
                      />
                    ))}
                  </SettingsGroup>
                ) : null}

                {!batchConnectDraft.loadingCatalogs &&
                batchRequestableRows.length === 0 &&
                batchOfferableItems.length === 0 ? (
                  <SettingsGroup title="Connection access" separatorInset>
                    <SettingsRow
                      icon={LockedRowIcon}
                      iconTone="capability"
                      title="No access yet"
                      description="These only send requests."
                      density="compact"
                      disabled
                    />
                  </SettingsGroup>
                ) : null}
              </div>
            ) : null}

            <DialogFooter className={cn(styles.actions, "shrink-0 w-full")}>
              <FlowActionGroup
                primary={
                  <Button
                    type="button"
                    variant="blue"
                    effect="fill"
                    size="prominent"
                    className="min-w-[148px]"
                    // Held until the catalogs land. Sending first is not a slower
                    // version of the same thing -- it is a send with no picks
                    // attached, reported as a success, which is the exact failure
                    // this sheet exists to end.
                    disabled={
                      !batchConnectDraft ||
                      isConnectingMultiple ||
                      batchConnectDraft.loadingCatalogs
                    }
                    onClick={() => void handleConnectMultiple()}
                  >
                    {isConnectingMultiple
                      ? "Sending"
                      : batchConnectDraft?.loadingCatalogs
                        ? <span role="status">Checking</span>
                        : "Send requests"}
                  </Button>
                }
                secondary={
                  <Button
                    type="button"
                    variant="plain"
                    size="standard"
                    className="min-w-[96px] text-[color:var(--app-accent)]"
                    disabled={isConnectingMultiple}
                    onClick={closeBatchConnectDraft}
                  >
                    Cancel
                  </Button>
                }
              />
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <AlertDialog
          open={Boolean(pendingRemoveConnection)}
          onOpenChange={(open) => {
            if (!open && !busyId) setPendingRemoveTarget(null);
          }}
        >
          {/* The scope takes Profile's account-dialog roles (title, text, buttons)
              for this dialog only; the shared dialog is unchanged elsewhere. */}
          <AlertDialogContent size="sm" data-profile-type-scale="">
            <AlertDialogHeader>
              <AlertDialogTitle>Remove connection</AlertDialogTitle>
              <AlertDialogDescription>
                {removeDescription}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className={cn(styles.actions, "group-data-[size=sm]/alert-dialog-content:grid-cols-1")}>
              <AlertDialogCancel className="min-h-11 w-full" size="standard" disabled={Boolean(busyId) || blockingConnection}>
                Cancel
              </AlertDialogCancel>
              {pendingRemoveConnection ? (
                <Button
                  type="button"
                  variant="none"
                  effect="fade"
                  size="standard"
                  disabled={Boolean(busyId) || blockingConnection}
                  onClick={() => void handleBlockConnection(pendingRemoveConnection)}
                  className="min-h-11 w-full"
                  data-testid="connect-block-connection-action"
                >
                  {blockingConnection ? "Blocking" : "Block user"}
                </Button>
              ) : null}
              <AlertDialogAction
                className="min-h-11 w-full"
                variant="destructive"
                size="standard"
                disabled={Boolean(busyId) || blockingConnection}
                onClick={(event) => {
                  event.preventDefault();
                  if (pendingRemoveConnection && !busyId) {
                    void handleRemove(pendingRemoveConnection);
                  }
                }}
              >
                {busyId === pendingRemoveId ? "Removing" : "Remove"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <ContactSyncResultsSheet
          {...contactSync.resultsSheetProps}
          onRequestConnection={requestConnectionFromContactMatch}
        />
        <ContactDiscoverabilityConsentDialog
          {...contactSync.discoverabilityConsentDialogProps}
        />

        {showLimitBanner && (
          <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[9999] w-[92%] max-w-md rounded-2xl bg-popover/95 backdrop-blur-md p-3.5 shadow-xl border border-border/50 flex items-center justify-between gap-3 animate-in fade-in slide-in-from-top-3 duration-150">
            <span className="text-xs font-medium text-foreground">
              You can connect up to {MAX_BULK_CONNECTION_REQUESTS} at a time.
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                type="button"
                variant="plain"
                size="compact"
                className="text-muted-foreground"
                onClick={() => setShowLimitBanner(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="blue"
                effect="fill"
                size="compact"
                onClick={() => {
                  setShowLimitBanner(false);
                  if (selectedPeople.size === 0) return;
                  void openBatchConnectDraft([...selectedPeople.values()]);
                }}
              >
                Review
              </Button>
            </div>
          </div>
        )}
      </SettingsPresentationProvider>
    </AppPageShell>
  );
  if (!nativeInterface) return renderPage();

  const roster = connectionView === "connections";
  const nativePeople: NativeConnectPerson[] = roster ? sortedConnections.map(connection => ({
    key: `connection:${connection.connectionId}`, label: connectPersonName(connection),
    photoUrl: connection.photoUrl, verified: connection.isRia,
    ...(!rosterPreview && connection.publicPersonRef ? { primary: { key: `profile:${connection.connectionId}`, label: "Open profile", run: () => router.push(savedProfileHref(connection.publicPersonRef!)) } } : {}),
    detail: [connection.createdAt && !Number.isNaN(Date.parse(connection.createdAt)) ? `Connected ${formatConnectedDate(new Date(connection.createdAt))}` : "Connected", connection.isRia ? "Verified RIA" : null, connection.connectedFromContacts ? "From contacts" : null].filter(Boolean).join(" · "),
    actions: rosterPreview ? [] : [
      ...(connection.publicPersonRef ? [
        { key: `message:${connection.connectionId}`, label: "Message", run: () => navigateDirectMessage(router, { personRef: connection.publicPersonRef! }) },
      ] : []),
      { key: `remove:${connection.connectionId}`, label: "Remove connection", destructive: true, overflow: true, enabled: !busyId,
        run: () => setPendingRemoveTarget(userId ? { ownerId: userId, generation: batchDraftGenerationRef.current, connection } : null) },
    ],
  })) : people.map(person => {
    const cta = relationshipCta(person.relationship);
    const count = person.mutualConnectionCount ?? 0;
    return {
      key: `person:${person.userId}`, label: connectPersonName(person),
      photoUrl: person.photoUrl, verified: person.isRia,
      ...(!isSelectionMode && person.publicPersonRef ? { primary: { key: `profile:${person.userId}`, label: "Open profile", run: () => {
        rememberDirectory();
        router.push(buildPersonProfileRoute(person.publicPersonRef!, { from: connectDirectoryReturnHref(searchParams, query, tab) }));
      } } } : {}),
      ...(isSelectionMode ? { enabled: person.relationship === "none" && !isConnectingMultiple && (selectedPeople.has(person.userId) || selectedPeople.size < MAX_BULK_CONNECTION_REQUESTS) } : {}),
      detail: [isSelectionMode || cta.disabled ? cta.label : null, person.isRia ? "Verified RIA" : null, count ? `${count} mutual ${count === 1 ? "connection" : "connections"}` : null].filter(Boolean).join(" · ") || undefined,
      ...(!directoryPreview && isSelectionMode && person.relationship === "none" ? {
        selected: selectedPeople.has(person.userId), toggle: () => setSelectedPeople(current => {
          const next = new Map(current);
          if (next.has(person.userId)) next.delete(person.userId);
          else if (next.size < MAX_BULK_CONNECTION_REQUESTS) next.set(person.userId, person);
          else toast.error(`You can select up to ${MAX_BULK_CONNECTION_REQUESTS} people.`, { className: connectTypography.toast });
          return next;
        }),
      } : {}),
      actions: directoryPreview || isSelectionMode ? [] : [
        ...(count > 0 && person.publicPersonRef ? [{ key: `mutual:${person.userId}`, label: count > 1 ? `View all ${count} mutual connections` : "View mutual connection", web: true, run: () => openDirectoryMutual(person) }] : []),
        ...(person.relationship === "pending_outgoing" ? [{ key: `cancel:${person.userId}`, label: "Cancel request", enabled: !isSelectionMode && busyId !== person.userId, pending: busyId === person.userId, run: () => cancelConnectionRequest(person) }] : cta.disabled ? [] : [
          { key: `connect:${person.userId}`, label: cta.label, enabled: !isSelectionMode && !cta.disabled && busyId !== person.userId, pending: busyId === person.userId, run: () => handleConnect(person) },
        ]),
      ],
    };
  });
  const connectionsModel: NativeConnectModel = {
    ...(pendingRemoveConnection ? { confirmation: {
      title: "Remove connection", description: removeDescription,
      confirm: { key: `remove-confirm:${pendingRemoveConnection.connectionId}`, label: busyId === pendingRemoveId ? "Removing" : "Remove", enabled: !busyId, destructive: true, run: () => handleRemove(pendingRemoveConnection) },
      cancel: () => { if (!busyId) setPendingRemoveTarget(null); },
    } } : {}),
    owner: userId, current: () => connectOwnerRef.current === userId && Boolean(userId),
    surface, selectSurface, view: connectionView, setView: setConnectionView,
    directory: tab, directories: CONNECT_DIRECTORY_TABS.map(option => ({ ...option, run: () => setTab(option.value), web: option.value === "nearby" })),
    query: roster ? connectionsQuery : query, setQuery: roster ? setConnectionsQuery : setQuery,
    searchLabel: roster ? "Search my connections by name or mail" : CONNECT_SEARCH_PLACEHOLDER,
    connectionsLabel: `${connectionsHeadingLabel}${connectionsLoaded ? ` ${connectionsTotalCount}` : ""}`,
    heading: roster ? connectionsHeadingLabel : CONNECT_TAB_LABEL[tab], people: nativePeople,
    loading: roster ? (!connectionsLoaded || connectionSearch.loading) : directoryLoading,
    error: roster ? (connectionSearch.error || connectionsRefreshError ? "Could not refresh connections. Your list may be out of date." : null) : error,
    empty: roster ? connectionSearch.active ? "No matches found" : isAdvisorTab ? "No RIAs yet" : "No connections yet" : hasQuery ? isShortDirectoryQuery ? "Type at least 2 characters to search people." : `No one matches "${trimmedQuery}"` : isAdvisorTab ? "No RIAs found" : "No people found",
    actions: roster ? [{ key: "refresh", label: connectionsRefreshingFirstPage ? "Refreshing" : "Refresh", enabled: !connectionsRefreshingFirstPage, run: connectionSearch.active ? connectionSearch.retry : handleRefreshConnections }] : [
      { key: "explore-network", label: "Explore your network", web: true, run: () => openPersonProfilePreview({ networkList: "discovery" }) },
      ...(!isAdvisorTab && contactSync.available ? [{ key: "sync", label: contactSync.syncing ? "Syncing" : "Sync contacts", enabled: !contactSync.syncing, web: true, run: contactSync.sync }] : []),
      ...(error && !errorRateLimited ? [{ key: "retry", label: "Try again", enabled: !loading, run: loadNextDirectoryBatch }] : []),
      ...(hasQuery && !isShortDirectoryQuery && !people.length && canInviteToOne ? [{ key: "invite", label: "Invite to One", run: handleInviteToOne }] : []),
    ],
    footer: [
      ...((roster ? connectionSearch.active ? connectionSearch.hasMore : connectionsHasMore : hasMore) ? [{ key: "load-more", label: roster ? "Load more connections" : "Load more people", enabled: roster ? !connectionsLoadingMore && !connectionSearch.loading && !connectionsRefreshingFirstPage : !loading,
        run: () => roster ? connectionSearch.active ? connectionSearch.loadMore() : handleLoadMoreConnections() : loadNextDirectoryBatch() }] : []),
      ...(isSelectionMode && selectedPeople.size ? [{ key: "review", label: `Review ${selectedPeople.size}`, web: true, enabled: !isConnectingMultiple, run: () => openBatchConnectDraft([...selectedPeople.values()]) }] : []),
    ],
    selectionMode: isSelectionMode, selectionCount: selectedPeople.size, selectionLimit: MAX_BULK_CONNECTION_REQUESTS,
    cancelSelection: () => { setIsSelectionMode(false); setSelectedPeople(new Map()); setShowLimitBanner(false); },
    webOnly: connectionView === "discover" && tab === "nearby",
    webChildOpen: batchConnectDraft !== null || contactSync.resultsOpen || contactSync.discoverabilityConsentDialogProps.open || createCircleDialogOpen,
  };

  return <ConnectCirclesTab
    currentUserId={userId}
    isActive={surface === "circles"}
    onStateChange={updateCircles}
    onSearchActiveChange={setCircleSearchActive}
    onRequestConnection={sendConnectRequest}
    onCancelConnectionRequest={cancelConnectionRequest}
    createDialogOpen={createCircleDialogOpen}
    onCreateDialogOpenChange={setCreateCircleDialogOpen}
    refreshToken={circleRefreshToken}
    nativePresentation={{
      selectSurface, ideas: circleIdeas, includeIdeas: !isFocusedCircleTask,
      fallbackTabs: surface === "circles" && !isFocusedCircleTask
        ? <TopShellTabs tabSet={{ ...CONNECT_SURFACE_TAB_DEFINITION, activeValue: surface }} onValueChange={commitSurface} />
        : undefined,
      render: (circleModel, circleBody) => <NativeConnectWorkspace
        model={circleModel ?? connectionsModel}
        renderFallback={() => renderPage(circleBody)}
      />,
    }}
  />;
}
