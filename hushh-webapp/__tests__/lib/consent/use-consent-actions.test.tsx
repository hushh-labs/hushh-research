import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  approvePendingConsent: vi.fn(),
  denyPendingConsent: vi.fn(),
  revokeConsent: vi.fn(),
  onConsentMutated: vi.fn(),
  toastPromise: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastLoading: vi.fn(),
  toastSuccess: vi.fn(),
  listEntries: vi.fn(),
  getIdToken: vi.fn(async () => "id-token"),
}));

vi.mock("@/lib/services/consent-center-service", () => ({
  ConsentCenterService: { listEntries: mocks.listEntries },
}));

vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getIdToken: mocks.getIdToken },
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

const ensureFreshPlaidMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/consent/financial-plaid-export-refresh", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/consent/financial-plaid-export-refresh")>();
  return {
    ...actual,
    ensureFreshPlaidProjectionForScope: ensureFreshPlaidMock,
  };
});

import { PlaidExportRefreshError } from "@/lib/consent/financial-plaid-export-refresh";
import { useConsentActions, type PendingConsent } from "@/lib/consent";
import { BUNDLE_DECISION_CONCURRENCY } from "@/lib/consent/use-consent-actions";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function consent(id = "req-1"): PendingConsent {
  return {
    id,
    developer: "Macy's CRM",
    scope: "crm.profile.update",
    requestedAt: Date.now(),
  };
}

describe("useConsentActions async action locks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deduplicates approve calls for the same request while in flight", async () => {
    const pending = deferredResponse();
    mocks.approvePendingConsent.mockReturnValueOnce(pending.promise);

    const { result } = renderHook(() =>
      useConsentActions({ userId: "user-1" }),
    );

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.handleApprove(consent("req-approve"));
      second = result.current.handleApprove(consent("req-approve"));
    });

    expect(first).toBe(second);
    await waitFor(() =>
      expect(result.current.isRequestBusy("req-approve")).toBe(true),
    );
    await waitFor(() => expect(mocks.approvePendingConsent).toHaveBeenCalledTimes(1));

    await act(async () => {
      pending.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      await first;
    });

    await waitFor(() =>
      expect(result.current.isRequestBusy("req-approve")).toBe(false),
    );
    expect(mocks.onConsentMutated).toHaveBeenCalledWith("user-1");
  });

  it("deduplicates deny calls for the same request while in flight", async () => {
    const pending = deferredResponse();
    mocks.denyPendingConsent.mockReturnValueOnce(pending.promise);

    const { result } = renderHook(() =>
      useConsentActions({ userId: "user-1" }),
    );

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.handleDeny("req-deny");
      second = result.current.handleDeny("req-deny");
    });

    expect(first).toBe(second);
    await waitFor(() =>
      expect(result.current.isRequestBusy("req-deny")).toBe(true),
    );
    expect(mocks.denyPendingConsent).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      await first;
    });

    await waitFor(() =>
      expect(result.current.isRequestBusy("req-deny")).toBe(false),
    );
  });

  it("stops each person's access when two people hold the same scope", async () => {
    const pending = deferredResponse();
    mocks.revokeConsent.mockReturnValue(pending.promise);
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    act(() => {
      void result.current.handleRevoke("attr.food.*", "req-alice", { quiet: true });
    });
    expect(result.current.isScopeBusy("attr.food.*", "req-alice")).toBe(true);
    expect(result.current.isScopeBusy("attr.food.*", "req-bob")).toBe(false);

    act(() => {
      void result.current.handleRevoke("attr.food.*", "req-bob", { quiet: true });
    });
    expect(
      mocks.revokeConsent.mock.calls.map((call) => call[0].requestId),
    ).toEqual(["req-alice", "req-bob"]);
  });

  it("deduplicates revoke calls for the same scope while in flight", async () => {
    const pending = deferredResponse();
    mocks.revokeConsent.mockReturnValueOnce(pending.promise);

    const { result } = renderHook(() =>
      useConsentActions({ userId: "user-1" }),
    );

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.handleRevoke("attr.shopping.*");
      second = result.current.handleRevoke("attr.shopping.*");
    });

    expect(first).toBe(second);
    await waitFor(() =>
      expect(result.current.isScopeBusy("attr.shopping.*")).toBe(true),
    );
    expect(mocks.revokeConsent).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(new Response(JSON.stringify({ lockVault: false }), { status: 200 }));
      await first;
    });

    await waitFor(() =>
      expect(result.current.isScopeBusy("attr.shopping.*")).toBe(false),
    );
  });
});

