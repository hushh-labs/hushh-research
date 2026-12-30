import { unwindBackLayer } from "@/lib/navigation/back-layers";
import type {
  LegalDocumentDetail,
  ProfileDetail,
  ProfilePanel,
} from "@/lib/navigation/profile-routes";
import {
  normalizeConnectorDetailId,
  normalizeProfileDetail,
  normalizeProfilePanel,
} from "@/lib/navigation/profile-routes";

export const PROFILE_PANE_OPEN_EVENT = "hushh:profile-pane-open";
export const PROFILE_PANE_PREWARM_EVENT = "hushh:profile-pane-prewarm";
// Presentation only: a preview neither admits Profile nor changes URL/focus.
export const PROFILE_PANE_PREVIEW_EVENT = "hushh:profile-pane-preview";
export function requestProfilePanePrewarm(event?: { type: string; pointerType?: string }): void {
  if (event?.pointerType === "touch") return;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PROFILE_PANE_PREWARM_EVENT));
}
/** `distance` is leftward finger travel; `velocity` (px/s along x, release only) seeds the settle spring. */
export type ProfilePanePreview = { phase: "drag" | "cancel" | "commit"; distance: number; velocity?: number };
export function previewProfilePane(detail: ProfilePanePreview) {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(PROFILE_PANE_PREVIEW_EVENT, { detail }));
}
export const PROFILE_PANE_QUERY = "profile_pane";
export const PROFILE_PANE_PANEL_QUERY = "profile_panel";
export const PROFILE_PANE_DETAIL_QUERY = "profile_detail";

const PROFILE_PANE_HISTORY_KEY = "__hushhProfilePane";

export type ProfilePaneLocation = {
  panel: ProfilePanel | null;
  detail: ProfileDetail | null;
};

export type ProfilePaneUrlState = {
  open: boolean;
  location: ProfilePaneLocation;
};

export const PROFILE_PANE_ROOT_LOCATION: ProfilePaneLocation = {
  panel: null,
  detail: null,
};

type ProfilePaneSearchParams =
  | URLSearchParams
  | { get(name: string): string | null; toString?: () => string }
  | string
  | null
  | undefined;

function toSearchParams(
  value: ProfilePaneSearchParams,
): URLSearchParams {
  if (value instanceof URLSearchParams) return new URLSearchParams(value);
  if (typeof value === "string") return new URLSearchParams(value.replace(/^\?/, ""));
  if (!value) return new URLSearchParams();
  if (typeof value.toString === "function") {
    const serialized = value.toString();
    if (serialized && serialized !== "[object Object]") {
      return new URLSearchParams(serialized.replace(/^\?/, ""));
    }
  }
  const params = new URLSearchParams();
  for (const key of [
    PROFILE_PANE_QUERY,
    PROFILE_PANE_PANEL_QUERY,
    PROFILE_PANE_DETAIL_QUERY,
  ]) {
    const next = value.get(key);
    if (next !== null) params.set(key, next);
  }
  return params;
}

/**
 * The Connectors section inside Profile, optionally opened on one connector.
 * Every "open Connectors" entry (the Profile row, a Drive card's reconnect,
 * an OAuth return) resolves here so there is one destination, not one per
 * caller.
 */
export function profileConnectorsLocation(
  connectorId?: string | null,
): ProfilePaneLocation {
  const id = normalizeConnectorDetailId(connectorId ?? null);
  return { panel: "connectors", detail: id ? `connector:${id}` : null };
}

/**
 * An address that opens the Connectors section in the Profile pane over One.
 * For screens that are not already inside the app shell (an OAuth return
 * page); in-app callers open the pane over their own route instead.
 */
export function buildProfileConnectorsPaneHref(
  connectorId?: string | null,
): string {
  return profilePaneHref(
    "/one",
    null,
    profileConnectorsLocation(connectorId),
  );
}

/**
 * Where a connector sign-in lands once the provider sends the person back.
 * Both land on Connectors in the Profile pane, never on a page of its own: a
 * sign-in started in Profile reopens the pane over One, and one started in
 * chat reopens it over the chat (`/`), which restores its saved draft
 * underneath.
 */
