import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DirectMessageMediaGalleryDialog } from "@/components/direct-messages/direct-message-media-gallery-dialog";
import { DirectMessageMediaViewer } from "@/components/direct-messages/direct-message-media-viewer";
import type { DirectMessage } from "@/lib/services/direct-messages-service";
import { downloadFileBlob } from "@/lib/utils/native-download";
import { shareFile } from "@/lib/share/share-file";
vi.mock("@/lib/utils/native-download", () => ({ downloadFileBlob: vi.fn(async () => true) }));
vi.mock("@/lib/share/share-file", () => ({ shareFile: vi.fn(async () => "download") }));
vi.mock("@/components/direct-messages/direct-message-shared-content", () => ({ directMessagePlainText: (content: string) => content }));
vi.mock("@/lib/navigation/back-layers", () => ({ useBackLayer: vi.fn() }));
const message = { id: "photo-1", conversationId: "conversation-1", senderIsViewer: false, content: "Caption", createdAt: "2026-12-22T10:00:00Z", attachment: { name: "photo.png", kind: "photo", mimeType: "image/png", size: 24 } } as DirectMessage;
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("opens actual media with metadata and separates download/share/forward from jumping", async () => {
  const create = vi.fn(() => "blob:fixture-photo"), revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  const load = vi.fn(async () => new Blob(["synthetic-photo"], { type: "image/png" }));
  const forward = vi.fn(), jump = vi.fn(), back = vi.fn();
  const view = render(<DirectMessageMediaViewer message={message} peerLabel="Synthetic peer" loadAttachment={load} isCurrentVisit={() => true} onForward={forward} onJump={jump} onBack={back} />);
  expect(await screen.findByRole("img", { name: "photo.png" })).toHaveAttribute("src", "blob:fixture-photo");
  expect(screen.getByText(/Synthetic peer/)).toBeVisible();
  expect(jump).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Download", exact: true }));
  await waitFor(() => expect(downloadFileBlob).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.getByRole("button", { name: "Share", exact: true })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Share", exact: true }));
  await waitFor(() => expect(shareFile).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Forward", exact: true }));
  expect(forward).toHaveBeenCalledOnce();
  expect(jump).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Go to message", exact: true }));
  expect(jump).toHaveBeenCalledOnce();
  view.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:fixture-photo");
});

it("retires a delayed read on close and never allocates or presents its readable bytes", async () => {
  const create = vi.fn(), revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  let resolve!: (blob: Blob) => void;
  const pending = new Promise<Blob>(done => { resolve = done; });
  const load = vi.fn((_message: DirectMessage, _current: () => boolean) => pending);
  const view = render(<DirectMessageMediaViewer message={message} peerLabel="Synthetic peer" loadAttachment={load} isCurrentVisit={() => true} onJump={vi.fn()} onBack={vi.fn()} />);
  expect(load).toHaveBeenCalledOnce();
  const admitted = load.mock.calls[0]![1];
  view.unmount();
  await act(async () => resolve(new Blob(["late-bytes"], { type: "image/png" })));
  expect(admitted()).toBe(false);
  expect(create).not.toHaveBeenCalled();
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
});

it("renders initialPhotoUrl on frame 1 while the full download is still pending", () => {
  const pending = new Promise<Blob>(() => undefined);
  const load = vi.fn(() => pending);
  render(
    <DirectMessageMediaViewer
      message={message}
      peerLabel="Synthetic peer"
      loadAttachment={load}
      isCurrentVisit={() => true}
      initialPhotoUrl="blob:preloaded-preview"
      imageAlt="Shared photo"
      onJump={vi.fn()}
      onBack={vi.fn()}
    />,
  );
  expect(screen.getByRole("img", { name: "Shared photo" })).toHaveAttribute("src", "blob:preloaded-preview");
  expect(screen.queryByText("Loading attachment")).not.toBeInTheDocument();
});

it("returns to the shared-items list on Escape after Back to shared items", async () => {
  const create = vi.fn(() => "blob:gallery-photo"), revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  const load = vi.fn(async () => new Blob(["synthetic-photo"], { type: "image/png" }));
  const onOpenChange = vi.fn();
  render(
    <DirectMessageMediaGalleryDialog
      open
      initialTab="media"
      initialViewingMessageId={message.id}
      initialPhotoUrl="blob:preloaded-preview"
      directViewerMode
      onOpenChange={onOpenChange}
      peerLabel="Synthetic peer"
      messages={[message]}
      starredMessageIds={[]}
      onJumpToMessage={vi.fn()}
      loadAttachment={load}
      isCurrentVisit={() => true}
    />,
  );
  expect(screen.getByRole("img", { name: "Shared photo" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Back to shared items", exact: true }));
  expect(await screen.findByRole("tablist", { name: "Shared items" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /View/i }));
  expect(await screen.findByRole("region", { name: "Attachment viewer" })).toBeVisible();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(await screen.findByRole("tablist", { name: "Shared items" })).toBeVisible();
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
});

it("pages media, links, documents, and starred lists 20 at a time via LongListEnd and resets per tab", () => {
  const manyMessages: DirectMessage[] = [
    ...Array.from({ length: 35 }, (_, index) => ({
      id: `media-${index + 1}`,
      conversationId: "conversation-1",
      senderIsViewer: false,
      content: `See https://example-${index + 1}.test/path`,
      createdAt: "2026-12-22T10:00:00Z",
      attachment: {
        name: `photo-${index + 1}.png`,
        kind: "photo" as const,
        mimeType: "image/png",
        size: 1024,
      },
    })),
    ...Array.from({ length: 25 }, (_, index) => ({
      id: `doc-${index + 1}`,
      conversationId: "conversation-1",
      senderIsViewer: true,
      content: `Document ${index + 1}`,
      createdAt: "2026-12-22T10:00:00Z",
      attachment: {
        name: `report-${index + 1}.pdf`,
        kind: "document" as const,
        mimeType: "application/pdf",
        size: 2048,
      },
    })),
  ] as DirectMessage[];
  const starredIds = manyMessages.slice(0, 30).map((item) => item.id);

  render(
    <DirectMessageMediaGalleryDialog
      open
      initialTab="media"
      onOpenChange={vi.fn()}
      peerLabel="Synthetic peer"
      messages={manyMessages}
      starredMessageIds={starredIds}
      onJumpToMessage={vi.fn()}
    />,
  );

  // Media tab: 35 total, 20 shown initially, loads remaining 15 on Show more.
  expect(screen.getByRole("tab", { name: /Media/ })).toHaveTextContent("35");
  expect(screen.getAllByRole("listitem")).toHaveLength(20);
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(35);
  expect(screen.queryByTestId("long-list-end")).toBeNull();

  // Links tab resets back to 20 and paginates to 35.
  fireEvent.click(screen.getByRole("tab", { name: /Links/ }));
  expect(screen.getAllByRole("listitem")).toHaveLength(20);
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(35);

  // Docs tab resets back to 20 and paginates to 25.
  fireEvent.click(screen.getByRole("tab", { name: /Docs/ }));
  expect(screen.getAllByRole("listitem")).toHaveLength(20);
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(25);

  // Starred tab resets back to 20 and paginates to 30.
  fireEvent.click(screen.getByRole("tab", { name: /Starred/ }));
  expect(screen.getAllByRole("listitem")).toHaveLength(20);
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(30);
});
