import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const composed = vi.hoisted(() => ({ requests: [] as unknown[], session: null as unknown }));
vi.mock("@/components/gmail/mail-composer", () => ({
  MailComposer: ({ request }: { request: unknown }) => { composed.requests.push(request); return null; },
}));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => composed.session }));
vi.mock("@/components/calendar/calendar-followups-dialog", () => ({
  RequestDetail: ({ children, links }: { children?: React.ReactNode; links: { label: string; run: () => void }[] }) =>
    <>{children}{links.map(link => <button key={link.label} type="button" onClick={link.run}>{link.label}</button>)}</>,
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
  beforeEach(() => { composed.requests.length = 0; composed.session = null; });
  const open = () => {
    render(<CalendarMailReview request={request} zone="UTC" busy={false} onClose={() => undefined} onReview={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "View email" }));
  };

  it("offers a local 12-hour draft on the selected source without scheduling or sending", () => {
    const onReview = vi.fn();
    const proposal = { date: "2030-12-29", start: "23:00", end: "23:30", timeZone: "Asia/Kolkata" };
    render(<CalendarMailReview request={{ ...request, meeting: true, proposal }} zone="UTC" busy={false} onClose={() => undefined} onReview={onReview} />);
    expect(composed.requests).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Propose time" }));
    expect(composed.requests.at(-1)).toMatchObject({ kind: "reply", box: request.box, source: request.source,
      initialBody: "Hi Ada,\n\nCould we meet on Sun 29 Dec, 11:00–11:30 PM IST instead?" });
    expect(composed.requests.at(-1)).not.toHaveProperty("ask");
    expect(onReview).not.toHaveBeenCalled();
  });

  it.each([false, true])("directs missing or read-only Mail to the connector (connected %s)", connected => {
    composed.session = { private: true, accounts: connected ? [{
      accountId: request.box.account, credentialId: request.box.connection, status: "connected", capabilities: { manage: false },
    }] : [] };
    render(<CalendarMailReview request={{ ...request, meeting: true }} zone="UTC" busy={false} onClose={() => undefined} onReview={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Propose time" })).toBeNull();
    expect(screen.getByRole("link", { name: connected ? "Reconnect Mail" : "Connect Mail" })).toHaveAttribute("href", expect.stringContaining("connector%3Agmail"));
    expect(composed.requests).toHaveLength(0);
  });

  it("writes to the message that asked, with its ask", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Reply to the request" }));
    expect(composed.requests.at(-1)).toMatchObject({ kind: "reply", source: "message-a", ask: { obligations: [{ title: "Send the report" }] } });
  });

  it.each([false, true])("directs missing or read-only Mail to the connector (connected %s)", connected => {
    composed.session = { private: true, accounts: connected ? [{
      accountId: request.box.account, credentialId: request.box.connection, status: "connected", capabilities: { manage: false },
    }] : [] };
    render(<CalendarMailReview request={{ ...request, meeting: true }} zone="UTC" busy={false} onClose={() => undefined} onReview={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Propose time" })).toBeNull();
    expect(screen.getByRole("link", { name: connected ? "Reconnect Mail" : "Connect Mail" })).toHaveAttribute("href", expect.stringContaining("connector%3Agmail"));
    expect(composed.requests).toHaveLength(0);
  });

  it("writes to the message the owner chose, without the other message's ask", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Reply to a later message" }));
    expect(composed.requests.at(-1)).toMatchObject({ kind: "reply", source: "message-b" });
    expect(composed.requests.at(-1)).not.toHaveProperty("ask");
  });
});