export function buildConnectorSignInReturnHref(
  startedFrom: "connector_settings" | "chat",
): string {
  return profilePaneHref(
    startedFrom === "connector_settings" ? "/one" : "/",
    null,
    profileConnectorsLocation(),
  );
}

/**
 * A legal document read in place in Profile's Legal section. Profile never
 * leaves the pane for the public /terms or /privacy page: those addresses are
 * for people who are signed out, the store listings and Google's consent
 * screen.
 */
export function profileLegalLocation(
  document: LegalDocumentDetail,
): ProfilePaneLocation {
  return { panel: "legal", detail: document };
}

export function profilePaneLocationKey(location: ProfilePaneLocation): string {
  return `${location.panel ?? "root"}:${location.detail ?? "root"}`;
}

export function resolveProfilePaneUrlState(
  searchParams?: ProfilePaneSearchParams,
): ProfilePaneUrlState {
  const query = toSearchParams(searchParams);
  const open = query.get(PROFILE_PANE_QUERY) === "1";
  if (!open) return { open: false, location: PROFILE_PANE_ROOT_LOCATION };

  const panel = normalizeProfilePanel(query.get(PROFILE_PANE_PANEL_QUERY));
  return {
    open: true,
    location: {
      panel,
      detail: normalizeProfileDetail(
        panel,
        query.get(PROFILE_PANE_DETAIL_QUERY),
      ),
    },
  };
}

export function profilePaneParentLocation(
  location: ProfilePaneLocation,
): ProfilePaneLocation {
  return location.detail
    ? { panel: location.panel, detail: null }
    : PROFILE_PANE_ROOT_LOCATION;
}

function profilePaneHref(
  pathname: string,
  searchParams: ProfilePaneSearchParams,
  location: ProfilePaneLocation,
): string {
  const query = toSearchParams(searchParams);
  query.set(PROFILE_PANE_QUERY, "1");
  if (location.panel) query.set(PROFILE_PANE_PANEL_QUERY, location.panel);
  else query.delete(PROFILE_PANE_PANEL_QUERY);
  if (location.detail) query.set(PROFILE_PANE_DETAIL_QUERY, location.detail);
  else query.delete(PROFILE_PANE_DETAIL_QUERY);
  const encoded = query.toString();
  return encoded ? `${pathname}?${encoded}` : pathname;
}

export function buildProfilePaneHref(
  pathname: string,
  searchParams: ProfilePaneSearchParams,
  location: ProfilePaneLocation = PROFILE_PANE_ROOT_LOCATION,
): string {
  return profilePaneHref(pathname, searchParams, location);
}

/**
 * Where a legacy `/one/profile?...` address lands: the pane on `/one`, with
 * `panel|tab|profile_panel` and `detail|profile_detail` carried across. One
 * mapping for the server redirect on the web and the client redirect inside
 * the Capacitor bundle, which has no server to redirect from.
 */
export function legacyProfileRouteRedirectHref(
  query: Record<string, string | string[] | undefined> | URLSearchParams,
): string {
  const read = (key: string): string => {
    const raw =
      query instanceof URLSearchParams ? query.get(key) : query[key];
    return String(Array.isArray(raw) ? raw[0] ?? "" : raw ?? "").trim();
  };
  const params = new URLSearchParams();
  params.set(PROFILE_PANE_QUERY, "1");
  const panel = read("panel") || read("tab") || read(PROFILE_PANE_PANEL_QUERY);
  if (panel) params.set(PROFILE_PANE_PANEL_QUERY, panel);
  const detail = read("detail") || read(PROFILE_PANE_DETAIL_QUERY);
  if (detail) params.set(PROFILE_PANE_DETAIL_QUERY, detail);
  return `/one?${params.toString()}`;
}