type ToastPromiseOptions = {
  loading: string;
  success: string | ((value: unknown) => string);
  error: string | ((error: Error) => string);
};

function lastToastPromise(): { promise: Promise<unknown>; options: ToastPromiseOptions } {
  const call = mocks.toastPromise.mock.calls.at(-1);
  if (!call) throw new Error("toast.promise was not called");
  return { promise: call[0] as Promise<unknown>, options: call[1] as ToastPromiseOptions };
}

function renderSuccess(options: ToastPromiseOptions, value: unknown): string {
  return typeof options.success === "function" ? options.success(value) : options.success;
}

function renderError(options: ToastPromiseOptions, error: Error): string {
  return typeof options.error === "function" ? options.error(error) : options.error;
}

describe("useConsentActions grouped decisions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // A grouped request used to be decided strictly one item after another. It
  // now runs at most BUNDLE_DECISION_CONCURRENCY at once, settles every item,
  // and says how many went through when some did not.
  it("allows every item with bounded concurrency and one progress state", async () => {
    // Active is read first, then what is still waiting.
    mocks.listEntries
      .mockResolvedValueOnce({ items: [], has_more: false })
      .mockResolvedValueOnce({ items: [{ request_id: "req-4", status: "pending" }], has_more: false });
    let inFlight = 0;
    let maxInFlight = 0;
    mocks.approvePendingConsent.mockImplementation(async (input: { requestId: string }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return input.requestId === "req-4"
        ? new Response("{}", { status: 400 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));
    const consents = ["req-1", "req-2", "req-3", "req-4", "req-5"].map(consent);

    let error: unknown;
    await act(async () => {
      await result.current
        .handleApproveBundle(consents, { bundleId: "bundle-1", quiet: true })
        .catch((caught: unknown) => {
          error = caught;
        });
    });

    expect(mocks.approvePendingConsent).toHaveBeenCalledTimes(5);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(BUNDLE_DECISION_CONCURRENCY);
    expect((error as Error).message).toBe("Shared 4 of 5. Try the rest again.");
    expect(result.current.bundleProgress).toBeNull();
    // Quiet callers own the reporting.
    expect(mocks.toastLoading).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("names the outcome it was given once every item went through", async () => {
    mocks.approvePendingConsent.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleApproveBundle([consent("req-a"), consent("req-b")], {
        bundleId: "bundle-2",
        successMessage: "Kushal can now see your Food preferences.",
      });
    });

    expect(mocks.toastLoading).toHaveBeenCalledWith(
      expect.stringMatching(/^Allowing \d of 2\.\.\.$/),
      { id: "bundle-2" },
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Kushal can now see your Food preferences.",
      expect.objectContaining({ id: "bundle-2" }),
    );
    mocks.toastSuccess.mock.calls.at(-1)![1].action.onClick();
    expect(requestInternalAppNavigation).toHaveBeenCalledWith({
      href: "/one/consent?tab=active&requestId=req-a",
      scroll: false,
    });
  });

  it("offers no link to access after a decline", async () => {
    mocks.denyPendingConsent.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleDenyBundle(["req-a"], { bundleId: "bundle-3" });
    });

    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Declined. Nothing was shared.",
      { id: "bundle-3", duration: 3000 },
    );
  });
});

