import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { CacheService } from "@/lib/services/cache-service";
import { validNativeWorkspace, type NativeWorkspaceProjection } from "@/lib/capacitor/native-workspace";
import type { NativeWorkspacePresentationOwner } from "@/lib/capacitor/native-workspace-presence";
import type { WalletPanelProjection } from "@/components/wallet/native-wallet-payment-panel";
import type { CardSharingHistoryItem } from "@/lib/services/wallet-card-access-service";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/services/onboarding-local-service", () => ({
  OnboardingLocalService: {
    hasSeenWalletSwipeHint: vi.fn().mockResolvedValue(true),
    markWalletSwipeHintSeen: vi.fn().mockResolvedValue(undefined),
    hasSeenWalletIntroduction: vi.fn().mockResolvedValue(true),
    markWalletIntroductionSeen: vi.fn().mockResolvedValue(undefined),
  },
}));

const nativeWorkspaceSpy = vi.hoisted(() => ({
  latest: null as null | {
    content: unknown;
    actions: ReadonlyMap<string, (choice: unknown) => unknown>;
    contentFrame?: { current: HTMLElement | null };
  },
}));

vi.mock("@/lib/capacitor/use-native-workspace", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const actual = await vi.importActual<typeof import("@/lib/capacitor/use-native-workspace")>(
    "@/lib/capacitor/use-native-workspace",
  );
  return {
    ...actual,
    useNativeWorkspace: (options: {
      presentationOwner?: NativeWorkspacePresentationOwner;
      content: unknown;
      actions: ReadonlyMap<string, (choice: unknown) => unknown>;
      contentFrame?: { current: HTMLElement | null };
    }) => {
      nativeWorkspaceSpy.latest = options;
      React.useLayoutEffect(() => {
        const identity = {};
        const retire = async () => {
          options.presentationOwner?.report(identity, "web", "inactive");
          return true;
        };
        options.presentationOwner?.register(identity, retire);
        options.presentationOwner?.report(identity, "native", "active");
        return () => { void retire(); };
      }, [options.presentationOwner]);
      return "native" as const;
    },
  };
});

vi.mock("@/components/wallet/wallet-sharing-history", async () => {
  const actual = await vi.importActual<typeof import("@/components/wallet/wallet-sharing-history")>(
    "@/components/wallet/wallet-sharing-history",
  );
  return {
    ...actual,
    WalletSharingHistory: () => <section>Received cards</section>,
    useWalletSharingHistoryOwner: vi.fn(),
  };
});

vi.mock("@/components/wallet/wallet-sharing", async () => {
  const actual = await vi.importActual<typeof import("@/components/wallet/wallet-sharing")>(
    "@/components/wallet/wallet-sharing",
  );
  return {
    ...actual,
    WalletSharing: () => <section>Sharing overview</section>,
    useWalletSharingOwner: vi.fn(),
  };
});

vi.mock("@/components/wallet/wallet-saved-card-sharing", () => ({
  WalletSavedCardSharing: () => null,
  useWalletSavedCardSharing: () => ({
    open: false,
    busy: false,
    revokeTarget: null,
    setOpen: vi.fn(),
    setRevokeTarget: vi.fn(),
    close: vi.fn(),
  }),
}));

vi.mock("@/components/wallet/wallet-card-image-share-button", () => ({
  useWalletCardImageShare: () => ({ ready: false, failed: false, sharing: false, share: vi.fn() }),
}));

vi.mock("@/components/wallet/use-native-wallet-images", () => ({
  useNativeWalletImages: () => ({}),
}));

vi.mock("@/components/wallet/wallet-referral-card-details", () => ({
  useWalletReferralOwner: () => ({
    busy: false,
    confirmRevoke: false,
    setConfirmRevoke: vi.fn(),
    addToWallet: vi.fn(),
    copyLink: vi.fn(),
    revokeAccess: vi.fn(),
  }),
}));

