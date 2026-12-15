/**
 * Shared-path Follow-ups for a mailbox that was just connected: the list shows at once, with no
 * question about how far back to look, and "None waiting" is only said about a brief that was read.
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailFollowups } from "@/components/gmail/mail-followups";
import type { MailBrief } from "@/lib/mail/mail-brief-client";
import type { BriefPart } from "@/lib/mail/use-mail-brief";

afterEach(cleanup);

const part = (data: MailBrief | null, status: BriefPart<MailBrief>["status"] = "ready"): BriefPart<MailBrief> => ({ status, data, error: null, refreshing: false, fetchedAt: 1 });
const brief = (): MailBrief => ({
  account: "acct-1",
  generatedAt: "2026-12-10T09:00:00Z",
  coverage: { messages: 0, windowDays: 7, mayBePartial: false },
  attention: [],
  updates: [],
  reminders: [],
});
const props = {
  ownerInitial: "Y",
  draftBusy: null,
  draftFailure: null,
  onWhy: vi.fn(),
  onDraft: vi.fn(),
  onRetry: vi.fn(),
  onReconnect: vi.fn(),
  onUnlock: vi.fn(),
};

describe("shared Follow-ups for a mailbox that was just connected", () => {
  it("shows the list at once, and while it loads shows the checking state instead of a question", () => {
    const { rerender } = render(<MailFollowups {...props} brief={part(null, "loading")} />);
    expect(screen.queryByTestId("scan-window")).toBeNull();
    expect(screen.getByLabelText("Checking your recent mail")).toBeTruthy();
    expect(screen.queryByText("None waiting")).toBeNull();

    rerender(<MailFollowups {...props} brief={part(brief())} />);
    expect(screen.queryByTestId("scan-window")).toBeNull();
    expect(screen.getByText("None waiting")).toBeTruthy();
  });
});
