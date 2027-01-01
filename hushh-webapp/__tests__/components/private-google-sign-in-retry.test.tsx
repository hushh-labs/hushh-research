import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";

const google = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "key", vaultOwnerToken: "token" }) }));
vi.mock("@/lib/vault/session-epoch", () => ({ snapshotVaultSessionEpoch: () => 1, isVaultSessionEpochCurrent: () => true }));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner", generation: 1 }),
  isValidatedAuthSessionOwnerCurrent: () => true,
}));
vi.mock("@/lib/cache/connector-status-cache", () => ({
  fetchPrivateGoogleConnectorStatuses: vi.fn(async () => ({ statuses: { gmail: "connected", calendar: "absent" }, readable: {}, managed: {} })),
  peekPrivateGoogleConnectorStatuses: () => undefined,
}));
vi.mock("@/lib/services/private-google-connections", async (original) => ({
  ...await original<typeof import("@/lib/services/private-google-connections")>(),
  privateGoogleAccounts: vi.fn(async () => []),
}));
vi.mock("@/lib/services/pod-background-config", async (original) => ({
  ...await original<typeof import("@/lib/services/pod-background-config")>(),
  readPodBackgroundConfig: vi.fn(async () => ({})),
}));
vi.mock("@/lib/one/google-native-connect", async (original) => ({
  ...await original<typeof import("@/lib/one/google-native-connect")>(),
  connectGoogleConnector: google.connect,
}));

import { usePrivateGoogleConnectorsModel } from "@/components/connections/private-google-connectors-panel";
import { usePrivateMailboxConnect } from "@/components/gmail/use-private-mailbox-connect";

beforeEach(() => google.connect.mockReset());

test("a refused second account offers Try again that adds an account again", async () => {
  google.connect.mockResolvedValueOnce({ ok: false, code: "SCOPE_NOT_GRANTED" }).mockResolvedValueOnce({ ok: true });
  const { result } = renderHook(() => usePrivateGoogleConnectorsModel({ open: true, visitKey: "gmail" }));
  await act(async () => { await result.current.addConnectorAccount("gmail"); });
  expect(result.current.message).toBe("Google did not grant access to Gmail. Try again and allow access.");
  expect(result.current.retrySignIn).toBeTypeOf("function");
  await act(async () => { result.current.retrySignIn?.(); });
  await waitFor(() => expect(google.connect).toHaveBeenCalledTimes(2));
  expect(google.connect.mock.calls[1]?.[1]).toMatchObject({ mailAccount: { mode: "add" } });
  await waitFor(() => expect(result.current.retrySignIn).toBeNull());
});

test("keeps a failed Gmail retry out of a new Calendar visit", async () => {
  google.connect.mockResolvedValueOnce({ ok: false, code: "SCOPE_NOT_GRANTED" });
  const { result, rerender } = renderHook(
    (visitKey: string) => usePrivateGoogleConnectorsModel({ open: true, visitKey }),
    { initialProps: "gmail" },
  );
  await act(async () => { await result.current.addConnectorAccount("gmail"); });
  expect(result.current.retrySignIn).toBeTypeOf("function");
  rerender("calendar");
  await waitFor(() => expect(result.current.retrySignIn).toBeNull());
  expect(google.connect).toHaveBeenCalledTimes(1);
});

test("reconnecting an account drops the Try again of an earlier add", async () => {
  google.connect.mockResolvedValue({ ok: false, code: "SCOPE_NOT_GRANTED" });
  const { result } = renderHook(() => usePrivateGoogleConnectorsModel({ open: true, visitKey: "gmail" }));
  await act(async () => { await result.current.addConnectorAccount("gmail"); });
  await act(async () => {
    await result.current.reconnectConnectorAccount("gmail", {
      connectorId: "gmail", custody: "pod", accountId: "a".repeat(32), credentialId: "slot", status: "reconnect_required",
    } as unknown as Parameters<typeof result.current.reconnectConnectorAccount>[1]);
  });
  expect(google.connect.mock.calls[1]?.[1]).toMatchObject({ mailAccount: { mode: "reconnect" } });
  expect(result.current.message).toBe("Google did not grant access to Gmail. Try again and allow access.");
  expect(result.current.retrySignIn).toBeNull();
});

test("connecting, adding and reconnecting Google Calendar all ask for the calendar list", async () => {
  google.connect.mockResolvedValue({ ok: false, code: "SIGN_IN_CANCELLED" });
  const { result } = renderHook(() => usePrivateGoogleConnectorsModel({ open: true, visitKey: "calendar" }));
  await waitFor(() => expect(result.current.entries.find((entry) => entry.connector === "calendar")?.canConnect).toBe(true));
  await act(async () => { await result.current.run("calendar", false); });
  await act(async () => { await result.current.addConnectorAccount("calendar"); });
  await act(async () => {
    await result.current.reconnectConnectorAccount("calendar", {
      connectorId: "calendar", custody: "pod", accountId: "a".repeat(32), credentialId: "slot", status: "reconnect_required",
    } as unknown as Parameters<typeof result.current.reconnectConnectorAccount>[1]);
  });
  expect(google.connect.mock.calls.map(([, how]) => [how.includeCalendarList, how.mailAccount?.mode])).toEqual([
    [true, undefined], [true, "add"], [true, "reconnect"],
  ]);
});