vi.mock("@/components/wallet-card/wallet-card-workspace", () => ({
  WalletCardWorkspace: () => <section>Live profile controls</section>,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/one/wallet",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("@/hooks/use-effective-avatar-url", () => ({ useEffectiveAvatarUrl: () => null }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => {
    publishValidatedAuthSessionOwner("user_1");
    return { user: { uid: "user_1" }, userId: "user_1", loading: false };
  },
}));
vi.mock("@/lib/observability/client", () => ({ trackEvent: vi.fn() }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    vaultKey: "vault_key",
    vaultOwnerToken: "owner_token",
    getVaultOwnerToken: () => "owner_token",
  }),
}));
vi.mock("@/components/app-ui/native-test-beacon", () => ({ NativeTestBeacon: () => null }));
vi.mock("@/lib/services/wallet-card-artwork-service", () => ({
  loadWalletCardArtwork: vi.fn().mockResolvedValue("<svg></svg>"),
}));
vi.mock("@/lib/services/referral-service", () => ({
  ReferralService: { getSummary: vi.fn().mockResolvedValue(null), rotateShareLink: vi.fn() },
}));
vi.mock("@/lib/referral/use-referral-stream", () => ({ useReferralStream: () => ({ connected: true }) }));
vi.mock("@/lib/services/wallet-card-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/services/wallet-card-service")>(
    "@/lib/services/wallet-card-service",
  );
  return {
    ...actual,
    WalletCardService: class extends actual.WalletCardService {
      static getCard = vi.fn().mockResolvedValue({ card: null, shareUrl: null });
    },
  };
});
vi.mock("@/lib/services/wallet-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/services/wallet-service")>(
    "@/lib/services/wallet-service",
  );
  return {
    ...actual,
    WalletService: {
      ...actual.WalletService,
      isEnabled: () => true,
      listCardPresentations: vi.fn().mockResolvedValue([
        {
          summary: {
            cardId: "card_0",
            nickname: "Travel Visa",
            brand: "visa",
            last4: "4242",
            expiryMonth: 12,
            expiryYear: 2030,
            issuingRegion: "US",
            createdAt: "2026-09-01T00:00:00.000Z",
          },
          cardholderName: "Test Owner",
        },
      ]),
      getCardNumber: vi.fn().mockResolvedValue("4242424242424242"),
      listCardShareReceipts: vi.fn().mockResolvedValue([]),
      matchesQuery: actual.WalletService.matchesQuery,
    },
  };
});

import { WalletWorkspace } from "@/components/wallet/wallet-workspace";
import { NativeWalletReferralPanel } from "@/components/wallet/native-wallet-referral-panel";
import { NativeWalletAccessPanel } from "@/components/wallet/native-wallet-access-panel";
import { useWalletSharingHistoryOwner } from "@/components/wallet/wallet-sharing-history";
import { useWalletSharingOwner } from "@/components/wallet/wallet-sharing";

function wrapWalletDetailProjection(panel: WalletPanelProjection): NativeWorkspaceProjection {
  return {
    documentId: "public-doc",
    ownerEpoch: "public-owner",
    ownerGeneration: 1,
    revision: 1,
    workspace: "wallet",
    appearance: "light",
    accentHex: "#007aff",
    foregroundHex: "#111111",
    canvasHex: "#ffffff",
    updateSequence: 1,
    privacyGeneration: 0,
    isolationGeneration: 0,
    frame: {
      x: 0,
      y: 100,
      width: 390,
      height: 600,
      viewportWidth: 390,
      viewportHeight: 844,
      layoutRevision: 1,
      contentInset: 16,
    },
    page: "overview",
    title: "Your cards",
    enabled: true,
    backEnabled: false,
    sections: panel.sections,
    wallet: {
      cards: [
        {
          id: "card-referral",
          kind: "referral",
          title: "Agent One Referral",
          subtitle: "Invite your people",
          network: "",
          last4: "",
          holder: "",
          expiry: "",
        },
      ],
      addId: "add",
      accessId: "access",
      addEnabled: true,
      selectedId: "card-referral",
      detailVisitId: "visit-1",
      closeId: "close",
      detailTitle: panel.title,
      detailBusy: panel.busy,
    },
  };
}

