"use client";

import { accessEnded } from "@/lib/goals/planning-display";
import { forgetUnlockedDisplay, useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { vaultUnlockPrompt } from "@/lib/vault/vault-copy";
import { writeLastMessagesSelection } from "@/lib/direct-messages/last-selection";
import { createNativeWorkspaceHandles } from "@/lib/capacitor/use-native-workspace-handoff";


import type { NativeConnectModel, NativeConnectPerson } from "../native-connect-workspace";
import { CircleDiscoveryCardBody, type CircleDiscoveryCardModel } from "../circle-discovery-card";
import type { ReactNode } from "react";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { TaskDialogContent, taskSurfaceStyles } from "@hushh/morphy/ui/task-surfaces";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { KeyRound, Plus, Trash2 } from "@/components/icons";
import { customCircleTypeGroups } from "@/lib/one-location/circle-types";
import { createPortal } from "react-dom";
import { ConnectSearchField } from "@/app/connect/connect-search-field";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ConnectCircleRow } from "./connect-circle-row";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import styles from "../connect-workspace.module.css";

import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { Button } from "@hushh/morphy/ui/button";
import {
  CircleDetailFlow,
  CreateCircleFlowBody,
  useCreateCircleFlow,
  JoinCircleFlow,
} from "@/components/one-location/redesign/circles/named-circle-flows";
import { createConnectCircleActions, loadCircleDraftConnections } from "@/components/connect/circles/connect-circle-actions";
import type { ConnectCirclesSnapshot } from "@/components/connect/circle-discovery";
import { CONNECT_CIRCLE_GRID_CLASSNAME } from "@/components/connect/connect-living-layout";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { CIRCLE_JOIN_CODE_PARAM } from "@/lib/one-location/circle-join-url";
import {
  circleStateChangeClosesDetail,
  subscribeToOneLocationStateChanges,
} from "@/lib/one-location/one-location-state-events";
import { OneLocationService } from "@/lib/one-location/service";
import {
  CONNECT_CIRCLE_ACTION_PARAM,
  CONNECT_CIRCLE_ID_PARAM,
  CONNECT_SURFACE_PARAM,
  readConnectCircleAction,
  type ConnectCircleAction,
} from "@/lib/navigation/connect-routes";
import type { OneLocationCircleSummary } from "@/lib/one-location/types";
import type { DirectoryPerson } from "@/lib/services/connections-service";
import { ROUTES } from "@/lib/navigation/routes";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { VaultContext } from "@/lib/vault/vault-context";
import { trackEvent } from "@/lib/observability/client";
import {
  oneLocationCountBucket,
  trackOneLocationJourneyAction,
} from "@/lib/observability/location-events";

/**
 * Circles, on Connect.
 *
 * Issue #5458: a Circle is a grouping of people, and people are what Connect is
 * about. Living inside the Location Agent meant anything else that wanted a
 * group -- messaging, finance, a subagent -- had to reach into a Location
 * surface to get one.
 *
 * An earlier revision of this file moved only the LIST here and deep-linked
 * every control back into `/one/location`. That was wrong twice over.
 *
 * It did not satisfy the issue, whose first acceptance criterion is "migrate
 * Circles UI and ROUTE HIERARCHY under /one/connect" -- a link away is not a
 * migration. And it did not work: `/one/location` runs a first-run onboarding
 * takeover decided by `auth`, the vault, `mode`, `loadError` and one
 * localStorage key, with no query parameter anywhere in the decision. So
 * tapping "New circle" on Connect put a full-screen "Share your location
 * easily with anyone" screen in front of somebody who had asked to name a
 * group of friends -- and an account that skipped Location during setup never
 * gets that flag written, so it happened to them every time.
 *
 * The dependency that seemed to justify the deep link does not exist. Every
 * Circle call needs the vault owner token and nothing else -- no saved place,
 * no geolocation permission, no device record -- and Connect already holds
 * that token, because `/one/connect` sits behind the same app-wide vault gate
 * and is not in `AUTH_ONLY_ROUTE_PREFIXES`. The flows below are prop-driven
 * and import only presentational modules.
 *
 * So Connect hosts them. The component files stay where they are, because
 * `config/protected-behaviors.json` pins them by path; this imports them.
 *
 * WHAT STILL BELONGS TO LOCATION: what a Circle DOES, rather than what it IS.
 * Sending your live location to a member, and the SOS delivery that reads the
 * emergency roster. Those genuinely need Location set up, and asking for it
 * there is right -- it was only ever wrong in front of "name a group".
 */

function systemKindOf(circle: OneLocationCircleSummary): string | null {
  const kind = String(circle.systemKind || "").trim();
  if (kind) return kind;
  // A build talking to a server that predates `systemKind` still knows the SMS
  // Circle by its flag. Trusted has no fallback because it cannot exist there.
  return circle.isSystem ? "sms" : null;
}

/**
 * The second line.
 *
 * A member count, and for the SMS Circle the delivery rule it carries.
 * Never the `kind` -- "Family" was removed from this row once already, because
 * the Circle onboarding creates is filed under Family by default and the
 * person was never asked, so the row opened by naming a category they had not
 * picked ahead of the only number on the line that was true.
 *
 * The count includes the owner, matching Circle Detail -- excluding them made
 * this row disagree with the screen one tap away over the same Circle.
 */
export function circleRowDescription(circle: OneLocationCircleSummary): string {
  const count = Math.max(0, Number(circle.memberCount || 0));
  if (systemKindOf(circle) === "sms" && count <= 1) return "No contacts yet";
  if (count <= 0) return "No members yet";
  if (count === 1) return "Only you";
  return `${count} members`;
}

/** Circles you own first, with product-managed circles pinned above named ones. */
export function orderCircles(circles: readonly OneLocationCircleSummary[]): {
  owned: OneLocationCircleSummary[];
  joined: OneLocationCircleSummary[];
} {
  const ownedSystem: OneLocationCircleSummary[] = [];
  const ownedNamed: OneLocationCircleSummary[] = [];
  const joined: OneLocationCircleSummary[] = [];
  for (const circle of circles) {
    if (circle.role !== "owner") {
      joined.push(circle);
      continue;
    }
    const kind = systemKindOf(circle);
    if (kind === "trusted" || kind === "sms") ownedSystem.push(circle);
    else ownedNamed.push(circle);
  }
  // Trusted above SMS: one describes who you know, the other what happens in an
  // emergency, and the first is the one a person opens this tab to see.
  ownedSystem.sort((left, right) => {
    const rank = (c: OneLocationCircleSummary) =>
      systemKindOf(c) === "trusted" ? 0 : 1;
    return rank(left) - rank(right);
  });
  return { owned: [...ownedSystem, ...ownedNamed], joined };
}