export function buildProfilePaneCloseHref(
  pathname: string,
  searchParams: ProfilePaneSearchParams,
): string {
  const query = toSearchParams(searchParams);
  query.delete(PROFILE_PANE_QUERY);
  query.delete(PROFILE_PANE_PANEL_QUERY);
  query.delete(PROFILE_PANE_DETAIL_QUERY);
  const encoded = query.toString();
  return encoded ? `${pathname}?${encoded}` : pathname;
}

export function stripProfilePaneTransientParams(
  searchParams: ProfilePaneSearchParams,
): URLSearchParams {
  const query = toSearchParams(searchParams);
  query.delete("unlock_vault");
  query.delete("return_to");
  return query;
}

export type ProfilePaneHistoryState = {
  depth?: number;
  /** Public visited panel only, never record/connector IDs or another stack.
   * null means the actual preceding entry was the Profile root. */
  parentPanel?: ProfilePanel | null;
  /** Presentation of the existing Legal Back owner, not another route stack.
   * A document opened from Profile returns there; a visited Legal section is
   * retained as its parent. No document content or private route IDs are kept. */
  legalParent?: boolean;
  /**
   * The pane was opened straight onto this location from a screen elsewhere
   * in the app (Puppy One's "Trusted devices" link, say). Back from that first
   * entry returns to the screen the person came from, not to the location's
   * static parent: they never saw the parent, so landing on it is a detour.
   */
  returnsToOrigin?: boolean;
};

function currentPaneHistoryState(): ProfilePaneHistoryState {
  if (typeof window === "undefined") return {};
  return parsePaneHistoryState(window.history.state);
}

function parsePaneHistoryState(state: unknown): ProfilePaneHistoryState {
  if (!state || typeof state !== "object") return {};
  const paneState = (state as Record<string, unknown>)[PROFILE_PANE_HISTORY_KEY];
  if (!paneState || typeof paneState !== "object") return {};
  const depth = (paneState as Record<string, unknown>).depth;
  if (!(typeof depth === "number" && Number.isFinite(depth) && depth > 0)) {
    return {};
  }
  const origin = (paneState as Record<string, unknown>).returnsToOrigin === true
    ? { depth, returnsToOrigin: true }
    : { depth };
  const legalParent = (paneState as Record<string, unknown>).legalParent;
  const result: ProfilePaneHistoryState = typeof legalParent === "boolean" ? { ...origin, legalParent } : origin;
  const parentPanel = (paneState as Record<string, unknown>).parentPanel;
  if (parentPanel === null || typeof parentPanel === "string" && normalizeProfilePanel(parentPanel) === parentPanel) {
    result.parentPanel = parentPanel as ProfilePanel | null;
  }
  return result;
}

/** Renderer projection only. Actual Back remains popProfilePaneLocation.
 * An older owned entry without this metadata is ambiguous: retain the web
 * reader instead of inventing native ancestry. Direct/resumed entries use the
 * same authored parent rule as Back below. */
export function profileLegalParentForPresentation(history?: ProfilePaneHistoryState): boolean | null {
  return profilePanelParentForPresentation("legal", history);
}

/** Shared native presentation ancestry. An unrelated visited panel or older
 * ambiguous entry keeps the established renderer; actual Back is unchanged. */
export function profilePanelParentForPresentation(panel: ProfilePanel, history?: ProfilePaneHistoryState): boolean | null {
  if (!history && typeof window === "undefined") return null;
  const pane = history ?? currentPaneHistoryState();
  if ((pane.depth ?? 0) <= 1) return pane.returnsToOrigin !== true;
  if (pane.parentPanel === panel) return true;
  if (pane.parentPanel === null) return false;
  if (pane.parentPanel !== undefined) return null;
  return panel === "legal" ? pane.legalParent ?? null : null;
}

/** Read-only presentation snapshot of one browser entry. Next's concurrent
 * route render may still describe the previous entry after popstate. Never
 * combine that route with this entry's visited-parent metadata. No additional
 * navigation state is stored: the existing History owner remains authoritative. */
export function profilePanePresentationSnapshot(): string {
  if (typeof window === "undefined") return "";
  return JSON.stringify([window.location.pathname, window.location.search, currentPaneHistoryState()]);
}