describe("Fault 1 native Wallet regressions", () => {
  const bootstrapKey = "__HUSHH_NATIVE_DRAWER_BOOTSTRAP__";
  let previousBootstrap: PropertyDescriptor | undefined;

  beforeEach(() => {
    CacheService.getInstance().clear();
    nativeWorkspaceSpy.latest = null;
    previousBootstrap = Object.getOwnPropertyDescriptor(window, bootstrapKey);
    Object.defineProperty(window, bootstrapKey, {
      configurable: true,
      value: { contractVersion: 1, enabled: true, coherentShell: true, walletCardForms: true },
    });
  });

  afterEach(() => {
    if (previousBootstrap) Object.defineProperty(window, bootstrapKey, previousBootstrap);
    else Reflect.deleteProperty(window, bootstrapKey);
    vi.clearAllMocks();
  });

  it("RANK #1: hoists NativeWalletBrowser out of SwipeViews, inert/hidden web surface, and nested AppPageShell", async () => {
    const view = render(<WalletWorkspace />);
    try {
      const nativeAnchor = await waitFor(() => {
        const element = view.container.querySelector<HTMLElement>('[data-native-wallet-workspace="native"]');
        expect(element).not.toBeNull();
        return element!;
      });

      // Must NOT live inside the hidden/inert web subtree
      expect(nativeAnchor.closest("[data-native-wallet-web-surface]")).toBeNull();
      expect(nativeAnchor.closest("[inert]")).toBeNull();
      expect(nativeAnchor.closest('[aria-hidden="true"]')).toBeNull();

      // Must NOT live inside a nested AppPageShell (eliminates double-16px gutter clipping)
      expect(nativeAnchor.parentElement?.closest(".app-page-shell")).toBeNull();

      // Must NOT live inside SwipeViews track (prevents -374px off-screen translation on tab switch)
      expect(nativeAnchor.closest("[data-swipe-views-track]")).toBeNull();
      expect(nativeAnchor.closest("[data-swipe-views-viewport]")).toBeNull();

      // Web browser must NOT be mounted in Slide 0 while native owns the surface
      expect(screen.queryByTestId("wallet-card-browser")).toBeNull();

      // Switching to "Shared with me" keeps nativeAnchor mounted outside SwipeViews
      const content = nativeWorkspaceSpy.latest?.content as { wallet?: { sharedTabId?: string } } | undefined;
      const sharedTabId = content?.wallet?.sharedTabId;
      expect(sharedTabId).toBeTruthy();
      fireEvent.click(document.body);
      const sharedAction = nativeWorkspaceSpy.latest?.actions.get(sharedTabId!);
      expect(sharedAction).toBeTypeOf("function");
      sharedAction?.({});

      await waitFor(() => {
        const latestContent = nativeWorkspaceSpy.latest?.content as { wallet?: { view?: string } } | undefined;
        expect(latestContent?.wallet?.view).toBe("sharing");
      });
      const anchorAfterTab = view.container.querySelector<HTMLElement>('[data-native-wallet-workspace="native"]');
      expect(anchorAfterTab).not.toBeNull();
      expect(anchorAfterTab?.closest("[data-native-wallet-web-surface]")).toBeNull();
      expect(anchorAfterTab?.closest("[data-swipe-views-viewport]")).toBeNull();
    } finally {
      view.unmount();
    }
  });

  it("RANK #3: sanitizes real referral rows with empty status/step/date or >32-char trailing values", () => {
    let published: WalletPanelProjection | null = null;
    const handles = new Map<string, string>();
    const handle = (key: string) => {
      let id = handles.get(key);
      if (!id) { id = `h-${key}`; handles.set(key, id); }
      return id;
    };

    const view = render(
      <NativeWalletReferralPanel
        summary={{
          slug: "kushal",
          link: "https://hussh.si/r/kushal",
          joined_count: 2,
          link_open_count: 5,
          last_opened_at: null,
          qualified_count: 1,
          in_progress_count: 1,
          under_review_count: 0,
          required_active_minutes: 15,
          new_users_only: true,
          referrals: [
            {
              status: "" as never,
              step: "",
              started_on: "",
              active_minutes: 0,
              required_minutes: 15,
              meaningful_events: 0,
              required_events: 1,
            },
            {
              status: "In progress",
              step: "Completed onboarding",
              started_on: "2026-12-30T08:17:06.123456+00:00 (verified timestamp)",
              active_minutes: 5,
              required_minutes: 15,
              meaningful_events: 1,
              required_events: 1,
            },
          ],
        }}
        profile={null}
        shareToken={null}
        handle={handle}
        publish={(value) => { published = value; }}
        onClose={vi.fn()}
      />,
    );
    try {
      expect(published).not.toBeNull();
      const projection = wrapWalletDetailProjection(published!);
      expect(validNativeWorkspace(projection)).toBe(true);
      const recentSection = published!.sections.find((s) => s.title === "Recent referrals");
      expect(recentSection?.rows).toHaveLength(2);
      expect(recentSection?.rows[0]?.label.trim().length).toBeGreaterThan(0);
      expect(recentSection?.rows[0]?.detail).toBeUndefined();
      expect(recentSection?.rows[0]?.trailing).toBeUndefined();
      expect((recentSection?.rows[1]?.trailing ?? "").length).toBeLessThanOrEqual(32);
    } finally {
      view.unmount();
    }
  });

  it("RANK #3: keys access history by cardType+id and guards empty labels/details and >32-char trailing status", () => {
    vi.mocked(useWalletSharingOwner).mockReturnValue({
      busy: false,
      selection: null,
      confirmRevoke: false,
      setConfirmRevoke: vi.fn(),
      setSelection: vi.fn(),
      duration: 24,
      setDuration: vi.fn(),
      vaultKey: "vault_key",
      current: { grants: [], requests: [], error: null },
      actionError: null,
      mutate: vi.fn(),
      open: vi.fn(),
      setRevision: vi.fn(),
    } as never);

    const items: CardSharingHistoryItem[] = [
      {
        id: "shared-42",
        cardType: "payment",
        recipientName: "Alex Rivera",
        displayLabel: "VISA •••• 4242",
        status: "active",
        createdAt: "2026-12-29T10:00:00Z",
        expiresAt: "2026-12-30T10:00:00Z",
        durationMinutes: 1440,
        activity: [],
      } as CardSharingHistoryItem,
      {
        id: "shared-42",
        cardType: "profile",
        recipientName: "",
        displayLabel: "",
        status: "pending_extended_identity_reauthentication_status" as never,
        createdAt: "2026-12-29T11:00:00Z",
        expiresAt: "2026-12-30T11:00:00Z",
        durationMinutes: 1440,
        activity: [],
      } as CardSharingHistoryItem,
    ];

    vi.mocked(useWalletSharingHistoryOwner).mockReturnValue({
      busy: null,
      profile: null,
      selection: null,
      detail: null,
      failed: false,
      unavailable: false,
      loading: false,
      moreFailed: false,
      current: { page: { items, nextCursor: null } },
      retry: vi.fn(),
      loadMore: vi.fn(),
      revoke: vi.fn(),
      setSelection: vi.fn(),
      setOpened: vi.fn(),
    } as never);

    let published: WalletPanelProjection | null = null;
    const handles = new Map<string, string>();
    const handle = (key: string) => {
      let id = handles.get(key);
      if (!id) { id = `h-${key}`; handles.set(key, id); }
      return id;
    };

    const view = render(
      <NativeWalletAccessPanel
        ownerId="user_1"
        getContext={() => null}
        handle={handle}
        publish={(value) => { published = value; }}
        onClose={vi.fn()}
      />,
    );
    try {
      expect(published).not.toBeNull();
      const projection = wrapWalletDetailProjection(published!);
      expect(validNativeWorkspace(projection)).toBe(true);
      const historySection = published!.sections.find((s) => s.title === "Shared cards");
      expect(historySection?.rows).toHaveLength(2);
      expect(historySection?.rows[0]?.id).not.toBe(historySection?.rows[1]?.id);
      expect(historySection?.rows[0]?.id).toContain("payment-shared-42");
      expect(historySection?.rows[1]?.id).toContain("profile-shared-42");
      expect(historySection?.rows[1]?.label.trim().length).toBeGreaterThan(0);
      expect(historySection?.rows[1]?.detail).toBeUndefined();
      expect((historySection?.rows[1]?.trailing ?? "").length).toBeLessThanOrEqual(32);
    } finally {
      view.unmount();
    }
  });
});
