import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  approvePendingConsent: vi.fn(),
  commerceAccount: vi.fn(),
  readiness: vi.fn(),
  scopeRequest: vi.fn(),
  approveInactive: vi.fn(),
  prepareAndStagePaidScopeExport: vi.fn(),
  denyPendingConsent: vi.fn(),
  revokeConsent: vi.fn(),
  onConsentMutated: vi.fn(),
  toastPromise: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastLoading: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    promise: mocks.toastPromise,
    error: mocks.toastError,
    info: mocks.toastInfo,
    loading: mocks.toastLoading,
    success: mocks.toastSuccess,
  },
}));

vi.mock("@/lib/consent/scope-commerce-export", () => ({
  prepareAndStagePaidScopeExport: mocks.prepareAndStagePaidScopeExport,
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    vaultKey: "vault-key",
    getVaultOwnerToken: () => "vault-owner-token",
  }),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    approvePendingConsent: mocks.approvePendingConsent,
    denyPendingConsent: mocks.denyPendingConsent,
    revokeConsent: mocks.revokeConsent,
  },
}));

vi.mock("@/lib/services/auth-service", () => ({ AuthService: { getIdToken: vi.fn(async () => "firebase-token") } }));
vi.mock("@/lib/services/scope-commerce-service", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/services/scope-commerce-service")>(), ScopeCommerceService: {
  account: mocks.commerceAccount, readiness: mocks.readiness, scopeRequest: mocks.scopeRequest, approveInactive: mocks.approveInactive,
} }));

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: { onConsentMutated: mocks.onConsentMutated },
}));

vi.mock("@/lib/consent/export-builder", () => ({
  ConsentExportNoDataError: class ConsentExportNoDataError extends Error {},
  buildConsentExportForScope: vi.fn(),
}));

vi.mock("@/lib/vault/export-encrypt", () => ({
  generateExportKey: vi.fn(async () => "export-key"),
  encryptForExport: vi.fn(async () => ({
    ciphertext: "ciphertext",
    iv: "iv",
    tag: "tag",
  })),
  wrapExportKeyForConnector: vi.fn(),
}));

vi.mock("@/lib/utils/browser-navigation", () => ({
  requestInternalAppNavigation: vi.fn(),
}));

import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { approvePaidOwnerTerms } from "@/lib/consent/paid-owner-approval";
import { commerceActionError } from "@/lib/services/scope-commerce-readiness";
import { useConsentActions, type PendingConsent } from "@/lib/consent";

function consent(id = "req-1"): PendingConsent {
  return {
    id,
    developer: "Macy's CRM",
    scope: "crm.profile.update",
    requestedAt: Date.now(),
  };
}

