import { webcrypto } from "node:crypto";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DirectMessageForwardDialog } from "@/components/direct-messages/direct-message-forward-dialog";
import { ConnectionsService } from "@/lib/services/connections-service";
import { DirectMessagesService, type DirectMessage } from "@/lib/services/direct-messages-service";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";

const auth = vi.hoisted(() => ({ current: true }));
const receipts = vi.hoisted(() => new Map<string, { value: unknown; revision: number }>());
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => auth.current ? { userId: "owner" } : null,
  isValidatedAuthSessionOwnerCurrent: () => auth.current,
}));
vi.mock("@/lib/services/connections-service", () => ({
  ConnectionsService: { listConnectionsPage: vi.fn() },
}));
vi.mock("@/lib/services/direct-messages-service", () => ({
  DirectMessagesService: { sendMessage: vi.fn(), getAttachment: vi.fn() },
}));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  SecureDurableResourceService: {
    read: vi.fn(async (_owner: string, key: string) => {
      const entry = receipts.get(key);
      return entry ? { ...entry, generation: 0 } : null;
    }),
    version: vi.fn(async (_owner: string, key: string) => ({ generation: 0, revision: receipts.get(key)?.revision ?? 0 })),
    write: vi.fn(async ({ resourceKey, value, expected }: { resourceKey: string; value: unknown; expected: { revision: number } }) => {
      if ((receipts.get(resourceKey)?.revision ?? 0) !== expected.revision) throw new Error("stale receipt");
      const revision = expected.revision + 1;
      receipts.set(resourceKey, { value, revision });
      return { generation: 0, revision };
    }),
  },
}));
vi.mock("@/components/direct-messages/direct-message-shared-content", () => ({
  directMessagePlainText: (content: string) => content.startsWith("opaque:") ? null : content,
}));
vi.mock("@/components/connections/connection-person-avatar", () => ({ ConnectionPersonAvatar: () => null }));
vi.mock("@/components/ui/dialog", async () => {
  const React = await import("react");
  return {
    Dialog: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    DialogContent: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
    DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  };
});

const person = { userId: "other", connectionId: "connection", publicPersonRef: "person-ref",
  displayName: "Alex", photoUrl: null, createdAt: null };
const message: DirectMessage = { id: "message-1", conversationId: "thread-1", senderIsViewer: false,
  content: "Hello there", createdAt: "2026-12-16T00:00:00Z", readAt: null };