test("closing Calendar invalidates the pending sign-in even after the panel reopens", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  google.connect.mockImplementationOnce(async () => {
    await pending;
    return { ok: false, code: "SCOPE_NOT_GRANTED" };
  });
  const { result, rerender } = renderHook(
    (open: boolean) => usePrivateGoogleConnectorsModel({ open, visitKey: "calendar" }),
    { initialProps: true },
  );
  let attempt!: Promise<void>;
  act(() => { attempt = result.current.addConnectorAccount("calendar"); });
  expect(google.connect).toHaveBeenCalledOnce();
  const { isCurrent } = google.connect.mock.calls[0][1];
  expect(isCurrent()).toBe(true);
  expect(result.current.confirmation).toBeNull();
  rerender(false);
  rerender(true);
  expect(isCurrent()).toBe(false);
  await act(async () => { release(); await attempt; });
  expect(result.current.message).toBe("");
  expect(result.current.retrySignIn).toBeNull();
});

test("closing Google's window reports nothing", async () => {
  google.connect.mockResolvedValue({ ok: false, code: "SIGN_IN_CANCELLED" });
  const { result } = renderHook(() => usePrivateGoogleConnectorsModel({ open: true, visitKey: "gmail" }));
  await act(async () => { await result.current.addConnectorAccount("gmail"); });
  expect(google.connect).toHaveBeenCalledOnce();
  expect(result.current.message).toBe("");
  expect(result.current.retrySignIn).toBeNull();
});

test("a phone handoff is not a failure and offers no retry", async () => {
  google.connect.mockResolvedValueOnce({ ok: false, handoff: { url: "https://example.com", code: "x" } });
  const { result } = renderHook(() => usePrivateGoogleConnectorsModel({ open: true, visitKey: "gmail" }));
  await act(async () => { await result.current.addConnectorAccount("gmail"); });
  expect(result.current.retrySignIn).toBeNull();
});

// UAT-12: in Mail, adding a second mailbox that Google refused, or that signed in
// to a mailbox already connected, left only a toast with no control to tap.
describe("Mail add account", () => {
  const mailbox = (session = { include: vi.fn(), refresh: vi.fn() }) => {
    let busy = false;
    const unlock = vi.fn();
    const hook = renderHook(() => usePrivateMailboxConnect({
      ownerId: "owner", vaultOwnerToken: "token", busy, setBusy: (next) => { busy = next; },
      isOwnerCurrent: () => true, session, onUnlock: unlock,
    }));
    return { hook, session, unlock };
  };

  test("a refused add says so in place and Try again adds an account again", async () => {
    google.connect.mockResolvedValueOnce({ ok: false, code: "SCOPE_NOT_GRANTED" }).mockResolvedValueOnce({ ok: true, status: "connected", accountId: "b".repeat(32) });
    const { hook, session } = mailbox();
    await act(async () => { await hook.result.current.connect({ mode: "add" }); });
    expect(hook.result.current.refusal).toBe("Google did not grant access to Mail. Try again and allow access.");
    expect(session.refresh).not.toHaveBeenCalled();
    await act(async () => { hook.result.current.retry?.(); });
    await waitFor(() => expect(google.connect).toHaveBeenCalledTimes(2));
    expect(google.connect.mock.calls[1]?.[1]).toMatchObject({ mailAccount: { mode: "add" } });
    await waitFor(() => expect(hook.result.current.refusal).toBeNull());
    expect(session.include).toHaveBeenCalledWith("b".repeat(32));
  });

  test("signing in to a mailbox already connected shows it and is never reported as added", async () => {
    google.connect.mockResolvedValueOnce({ ok: false, code: "MAIL_ACCOUNT_ALREADY_CONNECTED", accountId: "a".repeat(32) });
    const { hook, session } = mailbox();
    await act(async () => { await hook.result.current.connect({ mode: "add" }); });
    expect(session.include).toHaveBeenCalledWith("a".repeat(32));
    expect(session.refresh).not.toHaveBeenCalled();
    expect(hook.result.current.refusal).toBe("This Mail account is already connected. Choose another Google account.");
    expect(hook.result.current.retry).toBeTypeOf("function");
  });

  test("a locked vault asks to unlock instead of signing in", async () => {
    const session = { include: vi.fn(), refresh: vi.fn() };
    const unlock = vi.fn();
    const hook = renderHook(() => usePrivateMailboxConnect({
      ownerId: "owner", vaultOwnerToken: null, busy: false, setBusy: vi.fn(),
      isOwnerCurrent: () => true, session, onUnlock: unlock,
    }));
    await act(async () => { await hook.result.current.connect({ mode: "add" }); });
    expect(unlock).toHaveBeenCalledOnce();
    expect(google.connect).not.toHaveBeenCalled();
  });

  test("upgrading a hub-bridged mailbox omits mailAccount, passes upgradeCustody, and retries cleanly", async () => {
    google.connect
      .mockResolvedValueOnce({ ok: false, code: "SIGN_IN_CANCELLED" })
      .mockResolvedValueOnce({ ok: true, status: "connected" });
    const { hook, session } = mailbox();
    await act(async () => { await hook.result.current.connect({ mode: "upgrade" }); });
    expect(google.connect).toHaveBeenCalledTimes(1);
    expect(google.connect.mock.calls[0]?.[1]).toMatchObject({ upgradeCustody: true });
    expect(google.connect.mock.calls[0]?.[1]?.mailAccount).toBeUndefined();
    // Closing Google's window is not a failure, so nothing is said.
    expect(hook.result.current.refusal).toBeNull();
    expect(session.refresh).not.toHaveBeenCalled();

    await act(async () => { await hook.result.current.connect({ mode: "upgrade" }); });
    await waitFor(() => expect(google.connect).toHaveBeenCalledTimes(2));
    expect(google.connect.mock.calls[1]?.[1]).toMatchObject({ upgradeCustody: true });
    expect(google.connect.mock.calls[1]?.[1]?.mailAccount).toBeUndefined();
    await waitFor(() => expect(hook.result.current.refusal).toBeNull());
    expect(session.refresh).toHaveBeenCalledOnce();
  });
});