describe("unified single-click paid owner approval", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.readiness.mockResolvedValue({ capabilities: { approve_paid_request: true } });
    mocks.prepareAndStagePaidScopeExport.mockResolvedValue({ status: "active" });
  });
  it.each([false, true])("freezes explicit model permission %s before exporting when buyer payment is still pending", async (modelProcessingAllowed) => {
    mocks.commerceAccount.mockResolvedValue({ enabled: true });
    mocks.scopeRequest.mockResolvedValue({ role: "owner", tariff: { price_cents: 1 }, duration_seconds: 86400 });
    mocks.approveInactive.mockResolvedValue({ status: "approved_awaiting_payment" });
    const { buildConsentExportForScope } = await import("@/lib/consent/export-builder");
    const onActionComplete = vi.fn();
    const { result } = renderHook(() => useConsentActions({ userId: "user-1", onActionComplete }));
    await act(async () => result.current.handleApprove({ ...consent("paid-request"), scope: "attr.travel.plans", durationHours: 24, metadata: { scope_handle: "exact-handle" } }, { quiet: true, modelProcessingAllowed }));
    expect(mocks.approveInactive).toHaveBeenCalledWith("vault-owner-token", "paid-request", 86400, expect.any(String), modelProcessingAllowed);
    expect(onActionComplete).toHaveBeenCalledWith(expect.objectContaining({ accessPending: true }));
    expect(mocks.prepareAndStagePaidScopeExport).not.toHaveBeenCalled();
    expect(buildConsentExportForScope).not.toHaveBeenCalled();
    expect(mocks.approvePendingConsent).not.toHaveBeenCalled();
  });
  it("offers no link to access that is still waiting for payment", async () => {
    mocks.commerceAccount.mockResolvedValue({ enabled: true });
    mocks.scopeRequest.mockResolvedValue({ role: "owner", tariff: { price_cents: 1 }, duration_seconds: 86400 });
    mocks.approveInactive.mockResolvedValue({ status: "approved_awaiting_payment" });
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));
    await act(async () => result.current.handleApproveBundle(
      [{ ...consent("paid-request"), scope: "attr.travel.plans", durationHours: 24, metadata: { scope_handle: "exact-handle" } }],
      { bundleId: "bundle-paid" },
    ));
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Approved. Waiting for payment before sharing.",
      { id: "bundle-paid", duration: 3000 },
    );
  });
  it("offers no link from a single Allow that is still waiting for payment", async () => {
    mocks.commerceAccount.mockResolvedValue({ enabled: true });
    mocks.scopeRequest.mockResolvedValue({ role: "owner", tariff: { price_cents: 1 }, duration_seconds: 86400 });
    mocks.approveInactive.mockResolvedValue({ status: "approved_awaiting_payment" });
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));
    await act(async () => result.current.handleApprove({ ...consent("paid-request"), scope: "attr.travel.plans", durationHours: 24, metadata: { scope_handle: "exact-handle" } }));
    const [promise, options] = mocks.toastPromise.mock.calls.at(-1)!;
    expect(options.success(await promise)).not.toHaveProperty("action");
  });
  it("encrypts and activates a funded paid request in the same single Allow click", async () => {
    mocks.commerceAccount.mockResolvedValue({ enabled: true });
    mocks.scopeRequest
      .mockResolvedValueOnce({ role: "owner", tariff: { price_cents: 100 }, duration_seconds: 86400 })
      .mockResolvedValueOnce({
        role: "owner",
        tariff: { price_cents: 100 },
        duration_seconds: 86400,
        purchase: { id: "purchase-funded", request_id: "paid-funded", status: "reserved", amount_cents: 100, net_earnings_micro_usd: 900000 },
      });
    mocks.approveInactive.mockResolvedValue({ status: "approved_funded" });
    const onActionComplete = vi.fn();
    const { result } = renderHook(() => useConsentActions({ userId: "user-1", onActionComplete }));
    await act(async () => result.current.handleApprove({
      ...consent("paid-funded"),
      scope: "attr.food.preferences.*",
      durationHours: 24,
      metadata: { scope_handle: "exact-handle", commercial_required: true, upfront_price_reviewed: true },
    }, { quiet: true, modelProcessingAllowed: true }));
    expect(mocks.approveInactive).toHaveBeenCalledWith("vault-owner-token", "paid-funded", 86400, expect.any(String), true);
    expect(mocks.prepareAndStagePaidScopeExport).toHaveBeenCalledWith(expect.objectContaining({
      purchaseId: "purchase-funded",
      userId: "user-1",
      vaultKey: "vault-key",
      vaultOwnerToken: "vault-owner-token",
      activateOnStage: true,
    }));
    expect(onActionComplete).toHaveBeenCalledWith({ action: "approve", requestId: "paid-funded", source: "consent_actions" });
  });
  it("refreshes pre-existing awaiting_owner purchases on approved_funded before staging", async () => {
    mocks.commerceAccount.mockResolvedValue({ enabled: true });
    mocks.scopeRequest
      .mockResolvedValueOnce({
        role: "owner",
        tariff: { price_cents: 100 },
        duration_seconds: 86400,
        purchase: { id: "purchase-prefunded", request_id: "paid-prefunded", status: "awaiting_owner", amount_cents: 100 },
      })
      .mockResolvedValueOnce({
        role: "owner",
        tariff: { price_cents: 100 },
        duration_seconds: 86400,
        purchase: { id: "purchase-prefunded", request_id: "paid-prefunded", status: "reserved", amount_cents: 100, net_earnings_micro_usd: 900000 },
      });
    mocks.approveInactive.mockResolvedValue({ status: "approved_funded" });
    const onActionComplete = vi.fn();
    const { result } = renderHook(() => useConsentActions({ userId: "user-1", onActionComplete }));
    await act(async () => result.current.handleApprove({
      ...consent("paid-prefunded"),
      scope: "attr.financial.accounts.*",
      durationHours: 24,
      metadata: { scope_handle: "s_f10fe8b2b63a", commercial_required: true, upfront_price_reviewed: true },
    }, { quiet: true, modelProcessingAllowed: false }));
    expect(mocks.scopeRequest).toHaveBeenCalledTimes(2);
    expect(mocks.prepareAndStagePaidScopeExport).toHaveBeenCalledWith(expect.objectContaining({
      purchaseId: "purchase-prefunded",
      activateOnStage: true,
    }));
    expect(onActionComplete).toHaveBeenCalledWith({ action: "approve", requestId: "paid-prefunded", source: "consent_actions" });
  });
  it("does not require account or provider readiness for an authoritative free request", async () => {
    mocks.commerceAccount.mockRejectedValue(new Error("no provider"));
    mocks.readiness.mockRejectedValue(new Error("no provider"));
    mocks.scopeRequest.mockResolvedValue({ role: "owner", tariff: null, duration_seconds: 86400 });
    const state = { paidApprovals: { current: new Set<string>() }, paidApprovalKeys: { current: new Map<string, string>() } };
    await expect(approvePaidOwnerTerms({ ...consent(), scope: "attr.travel.plans", metadata: { scope_handle: "exact-handle" } }, "vault-owner-token", state, message => new Error(message))).resolves.toBeNull();
    expect(mocks.commerceAccount).not.toHaveBeenCalled();
    expect(mocks.readiness).not.toHaveBeenCalled();
    expect(mocks.approveInactive).not.toHaveBeenCalled();
    mocks.scopeRequest.mockResolvedValue({ role: "owner", tariff: { price_cents: 1 }, duration_seconds: 86400 });
    await expect(approvePaidOwnerTerms({ ...consent(), scope: "attr.travel.plans", metadata: { scope_handle: "exact-handle" } }, "vault-owner-token", state, message => new Error(message))).rejects.toThrow("no provider");
    expect(mocks.approveInactive).not.toHaveBeenCalled();
  });
  it("stops a free export preflight when the vault session changes during the authoritative read", async () => {
    let resolve!: (value: unknown) => void;
    mocks.scopeRequest.mockReturnValue(new Promise(done => { resolve = done; }));
    const state = { paidApprovals: { current: new Set<string>() }, paidApprovalKeys: { current: new Map<string, string>() } };
    const pending = approvePaidOwnerTerms({ ...consent(), scope: "attr.travel.plans", metadata: { scope_handle: "exact-handle" } }, "vault-owner-token", state, message => new Error(message));
    await vi.waitFor(() => expect(mocks.scopeRequest).toHaveBeenCalled());
    advanceVaultSessionEpoch();
    resolve({ role: "owner", tariff: null, duration_seconds: 86400 });
    await expect(pending).rejects.toThrow("vault session changed");
    expect(mocks.approveInactive).not.toHaveBeenCalled();
  });
  it("fails closed if a known paid request cannot verify its tariff", async () => {
    mocks.commerceAccount.mockResolvedValue({ enabled: true });
    mocks.scopeRequest.mockResolvedValue({ role: "owner", tariff: null, duration_seconds: 86400 });
    const { buildConsentExportForScope } = await import("@/lib/consent/export-builder");
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));
    await expect(act(async () => result.current.handleApprove({ ...consent("paid-stale"), scope: "attr.travel.plans", metadata: { commercial_required: true } }, { quiet: true }))).rejects.toThrow();
    expect(buildConsentExportForScope).not.toHaveBeenCalled();
    expect(mocks.approvePendingConsent).not.toHaveBeenCalled();
  });
  it.each([
    ["scope_unavailable", "This request's information changed. Ask them to send a new request."],
    ["recipient_key_changed", "This request's recipient changed. Ask them to send a new request."],
    ["recipient_or_scope_unavailable", "This request is no longer available. Ask them to send a new request."],
  ])("keeps %s actionable across grouped owner decisions without exporting", async (code, message) => {
    mocks.scopeRequest.mockRejectedValue(commerceActionError({ detail: { code } }, 409));
    const { buildConsentExportForScope } = await import("@/lib/consent/export-builder");
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));
    await expect(act(async () => result.current.handleApproveBundle([
      { ...consent(), scope: "attr.travel.plans", metadata: { scope_handle: "exact-handle" } },
    ], { quiet: true }))).rejects.toThrow(message);
    expect(buildConsentExportForScope).not.toHaveBeenCalled();
    expect(mocks.approveInactive).not.toHaveBeenCalled();
    expect(mocks.approvePendingConsent).not.toHaveBeenCalled();
  });
});