describe("useConsentActions partial decisions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Localhost run 4 (R5): the owner could only allow or decline a whole
  // request. Allowing part of it approves the chosen items and declines the
  // rest, each through its own per-item call, under the same bound.
  it("approves the chosen items and declines the rest, bounded, in one progress state", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const settle = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    mocks.approvePendingConsent.mockImplementation(settle);
    mocks.denyPendingConsent.mockImplementation(settle);
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleDecideBundle(
        [consent("req-food"), consent("req-diet")],
        ["req-events", "req-tax"],
        { bundleId: "bundle-mixed", successMessage: "Kushal can now see your Food preferences and Diet. Events and Tax weren't shared." },
      );
    });

    expect(mocks.approvePendingConsent.mock.calls.map(([input]) => input.requestId).sort()).toEqual(["req-diet", "req-food"]);
    expect(mocks.denyPendingConsent.mock.calls.map(([input]) => input.requestId).sort()).toEqual(["req-events", "req-tax"]);
    expect(maxInFlight).toBeLessThanOrEqual(BUNDLE_DECISION_CONCURRENCY);
    expect(result.current.bundleProgress).toBeNull();
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Kushal can now see your Food preferences and Diet. Events and Tax weren't shared.",
      expect.objectContaining({ id: "bundle-mixed" }),
    );
  });
});