/** Browser Back must preserve this owner-authored stack beneath a modal. */
export function profilePaneHistoryDepth(state: unknown): number {
  if (!state || typeof state !== "object") return 0;
  const pane = (state as Record<string, unknown>)[PROFILE_PANE_HISTORY_KEY];
  if (!pane || typeof pane !== "object") return 0;
  const depth = (pane as Record<string, unknown>).depth;
  return typeof depth === "number" && Number.isFinite(depth) && depth > 0
    ? depth
    : 0;
}

function emitHistoryUpdate(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
}

export function getProfilePaneHistoryDepth(): number {
  return currentPaneHistoryState().depth ?? 0;
}

export function canGoBackProfilePane(location: ProfilePaneLocation): boolean {
  return Boolean(location.panel || location.detail);
}

export function pushProfilePaneLocation(
  pathname: string,
  searchParams: ProfilePaneSearchParams,
  location: ProfilePaneLocation,
  options: { returnsToOrigin?: boolean } = {},
): void {
  if (typeof window === "undefined") return;
  const currentDepth = getProfilePaneHistoryDepth();
  // A direct query entry (including a destination's return to Profile) has
  // no owned closed predecessor. Keep its existing in-place Back/Close
  // boundary instead of inventing depth 1 over an already-open pane. Doing
  // so would make Close traverse to another open Profile entry and strand
  // the native drawer's underlying touch isolation.
  if (currentDepth === 0 && resolveProfilePaneUrlState(window.location.search).open && !options.returnsToOrigin) {
    replaceProfilePaneLocation(pathname, searchParams, location);
    return;
  }
  const depth = currentDepth + 1;
  const state =
    window.history.state && typeof window.history.state === "object"
      ? { ...(window.history.state as Record<string, unknown>) }
      : {};
  // Only the first pane entry can return to an origin; deeper entries are
  // ordinary steps inside the pane and pop with plain history.
  state[PROFILE_PANE_HISTORY_KEY] = (
    options.returnsToOrigin && depth === 1 ? { depth, returnsToOrigin: true } : { depth }
  ) satisfies ProfilePaneHistoryState;
  const previous = resolveProfilePaneUrlState(window.location.search);
  if (previous.open && previous.location.detail === null) {
    (state[PROFILE_PANE_HISTORY_KEY] as ProfilePaneHistoryState).parentPanel = previous.location.panel;
  }
  if (location.panel === "legal" && (location.detail === "privacy" || location.detail === "terms")) {
    const entry = state[PROFILE_PANE_HISTORY_KEY] as ProfilePaneHistoryState;
    entry.legalParent = previous.open && previous.location.panel === "legal" && previous.location.detail === null;
  }
  window.history.pushState(
    state,
    "",
    profilePaneHref(pathname, searchParams, location),
  );
  emitHistoryUpdate();
}

export function openProfilePane(
  pathname: string,
  searchParams: ProfilePaneSearchParams,
  location: ProfilePaneLocation = PROFILE_PANE_ROOT_LOCATION,
  options: {
    /**
     * Set by an in-app entry point that opens the pane directly on a panel or
     * detail. Back from that entry then returns to the calling screen instead
     * of the location's parent. Left unset for ordinary Profile opens and
     * retained URL entries, where Back follows Profile's authored parents.
     */
    returnsToOrigin?: boolean;
    /** Authored origin retained by the existing shell; never persisted. */
    returnFocus?: HTMLElement;
  } = {},
): void {
  if (options.returnFocus) {
    const result = requestProfilePaneOpen("tap", options.returnFocus, {
      location, returnsToOrigin: options.returnsToOrigin,
    });
    if (result === "opening" || result === "unavailable") return;
  }
  pushProfilePaneLocation(pathname, searchParams, location, options);
}

