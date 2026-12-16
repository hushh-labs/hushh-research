// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://uat.one.hussh.ai/one/identity-verification"}

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OneAuthGate } from "@/app/one/one-auth-gate";
import { IdentityVerificationPageClient } from "@/app/one/identity-verification/identity-verification-page-client";
import { OneAgentRoster } from "@/components/dashboard/one-agent-roster";
import { ProfileAvatarEditor } from "@/components/profile/profile-avatar-editor";
import {
  accountIdentityVerificationRow,
  nativeIdentityVerificationRow,
  ProfileIdentityVerificationRow,
} from "@/components/profile/profile-identity-verification-row";
import { setSandboxIdentityVerification } from "@/hooks/use-sandbox-identity-verification";
import { publishValidatedAuthSessionPrincipal, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { ApiError } from "@/lib/services/api-client";
import { CacheService } from "@/lib/services/cache-service";
import type { IdentityVerificationStatus } from "@/lib/services/identity-verification-service";

const mocks = vi.hoisted(() => ({
  loading: false,
  token: vi.fn(async () => "test-token"),
  apiJson: vi.fn(),
}));

const user = { uid: "owner", displayName: "Reviewer", getIdToken: mocks.token };
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user, userId: user.uid, isAuthenticated: !mocks.loading, loading: mocks.loading }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/one/identity-verification",
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock("@/lib/services/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/api-client")>()),
  apiJson: mocks.apiJson,
}));
vi.mock("@/components/wallet/wallet-entry-warmup", () => ({ WalletEntryWarmup: () => null }));
vi.mock("@/hooks/use-effective-avatar-url", () => ({ useEffectiveAvatarUrl: () => null }));
vi.mock("@/lib/navigation/back-layers", () => ({ useBackLayer: () => undefined }));
vi.mock("@/lib/referral/use-redeem-referral-attribution", () => ({
  useRedeemReferralAttribution: () => undefined,
}));
vi.mock("@/components/observability/location-funnel-observer", () => ({
  LocationFunnelObserver: () => null,
  LocationVaultUnlockedObserver: () => null,
}));

const initial: IdentityVerificationStatus = {
  status: "not_started",
  errorCode: null,
  verifiedAt: null,
};
const verified: IdentityVerificationStatus = {
  ...initial,
  status: "verified",
  verifiedAt: "2026-12-16T01:00:00Z",
};