describe("useConsentActions owner-facing toasts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("says what allowing did, in plain words and without an emoji", async () => {
    mocks.approvePendingConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleApprove(consent("req-allow"));
    });

    const { promise, options } = lastToastPromise();
    expect(options.loading).toBe("Allowing...");
    const resolved = await promise;
    const shown = options.success(resolved);
    expect(shown.message).toBe("Allowed. They can open it now.");
    expect(shown.message).not.toMatch(/[✅❌\u{1f512}]/u);
    expect(shown.action.label).toBe("View");
    shown.action.onClick();
    expect(requestInternalAppNavigation).toHaveBeenCalledWith({
      href: "/one/consent?tab=active&requestId=req-allow",
      scroll: false,
    });
  });

  it("never shows a raw 400 body when allowing fails", async () => {
    mocks.approvePendingConsent.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          detail: "psycopg2.errors.UndefinedColumn: column consent_requests.expiry does not exist",
        }),
        { status: 400 },
      ),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleApprove(consent("req-allow-fail"));
    });

    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(error).toBeInstanceOf(Error);
    const shown = renderError(options, error as Error);
    expect(shown).toBe("Could not allow this. Nothing was shared.");
    expect(shown).not.toMatch(/psycopg2|column|detail/i);
  });

  it("maps a short, marker-free backend refusal to the owner sentence", async () => {
    // "This request has already expired." is safe by the marker rule, but it
    // is still the backend's sentence. Only text this hook wrote may reach the
    // owner; the thrown error keeps the backend's words for the console.
    mocks.approvePendingConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "This request has already expired." }), {
        status: 400,
      }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleApprove(consent("req-allow-expired"));
    });

    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect((error as Error).message).toBe("This request has already expired.");
    expect(renderError(options, error as Error)).toBe("Could not allow this. Nothing was shared.");
  });

  it("lets a sentence the hook wrote for the owner through", async () => {
    // A developer request that arrived without a connector public key cannot
    // be allowed; the hook says so in its own words before any network call.
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleApprove({
        ...consent("req-allow-no-key"),
        metadata: { request_source: "developer_api_v1" },
      });
    });

    expect(mocks.approvePendingConsent).not.toHaveBeenCalled();
    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(renderError(options, error as Error)).toBe(
      "This app needs to send the request again before you can allow it.",
    );
  });

  it("says there is nothing to share instead of the builder's sentence", async () => {
    const { buildConsentExportForScope, ConsentExportNoDataError } = await import(
      "@/lib/consent/export-builder"
    );
    vi.mocked(buildConsentExportForScope).mockRejectedValueOnce(
      new ConsentExportNoDataError("Private analysis source material cannot be exported."),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleApprove({
        ...consent("req-allow-empty"),
        scope: "attr.shopping.*",
      });
    });

    expect(mocks.approvePendingConsent).not.toHaveBeenCalled();
    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    const shown = renderError(options, error as Error);
    expect(shown).toBe("There is nothing to share for this yet. Nothing was shared.");
    expect(shown).not.toMatch(/export|PKM/i);
  });

  it("says what declining did", async () => {
    mocks.denyPendingConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleDeny("req-decline");
    });

    const { promise, options } = lastToastPromise();
    expect(options.loading).toBe("Declining...");
    expect(renderSuccess(options, await promise)).toBe("Declined. Nothing was shared.");
  });

  it("falls back to a plain sentence when declining fails with an empty body", async () => {
    mocks.denyPendingConsent.mockResolvedValueOnce(new Response("", { status: 500 }));
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleDeny("req-decline-fail");
    });

    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(renderError(options, error as Error)).toBe("Could not decline this. Try again.");
  });

  it("maps the deny route's own generic string to the owner sentence", async () => {
    // app/api/consent/pending/deny/route.ts always answers a backend failure
    // with this exact string. It is short and marker-free, so only a rule
    // that knows the route's vocabulary keeps it off the owner's screen.
    mocks.denyPendingConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Failed to deny consent" }), { status: 500 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleDeny("req-decline-route");
    });

    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(renderError(options, error as Error)).toBe("Could not decline this. Try again.");
  });

  it("says that sharing stopped", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ lockVault: false }), { status: 200 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleRevoke("attr.profile.city");
    });

    const { promise, options } = lastToastPromise();
    expect(options.loading).toBe("Stopping...");
    expect(renderSuccess(options, await promise)).toBe("Sharing stopped.");
  });

  it("scopes a vault-owner revoke's lock request to the account that started it", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ lockVault: true }), { status: 200 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const lock = vi.fn();
    window.addEventListener("vault-lock-requested", lock as EventListener, { once: true });
    try {
      await act(async () => {
        await result.current.handleRevoke("vault.owner");
      });
      expect(lock).toHaveBeenCalledTimes(1);
      expect((lock.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
        userId: "user-1",
      });
    } finally {
      window.removeEventListener("vault-lock-requested", lock as EventListener);
    }
  });

  it("never shows the revoke route's nested envelope, nor the backend sentence inside it", async () => {
    // app/api/consent/revoke/route.ts wraps the backend body verbatim as
    // { error: responseText }, and the backend raises HTTPException(detail=...),
    // so the body is JSON inside JSON. The peeled sentence stays on the thrown
    // error for the console; the owner reads the fallback.
    mocks.revokeConsent.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: JSON.stringify({ detail: "User ID does not match authenticated user" }),
        }),
        { status: 403 },
      ),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleRevoke("attr.profile.city");
    });

    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("User ID does not match authenticated user");
    const shown = renderError(options, error as Error);
    expect(shown).not.toMatch(/[{}"]|detail|User ID/);
    expect(shown).toBe("Could not stop sharing. Try again.");
  });

  it("never shows the revoke route's own catch sentence", async () => {
    // app/api/consent/revoke/route.ts answers its own catch with
    // { error: `Internal server error: ${error}` }; short, marker-free, and a
    // developer's sentence all the same.
    mocks.revokeConsent.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: "Internal server error: TypeError: fetch failed" }),
        { status: 500 },
      ),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleRevoke("attr.profile.city");
    });

    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    const shown = renderError(options, error as Error);
    expect(shown).not.toMatch(/internal|TypeError|fetch/i);
    expect(shown).toBe("Could not stop sharing. Try again.");
  });

  it("never shows the middleware's 401 detail", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: JSON.stringify({ detail: "Token validation failed." }) }),
        { status: 401 },
      ),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleRevoke("attr.profile.city");
    });

    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    const shown = renderError(options, error as Error);
    expect(shown).not.toMatch(/token/i);
    expect(shown).toBe("Your unlock expired, so sharing did not stop. Unlock your vault, then try again.");
  });

  it("falls back when the revoke route hands over an envelope it cannot unwrap", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: JSON.stringify({ unexpected: true }) }), {
        status: 500,
      }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleRevoke("attr.profile.email");
    });

    const { promise, options } = lastToastPromise();
    const error = await promise.then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(renderError(options, error as Error)).toBe("Could not stop sharing. Try again.");
  });
});

