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

vi.mock("@/components/secrets/use-website-logins", () => ({
  useWebsiteLogins: () => ({ locked: false, busy: false, uncertain: false }),
}));

vi.mock("@/components/secrets/website-logins-workspace", () => ({
  WebsiteLoginsList: ({ searchQuery }: { searchQuery?: string }) => (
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
    expect(screen.getAllByText("OpenAI API Key")).toHaveLength(1);
    expect(screen.queryByText("Access & sharing policies")).toBeNull();
    const filters = within(screen.getByRole("group", { name: "Filter Vault" }));
    expect(filters.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(filters.getByRole("button", { name: "Cards" }));
    expect(screen.getByTestId("mock-wallet-cards")).toBeTruthy();
    expect(screen.queryByTestId("mock-website-logins")).toBeNull();
    expect(screen.queryByTestId("profile-secrets-list")).toBeNull();
    expect(navMock.replace).not.toHaveBeenCalled();
    fireEvent.click(filters.getByRole("button", { name: "All" }));
    fireEvent.change(screen.getByTestId("vault-search-input"), { target: { value: "bank" } });
    expect(screen.getByTestId("mock-website-logins").textContent).toBe("Logins:bank");
    expect(screen.queryByTestId("vault-tab-panel-logins")).toBeNull();
  });

  it.each([
    ["an empty vault", {}, "", "No keys, IDs, or notes yet"],
    ["a search with no match", {}, "zebra", "No matching keys, IDs, or notes"],
    ["a list still loading", { loading: true }, "", "Loading keys, IDs, and notes…"],
    ["a failed load", { failed: true }, "", "Keys, IDs, and notes are not available right now"],
  ])("says what is true for %s", (_name, state, query, message) => {
    render(<SecretsListGroup model={{ ...createSecretsModel(), items: [], panelItems: [], ...state }} singleList />);
    if (query) fireEvent.change(screen.getByTestId("vault-search-input"), { target: { value: query } });
    expect(within(screen.getByTestId("vault-keys-governance-group")).getByText(message)).toBeTruthy();
  });

  it("keeps one actionable warning when a failed refresh has saved rows or no matches", () => {
    const model = { ...createSecretsModel(), failed: true };
    render(<SecretsListGroup model={model} singleList />);
    const warning = "Saved keys could not be refreshed.";
    expect(screen.getByText(warning)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(model.refresh).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zebra" } });
    expect(screen.queryByText(warning)).toBeNull();
    expect(screen.getByText("Keys, IDs, and notes are not available right now")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reload keys, IDs, and notes" }));
    expect(model.refresh).toHaveBeenCalledTimes(2);
  });

  it("offers one Add menu and routes card and manual creation to the existing owners", async () => {
    render(<SecretsListGroup model={createSecretsModel()} singleList />);
    const open = () => fireEvent.keyDown(screen.getByTestId("vault-add-secret-button"), { key: "Enter" });
    open();
    expect(await screen.findAllByRole("menuitem")).toHaveLength(4);
    fireEvent.click(screen.getByTestId("vault-wallet-add-card"));
    expect(navMock.push).toHaveBeenCalledWith(ROUTES.ONE_WALLET);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    open();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Key, ID, or note" }));
    expect(await screen.findByRole("dialog", { name: "Add to Vault & Secrets" })).toBeTruthy();
  });

  it("retires visible and pending reveals when filtering away the row", () => {
    const model = createSecretsModel();
    render(<SecretsListGroup model={{ ...model, revealed: { sec_key_1: "sample" } }} singleList />);
    fireEvent.change(screen.getByTestId("vault-search-input"), { target: { value: "unmatched" } });
    expect(model.hide).toHaveBeenCalledWith("sec_key_1");
    expect(screen.queryByTestId("secret-revealed-value")).toBeNull();
    cleanup();
    const pending = createSecretsModel();
    render(<SecretsListGroup model={{ ...pending, busyId: "sec_key_1" }} singleList />);
    fireEvent.click(screen.getByRole("button", { name: "Logins" }));
    expect(pending.hide).toHaveBeenCalledWith("sec_key_1");
  });

  it("keeps identity filing explicit and scoped to Keys & IDs", () => {
    const model = createSecretsModel();
    const filing = {
      item: { ...model.items[0]!, kind: "government_id", label: "Saved ID", offerNoun: "ID" },
      owner: model.lifetime,
      state: "idle",
    } as NonNullable<SecretsListModel["filing"]>;
    render(<SecretsListGroup model={{ ...model, filing }} singleList />);
    expect(screen.getByTestId("identity-documents-filing")).toBeTruthy();
    expect(model.file).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cards" }));
    expect(screen.queryByTestId("identity-documents-filing")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keys & IDs" }));
    fireEvent.click(screen.getByTestId("identity-documents-file"));
    expect(model.file).toHaveBeenCalledTimes(1);
  });

  it("syncs ?category= URL drill-downs, returns to Sharing, and opens the Vault & Secrets tab", async () => {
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

    render(<><TopBarRouteExtensionHost /><PkmNaturalPanel /></>);

    // Deep-link ?category=financial opens Financial category directly
    expect(await screen.findByRole("heading", { name: "Financial" })).toBeTruthy();

    // Top App Bar Back unwinds selectedDomainKey to null and clears ?category=
    const navigate = vi.fn();
    act(() => {
      navigateTopShellBack({ pathname: "/one/pkm", navigate });
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(navMock.replace).toHaveBeenLastCalledWith("/one/pkm?tab=sharing", {
      scroll: false,
    });

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Open category: Financial" }),
      ).toBeTruthy(),
    );

    // Reopening a category retains the Sharing tab.
    window.history.replaceState(null, "", "/one/pkm?tab=sharing");
    fireEvent.click(
      screen.getByRole("button", { name: "Open category: Financial" }),
    );
    expect(navMock.replace).toHaveBeenLastCalledWith(
      "/one/pkm?tab=sharing&category=financial",
      { scroll: false },
    );

    // Back from the category returns to the same Sharing strip.
    act(() => {
      navigateTopShellBack({ pathname: "/one/pkm", navigate });
    });
    expect(await screen.findByTestId("memory-sharing-tab")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Sharing" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Vault & Secrets" }));
    const vaultTab = await screen.findByTestId("memory-vault-tab");
    expect(within(vaultTab).queryByRole("tablist")).toBeNull();
  });
});
