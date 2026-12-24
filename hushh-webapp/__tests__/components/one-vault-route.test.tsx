import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import LegacyWebsiteLoginsPage from "@/app/one/pkm/logins/page";
import OneVaultPage from "@/app/one/vault/page";
import { TopBarRouteExtensionHost } from "@/components/app-ui/top-bar-route-extension";
import { PkmNaturalPanel } from "@/components/profile/pkm-natural-panel";
import { SecretsListGroup } from "@/components/secrets/secrets-list-group";
import type { SecretsListModel } from "@/components/secrets/use-secrets-list-model";
import { buildOneVaultRoute, ROUTES } from "@/lib/navigation/routes";
import { clearDestinationOrigins } from "@/lib/navigation/section-back-origin";
import {
  navigateTopShellBack,
  resolveTopShellBackAction,
} from "@/lib/navigation/top-shell-back";
import {
  resolveTopShellBreadcrumb,
  visibleTopShellBreadcrumbItems,
} from "@/lib/navigation/top-shell-breadcrumbs";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";

const navMock = vi.hoisted(() => ({
  pathname: "/one/vault",
  search: "",
  push: vi.fn(),
  replace: vi.fn(),
  redirect: vi.fn((target: string) => {
    throw new Error(`NEXT_REDIRECT:${target}`);
  }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navMock.push, replace: navMock.replace }),
  usePathname: () => navMock.pathname,
  useSearchParams: () => new URLSearchParams(navMock.search),
  redirect: navMock.redirect,
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "vault-owner", getIdToken: vi.fn().mockResolvedValue("token") },
    userId: "vault-owner",
    loading: false,
    sessionVerificationRequired: false,
    retrySessionVerification: vi.fn(),
    signOut: vi.fn(),
  }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: true,
    vaultKey: "vault-key",
    vaultOwnerToken: "vault-owner-token",
    ownerTokenStatus: "valid",
    tokenExpiresAt: Date.now() + 60_000,
    unlockVault: vi.fn(),
    retryOwnerTokenRenewal: vi.fn(),
    getVaultKey: () => "vault-key",
    getVaultOwnerToken: () => "vault-owner-token",
  }),
}));

vi.mock("@/components/secrets/website-logins-workspace", () => ({
  WebsiteLoginsWorkspace: ({ searchQuery }: { searchQuery?: string }) => (
    <div data-testid="mock-website-logins">Logins:{searchQuery || "all"}</div>
  ),
}));

vi.mock("@/components/secrets/vault-wallet-cards-section", () => ({
  VaultWalletCardsSection: ({
    searchQuery,
    onCountChange,
  }: {
    searchQuery?: string;
    onCountChange?: (count: number) => void;
  }) => {
    useEffect(() => {
      onCountChange?.(2);
    }, [onCountChange]);
    return <div data-testid="mock-wallet-cards">Cards:{searchQuery || "all"}</div>;
  },
}));

vi.mock("@/components/profile/memory-knowledge-hub", () => ({
  MemoryKnowledgeHub: () => <div>Memory knowledge hub</div>,
}));
vi.mock("@/components/profile/use-soul-memory-model", () => ({
  useSoulMemoryModel: () => ({}),
}));
vi.mock("@/components/profile/memory-commerce-summary", () => ({
  MemoryCommerceSummary: () => <div>Commerce summary</div>,
  MemoryCommerceSummaryView: () => <div>Commerce summary</div>,
  useMemoryCommerceSummary: () => ({ user: null, data: null, loading: false, error: null }),
}));