/**
 * A quiet caller owns the reporting and may put the thrown message in front
 * of the owner (the chat transcript does), so the rejection must carry the
 * owner sentence, with the backend's own words kept on `cause` for the
 * console. The old quiet path rethrew the peeled backend error as-is, which
 * put "Token validation failed." in the transcript.
 */
describe("useConsentActions quiet rejections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function rejection(run: () => Promise<void>): Promise<Error> {
    let caught: unknown = null;
    await act(async () => {
      try {
        await run();
      } catch (error) {
        caught = error;
      }
    });
    expect(caught).toBeInstanceOf(Error);
    return caught as Error;
  }

  it("rejects an allow with the owner sentence and keeps the 401 detail as cause", async () => {
    mocks.approvePendingConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "Token validation failed." }), { status: 401 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleApprove(consent("req-quiet-allow"), { quiet: true }),
    );

    expect(error.message).toBe("Could not allow this. Nothing was shared.");
    expect(error.message).not.toMatch(/token/i);
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).message).toBe("Token validation failed.");
    expect(mocks.toastPromise).not.toHaveBeenCalled();
    expect(result.current.isRequestBusy("req-quiet-allow")).toBe(false);
  });

  it("lets a sentence the hook wrote for the owner through under quiet", async () => {
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleApprove(
        { ...consent("req-quiet-no-key"), metadata: { request_source: "developer_api_v1" } },
        { quiet: true },
      ),
    );

    expect(mocks.approvePendingConsent).not.toHaveBeenCalled();
    expect(error.message).toBe(
      "This app needs to send the request again before you can allow it.",
    );
  });

  it("rejects a decline with the owner sentence, never the route's string", async () => {
    mocks.denyPendingConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Failed to deny consent" }), { status: 500 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleDeny("req-quiet-decline", { quiet: true }),
    );

    expect(error.message).toBe("Could not decline this. Try again.");
    expect((error.cause as Error).message).toBe("Failed to deny consent");
    expect(mocks.toastPromise).not.toHaveBeenCalled();
  });

  it("rejects a revoke with the owner sentence and the nested detail as cause", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: JSON.stringify({ detail: "Token validation failed." }) }),
        { status: 401 },
      ),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleRevoke("attr.profile.city", null, { quiet: true }),
    );

    expect(error.message).toBe(
      "Your unlock expired, so sharing did not stop. Unlock your vault, then try again.",
    );
    expect(error.message).not.toMatch(/[{}"]|detail|token/i);
    expect(((error.cause as Error).cause as Error).message).toBe("Token validation failed.");
    expect(mocks.toastPromise).not.toHaveBeenCalled();
  });

  const notFound = () =>
    new Response(
      JSON.stringify({
        error: JSON.stringify({
          detail: { code: "CONSENT_GRANT_NOT_FOUND", message: "No active consent found for the requested grant" },
        }),
      }),
      { status: 404 },
    );
  const activePage = (items: Array<Record<string, unknown>>) => ({
    user_id: "user-1",
    actor: "investor",
    surface: "active",
    query: "",
    page: 1,
    limit: 100,
    total: items.length,
    has_more: false,
    items,
  });

  it("says access already ended only after the server confirms nothing live remains", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(notFound());
    mocks.listEntries.mockResolvedValueOnce(activePage([]));
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleRevoke("attr.profile.city", "req_old");
    });

    const { promise, options } = lastToastPromise();
    expect(renderSuccess(options, await promise)).toBe(
      "This access had already ended. Nothing more to stop.",
    );
    expect(mocks.listEntries).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "active", force: true }),
    );
    expect(mocks.onConsentMutated).toHaveBeenCalledWith("user-1");
  });

  it("cannot confirm the stop when the scope is still live under another id", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(notFound());
    mocks.listEntries.mockResolvedValueOnce(
      activePage([{ scope: "attr.profile.city", request_id: "req_x", counterpart_id: "riya" }]),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleRevoke("attr.profile.city", "req_old", {
        quiet: true,
        counterpartId: "sam",
      }),
    );

    expect(error.message).toBe(
      "We could not confirm whether sharing stopped. Check Active, then try again.",
    );
    expect(mocks.revokeConsent).toHaveBeenCalledTimes(1);
  });

  it("stops the renewed grant of the same person once, by its own request id", async () => {
    mocks.revokeConsent
      .mockResolvedValueOnce(notFound())
      .mockResolvedValueOnce(new Response(JSON.stringify({ lockVault: false }), { status: 200 }));
    mocks.listEntries.mockResolvedValueOnce(
      activePage([
        { scope: "attr.profile.city", request_id: "req_new", counterpart_id: "sam" },
        { scope: "attr.profile.city", request_id: "req_riya", counterpart_id: "riya" },
      ]),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleRevoke("attr.profile.city", "req_old", {
        quiet: true,
        counterpartId: "sam",
      });
    });

    expect(mocks.revokeConsent).toHaveBeenCalledTimes(2);
    expect(mocks.revokeConsent.mock.calls[1]?.[0]).toMatchObject({ requestId: "req_new" });
  });

  it("never says ended when a live grant remains and the person is not known", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(notFound());
    mocks.listEntries.mockResolvedValueOnce(
      activePage([{ scope: "attr.profile.city", request_id: "req_new", counterpart_id: "sam" }]),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleRevoke("attr.profile.city", "req_old", { quiet: true }),
    );

    expect(error.message).toBe("Sharing is still on. Try again.");
    expect(mocks.revokeConsent).toHaveBeenCalledTimes(1);
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();
  });

  it("treats a bare 404 from the route as a failure, never as ended", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleRevoke("attr.profile.city", "req_1", { quiet: true }),
    );

    expect(error.message).toBe("Could not stop sharing. Try again.");
    expect(mocks.listEntries).not.toHaveBeenCalled();
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();
  });

  it("says it could not confirm when the re-read fails", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(notFound());
    mocks.listEntries.mockRejectedValueOnce(new Error("offline"));
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleRevoke("attr.profile.city", "req_1", { quiet: true }),
    );

    expect(error.message).toBe(
      "We could not confirm whether sharing stopped. Check Active, then try again.",
    );
  });

  it("says it could not confirm when stopping the renewed grant gets no answer", async () => {
    mocks.revokeConsent
      .mockResolvedValueOnce(notFound())
      .mockResolvedValueOnce(new Response("{}", { status: 504 }));
    mocks.listEntries.mockResolvedValueOnce(
      activePage([{ scope: "attr.profile.city", request_id: "req_new", counterpart_id: "sam" }]),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleRevoke("attr.profile.city", "req_old", { quiet: true, counterpartId: "sam" }),
    );

    expect(error.message).toBe(
      "We could not confirm whether sharing stopped. Check Active, then try again.",
    );
  });

  it("asks which person when a scope-only stop matches several people", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: JSON.stringify({
            detail: { code: "CONSENT_GRANT_AMBIGUOUS", message: "More than one person has this access." },
          }),
        }),
        { status: 409 },
      ),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleRevoke("attr.profile.city", null, { quiet: true }),
    );

    expect(error.message).toMatch(/More than one person has this access, so nothing was stopped/);
  });

  it("keeps the generic stop failure for a server error", async () => {
    mocks.revokeConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "Internal error" }), { status: 500 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    const error = await rejection(() =>
      result.current.handleRevoke("attr.profile.city", null, { quiet: true }),
    );

    expect(error.message).toBe("Could not stop sharing. Try again.");
    expect(mocks.onConsentMutated).not.toHaveBeenCalled();
  });

  it("refreshes live Plaid projection before standard PKM financial approval and surfaces relink guidance", async () => {
    const { buildConsentExportForScope } = await import("@/lib/consent/export-builder");
    vi.mocked(buildConsentExportForScope).mockResolvedValueOnce({
      payload: { portfolio: { total_value: 25000 } },
      sourceContentRevision: 2,
      sourceManifestRevision: 2,
    });
    ensureFreshPlaidMock.mockResolvedValueOnce(undefined);
    mocks.approvePendingConsent.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));

    await act(async () => {
      await result.current.handleApprove({
        ...consent("req-fin-live"),
        scope: "attr.financial.portfolio.*",
      });
    });

    expect(ensureFreshPlaidMock).toHaveBeenCalledWith({
      userId: "user-1",
      scope: "attr.financial.portfolio.*",
      vaultKey: "vault-key",
      vaultOwnerToken: "vault-owner-token",
    });
    expect(buildConsentExportForScope).toHaveBeenCalled();
    expect(mocks.approvePendingConsent).toHaveBeenCalledTimes(1);

    ensureFreshPlaidMock.mockRejectedValueOnce(
      new PlaidExportRefreshError(
        "Reconnect or refresh your linked bank in Connectors before sharing real-time financial information.",
      ),
    );
    const err = await rejection(() =>
      result.current.handleApprove(
        { ...consent("req-fin-relink"), scope: "attr.financial.summary.*" },
        { quiet: true },
      ),
    );
    expect(err.message).toContain("Reconnect or refresh your linked bank");
  });
});

