import { render, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  router: { replace: vi.fn() },
  user: null as { uid: string } | null,
  resolve: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => mocks.router }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: mocks.user, loading: false }) }));
vi.mock("@/lib/services/referral-service", () => ({ ReferralService: { resolve: mocks.resolve } }));

import ReferralLandingPageClient from "@/app/r/[slug]/page-client";
import { readPendingAttribution } from "@/lib/referral/pending-attribution";

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  mocks.user = null;
  mocks.resolve.mockResolvedValue({ status: "created", attribution_id: "att-1" });
});

it("shows an invited visitor the welcome before sign-in, with the invite kept", async () => {
  render(<ReferralLandingPageClient slug="friend" />);
  await waitFor(() => expect(mocks.router.replace).toHaveBeenCalledWith("/?redirect=%2Fone"));
  expect(readPendingAttribution()).toBe("att-1");
});

it("still welcomes someone whose invite link is unavailable", async () => {
  mocks.resolve.mockRejectedValue(new Error("offline"));
  render(<ReferralLandingPageClient slug="gone" />);
  await waitFor(() => expect(mocks.router.replace).toHaveBeenCalledWith("/?redirect=%2Fone"));
  expect(readPendingAttribution()).toBeNull();
});

it("opens One directly for someone already signed in", async () => {
  mocks.user = { uid: "owner" };
  render(<ReferralLandingPageClient slug="friend" />);
  await waitFor(() => expect(mocks.router.replace).toHaveBeenCalledWith("/one"));
});