export function replaceProfilePaneLocation(
  pathname: string,
  searchParams: ProfilePaneSearchParams,
  location: ProfilePaneLocation,
): void {
  if (typeof window === "undefined") return;
  const state =
    window.history.state && typeof window.history.state === "object"
      ? { ...(window.history.state as Record<string, unknown>) }
      : {};
  // Replacing in place keeps the entry's origin: it is still the entry the
  // person arrived on.
  const paneState = currentPaneHistoryState();
  if (paneState.depth) {
    state[PROFILE_PANE_HISTORY_KEY] = paneState satisfies ProfilePaneHistoryState;
  }
  window.history.replaceState(
    state,
    "",
    profilePaneHref(pathname, searchParams, location),
  );
  emitHistoryUpdate();
}

export function popProfilePaneLocation(
  pathname: string,
  searchParams: ProfilePaneSearchParams,
): void {
  if (typeof window === "undefined") return;
  const current = resolveProfilePaneUrlState(searchParams);
  if (current.open && current.location.panel && !current.location.detail && unwindBackLayer(pathname, toSearchParams(searchParams), {
    [PROFILE_PANE_QUERY]: "1", [PROFILE_PANE_PANEL_QUERY]: current.location.panel,
  })) return;
  const paneState = currentPaneHistoryState();
  // Opened straight onto this location from another screen: Back returns
  // there. The previous history entry is that screen, so this closes the pane
  // on the same route it was opened over.
  if (paneState.returnsToOrigin && paneState.depth === 1) {
    traverseOwnedHistory(-1);
    return;
  }
  // A retained or directly linked child may be the first pane entry. Browser
  // Back would leave the sheet, whereas its own Back must visit the parent.
  if (canGoBackProfilePane(current.location) && getProfilePaneHistoryDepth() <= 1) {
    replaceProfilePaneLocation(pathname, searchParams, profilePaneParentLocation(current.location));
    return;
  }
  if (getProfilePaneHistoryDepth() > 0) {
    traverseOwnedHistory(-1);
    return;
  }
  closeProfilePane(pathname, searchParams);
}

export function closeProfilePane(
  pathname: string,
  searchParams: ProfilePaneSearchParams,
): void {
  if (typeof window === "undefined") return;
  const depth = getProfilePaneHistoryDepth();
  if (depth > 0) {
    traverseOwnedHistory(-depth);
    return;
  }
  const state =
    window.history.state && typeof window.history.state === "object"
      ? { ...(window.history.state as Record<string, unknown>) }
      : {};
  delete state[PROFILE_PANE_HISTORY_KEY];
  window.history.replaceState(
    state,
    "",
    buildProfilePaneCloseHref(pathname, searchParams),
  );
  emitHistoryUpdate();
}

/**
 * Remove transient pane state without traversing history. Authentication
 * changes must not send a signed-out person back through the signed-in stack.
 */
export function clearProfilePaneQuery(
  pathname: string,
  searchParams: ProfilePaneSearchParams,
): void {
  if (typeof window === "undefined") return;
  const state =
    window.history.state && typeof window.history.state === "object"
      ? { ...(window.history.state as Record<string, unknown>) }
      : {};
  delete state[PROFILE_PANE_HISTORY_KEY];
  window.history.replaceState(
    state,
    "",
    buildProfilePaneCloseHref(pathname, searchParams),
  );
  emitHistoryUpdate();
}

export type ProfilePaneOpenSource = "tap" | "native_swipe";

/**
 * Fired by the pane body once it has actually mounted for an open. A request
 * answered "opening" is only a request; this is the evidence it is showing.
 */
export const PROFILE_PANE_SHOWN_EVENT = "hushh:profile-pane-shown";

/** The shell's synchronous answer to an open request. */
export type ProfilePaneOpenResult = "opening" | "already_open" | "unavailable";

export type ProfilePaneOpenDetail = {
  source: ProfilePaneOpenSource;
  /** Transient authored opener, not inferred DOM or persisted state. */
  returnFocus?: HTMLElement;
  destination?: { location: ProfilePaneLocation; returnsToOrigin?: boolean };
  /** Called synchronously by the shell listener with what it did. */
  onResult?: (result: ProfilePaneOpenResult) => void;
};

