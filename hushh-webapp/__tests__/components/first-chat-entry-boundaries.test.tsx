import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import OneSetupRedirect from "@/app/one/setup/page";
import { InitialContactsBridge } from "@/components/onboarding/initial-contacts-bridge";

const ports = vi.hoisted(() => ({
  pathname: "/",
  replace: vi.fn(),
  user: { uid: "owner" },
  snapshot: { ownerId: null, source: null },
  bootstrapState: vi.fn(async () => ({ initialContactsSource: "google" })),
  restore: vi.fn(async () => undefined),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ports, usePathname: () => ports.pathname }));
vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => ({ user: ports.user, userId: ports.user.uid }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({}) }));
vi.mock("@/lib/contacts/google-contacts-token", () => ({}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({ PreVaultUserStateService: ports }));
vi.mock("@/lib/services/initial-contacts-onboarding-service", () => ({
  InitialContactsOnboardingService: {
    subscribe: () => () => undefined,
    getSnapshot: () => ports.snapshot,
    invalidateStale: vi.fn(),
    wasDismissed: () => false,
    restore: ports.restore,
  },
}));

it("renders no setup surface on the static export and replaces the bookmark", () => {
  window.history.replaceState(null, "", "/one/setup/index.html?return_to=%2Fone%2Fsetup");
  try {
    const { container } = render(<OneSetupRedirect />);
    expect(container).toBeEmptyDOMElement();
    expect(ports.replace).toHaveBeenCalledExactlyOnceWith("/");
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

it("restores an existing Contacts grant only on an explicit welcome visit", async () => {
  const view = render(<InitialContactsBridge />);
  await act(async () => {});
  expect(ports.bootstrapState).not.toHaveBeenCalled();
  expect(ports.restore).not.toHaveBeenCalled();
  ports.pathname = "/one/welcome";
  view.rerender(<InitialContactsBridge />);
  await waitFor(() => expect(ports.restore).toHaveBeenCalledExactlyOnceWith(
    ports.user, { initialContactsSource: "google" },
  ));
});
