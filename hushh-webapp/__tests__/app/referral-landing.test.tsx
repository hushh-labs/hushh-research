import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  router: { replace: vi.fn() },
  user: null as { uid: string } | null,
  loading: false,
  resolve: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => mocks.router }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: mocks.user, loading: mocks.loading }) }));
vi.mock("@/lib/services/referral-service", () => ({ ReferralService: { resolve: mocks.resolve } }));

import ReferralLandingPageClient from "@/app/r/[slug]/page-client";
import {
  clearBrowserCookie,
  clearPendingAttribution,
  readPendingAttribution,
  rememberPendingAttribution,
} from "@/lib/referral/pending-attribution";
import { CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME } from "@/lib/referral/attribution-handoff";
import { CAMPAIGN_ATTRIBUTION_COOKIE_NAME } from "@/lib/observability/growth";
import { unwindBackLayer } from "@/lib/navigation/back-layers";

const login = "/login?redirect=%2Fone";
const loginWithHandle = "/login?redirect=%2Fone&att=att-1";
const created = { status: "created", attribution_id: "att-1" };
const button = (name: string) => screen.getByRole("button", { name });

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearPendingAttribution();
  clearBrowserCookie(CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME);
  clearBrowserCookie(CAMPAIGN_ATTRIBUTION_COOKIE_NAME);
  window.history.replaceState({}, "", "/");
  mocks.user = null;
  mocks.loading = false;
  mocks.resolve.mockResolvedValue(created);
});

it("welcomes the invitee, keeps the sender private and carries the handle through the introduction", async () => {
  mocks.resolve.mockResolvedValue({ ...created, owner_name: "Private sender" });
  render(<ReferralLandingPageClient slug="private-slug" />);
  expect(await screen.findByRole("heading", { name: "You’re invited to hussh One" })).toBeVisible();
  expect(screen.getByText(/private personal agent/)).toHaveTextContent("your own vault");
  expect(document.body).not.toHaveTextContent(/private-slug|Private sender|att-1/);
  expect(mocks.router.replace).not.toHaveBeenCalled();
  fireEvent.click(button("Get started"));
  expect(screen.getByTestId("guest-preview")).toHaveAttribute("data-preview-step", "2");
  act(() => { unwindBackLayer("/r/private-slug"); });
  expect(screen.getByTestId("guest-preview")).toHaveAttribute("data-preview-step", "1");
  fireEvent.click(button("Get started"));
  fireEvent.click(button("Screen 4 of 4: Stay in control"));
  expect(mocks.router.replace).not.toHaveBeenCalled();
  fireEvent.click(button("Get started"));
  expect(readPendingAttribution()).toBe("att-1");
  expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith(loginWithHandle);
});

it("shares one request across Strict Mode replay and waits for it before direct sign-in", async () => {
  let finish!: (value: typeof created) => void;
  mocks.resolve.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  mocks.router.replace.mockImplementationOnce(() => expect(readPendingAttribution()).toBe("att-1"));
  render(<StrictMode><ReferralLandingPageClient slug="friend" /></StrictMode>);
  fireEvent.click(button("Sign in"));
  expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith("friend", "/r/friend");
  expect(mocks.router.replace).not.toHaveBeenCalled();
  await act(async () => finish(created));
  expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith(loginWithHandle);
});

it.each(["unavailable", "offline"])("allows sign-in without binding an older handle when %s", async reason => {
  rememberPendingAttribution("older");
  if (reason === "offline") mocks.resolve.mockRejectedValue(new Error("offline"));
  else mocks.resolve.mockResolvedValue({ status: "unavailable" });
  render(<ReferralLandingPageClient slug="friend" />);
  fireEvent.click(button("Sign in"));
  await waitFor(() => expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith(login));
  expect(readPendingAttribution()).toBeNull();
  expect(screen.getByRole("heading", { name: "Welcome to hussh One" })).toBeVisible();
});

it("waits for session restoration and opens One directly for a signed-in visitor", async () => {
  mocks.loading = true;
  const view = render(<ReferralLandingPageClient slug="friend" />);
  await screen.findByRole("heading", { name: "You’re invited to hussh One" });
  expect(mocks.router.replace).not.toHaveBeenCalled();
  mocks.user = { uid: "owner" };
  mocks.loading = false;
  view.rerender(<ReferralLandingPageClient slug="friend" />);
  expect(readPendingAttribution()).toBe("att-1");
  expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith("/one");
});

it("ignores an earlier visit that resolves after a different invite", async () => {
  let finish!: (value: typeof created) => void;
  mocks.resolve.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = render(<ReferralLandingPageClient key="first" slug="first" />);
  view.rerender(<ReferralLandingPageClient key="second" slug="second" />);
  await screen.findByRole("heading", { name: "You’re invited to hussh One" });
  fireEvent.click(button("Sign in"));
  await act(async () => finish({ ...created, attribution_id: "stale" }));
  expect(readPendingAttribution()).toBe("att-1");
  expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith(loginWithHandle);
});

it("forwards UTM source and campaign to resolve and carries opaque handle plus UTMs onto /login", async () => {
  window.history.replaceState(
    {},
    "",
    "/r/friend-7k4m?utm_source=instagram&utm_medium=bio&utm_campaign=launch",
  );
  render(<ReferralLandingPageClient slug="friend-7k4m" />);
  await screen.findByRole("heading", { name: "You’re invited to hussh One" });
  expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith("friend-7k4m", "/r/friend-7k4m", {
    source: "instagram",
    campaign: "launch",
  });
  fireEvent.click(button("Sign in"));
  expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith(
    "/login?redirect=%2Fone&att=att-1&utm_source=instagram&utm_medium=bio&utm_campaign=launch",
  );
});