const result = { conversation: { id: "target-thread" }, message: { id: "sent-message" } };
const user = { getIdToken: vi.fn(async () => "token") };
const current = () => auth.current;
function show(overrides: Partial<React.ComponentProps<typeof DirectMessageForwardDialog>> = {}) {
  const props = { message, ownerId: "owner", user, vaultKey: "a".repeat(64), isCurrent: current,
    onClose: vi.fn(), onBusyChange: vi.fn(), onSent: vi.fn(), ...overrides };
  return { ...render(<DirectMessageForwardDialog {...props} />), props };
}
async function choose() {
  fireEvent.click(await screen.findByRole("button", { name: "Choose Alex" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("crypto", webcrypto);
  receipts.clear();
  auth.current = true;
  vi.mocked(ConnectionsService.listConnectionsPage).mockResolvedValue({ items: [person], page: 1, hasMore: false, totalCount: 1 });
  vi.mocked(DirectMessagesService.sendMessage).mockResolvedValue(result as never);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("forward a People message", () => {
  it("selects a recipient on the forwarding screen and sends only after an explicit press", async () => {
    const { props } = show();
    await choose();
    expect(DirectMessagesService.sendMessage).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Choose Alex" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(DirectMessagesService.sendMessage).toHaveBeenCalledTimes(1));
    expect(DirectMessagesService.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      content: "Hello there", recipientPersonRef: "person-ref", clientMessageId: expect.any(String),
    }));
    expect(props.onSent).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
  });

  it("keeps the retry ID after an uncertain send and reopening the dialog", async () => {
    vi.mocked(DirectMessagesService.sendMessage).mockRejectedValueOnce(new Error("response lost"));
    const view = show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await screen.findByRole("alert");
    const first = vi.mocked(DirectMessagesService.sendMessage).mock.calls[0][0].clientMessageId;
    view.unmount();
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(DirectMessagesService.sendMessage).toHaveBeenCalledTimes(2));
    expect(vi.mocked(DirectMessagesService.sendMessage).mock.calls[1][0].clientMessageId).toBe(first);
    expect([...receipts.values()][0].value).toEqual(expect.objectContaining({ state: "sent", id: first }));
  });

  it("allows only one in-flight send", async () => {
    let finish!: (value: typeof result) => void;
    vi.mocked(DirectMessagesService.sendMessage).mockImplementation(() => new Promise(resolve => { finish = resolve as typeof finish; }));
    const { props } = show();
    await choose();
    const button = screen.getByRole("button", { name: "Send", exact: true });
    fireEvent.click(button); fireEvent.click(button);
    await waitFor(() => expect(DirectMessagesService.sendMessage).toHaveBeenCalledTimes(1));
    await act(async () => finish(result));
    expect(props.onSent).toHaveBeenCalledTimes(1);
  });

  it("does not send after the authenticated session changes", async () => {
    let finishToken!: (token: string) => void;
    user.getIdToken.mockResolvedValueOnce("token").mockImplementationOnce(() => new Promise(resolve => { finishToken = resolve; }));
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(user.getIdToken).toHaveBeenCalledTimes(2));
    auth.current = false;
    await act(async () => finishToken("old-token"));
    expect(DirectMessagesService.sendMessage).not.toHaveBeenCalled();
  });

  it("rechecks access to an attachment before sending it", async () => {
    vi.mocked(DirectMessagesService.getAttachment).mockResolvedValue(new Blob(["file"], { type: "text/plain" }));
    show({ message: { ...message, content: "", kind: "document", attachment: { kind: "document", name: "notes.txt", mimeType: "text/plain", size: 4 } } });
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(DirectMessagesService.sendMessage).toHaveBeenCalledTimes(1));
    expect(DirectMessagesService.getAttachment).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "thread-1", messageId: "message-1" }));
    expect(vi.mocked(DirectMessagesService.sendMessage).mock.calls[0][0].attachment?.name).toBe("notes.txt");
  });

  it("does not post if the session changes while an attachment is loading", async () => {
    let finish!: (blob: Blob) => void;
    vi.mocked(DirectMessagesService.getAttachment).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    show({ message: { ...message, content: "", kind: "document", attachment: { kind: "document", name: "notes.txt", mimeType: "text/plain", size: 4 } } });
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(DirectMessagesService.getAttachment).toHaveBeenCalledTimes(1));
    auth.current = false;
    await act(async () => finish(new Blob(["file"], { type: "text/plain" })));
    expect(DirectMessagesService.sendMessage).not.toHaveBeenCalled();
  });

  it("requires an unlocked vault before recording a retry or sending", async () => {
    show({ vaultKey: null });
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    expect(screen.getByRole("alert").textContent).toContain("Unlock your vault");
    expect(receipts.size).toBe(0);
    expect(DirectMessagesService.sendMessage).not.toHaveBeenCalled();
  });

  it("does not send if encrypted retry storage cannot commit", async () => {
    vi.mocked(SecureDurableResourceService.write).mockRejectedValueOnce(new Error("storage unavailable"));
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not prepare");
    expect(DirectMessagesService.sendMessage).not.toHaveBeenCalled();
  });

  it("does not overwrite a retry receipt created by another tab", async () => {
    vi.mocked(SecureDurableResourceService.version).mockResolvedValueOnce({ generation: 0, revision: 1 });
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not prepare");
    expect(DirectMessagesService.sendMessage).not.toHaveBeenCalled();
  });

  it("uses a new ID for a deliberate second forward after confirmed delivery", async () => {
    const view = show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(DirectMessagesService.sendMessage).toHaveBeenCalledTimes(1));
    const first = vi.mocked(DirectMessagesService.sendMessage).mock.calls[0][0].clientMessageId;
    view.unmount();
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(DirectMessagesService.sendMessage).toHaveBeenCalledTimes(2));
    expect(vi.mocked(DirectMessagesService.sendMessage).mock.calls[1][0].clientMessageId).not.toBe(first);
  });

  it("lets the user retry when connections could not load", async () => {
    vi.mocked(ConnectionsService.listConnectionsPage).mockRejectedValueOnce(new Error("unavailable"));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Choose Alex" })).toBeTruthy();
  });

  it("does not offer indistinguishable same-name recipients", async () => {
    vi.mocked(ConnectionsService.listConnectionsPage).mockResolvedValue({ items: [person,
      { ...person, userId: "other-2", connectionId: "connection-2", publicPersonRef: "person-ref-2" }], page: 1, hasMore: false, totalCount: 2 });
    show();
    const choices = await screen.findAllByRole("button", { name: "Choose Alex, Account details unavailable" });
    expect(choices).toHaveLength(2);
    expect(choices.every(choice => (choice as HTMLButtonElement).disabled)).toBe(true);
  });

  it("never forwards an opaque sharing card", () => {
    show({ message: { ...message, content: "opaque:grant" } });
    expect(screen.getByRole("alert").textContent).toContain("can no longer be forwarded");
    expect(ConnectionsService.listConnectionsPage).not.toHaveBeenCalled();
  });

  it("closes on unhandled Escape when idle and yields to higher-layer portals, defaultPrevented, or in-flight sends", async () => {
    const { props } = show();
    await screen.findByRole("button", { name: "Choose Alex" });

    const prevented = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
    prevented.preventDefault();
    window.dispatchEvent(prevented);
    expect(props.onClose).not.toHaveBeenCalled();

    const portal = document.createElement("div");
    portal.setAttribute("data-slot", "dialog-content");
    const nestedButton = document.createElement("button");
    portal.appendChild(nestedButton);
    document.body.appendChild(portal);
    try {
      fireEvent.keyDown(nestedButton, { key: "Escape" });
      expect(props.onClose).not.toHaveBeenCalled();
    } finally {
      portal.remove();
    }

    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);

    let finish!: (value: typeof result) => void;
    vi.mocked(DirectMessagesService.sendMessage).mockImplementation(() => new Promise(resolve => { finish = resolve as typeof finish; }));
    props.onClose.mockClear();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
    await waitFor(() => expect(DirectMessagesService.sendMessage).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).not.toHaveBeenCalled();
    await act(async () => finish(result));
  });
});

