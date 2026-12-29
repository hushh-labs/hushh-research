import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CircleChatMessage, type OpenChatMessage } from "@/components/connect/circles/circle-chat-message";

it("removes the read receipt when an outgoing Circles message is deleted", () => {
  // A deletion must hide receipt metadata even when the server still sends counts.
  const message: OpenChatMessage = {
    id: "message", sequence: 1, clientMessageId: "local", senderUserId: "owner",
    senderName: "Owner", createdAt: "2026-12-01T00:00:00Z", hasImage: false,
    failed: false, content: { text: "Lunch plans" }, ciphertext: "", iv: "",
    receipt: { recipientCount: 2, readCount: 2 },
    envelope: {
      algorithm: "ECDH-P256-AES256-GCM", recipientKeyId: "key",
      ciphertext: "", iv: "", senderEphemeralPublicKeyJwk: {},
    },
  };
  const props = {
    session: { userId: "owner", circleId: "circle", vaultOwnerToken: "", vaultKey: "" },
    visible: true, layoutBlocked: false, scrollRoot: { current: null }, showDayOverride: false,
    onMediaError: vi.fn(), onViewerChange: vi.fn(),
  };
  const view = render(<CircleChatMessage {...props} message={message} />);
  expect(screen.getByLabelText("Seen by everyone")).toBeTruthy();
  const deleted = { ...message, content: null, deletedForEveryoneAt: "2026-12-01T00:01:00Z" };
  view.rerender(<CircleChatMessage {...props} message={deleted} />);
  expect(screen.getByText("This message was deleted.")).toBeTruthy();
  expect(screen.queryByLabelText("Seen by everyone")).toBeNull();
});
