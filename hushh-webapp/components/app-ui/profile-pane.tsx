"use client";

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { memo, startTransition, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ProfilePaneDrag } from "@/components/app-ui/profile-pane-drag";
import { WorkspaceSurfaceErrorBoundary } from "@/components/app-ui/route-error-boundary";
import { RetainedSidePane } from "@/components/app-ui/retained-side-pane";
import { appHaptic } from "@/lib/capacitor/app-haptics";
import { useNativePanelPresentation } from "@/lib/capacitor/native-panel-presentation";
import { NativeChatChrome } from "@/components/app-ui/native-chat-chrome";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import {
  SIDE_PANE_SHEET_OVERLAY_CLASSNAME,
  SIDE_PANE_SHEET_SURFACE_CLASSNAME,
  isCrossControlSidePaneGhostClick,
  isDuplicateSidePaneClick,
  isPrimarySidePanePointerDown,
  recentSidePanePointerToggle,
  recordSidePanePointerToggle,
} from "@/components/app-ui/side-pane-surface";
import headerStyles from "./profile-pane-header-controls.module.css";
import { landSidePaneClosed, renderedDrawerOffset } from "@/components/app-ui/drawer-motion";
import { nativeShellOverlayBlocked, useNativeNavigationBlocked } from "@/lib/capacitor/native-navigation";
import { beginMotion, runCompositorSpring, SPRING_PRESETS, type SpringDriverHandle } from "@hushh/morphy/physics/closed-form-spring";
import { afterNextPaint, claimSurfaceSpring, interruptSurfaceSpring, releaseSurfaceSpring, rubberBand } from "@hushh/morphy/physics/gesture-frame";
import { useNativeFullWindowOverlayReady } from "@/lib/capacitor/native-presentation-regions";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { nativeDrawers, nativeDrawerAcknowledged, nativeDrawersPlatformEligible } from "@/lib/capacitor/native-drawers";
import { VoiceSurfaceActivityBoundary } from "@/lib/finance/actions/voice-surface-activity";

import { ArrowLeftIcon as ArrowLeft, XIcon as X } from "@/components/icons";
import { usePathname, useSearchParams } from "next/navigation";

import { PROFILE_LABELS } from "@/components/profile/profile-menu-model";
import { ProfilePage } from "@/components/profile/profile-workspace-page";
import { resolveProfilePaneHeaderIcon } from "@/components/profile/profile-pane-header-icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useVault } from "@/lib/vault/vault-context";
import { prewarmPrivateGoogleConnectorStatuses } from "@/lib/cache/connector-status-cache";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import {
  PROFILE_PANE_PREWARM_EVENT,
  PROFILE_PANE_ROOT_LOCATION,
  PROFILE_PANE_SHOWN_EVENT,
  PROFILE_PANE_PREVIEW_EVENT,
  type ProfilePanePreview,
  canGoBackProfilePane,
  profilePaneLocationKey,
  resolveProfilePaneUrlState,
  type ProfilePaneLocation,
} from "@/lib/navigation/profile-pane";
import { connectorDetailTitle } from "@/lib/navigation/profile-routes";
import { backProfilePane } from "@/lib/navigation/profile-pane-back";
import { useProfilePanePresentation } from "@/lib/navigation/use-profile-pane-presentation";

const PROFILE_DETAIL_TITLES: Record<string, string> = {
  phone: "Phone number",
  "hosting-details": "Hosting details",
  "update-details": "Version details",
  sharing: "Memory sharing",
  "kai-preferences": "Finance preferences",
  gemini: "Gemini",
  voice: "Voice",
  vault: "Vault methods",
  session: "Account access",
  "trusted-devices": "Trusted devices",
  "gmail-connection": "Connection",
  "gmail-actions": "Actions",
  terms: "Terms of Use",
  privacy: "Privacy Policy",
};

/** Rows in the Profile home's "Your settings" group, for the shell. */
const PROFILE_PANE_SHELL_ROW_COUNT = 10;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function markProfilePane(name: string): void {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") {
    return;
  }
  performance.mark(name);
}

/**
 * False until the pane's first slide frame has been painted.
 *
 * Opening the pane used to mount the whole Profile page (thousands of lines,
 * dozens of hooks and effects) in the same commit that inserts the sheet, so
 * the slide could not paint its first frame until all of it had rendered,
 * styled and laid out. The pane now commits its header and a static shell,
 * waits for that frame (two animation frames: the first runs just before it
 * paints, the second just after), then builds the page in a transition React
 * may interrupt. The slide itself is transform and opacity only, so it keeps
 * moving on the compositor while the page renders underneath it. If the
 * document becomes hidden before those frames run, there is no visible slide
 * to protect, so the admitted page can mount without waiting on rAF.
 *
 * Reduced motion has no slide to protect, so the page mounts at once.
 */
