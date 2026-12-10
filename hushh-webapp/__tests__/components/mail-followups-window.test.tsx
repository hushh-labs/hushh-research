/**
 * Shared-path Follow-ups before the owner has said how far back to look: nothing was read, so it
 * asks, and it never says "None waiting" about mail it has not looked at.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailFollowups } from "@/components/gmail/mail-followups";
import type { MailBrief } from "@/lib/mail/mail-brief-client";
import type { BriefPart } from "@/lib/mail/use-mail-brief";

afterEach(cleanup);

const part = (data: MailBrief): BriefPart<MailBrief> => ({ status: "ready", data, error: null, refreshing: false, fetchedAt: 1 });
const brief = (window: MailBrief["window"]): MailBrief => ({
  account: "acct-1",
  generatedAt: "2026-12-10T09:00:00Z",
  coverage: { messages: 0, windowDays: 21, mayBePartial: false },
  attention: [],
  updates: [],
  ...(window ? { window } : {}),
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

describe("shared Follow-ups and the first look-back choice", () => {
  it("asks how far back to look instead of claiming nothing is waiting, and passes the answer on", () => {
    const onChoose = vi.fn();
    render(<MailFollowups {...props} brief={part(brief({ days: null, needed: true }))} scanWindow={{ onChoose, updating: false }} />);

    expect(screen.getByTestId("scan-window")).toBeTruthy();
    expect(screen.queryByText("None waiting")).toBeNull();
    fireEvent.click(screen.getByLabelText("Last 30 days"));
    fireEvent.click(screen.getByTestId("scan-window-continue"));
    expect(onChoose).toHaveBeenCalledWith(30);
  });

  it("preselects 7 days and disables the form while the answer is being saved", () => {
    const { rerender } = render(
      <MailFollowups {...props} brief={part(brief({ days: null, needed: true }))} scanWindow={{ onChoose: vi.fn(), updating: false }} />,
    );
    expect((screen.getByLabelText("Last 7 days") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByTestId("scan-window-continue"));
    rerender(<MailFollowups {...props} brief={part(brief({ days: null, needed: true }))} scanWindow={{ onChoose: vi.fn(), updating: true }} />);
    expect((screen.getByTestId("scan-window-continue") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the list once a window stands, and for a mailbox that was never asked", () => {
    const { rerender } = render(<MailFollowups {...props} brief={part(brief({ days: 7, needed: false }))} scanWindow={{ onChoose: vi.fn(), updating: false }} />);
    expect(screen.queryByTestId("scan-window")).toBeNull();
    expect(screen.getByText("None waiting")).toBeTruthy();
    rerender(<MailFollowups {...props} brief={part(brief({ days: 21, needed: false }))} scanWindow={{ onChoose: vi.fn(), updating: false }} />);
    expect(screen.queryByTestId("scan-window")).toBeNull();
    rerender(<MailFollowups {...props} brief={part(brief(undefined))} />);
    expect(screen.queryByTestId("scan-window")).toBeNull();
  });
});
