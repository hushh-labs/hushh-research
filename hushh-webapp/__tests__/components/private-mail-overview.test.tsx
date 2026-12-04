/**
 * The private mailbox's Overview shows Recent mail by itself, opens an email from its own
 * text, and asks for the summary beside it, so a model that is down never hides an email.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrivateMailOverview } from "@/components/gmail/private-mail-overview";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

const service = vi.hoisted(() => ({
  recent: vi.fn(),
  search: vi.fn(),
  open: vi.fn(),
  summary: vi.fn(),
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: service }));
const session = vi.hoisted(() => ({
  brief: undefined,
  briefUpdating: false,
  briefError: false,
  retryBrief: () => undefined,
  recentRows: undefined,
  recentScope: "scope",
  rememberRecent: () => undefined,
}));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => session }));
const panel = vi.hoisted(() => ({ props: undefined as undefined | { onDraft: (request: { key: string; sourceId: string; draft: string | null }) => void; onWhy: (target: unknown) => void } }));
vi.mock("@/components/gmail/mail-brief-panel", () => ({
  MailBriefPanel: (props: NonNullable<typeof panel.props>) => {
    panel.props = props;
    return <div data-testid="brief-stub" />;
  },
}));

const source = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const rows = {
  items: [
    { source: source("one"), subject: "Estimate for shelving", sender: "Sharukhan" },
    { source: source("two"), subject: "Phone link changed on One", sender: "One" },
  ],
};
const opened = {
  subject: "Estimate for shelving",
  sender: "Sharukhan",
  body: "The shelving estimate is ready.",
  body_truncated: false,
  files: [],
};
const mailbox = { accountId: "acct", credentialId: "cred", email: "me@example.com" } as unknown as PrivateMailAccount;

function mount(onDraft = vi.fn()) {
  return render(
    <PrivateMailOverview
      mailbox={mailbox}
      onDraft={onDraft}
      onOpenFollowups={vi.fn()}
      onOpenReceipt={vi.fn()}
      onReconnect={vi.fn()}
      onUnlock={vi.fn()}
    />,
  );
}

beforeEach(() => {
  Object.values(service).forEach((fn) => fn.mockReset());
  service.recent.mockResolvedValue(rows);
  service.open.mockResolvedValue(opened);
  service.summary.mockResolvedValue({ ...opened, summary: "Sharukhan sent the shelving estimate." });
});
afterEach(cleanup);

describe("the Overview", () => {
  it("shows only the brief: no Recent mail list, no Search field, no Updated line, and no mail is listed", async () => {
    mount();
    expect(await screen.findByTestId("brief-stub")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Recent mail" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Search mail" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
    expect(screen.queryByText(/Updated/)).toBeNull();
    // Nothing reads the mailbox just to fill a list.
    expect(service.recent).not.toHaveBeenCalled();
    expect(service.search).not.toHaveBeenCalled();
  });
});

describe("opening the email behind a card", () => {
  const open = () => panel.props!.onWhy({ title: "Estimate for shelving", evidence: [{ sourceId: source("one"), from: "Sharukhan", on: "", direction: "received", quote: "" }], openFirst: true });

  it("shows the email and the summary beside it", async () => {
    mount();
    await screen.findByTestId("brief-stub");
    act(open);
    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("The shelving estimate is ready.");
    expect(await screen.findByTestId("brief-summary")).toHaveTextContent("Sharukhan sent the shelving estimate.");
  });

  it("still shows the email when the summary fails", async () => {
    service.summary.mockRejectedValue(new Error("model unavailable"));
    mount();
    await screen.findByTestId("brief-stub");
    act(open);
    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("The shelving estimate is ready.");
    await waitFor(() => expect(service.summary).toHaveBeenCalled(), { timeout: 4000 });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens the same email again without reading it again", async () => {
    mount();
    await screen.findByTestId("brief-stub");
    act(open);
    expect(await screen.findByTestId("brief-message-body")).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: /close/i }));
    await waitFor(() => expect(screen.queryByTestId("brief-message-body")).toBeNull());
    act(open);
    expect(await screen.findByTestId("brief-message-body")).toBeVisible();
    expect(service.open).toHaveBeenCalledTimes(1);
    expect(service.summary).toHaveBeenCalledTimes(1);
  });
});

describe("asking for a reply on a card", () => {
  const evidence = { sourceId: source("ev"), from: "Maya", on: "2026-11-19", direction: "received", quote: "Please confirm the quote by Friday." };
  const obligation = (title: string, status: "open" | "resolved", due: string | null) => ({
    id: `obl_${title}`, kind: "reply", title, reason: "Maya asked.", status, term: null, evidence: [evidence], resolution: null,
    due: due ? { date: "2026-12-06", role: "needed_by", label: due } : null,
  });

  it("asks for one reply that covers every request still open, and hands on what One worked out", () => {
    Object.assign(session, {
      brief: {
        attention: [{
          id: "att_1", kind: "reply", title: "Confirm the quote", reason: "r", context: null, person: "Maya", due: null, term: null,
          action: { kind: "draft_reply", sourceId: source("lead"), draft: null }, evidence: [evidence],
          obligations: [
            obligation("Confirm the quote", "open", null),
            obligation("Share the photos", "open", "Needed by 6 December"),
            obligation("Send the signed NDA", "resolved", null),
          ],
        }],
        updates: [],
      },
    });
    const onDraft = vi.fn();
    mount(onDraft);
    panel.props!.onDraft({ key: "att_1", sourceId: source("lead"), draft: null });
    expect(onDraft).toHaveBeenCalledWith({
      sourceId: source("lead"),
      title: "Confirm the quote",
      expectation: "Reply covering these open requests: Confirm the quote; Share the photos",
      obligations: [
        { title: "Confirm the quote", reason: "Maya asked.", status: "open" },
        { title: "Share the photos", reason: "Maya asked.", due: "Needed by 6 December", status: "open" },
        { title: "Send the signed NDA", reason: "Maya asked.", status: "resolved" },
      ],
      // What the brief already checked against the email, so recording the follow-up asks no model.
      known: { kind: "reply", title: "Confirm the quote", reason: "Maya asked.", quote: "Please confirm the quote by Friday." },
    });
    Object.assign(session, { brief: undefined });
  });

  it("carries the lead open request's date, and nothing for a card or update with no quoted evidence", () => {
    Object.assign(session, {
      brief: {
        attention: [{
          id: "att_2", kind: "reply", title: "Share the photos", reason: "r", context: null, person: "Maya", due: null, term: null,
          action: { kind: "draft_reply", sourceId: source("lead2"), draft: null }, evidence: [evidence],
          obligations: [obligation("Send the signed NDA", "resolved", null), obligation("Share the photos", "open", "Needed by 6 December")],
        }, {
          id: "att_3", kind: "reply", title: "No quote", reason: "r", context: null, person: "Maya", due: null, term: null,
          action: { kind: "draft_reply", sourceId: source("lead3"), draft: null }, evidence: [],
          obligations: [{ ...obligation("No quote", "open", null), evidence: [] }],
        }],
        updates: [{ id: "upd_1", title: "Cedar print order confirmed" }],
      },
    });
    const onDraft = vi.fn();
    mount(onDraft);
    panel.props!.onDraft({ key: "att_2", sourceId: source("lead2"), draft: null });
    expect(onDraft.mock.calls[0]![0].known).toEqual({
      kind: "reply", title: "Share the photos", reason: "Maya asked.", quote: "Please confirm the quote by Friday.", due_date: "2026-12-06",
    });
    panel.props!.onDraft({ key: "att_3", sourceId: source("lead3"), draft: null });
    expect(onDraft.mock.calls[1]![0]).not.toHaveProperty("known");
    panel.props!.onDraft({ key: "upd_1", sourceId: source("upd"), draft: null });
    expect(onDraft.mock.calls[2]![0]).not.toHaveProperty("known");
    expect(onDraft.mock.calls[2]![0].expectation).toBe("Thank them: Cedar print order confirmed");
    Object.assign(session, { brief: undefined });
  });
});