describe("forward review dismissal", () => {
  const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
  afterEach(() => {
    if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
    else Reflect.deleteProperty(HTMLElement.prototype, "animate");
  });

  function animateReview() {
    const animations: Array<{ onfinish?: () => void }> = [];
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value() {
        const animation = { onfinish: undefined, currentTime: 48, cancel: vi.fn() };
        animations.push(animation);
        return animation;
      },
    });
    const finish = () => act(() => {
      for (const animation of animations.splice(0)) animation.onfinish?.();
    });
    const onRestoreFocus = vi.fn();
    const onExited = vi.fn();
    const view = show({ onRestoreFocus, onExited });
    finish();
    const layer = screen.getByRole("heading", { name: "Forward message" }).closest("section")!.parentElement!;
    const close = () => view.rerender(<DirectMessageForwardDialog {...view.props} open={false} />);
    return { ...view, close, layer, finish, onRestoreFocus, onExited };
  }

  it("retains the selected recipient without accepting actions or reloading connections, then restores focus", async () => {
    const { close, layer, finish, onRestoreFocus, onExited, props } = animateReview();
    await choose();
    const send = screen.getByRole("button", { name: "Send" });
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    close();
    expect(layer).toHaveAttribute("inert");
    expect(layer).toHaveAttribute("aria-hidden", "true");
    expect(layer.style.pointerEvents).toBe("none");
    expect(layer).toHaveTextContent("Alex");
    expect(onRestoreFocus).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(send);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(DirectMessagesService.sendMessage).not.toHaveBeenCalled();
    expect(SecureDurableResourceService.read).not.toHaveBeenCalled();
    finish();
    expect(layer).not.toBeInTheDocument();
    expect(onRestoreFocus).toHaveBeenCalledTimes(1);
    expect(onExited).toHaveBeenCalledTimes(1);
    expect(ConnectionsService.listConnectionsPage).toHaveBeenCalledTimes(1);
  });

  it("ignores a late recipient list and leaves focus where a tap through the exit put it", async () => {
    let finishList!: (value: Awaited<ReturnType<typeof ConnectionsService.listConnectionsPage>>) => void;
    vi.mocked(ConnectionsService.listConnectionsPage).mockReturnValueOnce(new Promise(resolve => { finishList = resolve; }));
    const { close, layer, finish, onRestoreFocus } = animateReview();
    await waitFor(() => expect(ConnectionsService.listConnectionsPage).toHaveBeenCalledTimes(1));
    close();
    await act(async () => finishList({ audience: "all", items: [person], page: 1, hasMore: false, totalCount: 1 }));
    expect(layer).not.toHaveTextContent("Alex");
    const next = document.body.appendChild(document.createElement("button"));
    try {
      next.focus();
      finish();
      expect(onRestoreFocus).not.toHaveBeenCalled();
      expect(next).toHaveFocus();
    } finally { next.remove(); }
  });

  it.each(["owner", "auth", "lock", "vault key", "message removal"])("drops the exit immediately on %s change", async change => {
    const { close, layer, finish, rerender, props, onRestoreFocus, onExited } = animateReview();
    await choose();
    act(() => advanceVaultSessionEpoch({ renewal: true }));
    close();
    expect(layer).toHaveAttribute("inert");
    if (change === "lock") act(() => advanceVaultSessionEpoch());
    else {
      if (change === "auth") auth.current = false;
      rerender(<DirectMessageForwardDialog {...props} open={false}
        ownerId={change === "owner" ? "next-owner" : props.ownerId}
        vaultKey={change === "vault key" ? "b".repeat(64) : props.vaultKey}
        isCurrent={change === "message removal" ? () => false : props.isCurrent} />);
    }
    expect(layer).not.toBeInTheDocument();
    finish();
    expect(onRestoreFocus).not.toHaveBeenCalled();
    expect(onExited).toHaveBeenCalledTimes(1);
    expect(DirectMessagesService.sendMessage).not.toHaveBeenCalled();
  });

  it("cancels a closing visit when another forward opens and starts without the old selection", async () => {
    const { close, layer, finish, rerender, props, onRestoreFocus, onExited } = animateReview();
    await choose();
    close();
    rerender(<DirectMessageForwardDialog key="second" {...props} />);
    finish();
    expect(layer).not.toBeInTheDocument();
    expect(onRestoreFocus).not.toHaveBeenCalled();
    expect(onExited).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "Choose Alex" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(ConnectionsService.listConnectionsPage).toHaveBeenCalledTimes(2);
  });

  it("skips motion for reduced motion even with animation support", () => {
    const media = window.matchMedia("all");
    vi.stubGlobal("matchMedia", (query: string) => ({ ...media, media: query, matches: query.includes("reduced-motion") }));
    const { close, layer, onExited } = animateReview();
    close();
    expect(layer).not.toBeInTheDocument();
    expect(onExited).toHaveBeenCalledTimes(1);
  });

  it("releases immediately without animation support", () => {
    const onExited = vi.fn();
    const { props, rerender } = show({ onExited });
    rerender(<DirectMessageForwardDialog {...props} open={false} />);
    expect(screen.queryByText("Forward message")).toBeNull();
    expect(onExited).toHaveBeenCalledTimes(1);
  });
});