function createSecretsModel(): SecretsListModel {
  return {
    items: [
      {
        id: "sec_key_1",
        label: "OpenAI API Key",
        kind: "api_key",
        patternId: "openai_key",
        fileTo: null,
        offerNoun: null,
        createdAt: "2026-12-01",
        filedTo: null,
      },
    ],
    panelItems: [
      {
        id: "sec_key_1",
        label: "OpenAI API Key",
        kindLabel: "API key",
        offer: null,
        filedLabel: null,
      },
    ],
    revealed: {},
    locked: false,
    busyId: null,
    pending: false,
    failed: false,
    outcome: null,
    target: null,
    filing: null,
    reveal: vi.fn(),
    hide: vi.fn(),
    offer: vi.fn(() => null),
    askRemove: vi.fn(),
    remove: vi.fn(),
    refresh: vi.fn(),
    file: vi.fn(),
    dismissFiling: vi.fn(),
  } as unknown as SecretsListModel;
}

describe("Dedicated /one/vault route, TopBarRouteExtension tabs & Memory category URLs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearDestinationOrigins();
    navMock.pathname = "/one/vault";
    navMock.search = "";
    window.history.replaceState(null, "", "/one/vault");
  });

  afterEach(() => {
    cleanup();
  });

  it("builds canonical /one/vault tab URLs and redirects /one/pkm/logins to ?tab=logins", () => {
    expect(ROUTES.ONE_VAULT).toBe("/one/vault");
    expect(buildOneVaultRoute()).toBe("/one/vault");
    expect(buildOneVaultRoute("all")).toBe("/one/vault");
    expect(buildOneVaultRoute("logins")).toBe("/one/vault?tab=logins");
    expect(buildOneVaultRoute("cards")).toBe("/one/vault?tab=cards");
    expect(buildOneVaultRoute("keys")).toBe("/one/vault?tab=keys");

    render(<LegacyWebsiteLoginsPage />);
    expect(navMock.replace).toHaveBeenCalledWith("/one/vault?tab=logins", {
      scroll: false,
    });
  });

  it("resolves Top App Bar title 'Vault & Secrets' and Back parent '/one/pkm'", () => {
    const breadcrumb = resolveTopShellBreadcrumb(ROUTES.ONE_VAULT);
    expect(breadcrumb).not.toBeNull();
    expect(visibleTopShellBreadcrumbItems(breadcrumb!.items)).toEqual([
      { label: "Vault & Secrets" },
    ]);
    expect(
      resolveTopShellBackAction({
        pathname: ROUTES.ONE_VAULT,
        sectionOrigin: null,
      }),
    ).toEqual({
      href: ROUTES.PKM,
      mode: "push",
      transitionMode: "full",
    });
  });

  it("pins TopShellTabs and compact search/add toolbar into TopBarRouteExtension and syncs ?tab= URLs", async () => {
    navMock.search = "tab=cards";
    render(
      <>
        <TopBarRouteExtensionHost />
        <SecretsListGroup
          model={createSecretsModel()}
          syncWithUrl
          useTopBarExtension
        />
      </>,
    );

    const extensionHost = screen.getByTestId("top-bar-route-extension");
    expect(within(extensionHost).getByTestId("vault-search-input")).toBeTruthy();
    expect(within(extensionHost).getByTestId("vault-add-secret-button")).toBeTruthy();

    const cardsTab = within(extensionHost).getByRole("tab", { name: /Cards/ });
    expect(cardsTab).toHaveAttribute("aria-selected", "true");

    const keysTab = within(extensionHost).getByRole("tab", { name: /Keys & IDs \(1\)/ });
    fireEvent.click(keysTab);
    expect(navMock.replace).toHaveBeenLastCalledWith("/one/vault?tab=keys", {
      scroll: false,
    });

    const allTab = within(extensionHost).getByRole("tab", { name: "All" });
    fireEvent.click(allTab);
    expect(navMock.replace).toHaveBeenLastCalledWith("/one/vault", {
      scroll: false,
    });
  });

  it("renders OneVaultPage with canonical PageHeader and keeps standalone fallback working without AppTopShell", () => {
    const standalone = render(
      <SecretsListGroup model={createSecretsModel()} useTopBarExtension={false} />,
    );
    expect(screen.getByTestId("vault-search-input")).toBeTruthy();
    expect(screen.getByRole("tablist", { name: "Secrets sections" })).toBeTruthy();
    standalone.unmount();

    render(<OneVaultPage />);
    expect(screen.getByRole("heading", { name: "Vault & Secrets" })).toBeTruthy();
  });

  it("shows every section in one searchable list, with no tabs, for hosts that own the tab strip", () => {
    render(<SecretsListGroup model={createSecretsModel()} singleList />);
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByTestId("vault-search-input")).toBeTruthy();
    expect(screen.getByTestId("vault-add-secret-button")).toBeTruthy();
    const list = screen.getByTestId("vault-tab-panel-all");
    expect(within(list).getByTestId("mock-website-logins")).toBeTruthy();
    expect(within(list).getByTestId("mock-wallet-cards")).toBeTruthy();
    expect(within(list).getByTestId("profile-secrets-list")).toBeTruthy();
    fireEvent.change(screen.getByTestId("vault-search-input"), { target: { value: "bank" } });
    expect(within(list).getByTestId("mock-website-logins").textContent).toBe("Logins:bank");
    expect(screen.queryByTestId("vault-tab-panel-logins")).toBeNull();
  });

  it("syncs ?category= URL drill-downs, returns to More, and opens the Vault & Secrets tab", async () => {
    navMock.pathname = "/one/pkm";
    navMock.search = "category=financial";
    window.history.replaceState(null, "", "/one/pkm?category=financial");

    const now = new Date().toISOString();
    vi.spyOn(PersonalKnowledgeModelService, "getMetadata").mockResolvedValue({
      userId: "vault-owner",
      domains: [
        {
          key: "financial",
          displayName: "Financial",
          icon: "wallet",
          color: "emerald",
          attributeCount: 1,
          summary: {},
          availableScopes: ["profile"],
          lastUpdated: now,
          readableUpdatedAt: now,
          readableSourceLabel: "Statement",
        },
      ],
    } as never);
    vi.spyOn(PersonalKnowledgeModelService, "getDomainManifest").mockResolvedValue(
      null,
    );
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue({
      profile: { risk_profile: "balanced" },
    });
    vi.spyOn(PkmDomainResourceService, "getManyStaleFirst").mockImplementation(
      async (params) => {
        const snapshot = { data: { profile: { risk_profile: "balanced" } } };
        params.onProgress?.({
          domain: "financial",
          snapshot: snapshot as never,
          failed: false,
        });
        return { snapshots: { financial: snapshot } as never, failedDomains: [] };
      },
    );

    render(<PkmNaturalPanel />);

    // Deep-link ?category=financial opens Financial category directly
    expect(await screen.findByRole("heading", { name: "Financial" })).toBeTruthy();

    // Top App Bar Back unwinds selectedDomainKey to null and clears ?category=
    const navigate = vi.fn();
    act(() => {
      navigateTopShellBack({ pathname: "/one/pkm", navigate });
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(navMock.replace).toHaveBeenLastCalledWith("/one/pkm", {
      scroll: false,
    });

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Open category: Financial" }),
      ).toBeTruthy(),
    );

    // Clicking Financial category updates URL to /one/pkm?category=financial
    window.history.replaceState(null, "", "/one/pkm");
    fireEvent.click(
      screen.getByRole("button", { name: "Open category: Financial" }),
    );
    expect(navMock.replace).toHaveBeenLastCalledWith(
      "/one/pkm?category=financial",
      { scroll: false },
    );

    // Back from the category returns to More, where the categories live.
    act(() => {
      navigateTopShellBack({ pathname: "/one/pkm", navigate });
    });
    expect(await screen.findByTestId("memory-more-view")).toBeTruthy();

    // Back again leaves More for the Files home; Vault & Secrets is its second tab.
    act(() => {
      navigateTopShellBack({ pathname: "/one/pkm", navigate });
    });
    expect(await screen.findByTestId("memory-files-home")).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: "Vault & Secrets" }));
    const vaultTab = await screen.findByTestId("memory-vault-tab");
    expect(within(vaultTab).queryByRole("tablist")).toBeNull();
  });
});
