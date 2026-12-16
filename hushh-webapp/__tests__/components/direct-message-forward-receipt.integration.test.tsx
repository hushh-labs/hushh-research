import { webcrypto } from "node:crypto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DirectMessageForwardDialog } from "@/components/direct-messages/direct-message-forward-dialog";
import { DirectMessagesService, type DirectMessage } from "@/lib/services/direct-messages-service";
import { DURABLE_RESOURCE_STORE, openSecureResourceDb } from "@/lib/services/secure-resource-cache-service";

vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner" }),
  isValidatedAuthSessionOwnerCurrent: () => true,
}));
vi.mock("@/lib/services/connections-service", () => ({ ConnectionsService: {
  listConnectionsPage: vi.fn(async () => ({ items: [{ userId: "person", connectionId: "connection",
    publicPersonRef: "private-person-ref", displayName: "Alex", photoUrl: null, createdAt: null }], hasMore: false })),
} }));
vi.mock("@/lib/services/direct-messages-service", () => ({ DirectMessagesService: { sendMessage: vi.fn(), getAttachment: vi.fn() } }));
vi.mock("@/components/direct-messages/direct-message-shared-content", () => ({ directMessagePlainText: (content: string) => content }));
vi.mock("@/components/connections/connection-person-avatar", () => ({ ConnectionPersonAvatar: () => null }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("seals the pending retry and reuses it after reopening without storing message or recipient", async () => {
  Object.defineProperty(window, "indexedDB", { value: new IDBFactory(), configurable: true });
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
  const message: DirectMessage = { id: "private-source-id", conversationId: "private-thread-id", senderIsViewer: false,
    content: "Private message words", createdAt: "2026-12-16T00:00:00Z", readAt: null };
  const props = { message, ownerId: "owner", vaultKey: "ab".repeat(32), user: { getIdToken: async () => "token" },
    isCurrent: () => true, onClose: vi.fn(), onBusyChange: vi.fn(), onSent: vi.fn() };
  vi.mocked(DirectMessagesService.sendMessage).mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValueOnce({ conversation: { id: "target" }, message: { id: "sent" } } as never);
  const view = render(<DirectMessageForwardDialog {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: "Choose Alex" }));
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  expect((await screen.findByRole("alert")).textContent).toContain("Could not confirm");
  const firstId = vi.mocked(DirectMessagesService.sendMessage).mock.calls[0][0].clientMessageId;

  const db = await openSecureResourceDb();
  const records = await new Promise<unknown[]>((resolve, reject) => {
    const request = db!.transaction(DURABLE_RESOURCE_STORE).objectStore(DURABLE_RESOURCE_STORE).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db?.close();
  expect(records).toHaveLength(1);
  for (const secret of ["Private message words", "private-source-id", "private-thread-id", "private-person-ref", firstId!])
    expect(JSON.stringify(records)).not.toContain(secret);

  view.unmount();
  render(<DirectMessageForwardDialog {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: "Choose Alex" }));
  fireEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
  expect(vi.mocked(DirectMessagesService.sendMessage).mock.calls[1][0].clientMessageId).toBe(firstId);
});
