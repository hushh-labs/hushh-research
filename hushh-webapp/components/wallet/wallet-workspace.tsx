"use client";

import { getLocalItem } from "@/lib/utils/session-storage";
import { CacheService } from "@/lib/services/cache-service";
import { NativeWalletBrowser } from "@/components/wallet/native-wallet-browser";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { useNativeWorkspacePresentation } from "@/lib/capacitor/use-native-workspace";
import { withNativeFeedbackScope } from "@/lib/capacitor/native-feedback-sink";
import { subscribeToPkmDomainChanges } from "@/lib/pkm/pkm-domain-change-events";

/**
 * Wallet workspace - the /one/wallet owner surface for the reserved
 * wallet PKM domain. Everything decrypts on this device under the
 * vault key; the server only ever holds ciphertext plus the non-secret
 * summary envelope. Distinct from the Wallet Profile surface.
 *
 * Web uses the Cards/Add/Sharing tabs and inline card deck; native
 * presentation retains its owned scenes. The page composes the shared shell and
 * runs no page-enter animation of its own: the single route crossfade is the
 * only motion on open, and content lands where its placeholder stood.
 * States and the reveal rule live in `lib/wallet/wallet-view-state.ts`.
 */

import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import Image from "next/image";
import { OnboardingLocalService } from "@/lib/services/onboarding-local-service";
import { WALLET_HERO_SRC } from "@/lib/wallet/wallet-artwork";
import { WalletPresentationResource } from "@/lib/services/wallet-presentation-resource";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { WalletCardRequestReview } from "./wallet-card-request-review";
import { isCardRequestId } from "@/lib/wallet/card-request";

