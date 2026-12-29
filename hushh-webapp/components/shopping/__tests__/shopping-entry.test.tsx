import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import ShoppingPage from "@/app/one/shopping/page";

const nav = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: null }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ isVaultUnlocked: false }) }));
vi.mock("@/lib/services/api-client", () => ({ apiJson: vi.fn() }));
vi.mock("@/lib/finance/plaid-vault/vault-sync", () => ({ connectVaultPlaid: vi.fn() }));
vi.mock("@/lib/one-marketplace/service", () => ({ OneMarketplaceService: {} }));
vi.mock("@/lib/shopping-availability", () => ({ shoppingComparisonEnabled: () => true }));
vi.mock("@/components/profile/pkm-settings-shell", () => ({
  PkmSettingsShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

afterEach(() => { cleanup(); nav.query = ""; });

it("opens the original comparison immediately on the default route", () => {
  render(<ShoppingPage />);
  expect(screen.getByRole("heading", { name: /Sennheiser HD 600/ })).toBeVisible();
  expect(screen.queryByRole("region", { name: "Product search" })).toBeNull();
});

it("opens the product search through its direct catalog link", () => {
  nav.query = "view=catalog";
  render(<ShoppingPage />);
  expect(screen.getByRole("region", { name: "Product search" })).toBeVisible();
  expect(screen.queryByRole("heading", { name: /Sennheiser HD 600/ })).toBeNull();
});
