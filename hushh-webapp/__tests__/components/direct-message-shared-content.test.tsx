// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  DirectMessageSharedContent,
  directMessagePlainText,
} from "@/components/direct-messages/direct-message-shared-content";
import {
  formatAnswerRequestReference,
  formatInfoRequestReference,
  formatLocationShareReference,
} from "@/lib/direct-messages/shared-content-contract";

vi.mock("@/components/consent/answer-request-card", () => ({
  AnswerRequestCard: ({ requestId, embedded }: { requestId: string; embedded?: boolean }) => (
    <div data-testid="mock-answer-request-card" data-embedded={String(Boolean(embedded))}>
      {requestId}
    </div>
  ),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: null, userId: null }),
}));

const SAMPLE_UUID = "11111111-2222-4333-8444-555555555555";

describe("DirectMessageSharedContent (#10600 Phase 1)", () => {
  it("strips all native opaque share/request tokens from plain-text copy", () => {
    expect(directMessagePlainText(formatAnswerRequestReference(SAMPLE_UUID))).toBeNull();
    expect(directMessagePlainText(formatInfoRequestReference(SAMPLE_UUID))).toBeNull();
    expect(directMessagePlainText(formatLocationShareReference(SAMPLE_UUID))).toBeNull();
    expect(directMessagePlainText("Ordinary human message")).toBe("Ordinary human message");
  });

  it("renders embedded AnswerRequestCard for [answer-request:<uuid>]", () => {
    render(
      <DirectMessageSharedContent
        content={formatAnswerRequestReference(SAMPLE_UUID)}
        senderIsViewer={true}
      />,
    );
    const card = screen.getByTestId("mock-answer-request-card");
    expect(card.textContent).toBe(SAMPLE_UUID);
    expect(card.getAttribute("data-embedded")).toBe("true");
  });

  it("renders live information request card for [info-request:<uuid>]", () => {
    render(
      <DirectMessageSharedContent
        content={formatInfoRequestReference(SAMPLE_UUID)}
        senderIsViewer={true}
      />,
    );
    expect(screen.getByTestId(`dm-info-request-card-${SAMPLE_UUID}`)).toBeTruthy();
    expect(screen.getByText(/Information request sent/i)).toBeTruthy();
  });

  it("renders live location share card for [location-share:<uuid>]", () => {
    render(
      <DirectMessageSharedContent
        content={formatLocationShareReference(SAMPLE_UUID)}
        senderIsViewer={false}
      />,
    );
    expect(screen.getByTestId(`dm-location-share-card-${SAMPLE_UUID}`)).toBeTruthy();
    expect(screen.getByText("Live location")).toBeTruthy();
  });
});