import {
  AppPageContentRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { WalletSavedCardDetails } from "./wallet-saved-card-details";
import { WalletSavedCardSharing } from "./wallet-saved-card-sharing";
import { WalletCardAccessService } from "@/lib/services/wallet-card-access-service";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import {
  PageTitle,
  TYPOGRAPHY_CLASSNAMES,
} from "@/components/app-ui/typography";
import { Lock, Plus, ShieldCheck } from "@/components/icons";
import { SettingsDetailPanel } from "@/components/profile/settings-ui";
import { WalletSharingHistory, type WalletNativeHistoryProjection } from "./wallet-sharing-history";
import { WalletCollectionSkeleton } from "./wallet-collection-skeleton";
import workspaceStyles from "./wallet-workspace.module.css";
import { useWalletCardNumber } from "./use-wallet-card-number";
import { presentationState, mergeSavedCard, removeCardPresentation, rejectPresentationArtwork } from "@/lib/wallet/wallet-presentation-state";
import { ProfilePaneSearchIcon } from "@/components/profile/profile-pane-icons";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { cardNetworkLabel } from "@/components/wallet/card-network-mark";
import { SecureCardAddForm } from "./secure-card-add-form";
import { nativeWalletCardFormsEnabled } from "@/lib/capacitor/native-wallet-card";
import { AdaptiveWalletCardForm } from "@/components/wallet/native-wallet-card-form";
import { clearSecretOffer, peekSecretOffer } from "@/lib/pkm/secret-offer-handoff";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import { SecureCardReveal } from "@/components/wallet/secure-card-reveal";
import { WalletCardBrowser } from "@/components/wallet/wallet-card-browser";
import { isAgentWalletCard, type WalletDemoProfile } from "@/components/wallet/wallet-demo-cards";
import { useBackLayer } from "@/lib/navigation/back-layers";

import browserStyles from "@/components/wallet/wallet-card-browser.module.css";
import presentationStyles from "@/components/wallet/wallet-connect-presentation.module.css";
import { WalletSharing } from "@/components/wallet/wallet-sharing";
import { useAuth } from "@/hooks/use-auth";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { trackEvent } from "@/lib/observability/client";
import {
  WalletService,
  type WalletCardSummary,
  type WalletCardInput,
} from "@/lib/services/wallet-service";
import { WalletCardService } from "@/lib/services/wallet-card-service";
import { loadWalletCardArtwork } from "@/lib/services/wallet-card-artwork-service";
import { ReferralService, type ReferralSummary } from "@/lib/services/referral-service";
import { useReferralStream } from "@/lib/referral/use-referral-stream";
import { cn } from "@/lib/utils";
import { useVault } from "@/lib/vault/vault-context";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { CARD_CORNER_RADIUS_RATIO } from "@/lib/wallet/wallet-card-presentation";
import {
  INITIAL_WALLET_VIEW,
  focusedCardIdOf,
  walletViewReducer,
} from "@/lib/wallet/wallet-view-state";
import { takeReservedOfferPrefill } from "@/lib/pkm/reserved-offer";
import { ROUTES } from "@/lib/navigation/routes";



const WALLET_TABS = [
  { value: "cards", label: "Cards" },
  { value: "add", label: "Add" },
  { value: "sharing", label: "Sharing" },
];
const NATIVE_WALLET_TABS = [
  { value: "cards", label: "My cards" },
  { value: "sharing", label: "Shared with me" },
];
type WalletTab = "cards" | "add" | "sharing";
type WalletSaveJob = {
  epoch: number; running: boolean; card: WalletCardInput;
  context: { userId: string; vaultKey: string; vaultOwnerToken: string };
  getIdToken: () => Promise<string>; secretId?: string;
};
type PendingWalletSave = { ownerId: string; epoch: number; last4: string; status: "saving" | "failed" };

const seenWalletIntroductionOwners = new Set<string>();
let walletIntroductionCacheSubscribed = false;
function ensureWalletIntroductionCacheSubscription() {
  if (walletIntroductionCacheSubscribed || typeof window === "undefined") return;
  walletIntroductionCacheSubscribed = true;
  CacheService.getInstance().subscribe((event) => {
    if (event.type === "clear" || event.type === "invalidate_user") {
      seenWalletIntroductionOwners.clear();
    }
  });
  subscribeVaultSessionEpoch(() => {
    seenWalletIntroductionOwners.clear();
  });
}
function readSyncWalletIntroductionSeen(ownerId: string | null): boolean {
  if (!ownerId) return false;
  ensureWalletIntroductionCacheSubscription();
  return (
    seenWalletIntroductionOwners.has(ownerId) ||
    getLocalItem(`wallet_introduction_seen_v1:${ownerId}`) === "true"
  );
}

/** One column for header and content, so both share a start line. */
// The shell below is Location's agent column, so the tab strip and every pane share one measure.
const WALLET_COLUMN = "mx-auto w-full";
// No top padding: Location's panels start directly under the tab strip too.
const WALLET_TAB_PANEL = "space-y-3";

const CARD_SLOT_RADIUS = { borderRadius: `calc(100cqw * ${CARD_CORNER_RADIUS_RATIO})` };

/** A card-shaped slot: the loading placeholder and the empty and locked frames. */
function CardSlot({
  children,
  variant,
  testId,
}: {
  children?: ReactNode;
  variant: "placeholder" | "outline";
  testId?: string;
}) {
  return (
    <div className="@container w-full" data-testid={testId}>
      <div
        className={cn(
          "flex aspect-[85.6/53.98] w-full items-center justify-center",
          variant === "placeholder"
            ? "bg-[color:var(--app-neutral-fill)]"
            : "border border-dashed border-[color:var(--app-separator)]",
        )}
        style={CARD_SLOT_RADIUS}
      >
        {children}
      </div>
    </div>
  );
}

function StateMessage({ title, body }: { title: string; body: string }) {
  return (
    <div className="flex flex-col items-center gap-1 text-center">
      <p className={TYPOGRAPHY_CLASSNAMES.mediumRowLabel}>{title}</p>
      <p className={TYPOGRAPHY_CLASSNAMES.helperText}>{body}</p>
    </div>
  );
}

function WalletIntroduction({ onConnect, loading }: { onConnect: () => void; loading: boolean }) {
  return (
    <section
      className="flex w-full flex-col items-center justify-center py-6 text-center"
      style={{ minHeight: "calc(100svh - var(--app-top-shell-height, 64px) - var(--app-bottom-shell-height, 132px) - 32px)" }}
      aria-labelledby="one-wallet-empty-title"
      data-testid={loading ? "one-wallet-loading" : "one-wallet-empty"}
      aria-busy={loading}
    >
      <div
        className="relative aspect-[698/894] w-auto"
        style={{ height: "clamp(9rem, calc(100svh - 27rem), 17rem)" }}
        aria-hidden="true"
        data-testid="one-wallet-empty-art"
      >
        <span className="pointer-events-none absolute inset-[9%] rounded-full bg-white/90 blur-3xl dark:bg-white/80" />
        <span className="pointer-events-none absolute inset-[20%] rounded-full bg-[color:var(--app-accent-surface)] blur-3xl" />
        <div className="absolute inset-0 overflow-hidden">
          <Image
            src={WALLET_HERO_SRC}
            unoptimized
            loading="eager"
            fetchPriority="high"
            decoding="async"
            alt=""
            width={1214}
            height={1295}
            sizes="(max-width: 434px) 70vw, 304px"
            className="absolute left-[-38.25%] top-[-22.82%] h-auto w-[173.93%] max-w-none"
          />
        </div>
      </div>

      <h2 id="one-wallet-empty-title" className="sr-only">
        All your cards in one place
      </h2>
      <PageTitle
        as="p"
        aria-hidden="true"
        className="mt-4 max-w-[20rem] text-balance lg:max-w-none lg:whitespace-nowrap"
        data-testid="one-wallet-empty-display-title"
      >
        All your cards in one place
      </PageTitle>
      <div className="mx-auto mt-5 w-full max-w-[244px]">
        <Button
          variant="secondary"
          size="compact"
          className={cn("w-full", presentationStyles.quietAction)}
          onClick={onConnect}
          disabled={loading}
          data-testid="one-wallet-empty-action"
        >
          {loading ? "Opening your wallet…" : "Continue"}
        </Button>
        {loading ? <span className="sr-only" role="status">Opening your wallet…</span> : null}
      </div>
    </section>
  );
}

export function WalletWorkspace() {
  useEffect(() => {
    // Public artwork can load alongside the protected card read, rather than
    // beginning another network waterfall after the vault has opened.
    for (const kind of ["profile", "referral", "nws"] as const) {
      void loadWalletCardArtwork(kind).catch(() => {});
    }
  }, []);
  const { user, userId, loading: authLoading, sessionVerificationRequired } = useAuth();
  const authBlocked = authLoading || Boolean(sessionVerificationRequired);
  const sharingUserRef = useRef(user);
  sharingUserRef.current = user;
  const renderedOwnerId = userId;
  const activeOwnerIdRef = useRef<string | null>(renderedOwnerId);
  activeOwnerIdRef.current = renderedOwnerId;
  useEffect(() => {
    activeOwnerIdRef.current = renderedOwnerId;
    return () => {
      if (activeOwnerIdRef.current === renderedOwnerId) {
        activeOwnerIdRef.current = null;
      }
    };
  }, [renderedOwnerId]);
  const { vaultKey, vaultOwnerToken, getVaultOwnerToken } = useVault();
  const vaultEpoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const warmSnapshot = useMemo(() => {
    const snapshot = !authBlocked && vaultKey && renderedOwnerId ? WalletPresentationResource.peek(renderedOwnerId) : null;
    return snapshot?.epoch === vaultEpoch ? snapshot : null;
  }, [authBlocked, vaultKey, renderedOwnerId, vaultEpoch]);
  const profileToken = vaultKey ? getVaultOwnerToken() : null;
  const profileVisit = useMemo(
    () => ({ ownerId: renderedOwnerId, epoch: vaultEpoch, authorized: Boolean(!authBlocked && vaultKey && profileToken) }),
    [renderedOwnerId, vaultKey, profileToken, authBlocked, vaultEpoch],
  );
  const profileVisitRef = useRef(profileVisit);
  profileVisitRef.current = profileVisit;
  const [loadedProfile, setLoadedProfile] = useState<{
    visit: typeof profileVisit;
    profile: WalletDemoProfile;
  } | null>(null);
  const fallbackName = user?.displayName?.trim() || null;
  // A lock or A → B → A visit must not expose a previous protected snapshot.
  const demoProfile = profileVisit.authorized && loadedProfile?.visit === profileVisit
    ? loadedProfile.profile
    : { ownerId: renderedOwnerId ?? undefined, displayName: fallbackName, shareUrl: null, cardPayload: null };

  // Read the token getter through a ref: its identity changes with the vault
  // context, and putting it in effect deps re-ran the list load on every render.
  const getVaultOwnerTokenRef = useRef(getVaultOwnerToken);
  getVaultOwnerTokenRef.current = getVaultOwnerToken;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const requestQuery = searchParams?.get("card_request") || "";
  const cardRequestId = isCardRequestId(requestQuery) ? requestQuery : null;
  const closeCardRequest = () => {
    const next = new URLSearchParams(searchParams?.toString() || "");
    next.delete("card_request");
    router.replace(next.size ? `${pathname}?${next}` : pathname, { scroll: false });
  };
  const [view, dispatch] = useReducer(walletViewReducer, warmSnapshot, snapshot => snapshot ? { kind: "list" as const, focusedCardId: null } : INITIAL_WALLET_VIEW);
  const [tab, setTab] = useState<WalletTab>("cards");
  const [introduction, setIntroduction] = useState<{ ownerId: string; seen: boolean } | null>(() => {
    if (renderedOwnerId && (readSyncWalletIntroductionSeen(renderedOwnerId) || warmSnapshot !== null)) {
      return { ownerId: renderedOwnerId, seen: true };
    }
    return null;
  });
  const introductionWriteRef = useRef<{ ownerId: string } | null>(null);
  const [introductionWrite, setIntroductionWrite] = useState<{ ownerId: string } | null>(null);
  const introductionSaving = introductionWrite?.ownerId === renderedOwnerId;
  const effectiveIntroduction =
    introduction?.ownerId === renderedOwnerId
      ? introduction
      : renderedOwnerId && (readSyncWalletIntroductionSeen(renderedOwnerId) || warmSnapshot !== null)
        ? { ownerId: renderedOwnerId, seen: true }
        : null;
  const introductionLoading = !renderedOwnerId || effectiveIntroduction?.ownerId !== renderedOwnerId;
  const introductionOpen = introductionLoading || !effectiveIntroduction?.seen;
  const [formRevision, setFormRevision] = useState(0);
  const [artworkRetryRevision, setArtworkRetryRevision] = useState(0);
  const consumedArtworkRetryRevision = useRef(0);
  const removalRef = useRef<{ cardId: string; visit: typeof profileVisit; toastId?: string | number } | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<typeof removalRef.current>(null);
  useEffect(() => {
    let cancelled = false;
    introductionWriteRef.current = null;
    setIntroductionWrite(null);
    if (renderedOwnerId) {
      ensureWalletIntroductionCacheSubscription();
      void OnboardingLocalService.hasSeenWalletIntroduction(renderedOwnerId).then((seen) => {
        if (cancelled) return;
        if (seen) seenWalletIntroductionOwners.add(renderedOwnerId);
        else seenWalletIntroductionOwners.delete(renderedOwnerId);
        setIntroduction({ ownerId: renderedOwnerId, seen });
      });
    }
    return () => {
      cancelled = true;
      introductionWriteRef.current = null;
    };
  }, [renderedOwnerId]);
  const completeIntroduction = async () => {
    if (!renderedOwnerId || introductionWriteRef.current) return;
    const ownerId = renderedOwnerId;
    // Object identity fences this visit, including an A → B → A owner change.
    const write = { ownerId };
    introductionWriteRef.current = write;
    setIntroductionWrite(write);
    const isCurrent = () =>
      introductionWriteRef.current === write && activeOwnerIdRef.current === ownerId;
    try {
      await OnboardingLocalService.markWalletIntroductionSeen(ownerId);
      if (isCurrent()) {
        seenWalletIntroductionOwners.add(ownerId);
        setIntroduction({ ownerId, seen: true });
      }
    } catch {
      if (isCurrent()) morphyToast.error("Couldn’t open Wallet. Try again.");
    } finally {
      if (isCurrent()) {
        introductionWriteRef.current = null;
        setIntroductionWrite(null);
      }
    }
  };
  const nativeWallet = nativeWalletCardFormsEnabled();
  const walletTabs = nativeWallet ? NATIVE_WALLET_TABS : WALLET_TABS;
  const [walletAccessOpen, setWalletAccessOpen] = useState(false);
  const walletAccessTrigger = useRef<HTMLButtonElement>(null);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const pendingCardRef = useRef<HTMLElement>(null);
  const [cardDockHost, setCardDockHost] = useState<HTMLDivElement | null>(null);
  const [selectedDeckCardId, setSelectedDeckCardId] = useState<string | null>(null);
  const walletPresentation = useNativeWorkspacePresentation();
  const [nativeSharedHistory, setNativeSharedHistory] = useState<WalletNativeHistoryProjection | null>(null);
  const tabHistory = useRef<{ tab: WalletTab; cardId: string | null }[]>([]);
  const saveJob = useRef<WalletSaveJob | null>(null);
  const [pendingSave, setPendingSave] = useState<PendingWalletSave | null>(null);
  useEffect(() => {
    const retire = () => { saveJob.current = null; setPendingSave(null); };
    const hide = () => { if (document.visibilityState === "hidden") retire(); };
    tabHistory.current = []; retire();
    document.addEventListener("visibilitychange", hide);
    return () => { saveJob.current = null; document.removeEventListener("visibilitychange", hide); };
  }, [renderedOwnerId, vaultKey, vaultOwnerToken, vaultEpoch]);
  const [searchOpen, setSearchOpen] = useState(Boolean(searchParams?.get("q")));
  const ready = !authBlocked && (view.kind === "list" || view.kind === "add" || view.kind === "reveal");
  // Native ownership outlives route readiness until its retirement receipt is
  // confirmed. A lock/owner transition can unmount WalletCardBrowser first.
  const nativeWorkspaceOwnsWalletSurface = walletPresentation.status.held;
  const activeTab = view.kind === "add" ? "add" : tab;
  // Pager and tab controls can report one selection in the same event stack.
  const activeTabCursor = useRef<WalletTab>(activeTab);
  useLayoutEffect(() => { activeTabCursor.current = activeTab; }, [activeTab, renderedOwnerId, vaultKey]);
  const cardReadRevision = useRef(0);
  const [cardSnapshot, setCardSnapshot] = useState<ReturnType<typeof presentationState> | null>(() => warmSnapshot ? presentationState(warmSnapshot) : null);
  const ownedSnapshot = !authBlocked && vaultKey && cardSnapshot?.ownerId === renderedOwnerId && cardSnapshot.epoch === vaultEpoch ? cardSnapshot : null;
  const cardSnapshotRef = useRef(cardSnapshot);
  cardSnapshotRef.current = cardSnapshot;
  const busyCardId = pendingRemoval?.visit === profileVisit ? pendingRemoval.cardId : null;
  const cards = useMemo(() => (ownedSnapshot?.cards ?? []).filter(card => card.cardId !== busyCardId), [ownedSnapshot, busyCardId]);
  const cardholderNames = ownedSnapshot?.cardholderNames ?? {};
  const artworks = ownedSnapshot?.artworks ?? {};
  const [removeTarget, setRemoveTarget] = useState<{
    card: WalletCardSummary;
    context: NonNullable<ReturnType<typeof vaultContext>>;
  } | null>(null);
  useEffect(() => {
    removalRef.current = null; setPendingRemoval(null);
    return () => {
      if (removalRef.current?.toastId !== undefined) morphyToast.dismiss(removalRef.current.toastId);
      removalRef.current = null;
    };
  }, [profileVisit]);
  const [unlockOpen, setUnlockOpen] = useState(false);
  // A chat offer ("Add Amex Gold to Wallet") hands over the nickname in memory
  // (lib/pkm/reserved-offer.ts); the owner enters the card here, as always.
  const [offerNickname, setOfferNickname] = useState<string | null>(null);
  // A card kept in Secrets that the owner chose to file here, decrypted from
  // the vault on this device. Memory only; cleared on save or cancel.
  const [filing, setFiling] = useState<{ secretId: string; pan: string } | null>(null);
  useEffect(() => {
    if (!ready) {
      tabHistory.current = [];
      setSelectedDeckCardId(null);
      setWalletAccessOpen(false);
      activeTabCursor.current = "cards";
      setTab("cards");
      setFiling(null);
      setOfferNickname(null);
      setCardSnapshot(null);
    }
  }, [ready, view.kind]);

  useEffect(() => {
    if (!ready || activeTab !== "cards") return;
    const visit = profileVisitRef.current;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        if (profileVisitRef.current !== visit) return;
        document.querySelector<HTMLElement>("[data-app-scroll-root='true']")?.scrollTo({ top: 0, behavior: "instant" });
      });
    });
    return () => {
      window.cancelAnimationFrame(first);
      if (second) window.cancelAnimationFrame(second);
    };
  }, [activeTab, ready]);

  const selectTab = (value: string) => {
    if (value === "add" && saveJob.current) return;
    if (!ready || value === activeTabCursor.current || (value !== "add" && !WALLET_TABS.some((option) => option.value === value))) return;
    if (value === "cards") tabHistory.current = [];
    else tabHistory.current = [...tabHistory.current.slice(-23), { tab: activeTabCursor.current, cardId: selectedDeckCardId }];
    activeTabCursor.current = value as WalletTab;
    // Drop revealed values and reject an in-flight reveal when leaving Cards.
    dispatch({ type: "unfocus" });
    dispatch({ type: "close_add" });
    if (value !== "add" || !nativeWorkspaceOwnsWalletSurface) setSelectedDeckCardId(null);
    setTab(value as WalletTab);
  };
  const returnToWalletView = () => {
    if (activeTabCursor.current === "add") {
      setFormRevision(revision => revision + 1);
      setOfferNickname(null);
      clearSecretOffer();
      setFiling(null);
    }
    const previous = tabHistory.current.pop() ?? { tab: "cards" as const, cardId: null };
    dispatch({ type: "unfocus" });
    dispatch({ type: "close_add" });
    activeTabCursor.current = previous.tab;
    setTab(previous.tab);
    const cardId = previous.tab === "cards" && previous.cardId && (isAgentWalletCard(previous.cardId) || cards.some(card => card.cardId === previous.cardId)) ? previous.cardId : null;
    setSelectedDeckCardId(cardId);
    if (cardId && !isAgentWalletCard(cardId)) dispatch({ type: "focus", cardId });
    return true;
  };
  useBackLayer(ROUTES.ONE_WALLET, ready && !introductionOpen && activeTab !== "cards" ? 1 : 0, returnToWalletView);
  useBackLayer(ROUTES.ONE_WALLET, ready && walletAccessOpen ? 1 : 0, () => { setWalletAccessOpen(false); return true; });
  // Metadata search stays in q; presentation selection stays in memory.
  const routeQuery = searchParams?.get("q") || "";
  const [searchValue, setSearchValue] = useState(routeQuery);
  const localSearchWrite = useRef<string | null>(null);
  const deferredQuery = useDeferredValue(searchValue.trim());
  useEffect(() => {
    const locallyWritten = localSearchWrite.current === routeQuery;
    if (locallyWritten) localSearchWrite.current = null;
    setSearchValue(routeQuery);
    setSearchOpen(Boolean(routeQuery));
    if (!locallyWritten) dispatch({ type: "unfocus" });
  }, [routeQuery]);
  const updateSearch = (value: string) => {
    localSearchWrite.current = value.trim();
    dispatch({ type: "unfocus" });
    setSearchValue(value);
    const next = new URLSearchParams(searchParams?.toString() || "");
    if (value.trim()) next.set("q", value.trim());
    else next.delete("q");
    next.delete("page");
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  };

  const filteredCards = useMemo(
    () => cards.filter((card) => WalletService.matchesQuery(card, deferredQuery)),
    [cards, deferredQuery],
  );
  const vaultContext = useCallback(() => {
    const token = vaultOwnerToken && getVaultOwnerTokenRef.current();
    if (authBlocked || vaultEpoch !== snapshotVaultSessionEpoch() || !userId || !vaultKey || !token) return null;
    return { userId, vaultKey, vaultOwnerToken: token };
  }, [userId, vaultKey, vaultOwnerToken, authBlocked, vaultEpoch]);
  useEffect(() => {
    const ownerId = profileVisit.ownerId;
    if (!ownerId || !profileVisit.authorized) {
      setLoadedProfile(null);
      return;
    }
    let cancelled = false;
    let requestSequence = 0;
    let loading = false;
    const recoveryAttempts = new Set<number | null>();
    const load = async () => {
      if (cancelled || loading || document.visibilityState === "hidden") return;
      const sequence = ++requestSequence;
      const token = getVaultOwnerTokenRef.current();
      if (!token) {
        if (!cancelled && profileVisitRef.current === profileVisit) setLoadedProfile(null);
        return;
      }
      const isCurrent = () =>
        !cancelled && sequence === requestSequence &&
        profileVisitRef.current === profileVisit &&
        isVaultSessionEpochCurrent(profileVisit.epoch) &&
        activeOwnerIdRef.current === ownerId &&
        getVaultOwnerTokenRef.current() === token;
      loading = true;
      try {
        const state = await WalletCardService.getCard({ userId: ownerId, vaultOwnerToken: token });
        if (!isCurrent()) return;
        const payloadName = state.card?.cardPayload.full_name?.trim() || null;
        setLoadedProfile({
          visit: profileVisit,
          profile: {
            ownerId,
            displayName: payloadName || state.card?.displayName?.trim() || fallbackName,
            shareUrl: state.card?.status === "active" ? state.shareUrl : null,
            cardPayload: state.card?.cardPayload ?? null,
            memberSince: user?.metadata?.creationTime,
            walletId: state.card?.passSerial,
            shareToken: WalletCardService.readShareLink(ownerId, state.card)?.shareToken ?? null,
          },
        });
        if (state.card && state.card.status !== "revoked" && !WalletCardService.readShareLink(ownerId, state.card)) {
          const version = state.card.shareTokenVersion ?? null;
          if (!recoveryAttempts.has(version) && isCurrent()) {
            recoveryAttempts.add(version);
            const recovered = await WalletCardService.ensureCard({ userId: ownerId, vaultOwnerToken: token });
            if (!isCurrent()) return;
            const link = WalletCardService.readShareLink(ownerId, recovered.card);
            setLoadedProfile({
              visit: profileVisit,
              profile: {
                ownerId,
                displayName: recovered.card.cardPayload.full_name?.trim() || recovered.card.displayName?.trim() || fallbackName,
                shareUrl: recovered.card.status === "active" ? link?.shareUrl ?? null : null,
                cardPayload: recovered.card.cardPayload,
                memberSince: user?.metadata?.creationTime,
                walletId: recovered.card.passSerial,
                shareToken: link?.shareToken ?? null,
              },
            });
          }
        }
      } catch { /* Retain this visit's confirmed snapshot during a transient outage. */ }
      finally { loading = false; }
    };
    void load();
    const timer = window.setInterval(load, 15000);
    const refreshVisible = () => void load();
    const unsubscribe = WalletCardService.subscribe(ownerId, refreshVisible);
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unsubscribe();
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [profileVisit, fallbackName, user?.metadata?.creationTime]);
  const [referralState, setReferralState] = useState<{ visit: typeof profileVisit; summary: ReferralSummary } | null>(null);
  const [referralErrorVisit, setReferralErrorVisit] = useState<typeof profileVisit | null>(null);
  const referralReadRevision = useRef(0);
  const loadReferral = useCallback(async () => {
    if (!user || !userId) return;
    const visit = profileVisit;
    const revision = ++referralReadRevision.current;
    const isCurrent = () => profileVisitRef.current === visit &&
      activeOwnerIdRef.current === userId && revision === referralReadRevision.current;
    if (!isCurrent()) return;
    setReferralErrorVisit(null);
    try {
      const idToken = await user.getIdToken();
      if (!isCurrent()) return;
      const summary = await ReferralService.getSummary({ idToken });
      if (isCurrent()) setReferralState({ visit, summary });
    } catch {
      if (isCurrent()) setReferralErrorVisit(visit);
    }
  }, [user, userId, profileVisit]);
  const revokeReferral = useCallback(async (slug: string) => {
    const visit = profileVisit;
    const context = vaultContext();
    const revision = cardActionScopeRef.current.revision;
    const isCurrent = () => profileVisitRef.current === visit &&
      cardActionScopeRef.current.revision === revision && document.visibilityState !== "hidden" &&
      activeOwnerIdRef.current === context?.userId && getVaultOwnerTokenRef.current() === context?.vaultOwnerToken;
    if (!user || !context || !isCurrent()) throw new Error("Unlock your vault to revoke access.");
    const idToken = await user.getIdToken();
    if (!isCurrent()) throw new Error("Your session changed.");
    ++referralReadRevision.current;
    const summary = await ReferralService.rotateShareLink({ idToken, slug });
    if (!isCurrent()) throw new Error("Your session changed.");
    // Only the current visit may retire pre-mutation reads.
    ++referralReadRevision.current;
    setReferralState({ visit, summary });
    setReferralErrorVisit(null);
  }, [user, vaultContext, profileVisit]);
  useEffect(() => { void loadReferral(); }, [loadReferral]);
  const { connected: referralConnected } = useReferralStream(user, loadReferral);
  useEffect(() => {
    if (!user || referralConnected) return;
    const visible = () => { if (document.visibilityState !== "hidden") void loadReferral(); };
    const timer = window.setInterval(visible, 30000);
    window.addEventListener("focus", visible);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", visible); };
  }, [user, referralConnected, loadReferral]);
  const referralSummary = referralState?.visit === profileVisit ? referralState.summary : null;
  const walletIdentity = demoProfile ? { ...demoProfile, referralUrl: referralSummary?.link ?? null } : null;
  // Decryption is asynchronous; whether the vault is still open is re-read
  // from the latest render when it settles, never from the tap that began it.
  const vaultContextRef = useRef(vaultContext);
  vaultContextRef.current = vaultContext;
  useEffect(() => {
    setRemoveTarget(null);
  }, [renderedOwnerId, vaultKey, vaultEpoch, authBlocked]);

  const refresh = useCallback(
    async (options?: { quiet?: boolean }) => {
      if (!WalletService.isEnabled()) {
        dispatch({ type: "disabled" });
        return;
      }
      const readRevision = ++cardReadRevision.current;
      const context = vaultContext();
      if (!context) {
        dispatch({ type: "vault_unavailable" });
        return;
      }
      const previous = cardSnapshotRef.current;
      const retain = previous?.ownerId === context.userId && previous.epoch === snapshotVaultSessionEpoch();
      const warm = WalletPresentationResource.peek(context.userId);
      if (!retain && warm) {
        setCardSnapshot(presentationState(warm));
        dispatch({ type: "load_succeeded", cardIds: warm.rows.map(row => row.summary.cardId) });
      } else if (!retain && !options?.quiet) dispatch({ type: "load_started" });
      try {
        const captured = cardSnapshotRef.current;
        const snapshot = await WalletPresentationResource.load(context, { force: Boolean(options?.quiet), onCardsLoaded: preview => {
          if (readRevision !== cardReadRevision.current || activeOwnerIdRef.current !== context.userId || vaultContextRef.current()?.vaultKey !== context.vaultKey) return;
          setCardSnapshot(presentationState(preview));
          dispatch({ type: "load_succeeded", cardIds: preview.rows.map(row => row.summary.cardId) });
        }, onArtworkRejected: references => {
          if (activeOwnerIdRef.current !== context.userId || vaultContextRef.current()?.vaultKey !== context.vaultKey) return;
          setCardSnapshot(previous => {
            if (previous?.ownerId !== context.userId) return previous;
            const artworks = { ...previous.artworks };
            for (const reference of references) {
              const current = artworks[reference.cardId];
              if (current?.source === "catalog" && (current === captured?.artworks[reference.cardId] || (current.assetId === reference.assetId && current.digest === reference.digest))) artworks[reference.cardId] = { source: "neutral", version: 1 };
            }
            return { ...previous, artworks };
          });
        } });
        const presentations = snapshot.rows;
        const summaries = presentations.map((card) => card.summary);
        if (readRevision !== cardReadRevision.current || activeOwnerIdRef.current !== context.userId || vaultContextRef.current()?.vaultKey !== context.vaultKey) return;
        setCardSnapshot(presentationState(snapshot));
        dispatch({ type: "load_succeeded", cardIds: summaries.map((card) => card.cardId), quiet: Boolean(retain) });
      } catch {
        if (readRevision !== cardReadRevision.current || activeOwnerIdRef.current !== context.userId || vaultContextRef.current()?.vaultKey !== context.vaultKey) return;
        if (retain) return;
        dispatch({
          type: "load_failed",
          message: "Your cards could not be loaded. Please try again.",
        });
      }
    },
    [vaultContext],
  );

  useEffect(() => {
    void refresh();
    return subscribeToPkmDomainChanges(detail => {
      if (detail.domain === "wallet" && detail.userId === activeOwnerIdRef.current) void refresh({ quiet: true });
    });
  }, [refresh]);

  // Expiry belongs to the owner snapshot, independently of any request or
  // mutation. Adding/deleting a card cannot strand a stalled recheck's lease.
  useEffect(() => {
    const context = vaultContextRef.current(), expiry = cardSnapshot?.artworkExpiresAt;
    if (!context || expiry === undefined || cardSnapshot?.ownerId !== context.userId) return;
    const epoch = snapshotVaultSessionEpoch();
    const timer = window.setTimeout(() => {
      if (!isVaultSessionEpochCurrent(epoch) || activeOwnerIdRef.current !== context.userId || vaultContextRef.current()?.vaultKey !== context.vaultKey) return;
      setCardSnapshot(previous => previous?.ownerId === context.userId && previous.artworkExpiresAt === expiry ? {
        ...previous,
        pendingArtworkIds: new Set<string>(),
        artworks: Object.fromEntries(Object.entries(previous.artworks).map(([id, artwork]) => [id, artwork?.source === "catalog" ? { source: "neutral" as const, version: 1 as const } : artwork])),
      } : previous);
    }, Math.max(0, expiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [cardSnapshot?.ownerId, cardSnapshot?.artworkExpiresAt, renderedOwnerId, vaultKey, vaultOwnerToken]);

  // A display approval lasts at most one visible minute, only in this unlocked
  // owner snapshot. Refresh before it expires without blanking current pixels.
  useEffect(() => {
    let disposed = false, inFlight = false;
    const recheck = async () => {
      if (disposed || inFlight || document.visibilityState === "hidden") return;
      const before = cardSnapshotRef.current, context = vaultContextRef.current();
      if (!context || before?.ownerId !== context.userId) return;
      if (!before.cards.length) return;
      inFlight = true;
      // Cosmetic work cannot invalidate an authoritative card load or mutation.
      const revision = cardReadRevision.current;
      const isCurrent = () => !disposed && revision === cardReadRevision.current && cardSnapshotRef.current?.cards === before.cards && activeOwnerIdRef.current === context.userId && vaultContextRef.current()?.vaultKey === context.vaultKey;
      const hideExpiredArtwork = () => { if (isCurrent()) setCardSnapshot(previous => previous?.ownerId === context.userId ? {
        ...previous,
        pendingArtworkIds: new Set(previous.cards.filter(card => previous.artworks[card.cardId]?.source === "catalog" || (card.brand !== "other" && previous.artworks[card.cardId]?.source !== "photo")).map(card => card.cardId)),
        artworks: Object.fromEntries(Object.entries(previous.artworks).map(([id, artwork]) => [id, artwork?.source === "catalog" ? { source: "neutral" as const, version: 1 as const } : artwork])),
      } : previous); };
      const remainingApproval = before.artworkExpiresAt - Date.now();
      if (remainingApproval <= 0) hideExpiredArtwork();
      try {
        const refreshed = await WalletPresentationResource.load(context, { force: true, onArtworkRejected: references => {
          // A known denial takes effect immediately, even if another card's
          // image is still loading or the collection changed during this read.
          if (disposed || activeOwnerIdRef.current !== context.userId || vaultContextRef.current()?.vaultKey !== context.vaultKey) return;
          setCardSnapshot(previous => previous?.ownerId === context.userId ? rejectPresentationArtwork(previous, before, references) : previous);
        } });
        if (!isCurrent()) return;
        setCardSnapshot(previous => previous?.ownerId === context.userId ? { ...previous, pendingArtworkIds: new Set(refreshed.pendingArtworkIds ?? []), artworkExpiresAt: refreshed.artworkExpiresAt, artworks: Object.fromEntries(refreshed.rows.map(row => [row.summary.cardId, row.artwork])) } : previous);
      } catch {
        // A transport failure cannot renew approval. The independent deadline
        // still removes expired pixels; known denials above remove them sooner.
        if (before.artworkExpiresAt <= Date.now()) hideExpiredArtwork();
        if (isCurrent()) setCardSnapshot(previous => previous?.ownerId === context.userId ? { ...previous, pendingArtworkIds: new Set<string>() } : previous);
      }
      finally { inFlight = false; }
    };
    const resume = () => void recheck();
    if (consumedArtworkRetryRevision.current !== artworkRetryRevision) {
      consumedArtworkRetryRevision.current = artworkRetryRevision;
      resume();
    }
    const timer = window.setInterval(resume, 45_000);
    if (cardSnapshotRef.current && cardSnapshotRef.current.artworkExpiresAt - Date.now() <= 45_000) resume();
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => { disposed = true; window.clearInterval(timer); window.removeEventListener("focus", resume); document.removeEventListener("visibilitychange", resume); };
  }, [renderedOwnerId, vaultKey, vaultOwnerToken, artworkRetryRevision]);

  useEffect(() => {
    if (introductionOpen || !renderedOwnerId || view.kind !== "list") return;
    const staged = takeReservedOfferPrefill({
      ownerUserId: renderedOwnerId,
      ownerFeature: "wallet",
      kind: "wallet_card",
    });
    if (!staged) return;
    setOfferNickname(staged.nickname);
    dispatch({ type: "open_add" });
  }, [introductionOpen, renderedOwnerId, view.kind]);
  // "Add this card to Wallet" from a Secrets card: open the add form with the
  // number decrypted from the vault. The owner still commits it here.
  useEffect(() => {
    if (introductionOpen || view.kind !== "list" || filing) return;
    const offer = peekSecretOffer({ ownerUserId: userId, fileTo: "wallet" });
    const context = vaultContext();
    if (!offer || !context) return;
    let active = true;
    void SecretsVaultService.revealSecret({ ...context, secretId: offer.secretId })
      .then((value) => {
        if (!active) return;
        if (!value) {
          clearSecretOffer();
          return;
        }
        setFiling({ secretId: offer.secretId, pan: value });
        dispatch({ type: "open_add" });
      })
      .catch(() => clearSecretOffer());
    return () => {
      active = false;
    };
  }, [introductionOpen, filing, userId, vaultContext, view.kind]);

  const focusedCardId = focusedCardIdOf(view);
  const focusedCard = cards.find((card) => card.cardId === selectedDeckCardId) ?? cards[0] ?? null;
  const cardActionScopeRef = useRef({
    ownerId: renderedOwnerId,
    vaultKey,
    tab: activeTab,
    cardId: focusedCard?.cardId,
    focusedId: focusedCardId,
    revision: 0,
  });
  const previousScope = cardActionScopeRef.current;
  if (previousScope.ownerId !== renderedOwnerId || previousScope.vaultKey !== vaultKey ||
      previousScope.tab !== activeTab || previousScope.cardId !== focusedCard?.cardId ||
      previousScope.focusedId !== focusedCardId) {
    cardActionScopeRef.current = {
      ownerId: renderedOwnerId, vaultKey, tab: activeTab, cardId: focusedCard?.cardId,
      focusedId: focusedCardId,
      revision: previousScope.revision + 1,
    };
  }
  const numberScopeRevision = cardActionScopeRef.current.revision;
  // History belongs to the unlocked owner session, independent of card/tab selection.
  const historyVisibilityRevision = useRef(0);
  const getHistoryContext = useCallback((_cardId: string) => {
    const context = vaultContext();
    const epoch = snapshotVaultSessionEpoch();
    const visibilityRevision = historyVisibilityRevision.current;
    const isCurrent = () => {
      const current = vaultContextRef.current();
      return Boolean(context && current?.userId === context.userId && current.vaultKey === context.vaultKey &&
        current.vaultOwnerToken === context.vaultOwnerToken && isVaultSessionEpochCurrent(epoch) &&
        historyVisibilityRevision.current === visibilityRevision && document.visibilityState !== "hidden");
    };
    if (!context || !isCurrent()) return null;
    return { ...context, isCurrent, getIdToken: async () => {
      if (!isCurrent() || activeOwnerIdRef.current !== context.userId || !sharingUserRef.current) throw new Error("Wallet changed.");
      return sharingUserRef.current.getIdToken();
    } };
  }, [vaultContext]);
  const getCardShareContext = useCallback((cardId: string) => {
    const context = vaultContextRef.current();
    const revision = cardActionScopeRef.current.revision;
    const isCurrent = () => {
      const current = vaultContextRef.current();
      const scope = cardActionScopeRef.current;
      return Boolean(context && current?.userId === context.userId && current.vaultKey === context.vaultKey &&
        current.vaultOwnerToken === context.vaultOwnerToken && scope.revision === revision && scope.tab === "cards" &&
        scope.focusedId === cardId && scope.cardId === cardId && document.visibilityState !== "hidden");
    };
    if (!context || !isCurrent()) return null;
    return { ...context, isCurrent, getIdToken: async () => {
      if (!isCurrent() || activeOwnerIdRef.current !== context.userId || !sharingUserRef.current) throw new Error("Wallet changed.");
      return sharingUserRef.current.getIdToken();
    } };
  }, []);
  useEffect(() => {
    const invalidateCopy = () => {
      if (document.visibilityState === "hidden") {
        cardActionScopeRef.current.revision += 1;
        historyVisibilityRevision.current += 1;
      }
    };
    document.addEventListener("visibilitychange", invalidateCopy);
    return () => {
      cardActionScopeRef.current.revision += 1;
      historyVisibilityRevision.current += 1;
      document.removeEventListener("visibilitychange", invalidateCopy);
    };
  }, []);

  const numberScope = useMemo(() => ({ visit: profileVisit, revision: numberScopeRevision }), [profileVisit, numberScopeRevision]);
  const ownerNumber = useWalletCardNumber({ card: focusedCard,
    active: ready && activeTab === "cards" && focusedCardId === focusedCard?.cardId && selectedDeckCardId === focusedCardId,
    scope: numberScope, getContext: getCardShareContext });

  const readSecurityCode = async (cardId: string): Promise<string | undefined> => {
    const context = getCardShareContext(cardId);
    const epoch = snapshotVaultSessionEpoch();
    if (!context?.isCurrent()) throw new DOMException("Wallet changed", "AbortError");
    const code = await WalletService.getCardSecurityCode({ userId: context.userId, vaultKey: context.vaultKey, vaultOwnerToken: context.vaultOwnerToken, cardId });
    if (!context.isCurrent() || !isVaultSessionEpochCurrent(epoch)) throw new DOMException("Wallet changed", "AbortError");
    return code;
  };

  const copyCardNumber = async (cardId: string): Promise<boolean> => {
    const context = vaultContextRef.current();
    const revision = cardActionScopeRef.current.revision;
    const isCurrent = () => {
      const current = vaultContextRef.current();
      const scope = cardActionScopeRef.current;
      return context && current?.userId === context.userId && current.vaultKey === context.vaultKey &&
        current.vaultOwnerToken === context.vaultOwnerToken && scope.revision === revision &&
        scope.tab === "cards" && scope.focusedId === cardId && scope.cardId === cardId &&
        document.visibilityState !== "hidden";
    };
    if (!context || !isCurrent()) return false;
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText && !clipboard?.write) throw new Error("Card copy unavailable");
    // Copy remains an explicit action with its own owner/surface validity check.
    const readNumber = async () => {
      const saved = await WalletService.getCard({ ...context, cardId });
      if (!isCurrent() || !saved?.secrets.pan) throw new Error("Card copy unavailable");
      return saved.secrets.pan;
    };
    try {
      if (clipboard.write && typeof ClipboardItem === "function") {
        // Start the write inside the click gesture. WebKit accepts the locally
        // decrypted value through the item's promise after that gesture ends.
        const data = readNumber().then(pan => new Blob([pan], { type: "text/plain" }));
        void data.catch(() => {}); // A denied write may never consume the item.
        await clipboard.write([new ClipboardItem({ "text/plain": data })]);
      } else {
        const pan = await readNumber();
        if (!isCurrent()) return false;
        await clipboard.writeText(pan);
      }
      return Boolean(isCurrent());
    } catch (error) {
      if (!isCurrent()) return false;
      throw error;
    }
  };

  const requestRemove = (card: WalletCardSummary) => {
    const context = vaultContextRef.current();
    if (context && !busyCardId && !removalRef.current) setRemoveTarget({ card, context });
  };
  const selectCard = (cardId: string) => {
    // Clearing a search also unfocuses the old card; focus the chosen result last.
    if (searchValue) updateSearch("");
    setSearchOpen(false);
    setSelectedDeckCardId(cardId);
    dispatch({ type: "unfocus" });
    if (!isAgentWalletCard(cardId)) dispatch({ type: "focus", cardId });
  };

  const removeCard = async (cardId: string, context: NonNullable<ReturnType<typeof vaultContext>>, operation: NonNullable<typeof pendingRemoval>) => {
    const isCurrent = () => removalRef.current === operation && profileVisitRef.current === operation.visit &&
      isVaultSessionEpochCurrent(operation.visit.epoch) && vaultContextRef.current()?.vaultOwnerToken === context.vaultOwnerToken;
    try {
      try {
        await WalletService.deleteCard({
          ...context,
          cardId,
          surface: "web",
          source: "one_wallet_remove",
        });
        if (isCurrent()) {
          trackEvent("one_wallet_action", { route_id: "one_wallet", action: "card_deleted", result: "success" });
        }
      } catch (error) {
        if (isCurrent()) {
          trackEvent("one_wallet_action", { route_id: "one_wallet", action: "card_deleted", result: "error" });
        }
        throw error;
      }
      if (!isCurrent()) return;
      cardReadRevision.current += 1;
      setCardSnapshot(previous => removeCardPresentation(previous, context.userId, operation.visit.epoch, cardId));
      // The write is confirmed; refreshing artwork must not prolong removal.
      void refresh({ quiet: true });
    } finally {
      if (isCurrent()) { removalRef.current = null; setPendingRemoval(null); }
    }
  };

  const confirmRemove = (confirmedTarget = removeTarget) => {
    const target = confirmedTarget;
    setRemoveTarget(null);
    if (!target || removalRef.current) return;
    const current = vaultContextRef.current();
    if (!current || current.userId !== target.context.userId || current.vaultKey !== target.context.vaultKey) return;
    const operation: NonNullable<typeof pendingRemoval> = { cardId: target.card.cardId, visit: profileVisitRef.current };
    removalRef.current = operation; setPendingRemoval(operation);
    cardReadRevision.current += 1;
    cardActionScopeRef.current.revision += 1;
    setSelectedDeckCardId(null); dispatch({ type: "unfocus" });
    const handle = withNativeFeedbackScope("workspace", () => morphyToast.promise(removeCard(target.card.cardId, current, operation), {
      isCurrent: () => activeOwnerIdRef.current === current.userId && profileVisitRef.current === operation.visit && isVaultSessionEpochCurrent(operation.visit.epoch) && vaultContextRef.current()?.vaultOwnerToken === current.vaultOwnerToken,
      loading: "Removing card…",
      success: "Card removed.",
      error: "The card could not be removed.",
    }))?.valueOf(); // Sonner boxes promise handles; dismissal needs the primitive ID.
    if (typeof handle === "string" || typeof handle === "number") operation.toastId = handle;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('[role="dialog"]'))) return;
    if (event.key === "Escape" && focusedCardId && !removeTarget) {
      dispatch({ type: "unfocus" });
    }
  };

  const hasCards = ready && cards.length > 0;
  const showSearch = hasCards && activeTab === "cards";
  const collectionTab = nativeWallet && activeTab === "add" ? "cards" : activeTab;

  const executeSave = async (job: WalletSaveJob) => {
    const { context, card } = job;
    const isCurrent = () => saveJob.current === job && activeOwnerIdRef.current === context.userId &&
      isVaultSessionEpochCurrent(job.epoch) && vaultContextRef.current()?.vaultKey === context.vaultKey &&
      vaultContextRef.current()?.vaultOwnerToken === context.vaultOwnerToken;
    if (job.running || !isCurrent()) return;
    job.running = true;
    setPendingSave({ ownerId: context.userId, epoch: job.epoch, last4: card.pan.replace(/\D/g, "").slice(-4), status: "saving" });
    try {
      let retryArtwork = false;
      const saved = await WalletService.addCard({
        ...context,
        card,
        surface: "web",
        source: "one_wallet_add",
        reserveCardId: async () => {
          let registered: string | null = null;
          try {
            const token = await job.getIdToken();
            if (!isCurrent()) throw new Error("Wallet changed.");
            registered = (await WalletCardAccessService.reserve(token, context.vaultOwnerToken, card.draftId || crypto.randomUUID())).cardId;
          } catch { /* A backend rollout must not prevent saving an unverified card. */ }
          if (!isCurrent()) throw new Error("Wallet changed.");
          return registered;
        },
      });
      if (!isCurrent()) return;
      // A list request begun before this receipt cannot remove the new card.
      cardReadRevision.current += 1;
      const priorSnapshot = cardSnapshotRef.current;
      const retryExpired = priorSnapshot?.ownerId === context.userId && priorSnapshot.cards.length > 0 && priorSnapshot.artworkExpiresAt <= Date.now();
      setCardSnapshot(previous => mergeSavedCard(previous, context.userId, snapshotVaultSessionEpoch(), saved));
      retryArtwork = !saved.artwork || saved.artwork.source === "neutral" || retryExpired;
      if (activeOwnerIdRef.current === context.userId) {
        trackEvent("one_wallet_action", { route_id: "one_wallet", action: "card_added", result: "success" });
      }
      if (!isCurrent()) return;
      setFormRevision(revision => revision + 1);
      if (retryArtwork) setArtworkRetryRevision(revision => revision + 1);
      setOfferNickname(null);
      if (job.secretId) {
        clearSecretOffer();
        void SecretsVaultService.markFiled({ ...context, secretId: job.secretId, filedTo: "wallet" }).catch(() => undefined);
        setFiling(null);
      }
      saveJob.current = null; setPendingSave(null);
      withNativeFeedbackScope("workspace", () => morphyToast.success("Card saved."));
    } catch {
      if (isCurrent()) {
        trackEvent("one_wallet_action", { route_id: "one_wallet", action: "card_added", result: "error" });
        setPendingSave({ ownerId: context.userId, epoch: job.epoch, last4: card.pan.replace(/\D/g, "").slice(-4), status: "failed" });
      }
    } finally {
      job.running = false;
    }
  };
  const beginSave = async (card: WalletCardInput) => {
    const context = vaultContextRef.current();
    if (!context || !user) throw new Error("Unlock your vault to save a card.");
    if (saveJob.current) return;
    const job: WalletSaveJob = { context, card, epoch: snapshotVaultSessionEpoch(), running: false, getIdToken: () => user.getIdToken(), secretId: filing?.secretId };
    saveJob.current = job;
    tabHistory.current = []; activeTabCursor.current = "cards";
    setSelectedDeckCardId(null); setTab("cards");
    dispatch({ type: "close_add" }); dispatch({ type: "unfocus" });
    // The form can retire now; this owner-scoped operation keeps its stable draft.
    void executeSave(job);
  };
  const currentSave = pendingSave?.ownerId === renderedOwnerId && pendingSave.epoch === vaultEpoch &&
    saveJob.current?.context.vaultKey === vaultKey ? pendingSave : null;
  const pendingCard = currentSave ? <article className={browserStyles.cardTile} ref={pendingCardRef} tabIndex={-1} data-testid="wallet-pending-save" aria-label={currentSave.status === "saving" ? "Saving card" : "Save not confirmed"}>
    {currentSave.status === "saving" ? <Skeleton className="aspect-[85.6/53.98] w-full rounded-2xl" /> : <div aria-hidden="true" className="aspect-[85.6/53.98] w-full rounded-2xl border border-border bg-muted" />}
    <div className="space-y-3 pt-3">
      <p role={currentSave.status === "saving" ? "status" : "alert"} className="text-sm font-medium">{currentSave.status === "saving" ? "Saving card…" : "Save not confirmed"} · •••• {currentSave.last4}</p>
      {currentSave.status === "failed" ? <><p className="text-sm text-muted-foreground">Retry to check the same save.</p><div className="flex gap-2"><Button size="compact" onClick={() => { const job = saveJob.current; if (job) void executeSave(job); }}>Retry save</Button><Button variant="ghost" size="compact" onClick={() => { saveJob.current = null; setPendingSave(null); clearSecretOffer(); setFiling(null); setOfferNickname(null); }}>Dismiss</Button></div></> : null}
    </div>
  </article> : null;

  const cardDetails = (
    <>
  {view.kind === "list" && focusedCard ? (
    <div
      data-testid="one-wallet-card-actions"
    >
      <WalletSavedCardSharing compact key={`${renderedOwnerId}:${numberScopeRevision}:${focusedCard.cardId}`} card={focusedCard} getContext={getCardShareContext} disabled={Boolean(busyCardId)} />
      <WalletSavedCardDetails
        key={focusedCard.cardId}
        card={focusedCard}
        name={cardholderNames[focusedCard.cardId]}
        pan={ownerNumber.pan} numberFailed={ownerNumber.failed} onRetryNumber={ownerNumber.retry}
        onCopyCardNumber={() => copyCardNumber(focusedCard.cardId)}
        onReadSecurityCode={() => readSecurityCode(focusedCard.cardId)}
        securityCodeScope={`${renderedOwnerId}:${numberScopeRevision}`}
        active={activeTab === "cards" && ready}
        onRemove={() => requestRemove(focusedCard)}
        disabled={Boolean(busyCardId)}
      />


    </div>
  ) : null}

  {view.kind === "reveal" ? (
    <div className="motion-step-enter">
      <SecureCardReveal
        summary={view.summary}
        secrets={view.secrets}
        showFace={false}
        onHide={() => dispatch({ type: "hide" })}
      />
    </div>
  ) : null}
    </>
  );

  const removeTitle = removeTarget
    ? removeTarget.card.nickname || `${cardNetworkLabel(removeTarget.card.brand)} ending ${removeTarget.card.last4}`
    : "";
  const nativeWalletActive = nativeWallet && !introductionOpen && ready && !(searchOpen && deferredQuery) && Boolean(renderedOwnerId);

  return (
    <>
    <AppPageShell
      as="div"
      width="agent"
      headerContentSpacing="compact"
      fitContent
      data-one-type-scale="16-14-12"
      className="relative isolate [--app-page-content-bottom-gap:0px]"
    >
      <AppPageContentRegion className="min-w-0 space-y-4 overflow-x-clip">
        <div
          className={cn(WALLET_COLUMN, presentationStyles.walletSurface)}
          data-wallet-hub
          data-top-extension-tight={!introductionOpen && !nativeWorkspaceOwnsWalletSurface ? "true" : undefined}
          data-testid="one-wallet-workspace"
          data-view={view.kind}
          onKeyDown={onKeyDown}
        >
          <NativeTestBeacon
            routeId="/one/wallet"
            marker="native-route-one-wallet"
            authState={
              authLoading ? "pending" : user ? "authenticated" : "anonymous"
            }
            dataState={
              view.kind === "loading" || introductionLoading
                ? "loading"
                : view.kind === "error"
                  ? "error"
                  : view.kind === "disabled" || view.kind === "locked"
                    ? "unavailable-valid"
                    : view.kind === "list" && cards.length === 0
                      ? "empty-valid"
                      : "loaded"
            }
          />

          {introductionOpen ? (
            introductionLoading ? <WalletCollectionSkeleton owned /> :
            <WalletIntroduction loading={introductionSaving} onConnect={() => void completeIntroduction()} />
          ) : <>
          {!nativeWorkspaceOwnsWalletSurface ? (
            <TopBarRouteExtension width="agent" className="pb-0">
              <div data-top-chrome-collapse-consumer="">
                <TopShellTabs
                  tabSet={{
                    id: "wallet",
                    label: "Wallet",
                    queryParam: "view",
                    activeValue: collectionTab,
                    tabs: walletTabs.map((option) => ({ ...option, href: pathname })),
                  }}
                  onValueChange={selectTab}
                  disabled={!ready}
                />
              </div>
            </TopBarRouteExtension>
          ) : null}
          {nativeWallet ? (
            <div
              className="mb-3"
              aria-hidden={nativeWorkspaceOwnsWalletSurface}
              inert={nativeWorkspaceOwnsWalletSurface}
              style={nativeWorkspaceOwnsWalletSurface ? { visibility: "hidden" } : undefined}
            >
              <div className={workspaceStyles.actions}>
                <span className={workspaceStyles.collectionCount}>{ready ? `${cards.length} ${cards.length === 1 ? "payment card" : "payment cards"}` : "Your cards"}</span>
                <div className="flex items-center gap-2">
                  <Button ref={walletAccessTrigger} variant="ghost" size="compact" disabled={!ready} onClick={() => setWalletAccessOpen(true)} aria-label="Wallet access" className={workspaceStyles.accessButton}><ShieldCheck aria-hidden="true" className="size-4" /><span>Wallet access</span></Button>
                  <Button ref={addTrigger} size="compact" disabled={!ready || Boolean(currentSave)} onClick={() => selectTab("add")} aria-label="Add a card" data-testid="one-wallet-add"><Plus aria-hidden="true" className="size-4" />Add card</Button>
                </div>
              </div>
            </div>
          ) : null}
          <div
            aria-hidden={nativeWorkspaceOwnsWalletSurface}
            inert={nativeWorkspaceOwnsWalletSurface}
            style={nativeWorkspaceOwnsWalletSurface ? { visibility: "hidden" } : undefined}
            data-native-wallet-web-surface={nativeWorkspaceOwnsWalletSurface ? "hidden" : "visible"}
          >
          <SwipeViews
            disabled={!ready || (nativeWallet && activeTab === "add")}
            options={walletTabs}
            tabSetId="wallet"
            activeValue={collectionTab}
            onSelectionChange={selectTab}
            panelInset="page"
            viewportMinHeight="fill"
            heightMode="active"
            holdHeightDuringTransition={false}
          >
          <div className={WALLET_TAB_PANEL}>
          {view.kind === "disabled" ? (
            <p className={TYPOGRAPHY_CLASSNAMES.helperText}>Wallet is not available here yet.</p>
          ) : null}

          {view.kind === "loading" ? <WalletCollectionSkeleton owned /> : null}

          {view.kind === "locked" ? (
            <div className="flex flex-col items-center gap-6" data-testid="one-wallet-locked">
              <CardSlot variant="outline">
                <Lock aria-hidden="true" className="size-10 text-muted-foreground" />
              </CardSlot>
              <StateMessage
                title="Your wallet is locked"
                body="Unlock your vault to see your cards."
              />
              <Button
                size="prominent"
                className="w-full"
                onClick={() => setUnlockOpen(true)}
                data-testid="one-wallet-unlock"
              >
                Unlock
              </Button>
            </div>
          ) : null}

          {view.kind === "error" ? (
            <div className="flex flex-col items-center gap-4" data-testid="one-wallet-error">
              <StateMessage title="Your cards did not open" body={view.message} />
              <Button variant="secondary" size="compact" className={presentationStyles.quietAction} onClick={() => void refresh()}>
                Try again
              </Button>
            </div>
          ) : null}

          {showSearch ? (
            <div className="relative w-full">
              <ProfilePaneSearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2"
              />
              <Input
                value={searchValue}
                onChange={(event) => updateSearch(event.target.value)}
                aria-label="Search cards"
                placeholder="Search your cards"
                className="pl-10"
                data-testid="one-wallet-search"
              />
            </div>
          ) : null}

          {hasCards && filteredCards.length === 0 ? (
            <p className={cn(TYPOGRAPHY_CLASSNAMES.helperText, "text-center")} data-testid="one-wallet-no-match">
              No cards match that search.
            </p>
          ) : null}

          {hasCards && searchOpen && deferredQuery ? <ul className="w-full space-y-2" aria-label="Card search results">{filteredCards.map((card) => <li key={card.cardId}><Button variant="secondary" size="standard" className="w-full justify-start" onClick={() => selectCard(card.cardId)}>{card.nickname || cardNetworkLabel(card.brand)} · {cardNetworkLabel(card.brand)} ending {card.last4}</Button></li>)}</ul> : null}
          {ready && !(searchOpen && deferredQuery) && !nativeWorkspaceOwnsWalletSurface ? (
            <WalletCardBrowser dockHost={cardDockHost} demoProfile={walletIdentity} referralSummary={referralSummary} referralError={referralErrorVisit === profileVisit} onRetryReferral={() => void loadReferral()} onRevokeReferral={revokeReferral} ownerId={renderedOwnerId || undefined}
              key={renderedOwnerId}
              cards={cards}
              pendingCard={pendingCard}
              addDisabled={Boolean(currentSave)}
              cardholderNames={cardholderNames}
              selectedNumber={ownerNumber.pan} numberFailed={ownerNumber.failed} onRetryNumber={ownerNumber.retry}
              artworks={artworks}
              pendingArtworkIds={ownedSnapshot?.pendingArtworkIds}
              selectedCardId={selectedDeckCardId}
              onSelect={selectCard}
              onOverview={() => { selectTab("cards"); cardActionScopeRef.current.revision += 1; setSelectedDeckCardId(null); dispatch({ type: "unfocus" }); }}
              activeTab={activeTab === "sharing" ? "sharing" : "cards"}
              sharedHistory={nativeSharedHistory}
              onAdd={() => selectTab("add")}
              onSharing={() => selectTab("sharing")}
              details={cardDetails}
              active={activeTab === "cards"}
              onRemove={requestRemove}
              busyCardId={busyCardId}
              disabled={Boolean(busyCardId)}
            />
          ) : null}
          </div>
          {!nativeWallet ? <div className={WALLET_TAB_PANEL}>
            {ready && activeTab === "add" ? <div className="w-full pb-4">
              <SecureCardAddForm
                key={`${renderedOwnerId}:${filing?.secretId ?? "new"}:${offerNickname ?? ""}:${formRevision}`}
                backRoute={ROUTES.ONE_WALLET} collectSecurityCode showIntroduction={false}
                getNetworkContext={vaultContext} scanInToolbar active
                initialNickname={offerNickname ?? undefined} initialPan={filing?.pan}
                onSubmit={beginSave} onCancel={returnToWalletView}
              />
            </div> : null}
          </div> : null}
          <div className={WALLET_TAB_PANEL} data-testid="one-wallet-sharing">
            {!nativeWallet && ready ? <WalletSharing key={renderedOwnerId} cards={cards} profile={walletIdentity} active={activeTab === "sharing"} getHistoryContext={getHistoryContext} /> : null}
            {nativeWallet && ready && renderedOwnerId ? <WalletSharingHistory key={renderedOwnerId} ownerId={renderedOwnerId} active={activeTab === "sharing"} direction="received" presentation="cards" getContext={getHistoryContext}
              nativePresentation={nativeWorkspaceOwnsWalletSurface} onNativeProjection={setNativeSharedHistory} /> : null}
          </div>
          </SwipeViews>
          </div>
          {nativeWallet && ready ? <AdaptiveWalletCardForm
            key={`${renderedOwnerId}:${filing?.secretId ?? "new"}:${offerNickname ?? ""}:${formRevision}`}
            open={activeTab === "add"} ownerId={renderedOwnerId ?? ""}
            onReturnFocus={() => (saveJob.current ? pendingCardRef.current : addTrigger.current)?.focus({ preventScroll: true })}
            backRoute={ROUTES.ONE_WALLET} collectSecurityCode showIntroduction={false}
            getNetworkContext={vaultContext} inSheet scanInToolbar
            initialNickname={offerNickname ?? undefined} initialPan={filing?.pan}
            onSubmit={beginSave} onCancel={returnToWalletView}
            onNativeFallback={walletPresentation.retireForWeb}
          /> : null}
          <SettingsDetailPanel open={nativeWallet && ready && walletAccessOpen} onOpenChange={setWalletAccessOpen} title="Wallet access" description="Manage Wallet-wide permissions and sharing history."
            surfaceClassName={`${presentationStyles.walletPortal} ${presentationStyles.walletDialog}`} desktopMaxWidth="720px" desktopMaxWidthClassName="sm:!max-w-[720px]"
            onCloseAutoFocus={event => { event.preventDefault(); walletAccessTrigger.current?.focus({ preventScroll: true }); }}>
            {ready ? <div data-one-type-scale="16-14-12" className="contents"><WalletSharing key={renderedOwnerId} cards={cards} profile={walletIdentity} active={walletAccessOpen} getHistoryContext={getHistoryContext} receivedHistory={false} /></div> : null}
          </SettingsDetailPanel>
          </>}
        </div>

        <AlertDialog
          open={Boolean(removeTarget)}
          onOpenChange={(open) => {
            if (!open) setRemoveTarget(null);
          }}
        >
          <TaskAlertDialogContent taskSize="confirm" data-one-type-scale="16-14-12" className={presentationStyles.walletDialog} data-testid="one-wallet-remove-confirm">
            <AlertDialogHeader>
              <AlertDialogTitle>Remove {removeTitle}?</AlertDialogTitle>
              <AlertDialogDescription>
                This removes the card and its details from your vault on every device. You can add it again later.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel size="action" data-testid="one-wallet-remove-cancel">Keep card</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                size="flow"
                onClick={() => confirmRemove()}
                data-testid="one-wallet-remove-confirm-action"
              >
                Remove card
              </AlertDialogAction>
            </AlertDialogFooter>
          </TaskAlertDialogContent>
        </AlertDialog>

        {ready && !introductionOpen && vaultKey && vaultOwnerToken && cardRequestId ? <WalletCardRequestReview key={`${renderedOwnerId}:${cardRequestId}`} requestId={cardRequestId} cards={cards} getContext={getHistoryContext} onClose={closeCardRequest} /> : null}
        {user && unlockOpen ? (
          <VaultUnlockDialog
            user={user}
            open={unlockOpen}
            onOpenChange={setUnlockOpen}
            onSuccess={() => setUnlockOpen(false)}
            title="Unlock your wallet"
            description="Enter your vault password to see your cards."
            allowVaultCreation={false}
          />
        ) : null}
      </AppPageContentRegion>
      <div ref={setCardDockHost} hidden={introductionOpen || !ready || activeTab !== "cards" || Boolean(searchOpen && deferredQuery)} className={cn(browserStyles.dockHost, "sticky bottom-0 z-20 mx-auto h-0 w-full overflow-hidden bg-transparent p-0")} data-testid="wallet-card-dock-host" />
    </AppPageShell>
    {nativeWalletActive ? (
      <NativeWalletBrowser
        key={renderedOwnerId}
        dockHost={cardDockHost}
        demoProfile={walletIdentity}
        referralSummary={referralSummary}
        referralError={referralErrorVisit === profileVisit}
        onRetryReferral={() => void loadReferral()}
        onRevokeReferral={revokeReferral}
        ownerId={renderedOwnerId || undefined}
        cards={cards}
        pendingCard={pendingCard}
        nativePending={currentSave ? {
          label: `${currentSave.status === "saving" ? "Saving card…" : "Save not confirmed"} · •••• ${currentSave.last4}`,
          ...(currentSave.status === "failed" ? {
            retry: () => { const job = saveJob.current; if (job) void executeSave(job); },
            dismiss: () => { saveJob.current = null; setPendingSave(null); clearSecretOffer(); setFiling(null); setOfferNickname(null); },
          } : {}),
        } : undefined}
        nativeHistoryContext={getHistoryContext}
        addDisabled={Boolean(currentSave)}
        cardholderNames={cardholderNames}
        selectedNumber={ownerNumber.pan}
        numberFailed={ownerNumber.failed}
        onRetryNumber={ownerNumber.retry}
        artworks={artworks}
        pendingArtworkIds={ownedSnapshot?.pendingArtworkIds}
        selectedCardId={selectedDeckCardId}
        onSelect={selectCard}
        onOverview={() => { selectTab("cards"); cardActionScopeRef.current.revision += 1; setSelectedDeckCardId(null); dispatch({ type: "unfocus" }); }}
        activeTab={activeTab === "sharing" ? "sharing" : "cards"}
        sharedHistory={nativeSharedHistory}
        onAdd={() => selectTab("add")}
        nativeAddPresented={activeTab === "add"}
        presentationOwner={walletPresentation.owner}
        nativeOperations={{
          copyNumber: copyCardNumber,
          readSecurityCode,
          getShareContext: getCardShareContext,
          removeConfirmed: (card) => {
            const context = vaultContextRef.current();
            if (context && !busyCardId && !removalRef.current) confirmRemove({ card, context });
          },
        }}
        onSharing={() => selectTab("sharing")}
        details={cardDetails}
        active={activeTab === "cards" || activeTab === "sharing"}
        onRemove={requestRemove}
        busyCardId={busyCardId}
        disabled={Boolean(busyCardId)}
        renderFallback={() => null}
      />
    ) : null}
    </>
  );
}