describe("Stripe Identity Round 1", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    mocks.loading = false;
    mocks.apiJson.mockReset();
    CacheService.getInstance().clear();
    publishValidatedAuthSessionPrincipal({ firebaseUid: user.uid, ownerId: user.uid, accountGeneration: 0 });
  });

  afterEach(() => {
    cleanup();
    const owner = snapshotValidatedAuthSessionOwner();
    if (owner) setSandboxIdentityVerification(owner, null);
    publishValidatedAuthSessionPrincipal(null);
    vi.unstubAllEnvs();
  });

  it("shows loading words through auth hydration and the first status read", async () => {
    mocks.loading = true;
    const auth = render(<OneAuthGate><p>Private content</p></OneAuthGate>);
    expect(screen.getByText("Loading identity verification…")).toBeVisible();
    expect(screen.queryByText("Private content")).not.toBeInTheDocument();
    auth.unmount();

    mocks.loading = false;
    mocks.apiJson.mockResolvedValueOnce(initial);
    render(<IdentityVerificationPageClient />);
    expect(screen.getByText("Loading identity verification…")).toBeVisible();
    expect(await screen.findByRole("heading", { name: "Not started" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Start verification" })).toBeEnabled();
    expect(screen.getByRole("link", { name: "Skip for now" })).toHaveAttribute("href", "/one");
    for (const check of ["U.S. photo ID", "Selfie", "Social Security number"]) {
      expect(screen.getByText(check, { exact: true })).toBeVisible();
    }
    expect(screen.getByText("Takes about 2 minutes")).toBeVisible();
  });

  it("shows an outage and refreshes without starting Stripe", async () => {
    mocks.apiJson.mockRejectedValueOnce(new ApiError("Unavailable", 503, {
      detail: { code: "identity_unavailable" },
    }));
    mocks.apiJson.mockResolvedValueOnce(initial);
    render(<IdentityVerificationPageClient />);
    expect(await screen.findByRole("heading", { name: "Unavailable" })).toBeVisible();
    expect(screen.getByText(/Your saved progress is safe/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Get help in chat" })).toHaveAttribute("href", "/");
    expect(screen.queryByRole("button", { name: /retry|again|start verification/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    expect(await screen.findByRole("button", { name: "Start verification" })).toBeEnabled();
    expect(mocks.apiJson.mock.calls.map(([path]) => path)).toEqual([
      "/api/one/identity-verification/status",
      "/api/one/identity-verification/status",
    ]);
  });

  it("projects a hosted-session outage without replacing it with the prior failed check", async () => {
    mocks.apiJson.mockResolvedValueOnce({
      ...initial, status: "requires_input", errorCode: "document_expired",
    });
    mocks.apiJson.mockRejectedValueOnce(new ApiError("Unavailable", 503, {
      detail: { code: "identity_provider_unavailable" },
    }));
    const workspace = render(<IdentityVerificationPageClient />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry", exact: true }));
    expect(await screen.findByRole("heading", { name: "Unavailable" })).toBeVisible();
    expect(screen.getByText("Could not verify")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry", exact: true })).not.toBeInTheDocument();

    workspace.unmount();
    render(<IdentityVerificationPageClient />);
    expect(await screen.findByRole("heading", { name: "Unavailable" })).toBeVisible();
    expect(mocks.apiJson).toHaveBeenCalledTimes(2);
  });

  it("names all checks while processing and refreshes to a real dated badge", async () => {
    mocks.apiJson.mockResolvedValueOnce({ ...initial, status: "processing", verifiedAt: verified.verifiedAt });
    mocks.apiJson.mockResolvedValueOnce(verified);
    render(<IdentityVerificationPageClient />);
    expect(await screen.findByRole("heading", { name: "In progress" })).toBeVisible();
    expect(screen.getByText(/checking your U.S. photo ID, selfie, and Social Security number/)).toBeVisible();
    expect(screen.queryByRole("img", { name: "Identity verified" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    expect(await screen.findByRole("img", { name: "Identity verified" })).toBeVisible();
    expect(screen.getByText("Verified · Good to go")).toBeVisible();
    expect(screen.getByText("Dec 16, 2026")).toBeVisible();
  });

  it.each([
    ["document_country_not_supported", "U.S. photo ID", /issued in the United States/, true],
    ["selfie_document_missing_photo", "Selfie", /ID with a visible portrait/, false],
    ["id_number_type_not_supported", "Social Security number", /Enter your U.S. Social Security number/, false],
  ])("names the failed check and gives one fix for %s", async (errorCode, check, fix, repeatedFailures) => {
    mocks.apiJson.mockResolvedValueOnce({ ...initial, status: "requires_input", errorCode, repeatedFailures });
    render(<IdentityVerificationPageClient />);
    expect(await screen.findByRole("heading", { name: "Action needed" })).toBeVisible();
    expect(screen.getByRole("heading", { name: `${check} check failed` })).toBeVisible();
    expect(screen.getByText(fix)).toBeVisible();
    expect(Boolean(screen.queryByText(/Try a different U.S. driver’s license/))).toBe(repeatedFailures);
    expect(screen.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
    expect(screen.queryByRole("img", { name: "Identity verified" })).not.toBeInTheDocument();
  });

  it("resumes a session with no failure and reopens a canceled session as a retry", async () => {
    mocks.apiJson.mockResolvedValueOnce({ ...initial, status: "requires_input" });
    const first = render(<IdentityVerificationPageClient />);
    expect(await screen.findByRole("button", { name: "Resume on Stripe" })).toBeVisible();
    expect(screen.queryByText(/check failed/i)).not.toBeInTheDocument();
    first.unmount();
    mocks.apiJson.mockResolvedValueOnce({ ...initial, status: "canceled" });
    render(<IdentityVerificationPageClient />);
    expect(await screen.findByRole("heading", { name: "Could not verify" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  });

  it("uses the same owner status for the profile header, roster, and both Account row presentations", async () => {
    mocks.apiJson.mockResolvedValueOnce(verified);
    const account = accountIdentityVerificationRow(verified, false);
    render(<>
      <ProfileAvatarEditor />
      <OneAgentRoster capabilityStatusById={{}} userId={user.uid} identityVerificationStatus={verified} />
      <ProfileIdentityVerificationRow {...account} />
    </>);
    await waitFor(() => {
      expect(screen.getAllByRole("img", { name: "Identity verified" })).toHaveLength(2);
      expect(screen.getAllByText("Verified · Good to go · Dec 16, 2026")).toHaveLength(2);
    });
    const rosterTile = screen.getByRole("link", { name: "Open KYC" });
    expect(within(rosterTile).getByText(/^✓ Verified 12\/16/)).toBeVisible();
    expect(rosterTile).toHaveAccessibleDescription("✓ Verified · Good to go · Dec 16, 2026");
    expect(nativeIdentityVerificationRow(account)).toMatchObject({
      detail: "Verified · Good to go · Dec 16, 2026", symbol: "checkmark.seal.fill", readOnly: true,
    });
    const pendingAccount = accountIdentityVerificationRow({ ...initial, status: "processing" }, false);
    render(<ProfileIdentityVerificationRow {...pendingAccount} />);
    expect(screen.getByRole("link", { name: /Identity verification In progress/ })).toHaveAttribute("href", "/one/identity-verification");
    expect(nativeIdentityVerificationRow(pendingAccount)).toMatchObject({
      detail: "In progress · Check for an update from Stripe.", chevron: true, readOnly: false,
    });
  });

  it("keeps a sample approval out of the real badge and provider session", async () => {
    mocks.apiJson.mockResolvedValueOnce(initial);
    render(<><IdentityVerificationPageClient /><ProfileAvatarEditor /></>);
    const demo = within(screen.getByRole("heading", { name: "Test KYC" }).parentElement!);
    for (const action of ["Start test", "Use sample ID", "Use sample selfie", "Submit sample details", "Simulate approval"]) {
      fireEvent.click(demo.getByRole("button", { name: action }));
    }
    expect(demo.getByText(/Test identity verified · [A-Z][a-z]{2} \d{1,2}, \d{4}/)).toBeVisible();
    expect(screen.queryByRole("img", { name: "Identity verified" })).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Start verification" })).toBeVisible();
    expect(mocks.apiJson.mock.calls.map(([path]) => path)).toEqual(["/api/one/identity-verification/status"]);
  });
});