function useProfilePaneFirstFramePainted(active: boolean, warm = false): boolean {
  const [painted, setPainted] = useState(() => warm || prefersReducedMotion());
  useEffect(() => {
    if (painted) return;
    if (warm) {
      setPainted(true);
      return;
    }
    if (!active) return;
    let first = 0;
    let second = 0;
    let completed = false;
    const complete = (withoutTransition = false) => {
      if (completed) return;
      completed = true;
      if (withoutTransition) setPainted(true);
      else startTransition(() => setPainted(true));
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") complete(true);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (document.visibilityState === "hidden") {
      complete(true);
    } else {
      const paintFirstFrame = () => {
        if (completed) return;
        markProfilePane("hushh:profile-pane-first-frame");
        second = window.requestAnimationFrame(() => {
          complete();
        });
      };
      first = window.requestAnimationFrame(paintFirstFrame);
    }
    return () => {
      completed = true;
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active, painted, warm]);
  return painted;
}

/** Static placeholder in the Profile home's shape: no data, no measuring. */
function ProfilePaneShell() {
  return (
    <div
      data-testid="profile-pane-shell"
      aria-hidden="true"
      className="flex flex-col gap-6 px-[max(var(--page-inline-gutter-standard),calc(1rem+env(safe-area-inset-left)))] pt-5"
    >
      <div className="flex items-center gap-3">
        <Skeleton className="size-14 shrink-0 rounded-full motion-safe:animate-none" />
        <div className="flex flex-1 flex-col gap-2">
          <Skeleton className="h-5 w-40 motion-safe:animate-none" />
          <Skeleton className="h-3 w-52 motion-safe:animate-none" />
        </div>
      </div>
      {/* Reserve Net Worth Score card geometry so cold open never pushes settings rows down. */}
      <Skeleton className="h-[132px] w-full rounded-2xl motion-safe:animate-none" />
      <div className="flex flex-col">
        {Array.from({ length: PROFILE_PANE_SHELL_ROW_COUNT }, (_, index) => (
          <div key={index} className="flex h-12 items-center gap-3">
            <Skeleton className="size-7 shrink-0 rounded-full motion-safe:animate-none" />
            <Skeleton className="h-4 w-36 motion-safe:animate-none" />
          </div>
        ))}
      </div>
    </div>
  );
}

const PROFILE_IDLE_PREWARM_DELAY_MS = 150;

/**
 * Mounts the retained Profile surface directly inside the GPU-retained side
 * pane's scroll container (zero `appendChild` DOM reparenting). Once prewarmed
 * at idle or opened once, toggling the pane strictly flips `translate3d` and
 * `<VoiceSurfaceActivityBoundary>` activity with zero skeleton flash. On a cold
 * open before idle prewarm finishes, it paints the static shell for two frames
 * so the entrance slide stays on the compositor.
 */
const ProfilePaneBody = memo(function ProfilePaneBody({
  active,
  warm,
  location,
  onAdmitted,
}: {
  active: boolean;
  warm: boolean;
  location: ProfilePaneLocation;
  onAdmitted: () => void;
}) {
  const firstFramePainted = useProfilePaneFirstFramePainted(active, warm);
  const wasActiveRef = useRef(false);
  const showRetained = warm || (active && firstFramePainted);

  useEffect(() => {
    if (active && !wasActiveRef.current) {
      window.dispatchEvent(new CustomEvent(PROFILE_PANE_SHOWN_EVENT));
    }
    wasActiveRef.current = active;
  }, [active]);

  useLayoutEffect(() => {
    if (!active || !firstFramePainted) return;
    onAdmitted();
    markProfilePane("hushh:profile-pane-content");
  }, [active, firstFramePainted, onAdmitted]);

  if (showRetained) {
    return (
      <VoiceSurfaceActivityBoundary active={active}>
        <RetainedProfilePaneSurface location={location} />
      </VoiceSurfaceActivityBoundary>
    );
  }
  if (!active) return null;
  return <ProfilePaneShell />;
});

const RetainedProfilePaneSurface = memo(function RetainedProfilePaneSurface({
  location,
}: {
  location: ProfilePaneLocation;
}) {
  return (
    <WorkspaceSurfaceErrorBoundary
      surfaceId="profile-pane"
      surfaceLabel="Profile"
      resetKey={profilePaneLocationKey(location)}
    >
      <ProfilePage
        presentation="pane"
        paneLocation={location}
        nativeControlsEligible={false}
      />
    </WorkspaceSurfaceErrorBoundary>
  );
});

type ProfilePaneProps = {
  open: boolean;
  owner?: string | null;
  pendingLocation?: ProfilePaneLocation | null;
  onOpenChange: (open: boolean) => void;
  returnFocusRef?: RefObject<{ owner: string | null; target: HTMLElement } | null>;
};

function areProfilePanePropsEqual(prev: ProfilePaneProps, next: ProfilePaneProps): boolean {
  if (
    prev.open !== next.open ||
    prev.owner !== next.owner ||
    prev.pendingLocation !== next.pendingLocation ||
    prev.returnFocusRef !== next.returnFocusRef
  ) {
    return false;
  }
  // While the pane remains closed, close controls, Escape, scrim, and drag-close
  // are all inactive, and providers.tsx recreates onOpenChange on every pathname
  // change. Ignoring callback identity churn while closed keeps the closed pane
  // out of tab and route moves; opening delivers the latest callback immediately.
  if (!prev.open && !next.open) return true;
  return prev.onOpenChange === next.onOpenChange;
}

type OpenProfilePaneRouteSnapshot = {
  pathname: string;
  searchParams: ReturnType<typeof useSearchParams>;
  paneState: ReturnType<typeof resolveProfilePaneUrlState>;
};

/**
 * Mounted strictly while the Profile pane is open so a closed pane never
 * subscribes to Next.js PathnameContext or SearchParamsContext during tab moves.
 */
function OpenProfilePaneRouteBridge({
  onRoute,
}: {
  onRoute: (snapshot: OpenProfilePaneRouteSnapshot) => void;
}) {
  const pathname = usePathname() || "/";
  const searchParams = useSearchParams();
  const queryString = searchParams.toString();
  useLayoutEffect(() => {
    onRoute({
      pathname,
      searchParams,
      paneState: resolveProfilePaneUrlState(searchParams),
    });
    // Re-sync whenever the open route pathname or serialized query changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, queryString, onRoute]);
  return null;
}

/**
 * The signed-in Profile entry surface. Profile owns its existing settings
 * rows and route-aware stack; this component only supplies the immersive
 * right-side presentation used by the shell and native edge gesture.
 */
export const ProfilePane = memo(function ProfilePane(props: ProfilePaneProps) {
  useInterfaceRevision();
  const nativeEligible = customNativePresentationEnabled() && nativeDrawersPlatformEligible();
  const [nativeScore, setNativeScore] = useState<boolean | null>(null);
  useEffect(() => {
    if (!nativeEligible) return;
    let current = true;
    void (async () => {
      try {
        const capabilities = await nativeDrawerAcknowledged(nativeDrawers().getCapabilities());
        if (current) setNativeScore(capabilities.profileNetWorthScore === true);
      } catch {
        if (current) setNativeScore(false);
      }
    })();
    return () => { current = false; };
  }, [nativeEligible]);
  if (nativeEligible && nativeScore === null) return null;
  return nativeEligible && nativeScore ? <NativeProfilePane {...props} /> : <WebProfilePane {...props} />;
}, areProfilePanePropsEqual);

type NativeProfilePresentationSnapshot = ReturnType<typeof useProfilePanePresentation>;

function OpenNativeProfilePresentationBridge({
  onPresentation,
}: {
  onPresentation: (presentation: NativeProfilePresentationSnapshot) => void;
}) {
  const presentation = useProfilePanePresentation();
  useLayoutEffect(() => {
    onPresentation(presentation);
  }, [onPresentation, presentation]);
  return null;
}

const RetainedNativeProfileSurface = memo(function RetainedNativeProfileSurface({
  location,
  panePresentation,
  presented,
  onNativeMenuClose,
}: {
  location: ProfilePaneLocation;
  panePresentation: NonNullable<NativeProfilePresentationSnapshot> | undefined;
  presented: boolean;
  onNativeMenuClose: () => void;
}) {
  return (
    <VoiceSurfaceActivityBoundary active={presented}>
      <ProfilePage
        presentation="native-page"
        paneLocation={location}
        panePresentation={panePresentation}
        nativeMenuOpen={presented}
        onNativeMenuClose={onNativeMenuClose}
        nativeControlsEligible={false}
      />
    </VoiceSurfaceActivityBoundary>
  );
});

const NativeProfilePane = memo(function NativeProfilePane({ open, onOpenChange }: ProfilePaneProps) {
  const { isVaultUnlocked } = useVault();
  const [openPresentation, setOpenPresentation] = useState<NativeProfilePresentationSnapshot>(null);
  if (!open && openPresentation !== null) {
    setOpenPresentation(null);
  }
  const presented = open && openPresentation?.open === true;
  const onOpenChangeRef = useRef(onOpenChange);
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  });
  const handleNativeMenuClose = useCallback(() => {
    onOpenChangeRef.current(false);
  }, []);
  const activePanel = presented ? (openPresentation?.location.panel ?? null) : null;
  const activeDetail = presented ? (openPresentation?.location.detail ?? null) : null;
  const stableLocation = useMemo<ProfilePaneLocation>(
    () => (activePanel === null && activeDetail === null
      ? PROFILE_PANE_ROOT_LOCATION
      : { panel: activePanel, detail: activeDetail }),
    [activeDetail, activePanel],
  );
  // The controller is prepared while closed. Only the native root or its
  // same-owner React detail is presented; the Chat route tree never moves.
  if (!isVaultUnlocked || typeof window === "undefined") return null;
  return (
    <>
      {open ? <OpenNativeProfilePresentationBridge onPresentation={setOpenPresentation} /> : null}
      <RetainedNativeProfileSurface
        location={stableLocation}
        panePresentation={presented && openPresentation ? openPresentation : undefined}
        presented={presented}
        onNativeMenuClose={handleNativeMenuClose}
      />
    </>
  );
}, areProfilePanePropsEqual);

const WebProfilePane = memo(function WebProfilePane({ open, owner, pendingLocation, onOpenChange, returnFocusRef }: ProfilePaneProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const semanticRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const previewScrimRef = useRef<HTMLDivElement>(null);
  const previewOffset = useRef<number | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const closePointerActivationRef = useRef(0);
  const backRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const descriptionId = useId();
  const { isVaultUnlocked } = useVault();
  const ownerScopeKey = owner ?? "__default__";
  const [admittedOwnerKey, setAdmittedOwnerKey] = useState<string | null>(null);
  if (!isVaultUnlocked && admittedOwnerKey !== null) {
    setAdmittedOwnerKey(null);
  }
  const markPaneAdmitted = useCallback(() => {
    setAdmittedOwnerKey((prev) => (prev === ownerScopeKey ? prev : ownerScopeKey));
  }, [ownerScopeKey]);
  const isRetainedDomWarm = admittedOwnerKey === ownerScopeKey;
  const [previewing, setPreviewing] = useState(false);
  useEffect(() => {
    if (!isVaultUnlocked || typeof window === "undefined") {
      return;
    }
    const onPrewarm = () => {
      if (!isRetainedDomWarm) {
        markPaneAdmitted();
      }
      if (owner) {
        void prewarmPrivateGoogleConnectorStatuses(owner, snapshotVaultSessionEpoch());
      }
    };
    window.addEventListener(PROFILE_PANE_PREWARM_EVENT, onPrewarm);
    return () => {
      window.removeEventListener(PROFILE_PANE_PREWARM_EVENT, onPrewarm);
    };
  }, [isRetainedDomWarm, isVaultUnlocked, markPaneAdmitted, owner]);
  useEffect(() => {
    if (!isVaultUnlocked || isRetainedDomWarm || previewing || typeof window === "undefined") {
      return;
    }
    let cancelled = false;
    let idleHandle: number | null = null;
    const win = window as Window & {
      requestIdleCallback?: (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const timer = window.setTimeout(() => {
      if (cancelled || document.visibilityState === "hidden") return;
      const warmNow = () => {
        if (cancelled || document.visibilityState === "hidden") return;
        markPaneAdmitted();
      };
      if (typeof win.requestIdleCallback === "function") {
        idleHandle = win.requestIdleCallback(warmNow, { timeout: 1200 });
      } else {
        warmNow();
      }
    }, PROFILE_IDLE_PREWARM_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (idleHandle !== null && typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleHandle);
      }
    };
  }, [isRetainedDomWarm, isVaultUnlocked, markPaneAdmitted, previewing]);
  useNativeNavigationBlocked(open && isVaultUnlocked, "profile-pane");
  useNativeNavigationBlocked(previewing && !open && isVaultUnlocked, "profile-drag");
  const presentationReady = useNativeFullWindowOverlayReady(open && isVaultUnlocked);
  const isPanePresented = open && isVaultUnlocked && presentationReady;
  useLayoutEffect(() => { if (open || !isVaultUnlocked) setPreviewing(false); }, [open, isVaultUnlocked]);
  const attachNativePanel = useNativePanelPresentation("profile", owner ?? null, panelRef, open && isVaultUnlocked);
  // The existing opening preview owns the same family before the modal mounts.
  // Negotiate clipping separately; this never adopts moving native actions.
  const attachPreview = useNativePanelPresentation("profile", owner ?? null, previewRef, false, !open && !isRetainedDomWarm && isVaultUnlocked, true);
  const attachPanel = useCallback((node: HTMLDivElement | null) => {
    semanticRef.current = node;
    attachNativePanel(node);
    if (node && previewOffset.current !== null) {
      node.style.setProperty("--profile-entry-offset", `${previewOffset.current}px`);
      previewOffset.current = null;
      if (previewRef.current) previewRef.current.hidden = true;
      if (previewScrimRef.current) previewScrimRef.current.hidden = true;
    } else if (node) {
      node.style.removeProperty("--profile-entry-offset");
    }
  }, [attachNativePanel]);
  const scrimRef = useRef<HTMLDivElement>(null);
  const focusOwner = useRef({ owner, open, isVaultUnlocked });
  useLayoutEffect(() => { focusOwner.current = { owner, open, isVaultUnlocked }; });
  useLayoutEffect(() => {
    const useLivePanel = Boolean(isRetainedDomWarm && panelRef.current && scrimRef.current);
    const panel = useLivePanel ? panelRef.current : previewRef.current;
    const scrim = useLivePanel ? scrimRef.current : previewScrimRef.current;
    if (!panel || !scrim || open || !isVaultUnlocked) return;
    let committed = false;
    let dragOrigin: number | null = null;
    let width = 1;
    let drawnOffset = 0;
    let spring: SpringDriverHandle | null = null;
    let cancelPreviewingCommit: (() => void) | null = null;
    const stopSpring = (): number | null => {
      const current = spring;
      spring = null;
      if (!current) return null;
      releaseSurfaceSpring(panel, current);
      if (!current.getState().running) return null;
      current.cancel();
      return current.getState().value;
    };
    const clear = () => {
      if (useLivePanel) {
        if (panel.dataset.profilePull && panel.dataset.state !== "open") landSidePaneClosed(panel, scrim);
        delete panel.dataset.profilePull;
        delete scrim.dataset.profilePull;
      } else {
        panel.hidden = true;
        scrim.hidden = true;
      }
      for (const prop of ["transform", "transition", "transition-duration", "transition-timing-function", "will-change"]) {
        panel.style.removeProperty(prop);
      }
      for (const prop of ["opacity", "transition", "transition-duration", "transition-timing-function", "will-change"]) {
        scrim.style.removeProperty(prop);
      }
      previewOffset.current = null;
      dragOrigin = null;
      cancelPreviewingCommit?.(); cancelPreviewingCommit = null;
      setPreviewing(false);
    };
    const coverage = (offset: number) => String(Math.min(1, Math.max(0, 1 - offset / width)));
    // The same drawer spring as a tap open, seeded with the finger's velocity.
    const springTo = (to: number, velocity: number, done: () => void) => {
      const from = stopSpring() ?? drawnOffset;
      if (useLivePanel) {
        panel.dataset.profilePull = "spring";
        scrim.dataset.profilePull = "spring";
      }
      // Reduce Motion finishes inside the call, before a const would be assigned.
      let handle: SpringDriverHandle | null = null;
      handle = runCompositorSpring({
        tracks: [
          { element: panel, property: "transform", format: (value) => `translate3d(${value}px,0,0)` },
          { element: scrim, property: "opacity", format: (value) => coverage(value) },
        ],
        from,
        to,
        options: { ...SPRING_PRESETS.drawer, initialVelocity: velocity },
        onComplete: () => {
          if (spring !== null && spring !== handle) return;
          spring = null;
          if (handle) releaseSurfaceSpring(panel, handle);
          done();
        },
      });
      drawnOffset = to;
      if (handle.getState().running) {
        spring = handle;
        claimSurfaceSpring(panel, handle);
      }
    };
    const onPreview = (event: Event) => {
      const detail = (event as CustomEvent<ProfilePanePreview>).detail;
      if (!detail || !Number.isFinite(detail.distance) || detail.distance < 0) return;
      if (detail.phase === "cancel" && (dragOrigin === null || committed)) return;
      const velocity = Number.isFinite(detail.velocity) ? detail.velocity as number : 0;
      if (detail.phase === "drag") {
        if (dragOrigin === null) {
          // Once per pull: geometry, presentation and React. Moves only write.
          committed = false;
          const caught = stopSpring() ?? interruptSurfaceSpring(panel);
          width = Math.max(1, panel.offsetWidth || Math.min(window.innerWidth, parseFloat(getComputedStyle(panel).maxWidth) || window.innerWidth));
          const liveOffset = caught ?? (!useLivePanel && panel.hidden ? width : renderedDrawerOffset(panel));
          dragOrigin = liveOffset > 0 && liveOffset < width ? liveOffset : width;
          if (useLivePanel) {
            panel.dataset.profilePull = "drag";
            scrim.dataset.profilePull = "drag";
          } else {
            panel.hidden = false;
            scrim.hidden = false;
          }
          panel.style.transition = "none";
          scrim.style.transition = "none";
          panel.style.willChange = "transform";
          scrim.style.willChange = "opacity";
          // Native isolation follows the first moved frame instead of sharing it.
          cancelPreviewingCommit = afterNextPaint(() => { cancelPreviewingCommit = null; setPreviewing(true); });
        }
        const raw = dragOrigin - detail.distance;
        // Past the open position the pane resists instead of stopping dead.
        drawnOffset = raw >= 0 ? Math.min(width, raw) : -rubberBand(-raw, 24);
        panel.style.transform = `translate3d(${drawnOffset}px,0,0)`;
        scrim.style.opacity = coverage(drawnOffset);
      } else if (detail.phase === "commit") {
        committed = true;
        previewOffset.current = Math.max(0, drawnOffset);
        springTo(0, velocity, () => {
          if (!useLivePanel) { clear(); return; }
          // The opened pane keeps its settled marker so CSS entry does not replay.
          if (panel.dataset.state === "open") {
            panel.dataset.profilePull = "settled";
            scrim.dataset.profilePull = "settled";
            for (const prop of ["transform", "transition", "will-change"]) panel.style.removeProperty(prop);
            for (const prop of ["opacity", "transition", "will-change"]) scrim.style.removeProperty(prop);
            previewOffset.current = null;
            dragOrigin = null;
            cancelPreviewingCommit?.(); cancelPreviewingCommit = null;
            setPreviewing(false);
          } else clear();
        });
      } else {
        dragOrigin = null;
        springTo(width, velocity, clear);
      }
    };
    window.addEventListener(PROFILE_PANE_PREVIEW_EVENT, onPreview);
    return () => {
      window.removeEventListener(PROFILE_PANE_PREVIEW_EVENT, onPreview);
      // A committed opening spring outlives this listener; it settles the pane itself.
      if (dragOrigin === null && !spring) return;
      if (!committed || focusOwner.current.owner !== owner || !focusOwner.current.isVaultUnlocked) { stopSpring(); clear(); }
    };
  }, [open, owner, isVaultUnlocked, isRetainedDomWarm]);
  const openRouteRef = useRef<OpenProfilePaneRouteSnapshot | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  const returnFocusRefRef = useRef(returnFocusRef);
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange;
    returnFocusRefRef.current = returnFocusRef;
  });
  // Closing removes the pane query, which also resets the URL location to the
  // root in the same commit that starts the exit slide. Showing that reset
  // meant closing from a sub-panel retitled the header to "Profile" and slid
  // the inner stack back while the sheet slid out: two motions and a flicker.
  // Hold the last open location ONLY during the exit slide so closing from a
  // sub-panel doesn't jump to "Profile" mid-exit, then reset cleanly to root
  // once invisible so reopening never flashes a stale submenu or triggers a
  // mid-entrance back-pop slide.
  const [heldLocation, setHeldLocation] = useState<ProfilePaneLocation>(() => {
    if (open && typeof window !== "undefined") {
      const initial = resolveProfilePaneUrlState(window.location.search);
      if (initial.open) return initial.location;
    }
    if (open && pendingLocation) return pendingLocation;
    return PROFILE_PANE_ROOT_LOCATION;
  });
  const [openPathname, setOpenPathname] = useState("");
  const [urlPaneOpen, setUrlPaneOpen] = useState(false);
  const [heldOwnerScopeKey, setHeldOwnerScopeKey] = useState(ownerScopeKey);
  if (heldOwnerScopeKey !== ownerScopeKey) {
    setHeldOwnerScopeKey(ownerScopeKey);
    if (!open && heldLocation.panel !== null) {
      setHeldLocation(PROFILE_PANE_ROOT_LOCATION);
    }
  }
  if (!open && urlPaneOpen) {
    setUrlPaneOpen(false);
  }
  if (
    open &&
    pendingLocation &&
    !urlPaneOpen &&
    profilePaneLocationKey(pendingLocation) !== profilePaneLocationKey(heldLocation)
  ) {
    setHeldLocation(pendingLocation);
  }
  const handleOpenRoute = useCallback((snapshot: OpenProfilePaneRouteSnapshot) => {
    openRouteRef.current = snapshot;
    setOpenPathname((prev) => (prev === snapshot.pathname ? prev : snapshot.pathname));
    setUrlPaneOpen((prev) => (prev === snapshot.paneState.open ? prev : snapshot.paneState.open));
    if (snapshot.paneState.open) {
      setHeldLocation((prev) =>
        profilePaneLocationKey(prev) === profilePaneLocationKey(snapshot.paneState.location)
          ? prev
          : snapshot.paneState.location,
      );
    }
  }, []);
  const location = heldLocation;
  // Keep openPathname stable across close so closing springs in ProfilePaneDrag
  // are never torn down mid-exit; while closed, OpenProfilePaneRouteBridge is
  // unmounted so openPathname stays frozen across every background route move.
  const panePresentationKey = JSON.stringify([owner, openPathname, open, isVaultUnlocked]);
  const dragPresentationKey = JSON.stringify([owner, openPathname, profilePaneLocationKey(location), isVaultUnlocked]);
  const resetOnExit = !open && location.panel !== null;
  const wasPresented = useRef(isPanePresented);
  useLayoutEffect(() => {
    const changed = wasPresented.current !== isPanePresented;
    wasPresented.current = isPanePresented;
    const panel = panelRef.current;
    if (!panel || (!changed && !resetOnExit)) return;
    const settle = () => {
      if (resetOnExit) setHeldLocation(PROFILE_PANE_ROOT_LOCATION);
      panel.style.removeProperty("--profile-entry-offset");
    };
    if (prefersReducedMotion()) {
      settle();
      return;
    }
    // The ambient sampler already yields to Morphy springs. Include the
    // retained pane's CSS slide so it cannot hit-test through moving layers.
    const release = beginMotion();
    const finish = () => {
      cleanup();
      settle();
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === panel && (event.propertyName === "translate" || event.propertyName === "transform")) finish();
    };
    const cleanup = () => {
      panel.removeEventListener("transitionend", onEnd);
      window.clearTimeout(fallback);
      release();
    };
    panel.addEventListener("transitionend", onEnd);
    // A gesture can replace the CSS transition before it emits transitionend.
    const fallback = window.setTimeout(finish, 2 * SPRING_PRESETS.drawer.visualDuration * 1000);
    return cleanup;
  }, [isPanePresented, resetOnExit]);

  const pendingFocus = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => () => pendingFocus.current?.(), [owner, isPanePresented, isVaultUnlocked]);
  const focusPaneTarget = useCallback((target: HTMLElement) => {
    const previous = document.activeElement;
    const focus = () => {
      if (document.activeElement !== previous && document.activeElement !== document.body) return;
      if (target.isConnected && !target.closest("[inert], [hidden]") && !nativeShellOverlayBlocked("profile-pane")) {
        target.focus({ preventScroll: true });
      }
    };
    if (recentSidePanePointerToggle("right") && !prefersReducedMotion()) {
      pendingFocus.current = afterNextPaint(focus);
    } else focus();
  }, []);
  const handleClose = useCallback(() => {
    onOpenChangeRef.current(false);
  }, []);
  const handleBack = useCallback(() => {
    const liveRoute = openRouteRef.current;
    const currentPathname =
      liveRoute?.pathname ||
      (typeof window !== "undefined" ? window.location.pathname || "/" : "/");
    const currentSearch =
      liveRoute?.searchParams ??
      (typeof window !== "undefined"
        ? new URLSearchParams(window.location.search)
        : new URLSearchParams());
    backProfilePane(currentPathname, currentSearch);
  }, []);
  const handleOpenAutoFocus = useCallback((event: Event) => {
    event.preventDefault();
    // Name the modal before its content is ready; Close must not become
    // a permanently focused web fallback merely because it is first.
    if (focusOwner.current.isVaultUnlocked && titleRef.current) focusPaneTarget(titleRef.current);
  }, [focusPaneTarget]);
  const handleCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault();
    const target = returnFocusRefRef.current?.current;
    const current = focusOwner.current;
    if (target && !current.open && current.isVaultUnlocked && target.owner === current.owner) {
      focusPaneTarget(target.target);
    }
  }, [focusPaneTarget]);
  const canGoBack = canGoBackProfilePane(location);
  const panelTitle = location.panel
    ? location.panel === "net-worth-score"
      ? "Net Worth Score"
      : location.panel === "my-data"
      ? "Memory"
      : location.panel === "world-model"
        ? PROFILE_LABELS.worldModel
      : location.panel === "payouts"
        ? "Payouts"
        : location.panel === "request-pricing"
          ? "Request pricing"
      : location.panel === "connected-systems"
        ? "Connected Systems"
        : location.panel === "connectors"
          ? "Connectors"
        : location.panel === "gmail"
          ? "Mail receipts"
          : location.panel === "account"
            ? "Your account"
            : location.panel === "hosting"
              ? "Hosting"
              : location.panel === "software-updates"
                ? "Agent updates"
                : location.panel === "preferences"
                  ? "Preferences"
                  : location.panel === "security"
                    ? "Security & privacy"
                    : location.panel === "referrals"
                      ? "Invite friends"
                      : location.panel === "legal"
                        ? "Legal"
                        : "Help & feedback"
    : "Profile";
  // A detail is named for what it is ("Trusted devices"), matching its entry
  // in the Profile stack; it used to read "Profile detail" for all of them.
  // Details without a fixed name (a domain, a connection) keep the panel's.
  const detail = location.detail;
  const title = detail
    ? (PROFILE_DETAIL_TITLES[detail] ?? connectorDetailTitle(detail) ?? panelTitle)
    : panelTitle;
  const headerIcon = canGoBack ? resolveProfilePaneHeaderIcon(location) : null;

  // URL state requests a destination, not admission. Keep it for resume, but
  // unmount the modal while the vault gate owns the screen (including cold
  // loads and manual relocks), so no sheet or focus trap covers unlock.
  if (!isVaultUnlocked) return null;


  return (
    <>
    {open ? <OpenProfilePaneRouteBridge onRoute={handleOpenRoute} /> : null}
    {!open && !isRetainedDomWarm ? <>
      <div ref={previewScrimRef} data-profile-preview-scrim hidden aria-hidden inert className="pointer-events-none fixed inset-0 z-(--z-sheet-overlay) bg-[color:var(--app-scrim-color)] [backdrop-filter:var(--app-scrim-filter)]" />
      <div ref={attachPreview} hidden aria-hidden inert data-profile-preview
        className="pointer-events-none fixed inset-y-0 right-0 z-(--z-sheet) w-full overflow-hidden bg-background sm:w-[min(92vw,var(--app-side-pane-max-width))]">
        <div className="px-[var(--page-inline-gutter-standard)] pb-4 pt-[calc(1rem+env(safe-area-inset-top))] text-one-title font-semibold">Profile</div>
        <ProfilePaneShell />
      </div>
    </> : null}
    <RetainedSidePane
      open={isPanePresented}
      onOpenChange={onOpenChange}
      side="right"
      keepMounted
      nativeLayer="profile-pane"
      testId="profile-pane"
      panelGroup="profile"
      ariaLabel="Profile"
      ariaDescribedBy={descriptionId}
      contentRef={attachPanel}
      overlayRef={scrimRef}
      overlayClassName={SIDE_PANE_SHEET_OVERLAY_CLASSNAME}
      className={SIDE_PANE_SHEET_SURFACE_CLASSNAME}
      onOpenAutoFocus={handleOpenAutoFocus}
      onCloseAutoFocus={handleCloseAutoFocus}
    >
      <ProfilePaneDrag
        open={open}
        canGoBack={canGoBack}
        onBack={handleBack}
        presentationKey={dragPresentationKey}
        panelRef={panelRef}
        semanticRef={semanticRef}
        scrimRef={scrimRef}
        onClose={handleClose}
      />
      <div
        data-slot="sheet-header"
        className={`profile-pane-header ${canGoBack ? "profile-pane-header--inner " : ""}flex shrink-0 flex-col gap-1.5 pb-4 pl-[max(var(--page-inline-gutter-standard),calc(1rem+env(safe-area-inset-left)))] pr-[max(5rem,calc(var(--page-inline-gutter-standard)+4rem))] pt-[calc(1rem+env(safe-area-inset-top))] text-left`}
      >
        <div className="flex min-w-0 items-center gap-2">
          {canGoBack ? (
            <NativeChatChrome
              kind="profile-back"
              owner={owner ?? null}
              label="Back in Profile"
              focusRef={backRef}
              context={`${openPathname}:${profilePaneLocationKey(location)}`}
              eligible={false}
              onActivate={handleBack}
              className="-ml-4 flex size-11 shrink-0 items-center justify-center"
            >
              <ShellActionSurface
                ref={backRef}
                type="button"
                aria-label="Back in Profile"
                onClick={() => {
                  appHaptic("light");
                  handleBack();
                }}
                className={headerStyles.action}
                contentClassName={headerStyles.glyph}
                rippleClassName={headerStyles.ripple}
              >
                <ArrowLeft className="size-[22px]" />
              </ShellActionSurface>
            </NativeChatChrome>
          ) : null}
          <h2
            ref={titleRef}
            data-slot="sheet-title"
            tabIndex={-1}
            className={`${canGoBack ? "inline-flex min-w-0 items-center justify-center gap-2 whitespace-normal text-center" : "break-words"} text-foreground outline-none font-[family-name:var(--font-app-display)] text-one-title font-semibold`}
          >
            {headerIcon}
            <span className={canGoBack ? "min-w-0" : undefined}>{title}</span>
          </h2>
        </div>
        {/* On a panel the page opens with its own description, so the
         * generic line stays for assistive tech only (two subtitles, one
         * line apart, read as clutter). The arrow's glyph sits on the
         * content column, as the close button's edge does on the right. */}
        <p
          id={descriptionId}
          data-slot="sheet-description"
          className={
            canGoBack
              ? "sr-only"
              : "text-muted-foreground font-[family-name:var(--font-app-body)] text-one-caption"
          }
        >
          {canGoBack
            ? "Profile settings"
            : "Your account, preferences, and privacy controls."}
        </p>
      </div>
      <NativeChatChrome kind="close" owner={owner ?? null} label="Close Profile" focusRef={closeRef}
        context={panePresentationKey} eligible={false}
        onActivate={handleClose}
        style={{ right: "max(1rem, env(safe-area-inset-right, 0px))" }}
        className={`profile-pane-close ${headerStyles.closeSlot} absolute z-10 flex size-11 items-center justify-center`}>
        <ShellActionSurface
          ref={closeRef}
          type="button"
          aria-label="Close Profile"
          onPointerDown={(event) => {
            if (!isPrimarySidePanePointerDown(event)) return;
            event.preventDefault();
            event.stopPropagation();
            closePointerActivationRef.current = recordSidePanePointerToggle("right");
            appHaptic("light");
            handleClose();
          }}
          onClick={(event) => {
            if (
              isDuplicateSidePaneClick(event, closePointerActivationRef.current) ||
              isCrossControlSidePaneGhostClick(event, "right")
            ) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            appHaptic("light");
            handleClose();
          }}
          className={headerStyles.action}
          contentClassName={headerStyles.glyph}
          rippleClassName={headerStyles.ripple}
        >
          <X className="size-[22px]" />
        </ShellActionSurface>
      </NativeChatChrome>
      <div
        className="profile-pane-scroll-root min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[max(1.5rem,env(safe-area-inset-bottom))] [-webkit-overflow-scrolling:touch]"
        data-profile-pane-scroll-root="true"
      >
        <ProfilePaneBody
          key={ownerScopeKey}
          active={isPanePresented}
          warm={isRetainedDomWarm}
          location={location}
          onAdmitted={markPaneAdmitted}
        />
      </div>
    </RetainedSidePane>
    </>
  );
}, areProfilePanePropsEqual);
