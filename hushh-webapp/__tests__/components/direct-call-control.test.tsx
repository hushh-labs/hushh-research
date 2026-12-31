import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Activity } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DirectCallControl } from "@/components/direct-messages/direct-call-control";
import { DirectCallingProvider, DirectCallTrigger } from "@/components/direct-messages/direct-calling-provider";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import type { CallView, VerifyPeer } from "@/lib/direct-messages/call-session";
import { publishPendingAuthSessionIdentity, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

const harness = vi.hoisted(() => ({ native: false, available: false, pathname: "/one/messages",
  userId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", firebaseUid: "firebase-caller", loading: false, sessionVerificationRequired: false,
  platform: "web", nativeInitialized: vi.fn(),
  publish: null as ((view: CallView) => void) | null, verify: null as VerifyPeer | null,
  start: vi.fn(async () => undefined), take: vi.fn(async () => undefined), end: vi.fn(async () => undefined), dispose: vi.fn(), initialized: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => harness.pathname }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { uid: harness.firebaseUid, getIdToken: async () => "synthetic-token" },
  userId: harness.userId, loading: harness.loading, sessionVerificationRequired: harness.sessionVerificationRequired }) }));
vi.mock("@capacitor/core", async importOriginal => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return { ...actual, Capacitor: { ...actual.Capacitor, isNativePlatform: () => harness.native, getPlatform: () => harness.platform } };
});
vi.mock("@/lib/services/direct-calls-service", () => ({ DirectCallsService: class {
  capabilities = async () => ({ available: harness.available });
} }));
vi.mock("@/lib/direct-messages/call-session", () => ({ DirectCallSession: class {
  constructor(_service: unknown, publish: (view: CallView) => void, verify: VerifyPeer) { harness.publish = publish; harness.verify = verify; }
  initialize = async () => { harness.initialized(); };
  start = harness.start; end = harness.end; dispose = harness.dispose; answer = vi.fn(); mute = vi.fn(); take = harness.take;
} }));
vi.mock("@/lib/direct-messages/native-call-session", () => ({ NativeCallSession: class {
  constructor(_owner: string, publish: (view: CallView) => void, verify: VerifyPeer) { harness.publish = publish; harness.verify = verify; }
  initialize = async () => { harness.nativeInitialized(); return harness.available; };
  start = harness.start; end = harness.end; dispose = harness.dispose; answer = vi.fn(); mute = vi.fn();
} }));

const props = { ownerId: "synthetic-owner", getIdToken: async () => "synthetic-token", conversationId: "synthetic-conversation",
  peerName: "Synthetic peer", canCall: true, className: "" };
const incoming: CallView = { call: { id: "synthetic-call", conversationId: props.conversationId, state: "ringing", revision: 1,
  expiresAt: 9999999999, isCaller: false, callerDeviceId: "caller", calleeDeviceId: null }, error: null, muted: false, mediaConnected: false };
beforeEach(() => {
  harness.native = false; harness.platform = "web"; harness.available = false; harness.publish = null; harness.verify = null;
  harness.pathname = "/one/messages"; harness.userId = "acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  harness.firebaseUid = "firebase-caller"; harness.loading = false; harness.sessionVerificationRequired = false;
  publishValidatedAuthSessionPrincipal(null);
  vi.clearAllMocks();
});

