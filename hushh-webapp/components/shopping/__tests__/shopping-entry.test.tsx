import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import ShoppingPage from "@/app/one/shopping/page";

const state = vi.hoisted(() => ({ query: "", unlocked: false, ownerId: "" }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(state.query) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: state.ownerId }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ isVaultUnlocked: state.unlocked, vaultOwnerToken: "token", vaultKey: "key" }) }));
vi.mock("@/lib/shopping-availability", () => ({ shoppingComparisonEnabled: () => true }));
vi.mock("@/components/profile/pkm-settings-shell", () => ({ PkmSettingsShell: ({ children }: {children: ReactNode}) => <main>{children}</main> }));
vi.mock("@/components/shopping/shopping-workspace", () => ({ ShoppingWorkspace: ({ session, initialView }: {session:{userId:string};initialView:string}) => <p>{session.userId} {initialView}</p> }));
afterEach(() => { cleanup(); state.query = ""; state.ownerId = ""; state.unlocked = false; });
it("guards both direct links when the vault is locked", () => {
  state.query = "view=sharing";
  state.ownerId = "owner";
  render(<ShoppingPage />);
  expect(screen.getByRole("link", {name:"Open vault"})).toHaveAttribute("href","/one/vault");
  expect(screen.queryByText("owner sharing")).toBeNull();
});
it("lands an unlocked owner on their requested section", () => {
  state.query = "view=sharing";
  state.ownerId = "owner";
  state.unlocked = true;
  render(<ShoppingPage />);
  expect(screen.getByText("owner sharing")).toBeVisible();
});