describe("useConsentActions when the answer is lost", () => {
  type Row = Record<string, unknown>;
  const APPROVED = "Allowed. They can open it now.";
  const NOT_SHARED = "Could not allow this. Nothing was shared.";
  const UNCONFIRMED =
    "We could not confirm whether this was shared. Check Active before you try again.";

  function serverHas(rows: { active?: Row[]; pending?: Row[]; more?: boolean } | "offline") {
    mocks.listEntries.mockImplementation(async ({ surface }: { surface: "active" | "pending" }) => {
      if (rows === "offline") throw new Error("offline");
      return { items: rows[surface] ?? [], has_more: rows.more ?? false };
    });
  }
  const live = { request_id: "req-1", scope: "crm.profile.update", status: "active" };
  const waiting = { ...live, status: "pending" };
  const group = (mine: string) => ({
    request_id: null,
    status: "pending",
    bundle_items: [
      { request_id: "req-1", status: mine },
      { request_id: "req-9", status: "pending" },
    ],
  });
  const lost = () => Promise.reject(new TypeError("Failed to fetch"));
  const status = (code: number) => () => Promise.resolve(new Response("{}", { status: code }));

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getIdToken.mockResolvedValue("id-token");
  });

  async function outcome(run: (actions: ReturnType<typeof useConsentActions>) => Promise<void>) {
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));
    let caught: unknown;
    await act(async () => {
      await run(result.current).catch((error: unknown) => {
        caught = error;
      });
    });
    return caught ? (caught as Error).message : "ok";
  }
  const allow = (actions: ReturnType<typeof useConsentActions>) =>
    actions.handleApprove(consent("req-1"), { quiet: true });

  it.each([
    ["the connection dropped and it is shared", lost, { active: [live] }, "ok"],
    ["the gateway timed out and it is shared", status(504), { active: [live] }, "ok"],
    ["a second try is refused because the first worked", status(404), { active: [live] }, "ok"],
    ["the connection dropped and it still waits", lost, { pending: [waiting] }, UNCONFIRMED],
    ["the server failed and it still waits", status(500), { pending: [waiting] }, UNCONFIRMED],
    ["the server refused it and it still waits", status(409), { pending: [waiting] }, NOT_SHARED],
    ["it had expired", status(410), {}, NOT_SHARED],
    ["it may have been decided already and nothing can be read", status(409), "offline", UNCONFIRMED],
    ["the server refused it", status(400), "offline", NOT_SHARED],
    ["the connection dropped and nothing can be read", lost, "offline", UNCONFIRMED],
    ["the server failed and the list is incomplete", status(500), { more: true }, UNCONFIRMED],
    ["it is in neither list", lost, {}, UNCONFIRMED],
  ] as const)("allowing: %s", async (_name, answer, rows, expected) => {
    mocks.approvePendingConsent.mockImplementation(answer);
    serverHas(rows as Parameters<typeof serverHas>[0]);
    expect(await outcome(allow)).toBe(expected);
  });

  it("shows the owner that it was allowed after a lost answer", async () => {
    mocks.approvePendingConsent.mockImplementation(lost);
    serverHas({ active: [{ request_id: null, status: "active", bundle_items: [{ request_id: "req-1", status: "active" }] }] });
    const { result } = renderHook(() => useConsentActions({ userId: "user-1" }));
    await act(async () => {
      await result.current.handleApprove(consent("req-1"));
    });
    expect(await lastToastPromise().promise).toBe(APPROVED);

    // The caller's own wording survives the same recovery.
    await act(async () => {
      await result.current.handleApprove(consent("req-1"), { successMessage: "Dev can now see your name." });
    });
    expect(await lastToastPromise().promise).toBe("Dev can now see your name.");
  });

  it("never says nothing was shared for a group with one unconfirmed item", async () => {
    mocks.approvePendingConsent
      .mockImplementationOnce(status(400))
      .mockImplementationOnce(lost);
    serverHas("offline");
    expect(
      await outcome((actions) =>
        actions.handleApproveBundle([consent("req-1"), consent("req-2")], { quiet: true }),
      ),
    ).toBe(UNCONFIRMED);
  });

  it.each([
    ["it is gone", {}, "ok"],
    ["it was allowed elsewhere", { active: [live] }, "This was already allowed. Open Active to stop sharing."],
    ["it still waits", { pending: [waiting] }, "Could not decline this. Try again."],
    ["its group still waits on another item", { pending: [group("denied")] }, "ok"],
    ["it still waits in its group", { pending: [group("pending")] }, "Could not decline this. Try again."],
    ["its group cannot be read", { pending: [group("unavailable")] }, "Could not decline this. Try again."],
    ["nothing can be read", "offline", "Could not decline this. Try again."],
  ] as const)("declining without an answer: %s", async (_name, rows, expected) => {
    mocks.denyPendingConsent.mockImplementation(lost);
    serverHas(rows as Parameters<typeof serverHas>[0]);
    expect(await outcome((actions) => actions.handleDeny("req-1", { quiet: true }))).toBe(expected);
  });

  it.each([
    ["it stopped", {}, "ok"],
    ["it is still on", { active: [live] }, "Sharing is still on. Try again."],
    ["it is still on under a newer request", { active: [{ ...live, request_id: "req-2", chain_request_ids: ["req-2", "req-1"] }] }, "Sharing is still on. Try again."],
    ["nothing can be read", "offline", "We could not confirm whether sharing stopped. Check Active, then try again."],
  ] as const)("stopping without an answer: %s", async (_name, rows, expected) => {
    mocks.revokeConsent.mockImplementation(lost);
    serverHas(rows as Parameters<typeof serverHas>[0]);
    expect(
      await outcome((actions) => actions.handleRevoke("crm.profile.update", "req-1", { quiet: true })),
    ).toBe(expected);
  });
});