/**
 * Ask the app shell to present Profile as a transient pane. The shell owns the
 * pane lifecycle so the top bar, native edge gesture, and future entry points
 * share one surface without adding another navigation stack.
 * Ordinary requests start at Profile home; only an authored destination opens
 * a nested setting. Reopening does not resume the previous pane session.
 *
 * Returns the shell's answer, or null when no shell listener is mounted.
 * dispatchEvent is synchronous, so the listener has answered by return.
 */
export function requestProfilePaneOpen(
  source: ProfilePaneOpenSource = "tap",
  returnFocus?: HTMLElement,
  destination?: ProfilePaneOpenDetail["destination"],
): ProfilePaneOpenResult | null {
  if (typeof window === "undefined") return null;
  let result: ProfilePaneOpenResult | null = null;
  window.dispatchEvent(
    new CustomEvent<ProfilePaneOpenDetail>(PROFILE_PANE_OPEN_EVENT, {
      detail: {
        source,
        returnFocus,
        destination: destination ?? { location: PROFILE_PANE_ROOT_LOCATION },
        onResult: (value) => {
          result = value;
        },
      },
    }),
  );
  return result;
}

// Same-document person previews reuse this reviewed history owner. The entry
// contains only a transient counter, never a person or source's private state.
const PERSON_PREVIEW_HISTORY_KEY = "__hushhPersonPreview";
function traverseOwnedHistory(delta: number): void {
  if (delta === -1) window.history.back();
  else window.history.go(delta);
}
export function personPreviewHistoryEntry(state: unknown): number | null {
  if (!state || typeof state !== "object") return null;
  const value = (state as Record<string, unknown>)[PERSON_PREVIEW_HISTORY_KEY];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}
export function openPersonPreviewHistory(entry: number): void {
  window.history.pushState({ ...window.history.state, [PERSON_PREVIEW_HISTORY_KEY]: entry }, "", window.location.href);
  emitHistoryUpdate();
}
export function closePersonPreviewHistory(entry: number): boolean {
  if (personPreviewHistoryEntry(window.history.state) !== entry) return false;
  traverseOwnedHistory(-1);
  return true;
}

const EMAIL_ANCHOR_MAX_RAF_RETRIES = 16;

/**
 * Scroll `#email-updates` or `#activity-emails` into view once the target card
 * is actually attached to the live document (handling both direct `/one/profile/account`
 * loads and `ProfilePane`'s 2-rAF + `startTransition` `RetainedProfileActivityPortal`
 * attachment, as well as reopening `Account` from `heldLocation`).
 */
export function attachEmailPreferenceAnchorScroll(
  win: Window = window,
  doc: Document = document,
): () => void {
  let rafId = 0;
  let cancelled = false;

  const cancelPendingFrames = () => {
    if (rafId) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const tryScroll = (remainingFrames: number) => {
    if (cancelled) return;
    const rawHash = win.location.hash.replace(/^#/, "");
    if (rawHash !== "email-updates" && rawHash !== "activity-emails") {
      return;
    }
    const element = doc.getElementById(rawHash) ?? doc.getElementById("email-updates");
    if (
      element &&
      element.isConnected &&
      typeof element.scrollIntoView === "function"
    ) {
      element.scrollIntoView({ block: "start" });
      return;
    }
    if (remainingFrames > 0) {
      rafId = win.requestAnimationFrame(() => {
        rafId = 0;
        tryScroll(remainingFrames - 1);
      });
    }
  };

  const trigger = () => {
    cancelPendingFrames();
    tryScroll(EMAIL_ANCHOR_MAX_RAF_RETRIES);
  };

  trigger();
  win.addEventListener("hashchange", trigger);
  win.addEventListener(PROFILE_PANE_SHOWN_EVENT, trigger);
  return () => {
    cancelled = true;
    cancelPendingFrames();
    win.removeEventListener("hashchange", trigger);
    win.removeEventListener(PROFILE_PANE_SHOWN_EVENT, trigger);
  };
}