export function ConnectCirclesTab({
  onStateChange,
  searchHost,
  onSearchActiveChange,
  currentUserId = null,
  isActive = true,
  onRequestConnection,
  onCancelConnectionRequest,
  refreshToken = 0,
  createDialogOpen = false,
  onCreateDialogOpenChange,
  nativePresentation,
}: {
  nativePresentation?: {
    fallbackTabs?: ReactNode;
    includeIdeas?: boolean;
    ideas: CircleDiscoveryCardModel;
    selectSurface: NativeConnectModel["selectSurface"];
    render: (model: NativeConnectModel | null, body: ReactNode) => ReactNode;
  };
  searchHost?: HTMLDivElement | null;
  onSearchActiveChange?: (active: boolean) => void;
  /** Lets the page keep its native beacon and voice metadata truthful without
   *  hoisting circle state into a 2,400-line component. */
  onStateChange?: (state: ConnectCirclesSnapshot) => void;
  currentUserId?: string | null;
  /** The swipe pane stays mounted when Connections is selected. */
  isActive?: boolean;
  /**
   * Opens the SAME capability review the Connect directory opens.
   *
   * A roster row used to call `ConnectionsService.sendRequest` outright, so
   * the one place in the app where a connection request is sent without the
   * person seeing what it grants was a Circle member list.
   * `config/protected-behaviors.json` names that review
   * (`connect-request-asks-before-it-shares`), and the directory shows it even
   * when the catalog is empty because "a request that grants nothing is worth
   * saying out loud". The roster now goes through the same door.
   */
  onRequestConnection?: (person: DirectoryPerson) => void | Promise<void>;
  /** Takes back a request that has not been answered. The directory offers
   *  this on exactly the same row state; the roster used to show the fact and
   *  no way to act on it. */
  onCancelConnectionRequest?: (person: DirectoryPerson) => Promise<void>;
  /** Bumped by the page when something outside this tab changed a Circle or a
   *  relationship -- a sent request, an accepted invite -- so the list and the
   *  open roster re-read instead of waiting for a manual refresh. */
  refreshToken?: number;
  createDialogOpen?: boolean;
  onCreateDialogOpenChange?: (open: boolean) => void;
}) {
  // The context directly, not `useVault()`. That hook throws outside a
  // provider, and this tab must degrade to "circles are unavailable" rather
  // than taking the Connect page down with it -- Connect has never touched the
  // vault, and its tests do not mock one.
  const router = useRouter();
  const searchParams = useSearchParams();
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;

  const [loaded, setLoaded] = useState<{
    token: string | null;
    ownerId: string | null;
    circles: OneLocationCircleSummary[];
    customTypePolicy?: { version: number; maxTypes: number };
  }>({ token: null, ownerId: null, circles: [] });
  const loadedForSession =
    loaded.token === vaultOwnerToken && loaded.ownerId === currentUserId;
  const [fetching, setLoading] = useState(true);
  const [loadError, setError] = useState<string | null>(null);
  const savedCircles = useUnlockedDisplay(
    vaultOwnerToken ? currentUserId : null, "circles",
    loadedForSession && !loadError && !fetching ? loaded.circles : null,
  );
  // Relayed summaries must never cross an unlock/account change, even for one render.
  const circles = useMemo(
    () => (!vaultOwnerToken ? [] : loadedForSession ? loaded.circles : savedCircles ?? []),
    [loaded.circles, loadedForSession, savedCircles, vaultOwnerToken],
  );
  const loading = fetching || Boolean(vaultOwnerToken && !loadedForSession);
  const error = loadedForSession ? loadError : null;
  const [busy, setBusy] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [detailReloadToken, setDetailReloadToken] = useState(0);
  /** Which vault session has already provisioned its empty Trusted Circle. */
  const provisionedForTokenRef = useRef<string | null>(null);

  const action = readConnectCircleAction(
    searchParams.get(CONNECT_CIRCLE_ACTION_PARAM),
  );
  const circleIdParam = String(
    searchParams.get(CONNECT_CIRCLE_ID_PARAM) || "",
  ).trim();
  const circleChatIntent = searchParams.get("circleChat") === "1";
  useEffect(() => {
    if (
      !isActive ||
      action !== "circle-detail" ||
      !circleIdParam ||
      !circleChatIntent
    ) {
      return;
    }
    if (currentUserId) {
      writeLastMessagesSelection(currentUserId, {
        lane: "circles",
        circleId: circleIdParam,
      });
    }
    router.replace(
      `${ROUTES.ONE_MESSAGES}?lane=circles&circleId=${encodeURIComponent(circleIdParam)}`,
      { scroll: false },
    );
  }, [isActive, action, circleIdParam, circleChatIntent, currentUserId, router]);
  const chatSession = useMemo(
    () =>
      currentUserId && vaultOwnerToken && vault?.vaultKey && circleIdParam
        ? {
            userId: currentUserId,
            circleId: circleIdParam,
            vaultOwnerToken,
            vaultKey: vault.vaultKey,
          }
        : null,
    [currentUserId, vaultOwnerToken, vault?.vaultKey, circleIdParam],
  );
  const finishMemberSetup = useCallback(() => {
    const next = new URLSearchParams(searchParams.toString());
    next.delete("circleSetup");
    router.replace(`${ROUTES.CONNECT}?${next.toString()}`, { scroll: false });
  }, [router, searchParams]);
  const joinCode =
    String(searchParams.get(CIRCLE_JOIN_CODE_PARAM) || "").trim() || undefined;
  const trackedSurfaceRef = useRef<string | null>(null);
  const loadCircles = !nativePresentation || isActive;

  useEffect(() => {
    if (!isActive) return;
    const signature = `${action ?? "list"}:${circleIdParam ? "detail" : "none"}:${joinCode ? "code" : "none"}`;
    if (trackedSurfaceRef.current === signature) return;
    trackedSurfaceRef.current = signature;
    const analyticsAction =
      action === "create-circle"
        ? "circle_create_started"
        : action === "join-circle"
          ? "circle_join_started"
          : action === "circle-detail"
            ? "circle_opened"
            : "circle_tab_opened";
    trackOneLocationJourneyAction({
      action: analyticsAction,
      routeId: "connect",
      entrySurface: "connect_circles",
      targetType: "circle",
    });
  }, [isActive, action, circleIdParam, joinCode]);

  useEffect(() => {
    if (!vaultOwnerToken) {
      setLoaded({ token: null, ownerId: null, circles: [] });
      setError(null);
      setLoading(false);
      return;
    }
    if (!loadCircles) return;
    let cancelled = false;
    // Only blank the list when there is nothing painted yet. A refresh of a
    // list already on screen is not a loading state, and reporting one made
    // the native beacon claim the surface was still fetching.
    if (circles.length === 0) setLoading(true);
    setError(null);
    // Provision the empty Trusted container once per unlocked session, then
    // read normally. This does not look at Connections or change membership;
    // the manual picker is the only way a person enters Trusted.
    const alreadyProvisioned =
      provisionedForTokenRef.current === vaultOwnerToken ||
      shouldSkipReviewerBackgroundWritesForAutomation();
    const provision = alreadyProvisioned
      ? Promise.resolve()
      : OneLocationService.ensureTrustedSystemCircle({
          vaultOwnerToken,
          summaryOnly: true,
        }).then(() => {
          provisionedForTokenRef.current = vaultOwnerToken;
        });
    void provision
      .catch(() => undefined)
      .then(() => OneLocationService.listCircleWorkspace(vaultOwnerToken))
      .then((workspace) => {
        if (cancelled) return;
        setLoaded({
          token: vaultOwnerToken,
          ownerId: currentUserId,
          circles: workspace.circles,
          customTypePolicy: workspace.customTypePolicy,
        });
        setLoading(false);
      })
      .catch((cause) => {
        if (cancelled) return;
        if (accessEnded(cause)) forgetUnlockedDisplay(currentUserId, "circles");
        // Never relabel a previous session's retained list as this session's data.
        setLoaded({
          token: vaultOwnerToken,
          ownerId: currentUserId,
          circles: [],
        });
        setError("Circles are unavailable right now.");
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultOwnerToken, currentUserId, reloadToken, refreshToken, loadCircles]);

  useEffect(() => {
    onStateChange?.({
      ownerId: currentUserId,
      loading,
      error,
      count: circles.length,
      circles,
      available: Boolean(vaultOwnerToken),
    });
  }, [
    circles,
    currentUserId,
    error,
    loading,
    onStateChange,
    vaultOwnerToken,
  ]);

  const listSessionRef = useRef({ currentUserId, vaultOwnerToken });
  if (
    listSessionRef.current.currentUserId !== currentUserId ||
    listSessionRef.current.vaultOwnerToken !== vaultOwnerToken
  ) {
    listSessionRef.current = { currentUserId, vaultOwnerToken };
  }
  const listSession = listSessionRef.current;
  const customTypesSupported = loadedForSession && loaded.customTypePolicy?.version === 1 && loaded.customTypePolicy.maxTypes === 3;
  const allCustomGroups = useMemo(() => customCircleTypeGroups(circles), [circles]);
  const [pendingTypeDraft, setPendingTypeDraft] = useState<{ session: typeof listSession; label: string } | null>(null);
  const pendingType = pendingTypeDraft?.session === listSession ? pendingTypeDraft.label : null;
  type PendingCircle = {
    circle: OneLocationCircleSummary;
    action: "delete" | "leave";
  };
  const [circleQueryDraft, setCircleQueryDraft] = useState({
    session: listSession,
    value: "",
  });
  const circleQuery =
    circleQueryDraft.session === listSession ? circleQueryDraft.value : "";
  const setCircleQuery = useCallback(
    (value: string) => setCircleQueryDraft({ session: listSession, value }),
    [listSession],
  );
  const [pendingCircleDraft, setPendingCircleDraft] = useState<{
    session: typeof listSession;
    value: PendingCircle | null;
  } | null>(null);
  const pendingCircle =
    pendingCircleDraft?.session === listSession
      ? pendingCircleDraft.value
      : null;
  const setPendingCircle = useCallback(
    (value: PendingCircle | null) =>
      setPendingCircleDraft({ session: listSession, value }),
    [listSession],
  );
  const listMutationRef = useRef(false);
  useEffect(() => {
    listMutationRef.current = false;
    setBusy(false);
  }, [listSession]);
  useEffect(() => {
    onSearchActiveChange?.(Boolean(circleQuery.trim()));
  }, [circleQuery, onSearchActiveChange]);
  const { owned, joined } = useMemo(
    () =>
      orderCircles(
        circles.filter((circle) =>
          `${circle.name} ${circle.customTypeLabel ?? ""}`
            .toLocaleLowerCase()
            .includes(circleQuery.trim().toLocaleLowerCase()),
        ),
      ),
    [circles, circleQuery],
  );

  const actions = useMemo(
    () =>
      vaultOwnerToken ? createConnectCircleActions({ vaultOwnerToken }) : null,
    [vaultOwnerToken],
  );

  /**
   * Every navigation on this tab stays on Connect.
   *
   * `?tab=circles` is written out even when it is already there, because the
   * App Router refuses a navigation whose only change is that the whole query
   * string disappears -- measured on UAT and recorded in
   * `lib/navigation/top-shell-breadcrumbs.ts`. Without it, closing a Circle
   * would be a dead press.
   */
  const go = useCallback(
    (
      next: {
        action?: ConnectCircleAction | null;
        circleId?: string | null;
        code?: string | null;
        memberSetup?: boolean;
      },
      mode: "push" | "replace" = "push",
    ) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set(CONNECT_SURFACE_PARAM, "circles");
      params.delete("circleChat");
      params.delete("circleSetup");
      if (next.memberSetup) params.set("circleSetup", "1");
      for (const [key, value] of [
        [CONNECT_CIRCLE_ACTION_PARAM, next.action],
        [CONNECT_CIRCLE_ID_PARAM, next.circleId],
        [CIRCLE_JOIN_CODE_PARAM, next.code],
      ] as const) {
        if (value) params.set(key, value);
        else params.delete(key);
      }
      const href = `${ROUTES.CONNECT}?${params.toString()}`;
      if (mode === "replace") router.replace(href, { scroll: false });
      else router.push(href, { scroll: false });
    },
    [router, searchParams],
  );
  const goRef = useRef(go);
  goRef.current = go;

  /** Publish a successful local mutation through the same account-scoped
   *  channel remote notifications use. That updates this tab and every other
   *  Connect/Location tab without persisting roster data in browser storage. */
  const announceCircleMutation = useCallback(
    (notificationType: string, circleId?: string, memberUserId?: string) => {
      if (!currentUserId) {
        // Story/tests may render this leaf without an authenticated host. Keep
        // its local behavior useful without broadcasting an unscoped event.
        setReloadToken((token) => token + 1);
        setDetailReloadToken((token) => token + 1);
        return;
      }
      CacheSyncService.onOneLocationStateMutated(
        currentUserId,
        ["workspace", "circles", "sms_roster"],
        { notificationType, circleId, memberUserId },
      );
    },
    [currentUserId],
  );

  /**
   * Circle news from this tab, another tab, or the notification provider.
   *
   * `CircleDetailFlow` consumes the same token and re-reads its roster and an
   * open Add people sheet in place. A remote deletion is terminal, so leave
   * the now-invalid detail route instead of turning a valid server outcome
   * into a permanent-looking load error.
   */
  useEffect(() => {
    if (!currentUserId) return;
    return subscribeToOneLocationStateChanges((detail) => {
      if (
        detail.userId !== currentUserId ||
        !detail.domains.includes("circles")
      ) {
        return;
      }
      if (circleStateChangeClosesDetail(detail, currentUserId, circleIdParam)) {
        go({ action: null, circleId: null, code: null }, "replace");
      } else {
        setDetailReloadToken((token) => token + 1);
      }
      setReloadToken((token) => token + 1);
    });
  }, [circleIdParam, currentUserId, go]);

  useEffect(() => {
    if (!currentUserId || !vaultOwnerToken || !isActive) return;
    // Push/SSE is the fast path. A visible-only read repairs a dropped push
    // without requiring a user to blur the app or manually refresh the tab.
    let cancelled = false;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || inFlight) return;
      inFlight = true;
      void OneLocationService.listCircleWorkspace(vaultOwnerToken)
        .then((workspace) => {
          if (cancelled) return;
          const next = workspace.circles;
          setLoaded({
            token: vaultOwnerToken,
            ownerId: currentUserId,
            circles: next,
            customTypePolicy: workspace.customTypePolicy,
          });
          setError(null);
          setLoading(false);
          if (
            circleIdParam &&
            !next.some((circle) => circle.id === circleIdParam)
          ) {
            goRef.current(
              { action: null, circleId: null, code: null },
              "replace",
            );
            return;
          }
          if (circleIdParam) setDetailReloadToken((token) => token + 1);
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    }, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [circleIdParam, currentUserId, isActive, vaultOwnerToken, reloadToken, refreshToken]);

  const closeFlow = useCallback(
    (refreshList = true) => {
      // `replace`, not push. This runs after leaving and after deleting, so the
      // entry it closes may name a Circle that no longer exists -- and pushing
      // left it a back destination that re-mounted into "Could not open this
      // Circle" with a Retry that can never succeed. The Location hub replaces
      // for exactly this reason.
      go({ action: null, circleId: null, code: null }, "replace");
      // The list behind the flow is stale the moment anything was created,
      // renamed, joined or left. Re-read rather than patch: a roster kept in two
      // places is the thing this move exists to end.
      if (refreshList) setReloadToken((token) => token + 1);
    },
    [go],
  );

  const openCircle = useCallback(
    (circleId: string) => go({ action: "circle-detail", circleId }),
    [go],
  );

  /**
   * The one handoff to Location that is still correct.
   *
   * Sending your live location is a Location capability and genuinely needs
   * Location set up. Asking for it here is right; asking for it in front of
   * "name a group of friends" was not. The member row already hides this
   * unless that person is location-ready, so it is never offered into a dead
   * end.
   */
  const shareWithMember = useCallback(
    (circleId: string) => {
      router.push(
        `${ROUTES.ONE_LOCATION}?action=circle-detail&circleId=${encodeURIComponent(circleId)}&view=people`,
      );
    },
    [router],
  );

  const withBusy = useCallback(
    async <T,>(run: () => Promise<T>): Promise<T> => {
      setBusy(true);
      try {
        return await run();
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const createActive = Boolean(vaultOwnerToken && actions && (createDialogOpen || action === "create-circle"));
  const creation = useCreateCircleFlow({
    creationObservedByOwner: true,
    active: createActive, resetKey: listSession, busy, customTypes: allCustomGroups.map(group => group.label), customTypesSupported,
    pathname: ROUTES.CONNECT, backLayerQuery: createDialogOpen ? {} : { action: "create-circle" },
    onLoadDraftPeople: options => loadCircleDraftConnections(
      currentUserId, options, () => listSessionRef.current === listSession,
    ),
    onLoadPeople: async (circleId, options) => {
      if (!actions) throw new Error(vaultUnlockPrompt("to load your connections."));
      return actions.loadEligibleConnectionsPage(circleId, options);
    },
    onAddPeople: async (circleId, userIds) => {
      if (!actions) throw new Error(vaultUnlockPrompt("to add people."));
      const addedIds = await withBusy(() => actions.inviteConnections(circleId, userIds, false));
      if (addedIds.length > 0) {
        announceCircleMutation("location_circle_member_added", circleId);
      }
      return addedIds;
    },
    onSubmit: async (name, kind, existingCircleId, customTypeLabel) => {
      if (!actions) throw new Error(vaultUnlockPrompt("to create a Circle."));
      const circle = await withBusy(() => actions.createCircle(name, kind, existingCircleId, customTypeLabel));
      if (!existingCircleId) trackEvent("one_location_circle_created", { route_id: "connect", result: "success", circle_kind: kind });
      announceCircleMutation(existingCircleId ? "location_circle_renamed" : "location_circle_created", circle.id);
      return circle;
    },
    onComplete: circleId => {
      go({ action: "circle-detail", circleId }, createDialogOpen ? "push" : "replace");
      onCreateDialogOpenChange?.(false);
    },
  });
  const createDestination = useMemo(() => createActive && creation.step === "details" ? createNativeWorkspaceHandles(String(listSession))("create") : null, [createActive, creation.step, listSession]);
  const cancelledCreateDestination = useRef<string | null>(null);
  const currentCreateDestination = useRef(createDestination);
  currentCreateDestination.current = createDestination;
  const cancelCreate = () => {
    if (creation.mutationPending() || busy) return;
    cancelledCreateDestination.current = currentCreateDestination.current;
    currentCreateDestination.current = null;
    if (createDialogOpen) onCreateDialogOpenChange?.(false);
    else go({}, "replace");
  };

  const confirmPendingType = () => {
    if (!pendingType || !vaultOwnerToken || !customTypesSupported || listMutationRef.current) return;
    listMutationRef.current = true;
    const session = listSession;
    setBusy(true);
    const operation = OneLocationService.deleteCircleType({ vaultOwnerToken, customTypeLabel: pendingType }).then(() => {
      if (listSessionRef.current !== session) return;
      setPendingTypeDraft(null);
      setReloadToken(value => value + 1);
      announceCircleMutation("location_circle_type_deleted");
    });
    morphyToast.promise(operation, { loading: "Deleting type…", success: "Type deleted. Your circles are kept.", error: "Could not delete this type. Try again." });
    void operation.catch(() => undefined).finally(() => {
      if (listSessionRef.current === session) { listMutationRef.current = false; setBusy(false); }
    });

  };
  const confirmPendingCircle = () => {
    if (
      !pendingCircle ||
      !actions ||
      !currentUserId ||
      listMutationRef.current
    )
      return;
    listMutationRef.current = true;
    const selected = pendingCircle;
    const session = listSessionRef.current;
    const isCurrent = () => listSessionRef.current === session;
    setBusy(true);
    const operation = (async () => {
      const latest = await actions.loadCircleOverview(
        selected.circle.id,
      );
      if (!isCurrent())
        throw new Error(
          "Circle action cancelled. Return to your current account to try again.",
        );
      const allowed =
        selected.action === "delete"
          ? latest.viewerCapabilities?.canDeleteCircle === true &&
            !latest.isSystem &&
            !latest.systemKind
          : latest.viewerCapabilities?.canLeaveCircle === true;
      if (!allowed)
        throw new Error(
          "Your permission to change this circle has changed.",
        );
      await (selected.action === "delete"
        ? actions.deleteCircle(latest.id, false)
        : actions.leaveCircle(latest.id, false));
      if (!isCurrent()) return;
      trackOneLocationJourneyAction({
        action:
          selected.action === "delete"
            ? "circle_deleted"
            : "circle_left",
        routeId: "connect",
        entrySurface: "connect_circles",
        targetType: "circle",
      });
      announceCircleMutation(
        selected.action === "delete"
          ? "location_circle_deleted"
          : "location_circle_member_left",
        latest.id,
        selected.action === "leave" ? currentUserId : undefined,
      );
      setPendingCircle(null);
    })();
    void morphyToast.promise(operation, {
      loading:
        selected.action === "delete"
          ? "Deleting circle…"
          : "Leaving circle…",
      success: "Circle updated.",
      error: (error) =>
        error instanceof Error
          ? error.message
          : "Could not update this circle.",
    });
    void operation
      .catch(() => undefined)
      .finally(() => {
        if (isCurrent()) {
          listMutationRef.current = false;
          setBusy(false);
        }
      });

  };

  const wrapNative = (fallback: ReactNode, rich = false) => {
    if (!nativePresentation) return fallback;
    if (!isActive) return nativePresentation.render(null, fallback);
    const people: NativeConnectPerson[] = [...owned, ...joined].map(circle => {
      const kind = systemKindOf(circle);
      const destructive = circle.viewerCapabilities?.canDeleteCircle === true && !kind && !circle.isSystem ? "delete" : circle.viewerCapabilities?.canLeaveCircle === true ? "leave" : null;
      return { key: circle.id, label: circle.name, detail: circleRowDescription(circle),
        primary: { key: `open:${circle.id}`, label: "Open Circle", web: true, run: () => openCircle(circle.id) },
        group: circle.role !== "owner" ? "Joined circles" : kind || circle.isSystem ? "Your circles" : circle.customTypeLabel || (circle.kind === "family" ? "Family" : circle.kind === "friends" ? "Friends" : "Your circles"),
        actions: [
          ...(destructive ? [{ key: `change:${circle.id}`, label: destructive === "delete" ? "Delete Circle" : "Leave Circle", destructive: true, overflow: true, enabled: !busy,
            run: () => setPendingCircle({ circle, action: destructive }) }] : []),
        ],
      };
    });
    const ideas = nativePresentation.ideas;
    const creating = createActive && !createDialogOpen;
    const peopleStep = creating && creation.step === "people";
    const addPeople = creation.people;
    const taskActions: import("../native-connect-workspace").NativeConnectAction[] = peopleStep ? [
      { key: "people-add", label: `Create Circle and add ${addPeople.selected.length || "people"}`, enabled: !addPeople.loading && !addPeople.saving && addPeople.selected.length > 0 && addPeople.selected.length <= addPeople.limit, run: () => addPeople.finish(true) },
      { key: "people-later", label: "Create without people", enabled: !addPeople.saving, run: () => addPeople.finish(false) },
      ...(addPeople.failed ? [{ key: "people-retry", label: "Try again", run: addPeople.retry }] : []),
    ] : [];
    if (creating) {
      people.length = 0;
      if (peopleStep) people.push(...addPeople.people.map(person => ({ key: person.userId, label: person.displayName, photoUrl: person.photoUrl, verified: person.isRia, group: "Add people", selected: addPeople.selected.includes(person.userId), enabled: !addPeople.saving && (addPeople.selected.includes(person.userId) || addPeople.selected.length < addPeople.limit),
        toggle: () => { if (!addPeople.saving) { if (addPeople.selected.includes(person.userId)) addPeople.remove(person.userId); else if (addPeople.selected.length < addPeople.limit) addPeople.add(person.userId); } }, actions: [] })));
    }
    if (!creating && !loading && !circleQuery.trim() && ideas.expanded) people.push(...ideas.suggestions.map(starter => ({
      key: `idea:${starter.id}`, label: starter.label, detail: starter.description, group: "Circle ideas",
      actions: [
        { key: `setup:${starter.id}`, label: `Setup ${starter.label} circle`, enabled: !ideas.snapshot.loading && !ideas.creating && !ideas.unavailable,
          run: () => ideas.needsSetup ? ideas.onSetupCircles() : ideas.onUseStarter(starter) },
        { key: `hide:${starter.id}`, label: `Hide ${starter.label} suggestion`, enabled: !ideas.creating, run: () => ideas.hide(starter.id) },
      ],
    })));
    const confirmation = pendingCircle ? {
      title: `${pendingCircle.action === "delete" ? "Delete" : "Leave"} ${pendingCircle.circle.name}?`,
      description: pendingCircle.action === "delete" ? "This removes the circle for everyone. This cannot be undone." : "You will no longer be a member of this circle.",
      confirm: { key: `${pendingCircle.action}:${pendingCircle.circle.id}`, label: pendingCircle.action === "delete" ? "Delete" : "Leave", enabled: !busy, destructive: true, run: confirmPendingCircle },
      cancel: () => { if (!listMutationRef.current) setPendingCircle(null); },
    } : pendingType ? {
      title: `Delete ${pendingType} type?`, description: "Your circles and members are kept. Only this type is removed.",
      confirm: { key: `type-delete:${pendingType}`, label: "Delete type", enabled: !busy, destructive: true, run: confirmPendingType },
      cancel: () => { if (!listMutationRef.current) setPendingTypeDraft(null); },
    } : undefined;
    return nativePresentation.render({
      confirmation,
      task: creating, page: creating ? peopleStep ? "circle-people" : "circle-create" : "overview",
      ...(creating && createDestination ? { editor: {
        destinationId: createDestination, draft: { name: creation.name, kind: creation.kind, ...(customTypesSupported ? { customTypeLabel: creation.customTypeLabel } : {}) },
        ...(customTypesSupported ? { customTypes: creation.customTypes } : {}),
        current: () => listSessionRef.current === listSession && currentCreateDestination.current === createDestination && cancelledCreateDestination.current !== createDestination && creation.current(),
        inputRevision: creation.inputRevision, mutationPending: creation.mutationPending, changeDraft: creation.changeDraft,
        busy: busy || creation.saving, canSave: creation.canSubmit, error: creation.error || creation.typeError,
        save: creation.prepare, onSaved: creation.advance, onCancel: cancelCreate,
      } } : {}),
      variant: "circles", owner: currentUserId,
      current: () => listSessionRef.current === listSession && Boolean(vaultOwnerToken),
      surface: "circles", selectSurface: nativePresentation.selectSurface, view: creating ? `create-${creation.step}` : "circles", setView: () => {},
      directory: "", directories: [], query: peopleStep ? addPeople.query : circleQuery, setQuery: peopleStep ? addPeople.changeQuery : setCircleQuery, searchLabel: peopleStep ? "Search contacts" : "Search your and joined circles",
      summary: peopleStep ? `${addPeople.selected.length} selected · ${addPeople.limit > 0 ? `Choose up to ${addPeople.limit} people` : !addPeople.loading && !addPeople.failed ? "This Circle is full" : "Loading capacity…"}` : creating ? undefined
        : loading || !loadedForSession || error ? "Your circles" : `Your circles · ${owned.length} · Joined circles · ${joined.length}`,
      heading: peopleStep ? "Add people" : "Your circles", people, loading: peopleStep ? addPeople.loading : loading, error: peopleStep ? addPeople.failed ? "Could not load your contacts." : null : error,
      empty: peopleStep ? addPeople.query ? "No contacts match that name." : "No connections to add yet. You can add people later." : circleQuery.trim() ? "No matching circles" : "No circles yet",
      actions: creating ? taskActions : [
        { key: "create", label: "New circle", enabled: !busy && Boolean(actions), run: () => go({ action: "create-circle" }) },
        { key: "join", label: "Join with code", enabled: !busy && Boolean(actions), web: true, run: () => go({ action: "join-circle" }) },
        ...(error ? [{ key: "retry", label: "Try again", run: () => setReloadToken(value => value + 1) }] : []),
        ...(!vaultOwnerToken ? [{ key: "setup", label: "Finish setting up One", run: () => router.push(ROUTES.ONE_SETUP) }] : []),
        ...(customTypesSupported ? allCustomGroups.map(group => ({ key: `type:${group.label}`, label: `Delete ${group.label} type`, destructive: true, enabled: !busy, run: () => setPendingTypeDraft({ session: listSession, label: group.label }) })) : []),
        ...(!circleQuery.trim() ? [
          { key: "ideas", label: ideas.expanded ? "Hide Circle ideas" : "Circle ideas", run: ideas.toggle },
          ...(ideas.hidden.length ? [{ key: "ideas-restore", label: "Restore hidden", run: ideas.restore }] : []),
          ...(ideas.expanded && ideas.unavailable ? [{ key: "ideas-retry", label: "Retry circles", run: ideas.onRetryCircles }] : []),
          ...(ideas.expanded && ideas.needsSetup ? [{ key: "ideas-setup", label: "Finish setting up One", run: ideas.onSetupCircles }] : []),
        ] : []),
      ], footer: peopleStep && addPeople.hasMore ? [{ key: "people-more", label: "Load more contacts", enabled: !addPeople.loading && !addPeople.saving, run: addPeople.more }] : [], selectionMode: false, selectionCount: 0, selectionLimit: 0, cancelSelection: () => {},
      webOnly: rich, webChildOpen: createDialogOpen,
    }, fallback);
  };

  if (
    createDialogOpen ||
    (vaultOwnerToken && actions && action === "create-circle")
  ) {
    const form = actions ? (
      <CreateCircleFlowBody model={creation} onCancel={() => closeFlow(false)} />
    ) : (
      <p className="text-[12px] leading-[18px] text-[color:var(--app-secondary-label)]">
        {vaultUnlockPrompt("to create a Circle.")}
      </p>
    );
    const presentation = createDialogOpen ? (
      <Dialog
        modal
        open
        onOpenChange={(open) => {
          if (!busy) onCreateDialogOpenChange?.(open);
        }}
      >
        <TaskDialogContent
          className={taskSurfaceStyles.createDialog}
          showCloseButton={!busy}
          srDescription="Name your Circle and choose its type. Next, add people now or later."
          onEscapeKeyDown={(event) => {
            if (busy || unwindBackLayer(ROUTES.CONNECT, searchParams))
              event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>Create a Circle</DialogTitle>
          </DialogHeader>
          {form}
        </TaskDialogContent>
      </Dialog>
    ) : (
      form
    );
    return wrapNative(presentation, !actions || createDialogOpen);
  }

  if (vaultOwnerToken && actions && action === "join-circle") {
    return wrapNative((
      <JoinCircleFlow
        pathname={ROUTES.CONNECT}
        busy={busy}
        initialCode={joinCode}
        onCancel={() => closeFlow(false)}
        // Wrapped, like `onJoin` on the next line. Handed raw, the Preview
        // button never disabled or spun for the whole round trip, so a person
        // tapped it again -- and resolve shares the 10-per-minute bucket with
        // joining, so enough taps locked them out of the thing they came for.
        onResolve={(code) => withBusy(() => actions.resolveCode(code))}
        onJoin={async (code) => {
          const circle = await withBusy(() => actions.joinCircle(code));
          trackOneLocationJourneyAction({
            action: "circle_joined",
            routeId: "connect",
            entrySurface: "connect_circles",
            targetType: "circle",
          });
          go({ action: "circle-detail", circleId: circle.id }, "replace");
          announceCircleMutation("location_circle_code_joined", circle.id);
        }}
      />
    ), true);
  }

  if (
    vaultOwnerToken &&
    actions &&
    action === "circle-detail" &&
    circleIdParam
  ) {
    return wrapNative((
      <CircleDetailFlow
        pathname={ROUTES.CONNECT}
        livingCircleExperience
        memberSetup={searchParams.get("circleSetup") === "1"}
        onMemberSetupComplete={finishMemberSetup}
        chatIntent={searchParams.get("circleChat") === "1"}
        onStartChat={
          chatSession
            ? (targetCircle) => {
                if (currentUserId) {
                  writeLastMessagesSelection(currentUserId, {
                    lane: "circles",
                    circleId: targetCircle.id,
                  });
                }
                router.push(
                  `${ROUTES.ONE_MESSAGES}?lane=circles&circleId=${encodeURIComponent(targetCircle.id)}`,
                );
              }
            : undefined
        }
        // A signal, not a `key`. Remounting would re-read the roster but also
        // close an open add-people sheet, clear a half-typed search and drop
        // the selection -- and a notification can arrive at any moment.
        reloadSignal={detailReloadToken + refreshToken}
        circleId={circleIdParam}
        currentUserId={currentUserId}
        sessionScope={vaultOwnerToken}
        initialCircleSummary={circles.find(
          (circle) => circle.id === circleIdParam,
        )}
        busy={busy}
        onBack={closeFlow}
        onLoad={actions.loadCircle}
        onLoadOverview={actions.loadCircleOverview}
        onLoadMembersPage={actions.loadCircleMembersPage}
        onRename={async (circleId, name) => {
          const renamed = await withBusy(() =>
            actions.renameCircle(circleId, name),
          );
          announceCircleMutation("location_circle_renamed", circleId);
          return renamed;
        }}
        onPhotoUpdate={async (circleId, photoUrl) => {
          const updated = await withBusy(() =>
            actions.updatePhoto(circleId, photoUrl),
          );
          announceCircleMutation("location_circle_photo_updated", circleId);
          toast.success(
            photoUrl ? "Circle photo updated." : "Circle photo removed.",
          );
          return updated;
        }}
        onGenerateCode={(circleId, rotate) =>
          rotate
            ? withBusy(() => actions.generateCode(circleId, rotate))
            : actions.generateCode(circleId, rotate)
        }
        onCopyCode={actions.copyCode}
        onShareCode={async (circle, code) => {
          await actions.shareCode(circle, code);
          trackOneLocationJourneyAction({
            action: "circle_code_shared",
            routeId: "connect",
            entrySurface: "connect_circles",
            targetType: "circle",
          });
        }}
        onShareWithMember={(circleId) => shareWithMember(circleId)}
        onSetMemberRole={async (circleId, userId, role) => {
          await withBusy(() => actions.setMemberRole(circleId, userId, role));
        }}
        onRemoveMember={async (circleId, userId) => {
          await withBusy(() => actions.removeMember(circleId, userId));
          trackOneLocationJourneyAction({
            action: "circle_member_removed",
            routeId: "connect",
            entrySurface: "connect_circles",
            targetType: "circle",
            countBucket: "1",
          });
          announceCircleMutation(
            "location_circle_member_removed",
            circleId,
            userId,
          );
        }}
        onConnectMember={async (_circleId, userId, person) => {
          if (!onRequestConnection) {
            // Never fall back to sending outright. A request that skips the
            // review is the one thing this row must not do.
            toast.error("Open Connections to send a connection request.");
            return;
          }
          await onRequestConnection({
            userId,
            displayName: person?.displayName ?? null,
            photoUrl: person?.photoUrl ?? null,
            email: null,
            relationship: "none",
          });
        }}
        onCancelMemberRequest={
          onCancelConnectionRequest
            ? async (_circleId, userId) => {
                await onCancelConnectionRequest({
                  userId,
                  displayName: null,
                  photoUrl: null,
                  email: null,
                  relationship: "pending_outgoing",
                });
              }
            : undefined
        }
        onLoadEligibleConnections={actions.loadEligibleConnections}
        onLoadEligibleConnectionsPage={actions.loadEligibleConnectionsPage}
        onInviteConnections={async (circleId, userIds) => {
          // The detail flow owns scoped success feedback for its batch.
          const addedIds = await withBusy(() =>
            actions.inviteConnections(circleId, userIds, false),
          );
          if (addedIds.length > 0) {
            trackOneLocationJourneyAction({
              action: "circle_member_invited",
              routeId: "connect",
              entrySurface: "connect_circles",
              targetType: "circle",
              countBucket: oneLocationCountBucket(addedIds.length),
            });
            // The roster on screen is stale the moment somebody is added. It
            // used to stay stale until the person navigated away and back.
            announceCircleMutation("location_circle_member_added", circleId);
          }
          return addedIds;
        }}
        onCancelMemberInvite={async (inviteId) => {
          await actions.cancelMemberInvite(inviteId);
          trackOneLocationJourneyAction({
            action: "circle_invite_cancelled",
            routeId: "connect",
            entrySurface: "connect_circles",
            targetType: "circle",
          });
          announceCircleMutation(
            "location_circle_member_invite_cancelled",
            circleIdParam,
          );
        }}
        onLeave={async (circleId) => {
          await withBusy(() => actions.leaveCircle(circleId));
          trackOneLocationJourneyAction({
            action: "circle_left",
            routeId: "connect",
            entrySurface: "connect_circles",
            targetType: "circle",
          });
          announceCircleMutation(
            "location_circle_member_left",
            circleId,
            currentUserId || undefined,
          );
          closeFlow(false);
        }}
        onDelete={async (circleId) => {
          await withBusy(() => actions.deleteCircle(circleId));
          trackOneLocationJourneyAction({
            action: "circle_deleted",
            routeId: "connect",
            entrySurface: "connect_circles",
            targetType: "circle",
          });
          announceCircleMutation("location_circle_deleted", circleId);
          closeFlow(false);
        }}
      />
    ), true);
  }

  const renderCircleRow = (circle: OneLocationCircleSummary) => {
    const kind = systemKindOf(circle);
    const title = circle.name;
    const testId = kind
      ? `connect-circle-${kind}`
      : circle.role === "owner"
        ? "connect-circle-owned"
        : "connect-circle-joined";
    const action =
      circle.viewerCapabilities?.canDeleteCircle === true &&
      !kind &&
      !circle.isSystem
        ? "delete"
        : circle.viewerCapabilities?.canLeaveCircle === true
          ? "leave"
          : null;
    const iconKind =
      kind === "sms" ? "sms" : kind === "trusted" ? "trusted" : "circle";
    return (
      <ConnectCircleRow
        key={`${currentUserId}:${circle.id}`}
        circleId={circle.id}
        title={title}
        photoUrl={circle.photoUrl ?? null}
        description={circleRowDescription(circle)}
        testId={testId}
        action={action}
        iconKind={iconKind}
        onOpen={() => openCircle(circle.id)}
        onDestructive={() => {
          if (action) setPendingCircle({ circle, action });
        }}
      />
    );
  };

  const customGroups = customCircleTypeGroups(owned);
  const customIds = new Set(customGroups.flatMap(group => group.circles.map(circle => circle.id)));
  const systemOwned = owned.filter(circle => systemKindOf(circle) || circle.isSystem);
  const ordinaryOwned = owned.filter(circle => !systemKindOf(circle) && !circle.isSystem && !customIds.has(circle.id));
  const untypedOwned = ordinaryOwned.filter(circle => circle.kind !== "family" && circle.kind !== "friends");
  const ownedGroups = [
    { label: "Family", circles: ordinaryOwned.filter(circle => circle.kind === "family"), custom: false },
    { label: "Friends", circles: ordinaryOwned.filter(circle => circle.kind === "friends"), custom: false },
    ...customGroups.map(group => ({ ...group, custom: true })),
    { label: "Other", circles: untypedOwned, custom: false },
  ].filter(group => group.circles.length > 0);

  const hasSearchQuery = circleQuery.trim().length > 0;
  const noSearchMatches =
    Boolean(vaultOwnerToken) &&
    !error &&
    !(loading && owned.length === 0 && joined.length === 0) &&
    hasSearchQuery &&
    owned.length === 0 &&
    joined.length === 0;

  const searchField = (
    <ConnectSearchField
      label="Search your and joined circles"
      placeholder="Search circles"
      value={circleQuery}
      onChange={setCircleQuery}
    />
  );
  const fallback = (
    <div className="min-w-0 max-w-full" data-profile-type-scale="circles" data-testid="connect-circles-tab">
      {nativePresentation?.fallbackTabs}
      {vaultOwnerToken ? (
        <>
          {searchHost === undefined ? searchField : searchHost && createPortal(searchField, searchHost)}
          <div className="mt-4 grid w-full grid-cols-2 gap-3">
            <Button
              type="button"
              variant="blue"
              size="compact"
              data-connect-role="action"
              data-circle-pill-action=""
              className="h-11 min-h-11 w-full rounded-full border border-transparent text-white shadow-none"
              showRipple
              onClick={() => go({ action: "create-circle" })}
              data-testid="connect-circle-create"
            >
              <Plus aria-hidden="true" className="mr-1.5 size-4" />
              <span>Create circle</span>
            </Button>
            <Button
              type="button"
              variant="none"
              size="compact"
              data-connect-role="action"
              data-circle-pill-action=""
              className="h-11 min-h-11 w-full rounded-full border border-[#D1D1D6] bg-white text-black shadow-none hover:bg-black/[0.04] dark:border-white/20 dark:bg-[color:var(--app-card-surface-default-solid)] dark:text-white dark:hover:bg-white/[0.08]"
              showRipple={false}
              onClick={() => go({ action: "join-circle" })}
              data-testid="connect-circle-join"
            >
              <KeyRound inheritColor aria-hidden="true" className="mr-1.5 size-4 text-current" />
              <span>Join with code</span>
            </Button>
          </div>
        </>
      ) : null}
      {vaultOwnerToken === null ? (
        <SettingsGroup title="Your circles">
          <SettingsRow
            title="Finish setting up One"
            description="Circles need your vault, which is created during setup."
            density="compact"
            chevron
            onClick={() => router.push(ROUTES.ONE_SETUP)}
            testId="connect-circle-setup"
          />
        </SettingsGroup>
      ) : error ? (
        <SettingsGroup>
          <SettingsRow
            title="Circles are unavailable"
            description={`${error} Tap to try again.`}
            density="compact"
            tone="destructive"
            onClick={() => setReloadToken((token) => token + 1)}
            testId="connect-circle-retry"
          />
        </SettingsGroup>
      ) : loading && owned.length === 0 && joined.length === 0 ? (
        <SettingsGroup>
          <SettingsRow title="Loading circles…" density="compact" disabled />
        </SettingsGroup>
      ) : (
        <>
          {owned.length ? (
            <section className="mt-5" aria-label="Your circles" data-testid="connect-circle-group-owned">
              {systemOwned.length ? (
                <section aria-label="Built-in circles">
                  <div className={styles.circleSectionLabelFirst}>
                    <h3 data-connect-role="section">Built-in</h3>
                  </div>
                  <div className={`${CONNECT_CIRCLE_GRID_CLASSNAME} ${styles.circleGroup}`}>
                    {systemOwned.map(renderCircleRow)}
                  </div>
                </section>
              ) : null}
              {ownedGroups.map(group => (
                <section key={group.label.toLocaleLowerCase()} aria-label={`${group.label} circles`}>
                  <div className={styles.circleSectionLabel}>
                    <h3 data-connect-role="section">{group.label}</h3>
                    {group.custom && customTypesSupported ? (
                      <Button type="button" variant="plain" size="icon-touch"
                        aria-label={`Delete ${group.label} type`} disabled={busy}
                        onClick={() => setPendingTypeDraft({ session: listSession, label: group.label })}>
                        <Trash2 inheritColor aria-hidden="true" className="size-4" />
                      </Button>
                    ) : null}
                  </div>
                  <div className={`${CONNECT_CIRCLE_GRID_CLASSNAME} ${styles.circleGroup}`}>
                    {group.circles.map(renderCircleRow)}
                  </div>
                </section>
              ))}
            </section>
          ) : noSearchMatches ? (
            <div className="mt-6 py-6 text-center" data-testid="connect-circle-no-match">
              <h3 data-connect-role="section" className="text-foreground">
                No circles match
              </h3>
              <Button
                type="button"
                variant="none"
                size="compact"
                data-connect-role="action"
                className="mt-3 h-11 min-h-11 rounded-full border border-[#D1D1D6] bg-white px-5 text-black hover:bg-black/[0.04] dark:border-white/20 dark:bg-[color:var(--app-card-surface-default-solid)] dark:text-white dark:hover:bg-white/[0.08]"
                onClick={() => setCircleQuery("")}
                data-testid="connect-circle-clear-search"
              >
                Clear search
              </Button>
            </div>
          ) : (
            <div className="mt-6 py-5 text-center">
              <h3 data-connect-role="section" className="text-foreground">
                {joined.length
                  ? "No circles created yet."
                  : "Make a circle"}
              </h3>
              <p data-connect-role="description" className="mt-1 text-muted-foreground">
                Bring together people you choose.
              </p>
            </div>
          )}
          {joined.length && !noSearchMatches ? (
            <section data-testid="connect-circle-group-joined">
              <div className={styles.circleSectionLabel}>
                <h3 data-connect-role="section">Joined</h3>
              </div>
              <div
                className={`${CONNECT_CIRCLE_GRID_CLASSNAME} ${styles.circleGroup}`}
              >
                {joined.map(renderCircleRow)}
              </div>
            </section>
          ) : null}

        </>
      )}
      <AlertDialog open={pendingType !== null} onOpenChange={open => { if (!open && !listMutationRef.current) setPendingTypeDraft(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {pendingType} type?</AlertDialogTitle>
            <AlertDialogDescription>Your circles and their members will stay. They will appear without a type heading, and you can create a new type.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={event => { event.preventDefault(); confirmPendingType(); }}>Delete type</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={pendingCircle !== null}
        onOpenChange={(open) => {
          if (!open && !listMutationRef.current) setPendingCircle(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingCircle?.action === "delete" ? "Delete" : "Leave"}{" "}
              {pendingCircle?.circle.name}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingCircle?.action === "delete"
                ? "This removes the circle for everyone. This cannot be undone."
                : "You will no longer be a member of this circle."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={event => { event.preventDefault(); confirmPendingCircle(); }}
            >
              {busy
                ? "Updating…"
                : pendingCircle?.action === "delete"
                  ? "Delete circle"
                  : "Leave circle"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {nativePresentation?.includeIdeas && !circleQuery.trim() ? <CircleDiscoveryCardBody model={nativePresentation.ideas} /> : null}
    </div>
  );
  return wrapNative(fallback);
}
