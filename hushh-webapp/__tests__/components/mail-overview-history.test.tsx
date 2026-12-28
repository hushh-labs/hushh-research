import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MailOverviewBanner } from "@/components/gmail/mail-overview-banner";
import { mergeBriefs } from "@/lib/mail/mail-all-mail";
import type { MailBrief } from "@/lib/mail/mail-brief-client";

vi.mock("@/components/app-ui/settings-ui", () => ({
  AdaptiveDetailSurface: ({ children, title }: { children: ReactNode; title: string }) =>
    <div role="dialog" aria-label={title}>{children}</div>,
}));

const mailbox = (account: string, lastSyncedAt: number, extra: Partial<MailBrief["coverage"]> = {}) => ({
  origin: { account, address: account + "@example.test", connection: "grant-" + account },
  brief: {
    account, generatedAt: new Date(lastSyncedAt * 1000).toISOString(), lastSyncedAt,
    attention: [], updates: [], reminders: [],
    coverage: {
      windowDays: 7, messages: 2, initialBootstrapCompleted: true, mayBePartial: false,
      syncComplete: true, coveredSince: lastSyncedAt - 7 * 86400, ...extra,
    },
  } satisfies MailBrief,
});

const props = { needsInput: 2, review: vi.fn(), failed: false, mailboxCount: 2 };
const a = mailbox("first", 1_800_000_000);
const b = mailbox("second", 1_800_001_000, { mayBePartial: true });
afterEach(cleanup);

describe("Mailbox coverage", () => {
  it("shows the common synced window and keeps partial analysis visible in All Mail", () => {
    const choose = vi.fn();
    const brief = mergeBriefs([a, b], [], []);
    expect(brief.lastSyncedAt).toBe(a.brief.lastSyncedAt);
    expect(brief.coverage.coveredSince).toBe(b.brief.coverage.coveredSince);
    render(<MailOverviewBanner {...props} brief={brief} extendHistory={choose} />);
    fireEvent.click(screen.getByRole("button", { name: /Last 7 days synced/ }));
    expect(screen.getByText("How far back should One look for updates?")).toBeTruthy();
    expect(screen.getByText(/all 2 connected mailboxes/)).toBeTruthy();
    expect(screen.getByText(/One could not be sure about some conversations/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "1 month" }));
    expect(choose).toHaveBeenCalledWith({ days: 30 });
  });

  it("does not report a missing, failed, paused or gapped mailbox as synced", () => {
    const missing = mergeBriefs([a], [], [], true);
    const gap = mailbox("gapped", 1_800_002_000, { uncoveredGaps: [{ from: 300, to: 400 }] });
    const gapped = mergeBriefs([a, gap], [], []);
    for (const brief of [missing, gapped, { ...a.brief, scanPaused: true }]) {
      const view = render(<MailOverviewBanner {...props} brief={brief} extendHistory={vi.fn()} />);
      expect(screen.queryByText(/days synced/)).toBeNull();
      view.unmount();
    }
    render(<MailOverviewBanner {...props} mailboxFailed brief={a.brief} />);
    expect(screen.queryByText(/days synced/)).toBeNull();
  });

  it("lets an owner narrow a longer window or choose a custom start", () => {
    const choose = vi.fn();
    const single = mailbox("first", 1_800_000_000, { windowDays: 90 });
    render(<MailOverviewBanner {...props} brief={single.brief} extendHistory={choose} />);
    fireEvent.click(screen.getByRole("button", { name: /Mail history/ }));
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    expect(choose).toHaveBeenCalledWith({ days: 7 });
    fireEvent.click(screen.getByRole("button", { name: /Mail history/ }));
    expect(screen.getByText("Choose a date")).toHaveAttribute("aria-hidden", "true");
    fireEvent.change(screen.getByLabelText("Custom date"), { target: { value: "2025-02-10" } });
    expect(screen.queryByText("Choose a date")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Use date" }));
    expect(choose).toHaveBeenCalledWith({ since: Date.parse("2025-02-10") / 1000 });
  });

  it("says how many emails are left, when it last checked without seconds, and why a future date is refused", () => {
    const retry = vi.fn();
    render(<MailOverviewBanner {...props} mailboxFailed retry={retry} unchecked={12} brief={b.brief} extendHistory={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Mail history/ }));
    expect(screen.getByText(/One has not checked 12 emails yet/)).toBeTruthy();
    expect(screen.getByText(/^Last checked/).textContent).not.toMatch(/\d:\d\d:\d\d/);
    fireEvent.change(screen.getByLabelText("Custom date"), { target: { value: "2999-01-01" } });
    expect(screen.getByRole("alert").textContent).toBe("Choose a date that has already passed.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("goes by the owner's own day, so an evening does not let tomorrow in", () => {
    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    vi.useFakeTimers({ now: new Date("2026-12-28T02:30:00Z"), toFake: ["Date"] });
    try {
      const single = mailbox("first", 1_798_400_000);
      render(<MailOverviewBanner {...props} brief={single.brief} extendHistory={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: /Mail history|synced/ }));
      const day = screen.getByLabelText("Custom date");
      expect(day).toHaveAttribute("max", "2026-12-27");
      fireEvent.change(day, { target: { value: "2026-12-28" } });
      expect(screen.getByRole("button", { name: "Use date" })).toBeDisabled();
      fireEvent.change(day, { target: { value: "2026-12-27" } });
      expect(screen.getByRole("button", { name: "Use date" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("offers Today and 3 days only when every mailbox's agent can keep them, and says when Today starts", () => {
    const choose = vi.fn();
    const able = mailbox("able", 1_800_000_000, { historyChoices: [1, 3, 7, 30], windowDays: 1, historyZone: "Asia/Kolkata" });
    const view = render(<MailOverviewBanner {...props} brief={mergeBriefs([able, a], [], [])} extendHistory={choose} />);
    fireEvent.click(screen.getByRole("button", { name: /Mail history/ }));
    expect(screen.queryByRole("button", { name: "Today" })).toBeNull();
    view.unmount();
    render(<MailOverviewBanner {...props} brief={mergeBriefs([able], [], [])} extendHistory={choose} />);
    fireEvent.click(screen.getByRole("button", { name: /Today synced/ }));
    expect(screen.getByRole("button", { name: "Today" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/^Today starts at midnight, India Standard Time\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "3 days" }));
    expect(choose).toHaveBeenCalledWith({ days: 3 });
  });

  it("offers Resume when going through older mail stopped, instead of saying that it goes on", () => {
    const retry = vi.fn();
    const going = mailbox("first", 1_800_000_000, { extendingSince: 1_790_000_000 });
    render(<MailOverviewBanner {...props} mailboxFailed historyStopped retry={retry} brief={going.brief} extendHistory={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Mail history/ }));
    expect(screen.queryByText(/You can close this/)).toBeNull();
    expect(screen.getByText(/stopped early\. What it has done is saved\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("offers only supported windows for shared hosting", () => {
    const choose = vi.fn();
    render(<MailOverviewBanner {...props} mailboxCount={1} brief={a.brief} changeHistory={choose} />);
    fireEvent.click(screen.getByRole("button", { name: /Mail history/ }));
    expect(screen.queryByText("Custom date")).toBeNull();
    expect(screen.queryByText("6 months")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "3 months" }));
    expect(choose).toHaveBeenCalledWith(90);
  });
});
