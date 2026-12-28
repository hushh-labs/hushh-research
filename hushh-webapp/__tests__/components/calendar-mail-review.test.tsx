import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const composed = vi.hoisted(() => ({ requests: [] as unknown[] }));
vi.mock("@/components/gmail/mail-composer", () => ({
  MailComposer: ({ request }: { request: unknown }) => { composed.requests.push(request); return null; },
}));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => null }));
vi.mock("@/components/calendar/calendar-followups-dialog", () => ({
  RequestDetail: ({ links }: { links: { label: string; run: () => void }[] }) =>
    <>{links.map(link => <button key={link.label} type="button" onClick={link.run}>{link.label}</button>)}</>,
}));
vi.mock("@/components/gmail/mail-email-dialog", () => ({
  MailEmailDialog: ({ onReply }: { onReply: (source: string) => void }) => <>
    <button type="button" onClick={() => onReply("message-a")}>Reply to the request</button>
    <button type="button" onClick={() => onReply("message-b")}>Reply to a later message</button>
  </>,
}));
vi.mock("@/components/calendar/calendar-insights-sheets", () => ({
  InsightsFrame: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { CalendarMailReview } from "@/components/calendar/calendar-mail-review";
import type { MailRequest } from "@/lib/calendar/calendar-mail-requests";

const request = {
  box: { account: "default", connection: "login-a", address: "owner@example.com" },
  source: "message-a", person: "Ada", quote: "Please send the report", detail: "Needed Friday", kind: "action",
  askedOn: "2026-12-24", meeting: false, documents: false,
  action: { id: "mail:1", title: "Send the report", due: null },
} as unknown as MailRequest;

describe("replying from the email behind a request", () => {
  beforeEach(() => { composed.requests.length = 0; });
  const open = () => {
    render(<CalendarMailReview request={request} zone="UTC" busy={false} onClose={() => undefined} onReview={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "View email" }));
  };

  it("writes to the message that asked, with its ask", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Reply to the request" }));
    expect(composed.requests.at(-1)).toMatchObject({ kind: "reply", source: "message-a", ask: { obligations: [{ title: "Send the report" }] } });
  });

  it("writes to the message the owner chose, without the other message's ask", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Reply to a later message" }));
    expect(composed.requests.at(-1)).toMatchObject({ kind: "reply", source: "message-b" });
    expect(composed.requests.at(-1)).not.toHaveProperty("ask");
  });
});
