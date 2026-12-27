import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import { PhoneMandatePageContent } from "@/app/register-phone/page";
import { ROUTES } from "@/lib/navigation/routes";

/**
 * The page, the real form and the real vault gate together.
 *
 * The gate replaces its children while a session is being re-checked. If that
 * takes the form away while a code is being confirmed, the form comes back with
 * the number already saved and nothing to say who saved it, so a person who
 * just verified was told "Phone already linked".
 */
const state = vi.hoisted(() => ({
  search: "",
  loading: false,
  phoneNumber: null as string | null,
  replace: vi.fn(),
  start: vi.fn(),
  confirm: vi.fn(),
  user: { uid: "fresh-owner", phoneNumber: null, getIdToken: vi.fn() },
  signOut: vi.fn(),
  retry: vi.fn(),
}));
const auth = () => ({
  user: state.user, userId: state.user.uid, loading: state.loading, phoneNumber: state.phoneNumber,
  sessionVerificationRequired: false, retrySessionVerification: state.retry,
  startPhoneVerification: state.start, confirmPhoneVerification: state.confirm,
  refreshUser: vi.fn().mockResolvedValue(state.user), signOut: state.signOut,
});

vi.mock("next/navigation", () => ({
  usePathname: () => "/register-phone",
  useRouter: () => ({ replace: state.replace }),
  useSearchParams: () => new URLSearchParams(state.search),
}));
vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => auth() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth() }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({
  isVaultUnlocked: false, ownerTokenStatus: "locked", unlockVault: vi.fn(), retryOwnerTokenRenewal: vi.fn(),
}) }));
vi.mock("@/lib/services/vault-service", () => ({
  VaultAuthSessionNotReadyError: class extends Error {},
  VaultService: {
    peekVaultPresence: () => null,
    checkVault: vi.fn().mockResolvedValue(false),
    refreshVaultPresence: vi.fn().mockResolvedValue(false),
  },
}));
vi.mock("@/components/app-ui/hushh-loader", () => ({ HushhLoader: ({ label }: { label: string }) => <p>{label}</p> }));
vi.mock("@/components/app-ui/native-route-marker", () => ({ NativeRouteMarker: () => null }));
vi.mock("@/lib/services/account-identity-service", () => ({ AccountIdentityService: {
  syncCurrentUser: vi.fn().mockResolvedValue({ phone_verified: false }), hasVerifiedPhone: () => true,
} }));
vi.mock("@/lib/services/post-auth-route-service", () => ({
  PostAuthRouteService: { resolveAfterLogin: vi.fn().mockResolvedValue("/register-phone") },
}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({ PreVaultUserStateService: {
  bootstrapState: vi.fn().mockResolvedValue(null), isSetupResolved: () => false,
  syncOnboardingJourney: vi.fn().mockResolvedValue(undefined),
} }));
vi.mock("@/lib/services/phone-mandate-service", () => ({ shouldBypassPhoneMandateForLocalhost: () => false }));

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(state, { search: "", loading: false, phoneNumber: null });
  state.start.mockResolvedValue({ autoVerified: false });
  state.user.getIdToken.mockResolvedValue(undefined);
});

it.each(["", `redirect=${encodeURIComponent(ROUTES.CONSENTS)}`])("never says an account that just verified was already linked (%s)", async (search) => {
  state.search = search;
  let finish!: (user: typeof state.user) => void;
  state.confirm.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const seen = new Set<string>();
  const watch = new MutationObserver(() => {
    if (document.body.textContent?.includes("already linked")) seen.add("already linked");
  });
  watch.observe(document.body, { childList: true, subtree: true, characterData: true });

  const view = render(<PhoneMandatePageContent />);
  const phone = await screen.findByRole("textbox", { name: "Phone number" });
  fireEvent.change(phone, { target: { value: "6505550101" } });
  fireEvent.submit(phone.closest("form")!);
  const code = await screen.findByRole("textbox", { name: "One-time code" });

  // Sending a code can re-check the session. The code screen must survive it.
  state.loading = true; view.rerender(<PhoneMandatePageContent />);
  state.loading = false; view.rerender(<PhoneMandatePageContent />);
  await waitFor(() => expect(screen.getByRole("textbox", { name: "One-time code" })).toBe(code));

  fireEvent.change(code, { target: { value: "123456" } });
  fireEvent.submit(code.closest("form")!);
  await waitFor(() => expect(state.confirm).toHaveBeenCalledOnce());

  // The number is saved and published while the session is re-checked, before
  // the confirmation itself returns.
  state.loading = true; view.rerender(<PhoneMandatePageContent />);
  state.phoneNumber = "+16505550101"; view.rerender(<PhoneMandatePageContent />);
  state.loading = false; view.rerender(<PhoneMandatePageContent />);
  await act(async () => { finish(state.user); });

  await waitFor(() => expect(state.replace).toHaveBeenCalledOnce());
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Phone verified$/);
  watch.disconnect();
  expect([...seen]).toEqual([]);
  expect(state.start).toHaveBeenCalledOnce();
});