describe("Messages call presentation", () => {
  it("recreates calling after same-owner session revalidation", async () => {
    harness.available = true;
    const { unmount } = render(<DirectCallControl {...props} />);
    await waitFor(() => expect(harness.initialized).toHaveBeenCalledOnce());
    act(() => publishPendingAuthSessionIdentity("synthetic-firebase"));
    await waitFor(() => expect(harness.dispose).toHaveBeenCalledOnce());
    const before = harness.initialized.mock.calls.length;
    act(() => publishValidatedAuthSessionPrincipal({ firebaseUid: "synthetic-firebase", ownerId: props.ownerId, accountGeneration: 0 }));
    await waitFor(() => expect(harness.initialized).toHaveBeenCalledTimes(before + 1));
    unmount();
    act(() => publishValidatedAuthSessionPrincipal(null));
  });
  it("uses OS-owned iOS calling without page-visibility hangup", async () => {
    harness.native = true; harness.platform = "ios"; harness.available = true;
    const { unmount } = render(<DirectCallControl {...props} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Start voice call" })).toBeEnabled());
    expect(harness.nativeInitialized).toHaveBeenCalledOnce();
    expect(harness.initialized).not.toHaveBeenCalled();
    fireEvent(window, new Event("pagehide"));
    expect(harness.end).not.toHaveBeenCalled();
    unmount();
    expect(harness.dispose).toHaveBeenCalledOnce();
  });
  it("keeps a desktop call when the window is hidden and takes the one the app rang for", async () => {
    harness.available = true;
    let ring!: (message: { type: string; callId: string }) => boolean;
    const stop = vi.fn();
    Object.assign(window, { __HUSHH_DESKTOP__: { notifications: { onCall: (listener: typeof ring) => { ring = listener; return stop; } } } });
    const { unmount } = render(<DirectCallControl {...props} />);
    await waitFor(() => expect(ring).toBeDefined());
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    expect(harness.end).not.toHaveBeenCalled();
    expect(ring({ type: "ringing", callId: "c1" })).toBe(false);
    visibility.mockRestore();
    expect(ring({ type: "answer", callId: "c1" })).toBe(true);
    expect(harness.take.mock.calls).toEqual([["c1", undefined], ["c1", "answer"]]);
    unmount();
    expect(stop).toHaveBeenCalledOnce();
    Reflect.deleteProperty(window, "__HUSHH_DESKTOP__");
  });
  it("keeps disabled release and native callers from opening a foreground substitute", async () => {
    const { unmount } = render(<DirectCallControl {...props} />);
    expect(screen.getByRole("button", { name: "Start voice call" })).toBeDisabled();
    await act(async () => { await Promise.resolve(); });
    expect(harness.initialized).not.toHaveBeenCalled();
    unmount(); harness.native = true; harness.available = true;
    render(<DirectCallControl {...props} />);
    expect(screen.getByRole("button", { name: "Start voice call" })).toBeDisabled();
    expect(harness.initialized).not.toHaveBeenCalled();
  });

  it("uses one modal for incoming verification and gives verification Back priority", async () => {
    harness.available = true;
    render(<DirectCallControl {...props} />);
    await waitFor(() => expect(harness.initialized).toHaveBeenCalledOnce());
    act(() => harness.publish?.(incoming));
    let verification!: Promise<boolean>;
    act(() => { verification = harness.verify!(props.conversationId, "0123456789abcdef"); });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Verify this conversation");
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
    act(() => { expect(unwindBackLayer("/one/messages")).toBe(true); });
    await expect(verification).resolves.toBe(false);
    expect(harness.end).not.toHaveBeenCalled();
    act(() => { unwindBackLayer("/one/messages"); });
    expect(harness.end).toHaveBeenCalledOnce();
  });

  it("shows errors and clears an old owner's verification prompt", async () => {
    harness.available = true;
    const { rerender } = render(<DirectCallControl {...props} />);
    await waitFor(() => expect(harness.initialized).toHaveBeenCalledOnce());
    act(() => harness.publish?.({ ...incoming, call: null, error: "Microphone permission denied." }));
    expect(screen.getByRole("status")).toHaveTextContent("Microphone permission denied.");
    fireEvent.click(screen.getAllByRole("button", { name: "Close", exact: true })[0]!);
    let verification!: Promise<boolean>;
    act(() => { verification = harness.verify!(props.conversationId, "0123456789abcdef"); });
    rerender(<DirectCallControl {...props} ownerId="synthetic-other" />);
    await expect(verification).resolves.toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("App-wide calling ownership", () => {
  const admit = () => publishValidatedAuthSessionPrincipal({ firebaseUid: harness.firebaseUid, ownerId: harness.userId, accountGeneration: 1 });
  const trigger = <DirectCallTrigger conversationId={props.conversationId} peerName={props.peerName} canCall className="" />;

  it.each(["web", "ios"])("keeps one %s transport and incoming verifier across routes", async platform => {
    harness.available = true; harness.platform = platform; harness.native = platform === "ios"; admit();
    const initialize = platform === "ios" ? harness.nativeInitialized : harness.initialized;
    const { rerender, unmount } = render(<DirectCallingProvider>{trigger}</DirectCallingProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: "Start voice call" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Start voice call" }));
    expect(harness.start).toHaveBeenCalledWith(props.conversationId, undefined);
    harness.pathname = "/profile";
    rerender(<DirectCallingProvider><button>Profile settings</button></DirectCallingProvider>);
    expect(harness.dispose).not.toHaveBeenCalled();
    expect(initialize).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Start voice call" })).not.toBeInTheDocument();
    act(() => harness.publish?.(incoming));
    expect(screen.getByRole("button", { name: "Answer" })).toBeVisible();
    let verification!: Promise<boolean>;
    act(() => { verification = harness.verify!(props.conversationId, "0123456789abcdef"); });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    act(() => { expect(unwindBackLayer("/profile")).toBe(true); });
    await expect(verification).resolves.toBe(false);
    expect(harness.end).not.toHaveBeenCalled();
    act(() => { expect(unwindBackLayer("/profile")).toBe(true); });
    expect(harness.end).toHaveBeenCalledOnce();
    unmount();
    expect(harness.dispose).toHaveBeenCalledOnce();
  });

  it("does not enroll Firebase-only, unverified, or public-route sessions", async () => {
    harness.available = true;
    const { rerender } = render(<DirectCallingProvider>{trigger}</DirectCallingProvider>);
    await act(async () => { await Promise.resolve(); });
    expect(harness.initialized).not.toHaveBeenCalled();
    harness.sessionVerificationRequired = true;
    act(admit);
    rerender(<DirectCallingProvider>{trigger}</DirectCallingProvider>);
    expect(harness.initialized).not.toHaveBeenCalled();
    harness.sessionVerificationRequired = false; harness.pathname = "/login";
    rerender(<DirectCallingProvider>{trigger}</DirectCallingProvider>);
    expect(harness.initialized).not.toHaveBeenCalled();
    harness.pathname = "/";
    rerender(<DirectCallingProvider>{trigger}</DirectCallingProvider>);
    await waitFor(() => expect(harness.initialized).toHaveBeenCalledOnce());
  });

  it("returns focus to the Profile control after an incoming call closes", async () => {
    harness.available = true; harness.pathname = "/profile"; admit();
    render(<DirectCallingProvider><button>Profile settings</button></DirectCallingProvider>);
    await waitFor(() => expect(harness.initialized).toHaveBeenCalledOnce());
    const settings = screen.getByRole("button", { name: "Profile settings" });
    // jsdom has no layout; mark only the actual current-route control as visible.
    vi.spyOn(settings, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    settings.focus();
    act(() => harness.publish?.(incoming));
    expect(screen.getByRole("dialog")).toBeVisible();
    act(() => harness.publish?.({ ...incoming, call: null }));
    await waitFor(() => expect(settings).toHaveFocus());
  });

  it("reattaches a retained Messages trigger without restarting incoming transport", async () => {
    harness.available = true; admit();
    const deck = (visible: boolean, conversationId: string) => <DirectCallingProvider>
      <Activity mode={visible ? "visible" : "hidden"}><DirectCallTrigger conversationId={conversationId}
        peerName="Synthetic peer" canCall className="" /></Activity>
      <button>Profile settings</button>
    </DirectCallingProvider>;
    const { rerender } = render(deck(true, props.conversationId));
    await waitFor(() => expect(screen.getByRole("button", { name: "Start voice call" })).toBeEnabled());
    harness.pathname = "/profile";
    rerender(deck(false, props.conversationId));
    expect(screen.queryByRole("button", { name: "Start voice call" })).not.toBeInTheDocument();
    expect(harness.dispose).not.toHaveBeenCalled();
    act(() => harness.publish?.(incoming));
    expect(screen.getByRole("button", { name: "Answer" })).toBeVisible();
    act(() => harness.publish?.({ ...incoming, call: null }));
    harness.pathname = "/one/messages";
    rerender(deck(true, "another-conversation"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Start voice call" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Start voice call" }));
    expect(harness.start).toHaveBeenCalledWith("another-conversation", undefined);
    expect(harness.initialized).toHaveBeenCalledOnce();
  });

  it("retires verification and the old trigger when owner admission is withdrawn", async () => {
    harness.available = true; admit();
    const { rerender } = render(<DirectCallingProvider>{trigger}</DirectCallingProvider>);
    await waitFor(() => expect(harness.initialized).toHaveBeenCalledOnce());
    let verification!: Promise<boolean>;
    act(() => { verification = harness.verify!(props.conversationId, "0123456789abcdef"); });
    act(() => publishPendingAuthSessionIdentity(harness.firebaseUid));
    await expect(verification).resolves.toBe(false);
    expect(harness.dispose).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    harness.userId = "acct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"; harness.firebaseUid = "other-firebase";
    act(admit);
    rerender(<DirectCallingProvider><DirectCallTrigger key="new-owner" conversationId="new-conversation" peerName="Other peer" canCall className="" /></DirectCallingProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: "Start voice call" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Start voice call" }));
    expect(harness.start).toHaveBeenLastCalledWith("new-conversation", undefined);
  });
});
