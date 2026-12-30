/**
 * The three sections as a person meets them. Synthetic items only: this proves
 * what each card says, what each button hands on, and that a slow, failed or
 * empty read is never worded as the same thing.
 */

import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailBriefSections, type MailBriefSectionsProps } from "@/components/gmail/mail-brief";
import type {
  AttentionItem,
  MailBrief,
  UpdateItem,
} from "@/lib/mail/mail-brief-client";
import { MailOverviewError } from "@/lib/mail/mail-overview-client";
import type { BriefPart } from "@/lib/mail/use-mail-brief";

afterEach(cleanup);

const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const evidence = (name: string, over: Partial<AttentionItem["evidence"][number]> = {}) => ({
  sourceId: sid(name),
  from: "Maya Rao",
  on: "2026-11-19",
  direction: "received" as const,
  quote: "I will send the final brand assets by 21 Nov",
  ...over,
});

function attention(name: string, over: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: `att_${name}`,
    kind: "follow_up",
    title: `Task ${name}`,
    reason: "They promised it and it has not arrived.",
    context: null,
    person: "Maya Rao",
    due: null,
    term: null,
    action: { kind: "draft_followup", sourceId: sid(name), draft: null },
    evidence: [evidence(name)],
    obligations: [
      {
        id: `obl_${name}`,
        kind: "follow_up",
        title: `Task ${name}`,
        reason: "They promised it and it has not arrived.",
        due: null,
        term: null,
        status: "open",
        evidence: [evidence(name)],
        resolution: null,
      },
    ],
    ...over,
  };
}

/** One conversation, several independent requests: the NDA is settled, the other two are not. */
function severalRequests(): AttentionItem {
  const open = (name: string, title: string, over: Partial<AttentionItem["obligations"][number]> = {}) => ({
    id: `obl_${name}`,
    kind: "reply" as const,
    title,
    reason: "Maya asked for it.",
    due: null,
    term: null,
    status: "open" as const,
    evidence: [evidence(name, { quote: title })],
    resolution: null,
    ...over,
  });
  return attention("multi", {
    kind: "reply",
    title: "Confirm the Birch quote",
    action: { kind: "draft_reply", sourceId: sid("birch"), draft: null },
    obligations: [
      open("birch", "Confirm the Birch quote"),
      open("photos", "Share the site photos", { due: { date: "2026-12-06", role: "needed_by", label: "Needed by 6 December" } }),
      open("nda", "Send the signed NDA", {
        status: "resolved",
        resolution: evidence("sent", { direction: "sent", from: "You", quote: "The signed NDA is attached" }),
      }),
    ],
  });
}

const update = (over: Partial<UpdateItem> = {}): UpdateItem => ({
  id: "upd_1",
  kind: "approval",
  title: "Proposal approved",
  line: "Scope and Rs 2.4 lakh budget confirmed.",
  person: "Priya Nair",
  on: "2026-11-22",
  action: { kind: "thank", sourceId: sid("yes"), draft: "Thank you, Priya." },
  evidence: [evidence("sent", { direction: "sent", from: "You" }), evidence("yes", { from: "Priya Nair" })],
  ...over,
});


const part = <T,>(data: T | null, over: Partial<BriefPart<T>> = {}): BriefPart<T> => ({
  status: data ? "ready" : "idle",
  data,
  error: null,
  refreshing: false,
  fetchedAt: data ? Date.UTC(2026, 10, 26, 9, 0) : 0,
  ...over,
});

const briefOf = (items: AttentionItem[] = [], updates: UpdateItem[] = [], messages = 12): MailBrief => ({
  account: "acct",
  generatedAt: "2026-11-26T09:00:00.000Z",
  coverage: { messages, windowDays: 21, mayBePartial: false },
  attention: items,
  updates,
  reminders: [],
});

function props(over: Partial<MailBriefSectionsProps> = {}): MailBriefSectionsProps {
  return {
    brief: part(briefOf([attention("a")])),
    now: new Date(2026, 10, 26, 9),
    draftBusy: null,
    draftFailure: null,
    onWhy: vi.fn(),
    onDraft: vi.fn(),
    onRetry: vi.fn(),
    onReconnect: vi.fn(),
    onUnlock: vi.fn(),
    ...over,
  };
}

function openUpdate(row = screen.getAllByTestId("update-row")[0]!) {
  fireEvent.click(within(row).getByTestId("update-open"));
  return within(row);
}

function openDetail(card = screen.getByTestId("attention-card")) {
  fireEvent.click(within(card).getByTestId("attention-open"));
  return within(screen.getByTestId("attention-detail"));
}

function closeDetail() {
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /close/i }));
}

describe("Needs your attention", () => {
  it("shows who it is with, the date or term the email states, and one action per card", () => {
    const at = (view: "overview" | "followups") => (
      <MailBriefSections
        {...props({
          view,
          brief: part(
            briefOf([
              attention("a", {
                title: "Get the signed document",
                context: "IIT KGP",
                due: { date: "2026-11-20", role: "promised", label: "Promised 20 November" },
              }),
              attention("b", { title: "Get the final brand assets", person: "Maya Rao" }),
              attention("c", {
                kind: "reply",
                title: "Choose the payment term",
                person: "Morgan Lee",
                term: "30 to 45 days",
                action: { kind: "draft_reply", sourceId: sid("c"), draft: null },
                obligations: [],
              }),
            ]),
          ),
        })}
      />
    );
    const { rerender } = render(at("followups"));

    const [mine, ...waiting] = screen.getAllByTestId("attention-card");
    // The owner's own come first, then what waits on someone else.
    const cards = [...waiting, mine!];
    expect(cards).toHaveLength(3);
    expect(within(cards[0]!).getByText("Maya Rao · IIT KGP")).toBeVisible();
    expect(within(cards[0]!).getByRole("heading", { name: "Get the signed document" })).toBeVisible();
    expect(within(cards[0]!).getByTestId("attention-meta")).toHaveTextContent("Received Nov 19 · Promised Nov 20");
    expect(within(cards[0]!).getByRole("button", { name: "Draft follow-up" })).toBeVisible();
    // Without a stated context the label is only the person.
    expect(within(cards[1]!).getByText("Maya Rao")).toBeVisible();
    rerender(at("overview"));
    expect(within(cards[2]!).getByTestId("attention-meta")).toHaveTextContent("30 to 45 days");
    expect(within(cards[2]!).getByRole("button", { name: "Draft reply" })).toBeVisible();
    // One list, so one kind of button: none is louder than the next.
    expect(new Set(cards.map((card) => within(card).getByTestId("attention-action").className)).size).toBe(1);
  });

  it("offers the email, not a draft, while a promise is not due or the owner was only copied", () => {
    const onWhy = vi.fn();
    const at = (item: AttentionItem, view: "overview" | "followups") => <MailBriefSections {...props({ view, onWhy, brief: part(briefOf([item])) })} />;
    const promised = attention("a", { due: { date: "2026-12-02", role: "promised", label: "Promised 2 December" } });
    const { rerender } = render(at(promised, "followups"));
    expect(screen.queryByRole("button", { name: "Draft follow-up" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View email: Task a" }));
    expect(onWhy).toHaveBeenCalledWith(expect.objectContaining({ title: "Task a", openFirst: true }));
    expect(openDetail().getByRole("button", { name: "Draft follow-up" })).toBeVisible();
    closeDetail();
    rerender(at(attention("b", { kind: "reply", obligations: [], askedRole: "cc_only", action: { kind: "draft_reply", sourceId: sid("b"), draft: null } }), "overview"));
    expect(screen.getByRole("button", { name: "View email: Task b" })).toBeVisible();
  });

  it("shows at most four, and the rest in place with the real count", () => {
    const items = ["a", "b", "c", "d", "e", "f"].map((name) => attention(name, { kind: "reply", obligations: [] }));
    render(<MailBriefSections {...props({ brief: part(briefOf(items)) })} />);

    expect(screen.getAllByTestId("attention-card")).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Show all 6" }));
    expect(screen.getAllByTestId("attention-card")).toHaveLength(6);
  });

  it("opens the chosen card’s email and has every follow-up on screen from the start", () => {
    const onWhy = vi.fn();
    const onDraft = vi.fn();
    const items = ["a", "b", "c", "d", "e"].map(name => attention(name));
    render(<MailBriefSections {...props({ view: "followups", brief: part(briefOf(items)), onWhy, onDraft})} />);
    fireEvent.click(screen.getByRole("button", { name: "View details: Task b" }));
    expect(onWhy).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByTestId("attention-detail")).getByRole("button", { name: "View conversation" }));
    expect(onWhy).toHaveBeenCalledWith({title: "Task b", evidence: items[1]!.evidence, openFirst: true});
    expect(onDraft).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getAllByTestId("attention-card")[4]!).getByTestId("attention-action"));
    expect(onDraft).toHaveBeenCalledWith({key: "att_e", sourceId: sid("e"), draft: null});
  });

  it("opens the conversation from the title, and the details from the rest of the row", () => {
    const onWhy = vi.fn();
    const item = attention("a");
    render(<MailBriefSections {...props({ view: "followups",  brief: part(briefOf([item])), onWhy })} />);
    fireEvent.click(screen.getByRole("button", { name: "Task a" }));
    expect(onWhy).toHaveBeenCalledExactlyOnceWith({ title: "Task a", evidence: item.evidence, openFirst: true });
    expect(screen.queryByTestId("attention-detail")).toBeNull();
    fireEvent.click(screen.getByTestId("attention-open"));
    expect(screen.getByTestId("attention-detail")).toBeVisible();
  });

  it("says how far back it looked when nothing waits, and that some may be missing when it did not finish", () => {
    const empty = briefOf([]);
    const at = (coverage: Partial<MailBrief["coverage"]>) =>
      <MailBriefSections {...props({ view: "followups", brief: part({ ...empty, coverage: { ...empty.coverage, windowDays: 30, mayBePartial: false, ...coverage } }) })} />;
    const { rerender } = render(at({}));
    const section = screen.getByTestId("mail-followups");
    expect(section).toHaveTextContent("Nothing is waiting on someone else. One checked the last 30 days of mail.");
    rerender(at({ mixedWindows: true }));
    expect(section).not.toHaveTextContent("days of mail");
    rerender(at({ mayBePartial: true }));
    expect(section).toHaveTextContent("Some mail has not been checked yet, so follow-ups may be missing.");
    expect(section).not.toHaveTextContent("Nothing is waiting");
  });

  it("offers no Show all when everything is already on screen", () => {
    render(<MailBriefSections {...props({ brief: part(briefOf([attention("a"), attention("b")])) })} />);
    expect(screen.queryByTestId("show-all")).toBeNull();
  });

  it("hands the exact message and any starting text to the draft, and nothing else", () => {
    const onDraft = vi.fn();
    const item = attention("a", { action: { kind: "draft_followup", sourceId: sid("a"), draft: "Could you send it?" } });
    render(<MailBriefSections {...props({ view: "followups",  brief: part(briefOf([item])), onDraft })} />);

    fireEvent.click(screen.getByRole("button", { name: "Draft follow-up" }));
    expect(onDraft).toHaveBeenCalledWith({ key: "att_a", sourceId: sid("a"), draft: "Could you send it?" });
    expect(screen.queryByTestId("attention-detail")).toBeNull();
  });

  it("says it is preparing while a draft is being made, and why when it could not be", () => {
    const { rerender } = render(<MailBriefSections {...props({ view: "followups",  draftBusy: "att_a" })} />);
    const busy = screen.getByRole("button", { name: /preparing/i });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute("aria-busy", "true");

    rerender(
      <MailBriefSections
        {...props({ view: "followups",  draftFailure: { key: "att_a", message: "That email can't be found now, so it can't be replied to." } })}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("can't be found now");
    expect(screen.getByRole("button", { name: "Draft follow-up" })).toBeEnabled();
  });

  it("opens the evidence for the card it was asked on", () => {
    const onWhy = vi.fn();
    const item = attention("a", { evidence: [evidence("a"), evidence("b", { quote: "Second quote here please" })] });
    render(<MailBriefSections {...props({ view: "followups",  brief: part(briefOf([item])), onWhy })} />);

    fireEvent.click(openDetail().getByTestId("why-this"));
    expect(onWhy).toHaveBeenCalledWith({
      title: "Task a",
      reason: expect.stringContaining("They promised it and it has not arrived."),
      lines: [{ label: "What to do", text: "Task a" }, expect.objectContaining({ label: "Due" })],
      evidence: item.evidence,
    });
  });
});

describe("one card for a conversation with several requests", () => {
  it("lists every request with its own state and keeps the settled one visible", () => {
    render(<MailBriefSections {...props({ brief: part(briefOf([severalRequests()])) })} />);
    const cards = screen.getAllByTestId("attention-card");
    expect(cards).toHaveLength(1);
    expect(within(cards[0]!).queryByTestId("attention-obligations")).toBeNull();
    expect(within(cards[0]!).getByTestId("attention-meta")).toHaveTextContent("2 tasks");
    const rows = openDetail().getAllByTestId("attention-obligation");
    expect(rows.map((row) => row.getAttribute("data-status"))).toEqual(["open", "open", "resolved"]);
    expect(rows[0]).toHaveTextContent("Confirm the Birch quote");
    expect(rows[1]).toHaveTextContent("Needed by Dec 6");
    expect(rows[2]).toHaveTextContent("Send the signed NDA");
    expect(rows[2]).toHaveTextContent("Done");
  });

  it("says a request was withdrawn, not done, when a later email in another conversation cancelled it", () => {
    const item = severalRequests();
    item.obligations[2] = { ...item.obligations[2]!, closedBy: { outcome: "cancelled" } };
    render(<MailBriefSections {...props({ brief: part(briefOf([item])) })} />);
    const rows = openDetail().getAllByTestId("attention-obligation");
    expect(rows[2]).toHaveTextContent("Withdrawn");
    expect(rows[2]).not.toHaveTextContent("Done");
    expect(screen.getByRole("button", { name: "Withdrawn: Send the signed NDA. Why am I seeing this?" })).toBeVisible();
  });

  it("opens the proof of one request, including what settled it, without opening the others", () => {
    const onWhy = vi.fn();
    render(<MailBriefSections {...props({ brief: part(briefOf([severalRequests()])), onWhy })} />);
    fireEvent.click(openDetail().getByRole("button", { name: /Done: Send the signed NDA/ }));
    const target = onWhy.mock.calls[0]![0];
    expect(target.title).toBe("Send the signed NDA");
    expect(target.evidence.map((row: { quote: string }) => row.quote)).toEqual([
      "Send the signed NDA",
      "The signed NDA is attached",
    ]);
  });

  it("says how many requests still need the owner when Why this? is asked of the whole card", () => {
    const onWhy = vi.fn();
    render(<MailBriefSections {...props({ brief: part(briefOf([severalRequests()])), onWhy })} />);
    fireEvent.click(openDetail().getByTestId("why-this"));
    const target = onWhy.mock.calls[0]![0];
    expect(target.reason).toContain("2 of 3 requests in this conversation still need you.");
    // Each request keeps its own date in its row, so the card says only who asked.
    expect(target.lines).toEqual([]);
    expect(target.evidence).toHaveLength(2); // only the open ones
  });

  it("keeps a card with one request exactly as it was, with no list", () => {
    render(<MailBriefSections {...props({ brief: part(briefOf([attention("solo", { due: { date: "2026-11-21", role: "promised", label: "Promised 21 November" } })])) })} />);
    const detail = openDetail();
    expect(detail.queryByTestId("attention-obligations")).toBeNull();
    expect(detail.getByTestId("attention-due")).toHaveTextContent("Promised Nov 21");
  });
});

describe("honest states for the brief", () => {
  it("says it is checking, not that nothing needs you", () => {
    render(<MailBriefSections {...props({ brief: part<MailBrief>(null, { status: "loading" }) })} />);
    expect(screen.getAllByLabelText(/checking/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/nothing needs/i)).toBeNull();
  });

  it("says nothing needs you only after a read that found nothing, without counting messages or days", () => {
    render(<MailBriefSections {...props({ brief: part(briefOf([], [], 12)) })} />);
    expect(screen.getByText("No action found.")).toBeVisible();
    expect(screen.queryByText(/messages checked|checked from/)).toBeNull();
    expect(screen.getByText("No changes to report.")).toBeVisible();
  });

  it("does not say that nothing needs you while the saved choices could not be read", () => {
    const view = render(<MailBriefSections {...props({ brief: part(briefOf([], [], 12)), followupsFailed: true })} />);
    expect(screen.queryByText("No action found.")).toBeNull();
    view.rerender(<MailBriefSections {...props({ brief: part(briefOf([], [], 12)) })} />);
    expect(screen.getByText("No action found.")).toBeVisible();
  });

  it("never says that more messages are left out of the check", () => {
    const brief = briefOf([], [], 24);
    brief.coverage.mayBePartial = true;
    render(<MailBriefSections {...props({ brief: part(brief) })} />);
    expect(screen.queryByText(/More messages match/)).toBeNull();
  });

  it("never says that nothing changed while mail is still unread", () => {
    const brief = briefOf([], [], 24);
    brief.coverage.mayBePartial = true;
    render(<MailBriefSections {...props({ brief: part(brief) })} />);
    expect(screen.queryByText("No changes to report.")).toBeNull();
    expect(screen.queryByText("No action found.")).toBeNull();
  });

  it("says there is no recent mail to check when the mailbox window was empty", () => {
    render(<MailBriefSections {...props({ brief: part(briefOf([], [], 0)) })} />);
    expect(screen.getByText("No recent mail to check yet.")).toBeVisible();
    expect(screen.queryByText(/Nothing needs a reply/)).toBeNull();
  });

  it("never turns a failed check into an empty one, and offers a retry", () => {
    const onRetry = vi.fn();
    render(
      <MailBriefSections
        {...props({
          brief: part<MailBrief>(null, { status: "error", error: new MailOverviewError("brief_unavailable") }),
          onRetry,
        })}
      />,
    );
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent("One couldn't check your mail just now");
    expect(screen.queryByText(/nothing needs/i)).toBeNull();
    expect(screen.queryByText("No changes to report.")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]!);
    expect(onRetry).toHaveBeenCalled();
  });

  it("keeps the cards on screen and says the refresh failed", () => {
    render(
      <MailBriefSections
        {...props({ view: "followups", 
          brief: part(briefOf([attention("a")]), { status: "error", error: new MailOverviewError("brief_unavailable") }),
        })}
      />,
    );
    expect(screen.getByTestId("attention-card")).toBeVisible();
    expect(screen.getByText("Couldn't refresh. Showing what One found earlier.")).toBeVisible();
  });

  it("says it quietly, with one way to try again, and never in an alert", () => {
    const onRetry = vi.fn();
    render(
      <MailBriefSections
        {...props({
          onRetry,
          brief: part(briefOf([attention("a")]), { status: "error", error: new MailOverviewError("brief_unavailable") }),
        })}
      />,
    );
    const note = screen.getByTestId("brief-kept-note");
    expect(note).toHaveTextContent("Couldn't refresh. Showing what One found earlier.");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(within(note).getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
  });

  it("asks to reconnect or unlock when that is what is wrong", () => {
    const onReconnect = vi.fn();
    const onUnlock = vi.fn();
    const { rerender } = render(
      <MailBriefSections
        {...props({ brief: part<MailBrief>(null, { status: "error", error: new MailOverviewError("reconnect_required") }), onReconnect })}
      />,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Reconnect" })[0]!);
    expect(onReconnect).toHaveBeenCalled();

    rerender(
      <MailBriefSections
        {...props({ brief: part<MailBrief>(null, { status: "error", error: new MailOverviewError("auth_missing") }), onUnlock })}
      />,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Unlock" })[0]!);
    expect(onUnlock).toHaveBeenCalled();
  });
});

describe("Recent updates while a scan runs", () => {
  const scanning = (): MailBrief => ({ ...briefOf([attention("a")]), scanInProgress: true });

  it("shows Recent updates from the start, and never calls it empty yet", () => {
    render(<MailBriefSections {...props({ brief: part(scanning()) })} />);
    expect(screen.getAllByTestId("attention-card")).toHaveLength(1);
    expect(screen.getByRole("region", { name: "Recent updates" })).toHaveTextContent("Looking for changes");
    expect(screen.queryByText("No changes to report.")).toBeNull();
  });

  it("says how far a first scan has got, and never calls a mailbox empty while it is still being read", () => {
    const first: MailBrief = {
      ...briefOf([]),
      scanInProgress: true,
      scanProgress: { checked: 1200, total: 8000 },
    };
    render(<MailBriefSections {...props({ brief: part(first) })} />);
    const section = screen.getByRole("region", { name: "Needs your attention" });
    expect(section).toHaveTextContent("Checking… 1,200 of about 8,000 conversations");
    expect(screen.queryByText("No action found.")).toBeNull();
    expect(screen.queryByText("No changes to report.")).toBeNull();
  });

  it("says it is checking before the first scan answers", () => {
    render(<MailBriefSections {...props({ brief: part<MailBrief>(null, { status: "loading" }) })} />);
    expect(screen.getByRole("region", { name: "Needs your attention" })).toHaveTextContent("One is looking over your mail");
  });

  it("says it was not checked, with a way to try again, when the scan stopped early", () => {
    const onRetry = vi.fn();
    render(
      <MailBriefSections
        {...props({
          onRetry,
          brief: part(scanning(), { status: "error", error: new MailOverviewError("brief_unavailable") }),
        })}
      />,
    );
    const region = screen.getByRole("region", { name: "Recent updates" });
    expect(region).toHaveTextContent("Not checked yet.");
    fireEvent.click(within(region).getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe("Recent updates", () => {
  it("offers Thank for an approval and hands the approving message on", () => {
    const onDraft = vi.fn();
    render(<MailBriefSections {...props({ brief: part(briefOf([], [update()])), onDraft })} />);

    const row = screen.getByTestId("update-row");
    expect(within(row).getByText("Proposal approved")).toBeVisible();
    openUpdate();
    expect(within(row).getByText("Scope and Rs 2.4 lakh budget confirmed.")).toBeVisible();
    fireEvent.click(within(row).getByRole("button", { name: "Thank Priya" }));
    expect(onDraft).toHaveBeenCalledWith({ key: "upd_1", sourceId: sid("yes"), draft: "Thank you, Priya." });
  });

  it("offers no draft for an update that does not call for one, and still opens the email behind it", () => {
    const onWhy = vi.fn();
    const quiet = update({ kind: "change", action: { kind: "none", sourceId: null, draft: null } });
    render(<MailBriefSections {...props({ brief: part(briefOf([], [quiet])), onWhy })} />);

    openUpdate();
    expect(screen.queryByTestId("update-action")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View conversation" }));
    expect(onWhy).toHaveBeenCalledWith({ title: "Proposal approved", evidence: [quiet.evidence[0]], openFirst: true });
  });
});

describe("what matters most", () => {
  it("marks only what the product justified, and says why in Why this?", () => {
    const onWhy = vi.fn();
    const urgent = attention("u", { priority: { level: "urgent", why: "A payment is due tomorrow." } });
    const routine = attention("r", { priority: { level: "routine", why: null } });
    const plain = attention("p");
    render(<MailBriefSections {...props({ view: "followups",  brief: part(briefOf([urgent, routine, plain])), onWhy })} />);

    expect(screen.queryByTestId("attention-badge")).toBeNull();
    const first = screen.getAllByTestId("attention-card")[0]!;
    const marks = openDetail(first).getAllByTestId("attention-badge");
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveTextContent("Urgent");
    expect(marks[0]).toHaveAttribute("data-badge", "urgent");
    fireEvent.click(screen.getByTestId("why-this"));
    expect(screen.queryByTestId("attention-detail")).toBeNull();
    expect(onWhy.mock.calls[0]![0].lines).toContainEqual({ label: "Urgent", text: "A payment is due tomorrow." });
  });

  it("says how many times an ask came, only when it came more than once", () => {
    const repeated = attention("rep", { repeatCount: 3 });
    const once = attention("once");
    render(<MailBriefSections {...props({ brief: part(briefOf([repeated, once])) })} />);
    const cards = screen.getAllByTestId("attention-card");
    expect(openDetail(cards[0]!).getByTestId("attention-repeat")).toHaveTextContent("Repeated 3 times");
    closeDetail();
    expect(openDetail(cards[1]!).queryByTestId("attention-repeat")).toBeNull();
  });

  describe("one badge per card", () => {
    const important = { level: "important", why: "The renewal is due this week." } as const;
    const routine = { level: "routine", why: null } as const;
    const reaction = { emoji: "👍", by: "Maya Rao" };

    function badges(item: AttentionItem) {
      const { unmount } = render(<MailBriefSections {...props({ brief: part(briefOf([item])) })} />);
      const card = screen.getByTestId("attention-card");
      expect(within(card).queryByTestId("attention-badge")).toBeNull();
      const detail = openDetail(card);
      const found = detail.queryAllByTestId("attention-badge");
      const text = screen.getByTestId("attention-detail").textContent ?? "";
      return { found, text, unmount };
    }

    it("shows Important once when the product and Gmail both say so, with or without a star and a reaction", () => {
      for (const signals of [{ important: true as const }, { important: true as const, starred: true as const }, { important: true as const, starred: true as const, reaction }]) {
        const { found, text, unmount } = badges(attention("both", { priority: important, signals }));
        expect(found).toHaveLength(1);
        expect(found[0]).toHaveTextContent(/^Important$/);
        expect(found[0]).toHaveAttribute("data-badge", "important");
        expect(text).not.toContain("Marked important");
        expect(text).not.toContain("Starred");
        expect(text).not.toContain("reacted");
        unmount();
      }
    });

    it("shows Urgent alone when it is also starred", () => {
      const { found, text } = badges(attention("u", { priority: { level: "urgent", why: "Due tomorrow." }, signals: { starred: true, important: true } }));
      expect(found).toHaveLength(1);
      expect(found[0]).toHaveTextContent(/^Urgent$/);
      expect(text).not.toContain("Starred");
      expect(text).not.toContain("Marked important");
    });

    it("still shows a routine card's Gmail importance, a star, or a reaction once", () => {
      const cases: [Partial<AttentionItem>, string, string][] = [
        [{ priority: routine, signals: { important: true } }, "Marked important", "marked_important"],
        [{ signals: { starred: true } }, "Starred", "starred"],
        [{ signals: { starred: true, important: true } }, "Starred", "starred"],
        [{ signals: { reaction } }, "Maya reacted 👍", "reaction"],
      ];
      for (const [over, label, kind] of cases) {
        const { found, unmount } = badges(attention("r", over));
        expect(found).toHaveLength(1);
        expect(found[0]).toHaveTextContent(label);
        expect(found[0]).toHaveAttribute("data-badge", kind);
        unmount();
      }
    });

    it("shows no badge in the detail for a routine card without signals", () => {
      expect(badges(attention("none", { priority: routine })).found).toHaveLength(0);
    });

    it("opens Why this? from the badge, and Why this? names every fact the badge did not need", () => {
      const onWhy = vi.fn();
      render(
        <MailBriefSections
          {...props({ brief: part(briefOf([attention("w", { priority: important, signals: { important: true, starred: true, reaction } })])), onWhy })}
        />,
      );
      fireEvent.click(openDetail().getByTestId("attention-badge"));
      expect(onWhy.mock.calls[0]![0].lines.slice(2)).toEqual([
        { label: "Important", text: "The renewal is due this week." },
        { label: "Mailbox", text: "You starred this conversation. Your mailbox marks it important too. Maya reacted 👍." },
      ]);
      expect(onWhy.mock.calls[0]![0].evidence.length).toBeGreaterThan(0);
    });
  });

  describe("Recent updates wear the same one badge as an attention card", () => {
    const important = { level: "important", why: "The meeting time changed." } as const;

    it("hides even urgent and starred badges on a view-only notice", () => {
      const notice = update({ id: "notice", kind: "received", priority: { level: "urgent", why: "Payment declined." }, signals: { starred: true }, action: { kind: "none", sourceId: null, draft: null } });
      render(<MailBriefSections {...props({ brief: part(briefOf([], [notice])) })} />);
      expect(screen.getByTestId("update-row")).toBeVisible();
      openUpdate();
      expect(screen.queryByTestId("update-badge")).toBeNull();
      expect(within(screen.getByTestId("update-row")).queryByRole("button", { name: /draft/i })).toBeNull();
    });

    it("shows one pill on an important update and none on a routine one", () => {
      const marked = update({ id: "upd_i", priority: important });
      const routine = update({ id: "upd_r", title: "Order shipped" });
      render(<MailBriefSections {...props({ brief: part(briefOf([], [marked, routine])) })} />);
      screen.getAllByTestId("update-row").forEach(openUpdate);
      const pills = screen.getAllByTestId("update-badge");
      expect(pills).toHaveLength(1);
      expect(pills[0]).toHaveTextContent("Important");
      expect(pills[0]?.className).toMatch(/badge/);
      // The pill replaces the old inline "Important · reason" text: the fact is said once.
      expect(screen.queryByTestId("update-priority")).toBeNull();
    });

    it("keeps the same precedence as a card: Urgent, Important, Starred, then Reacted, one pill only", () => {
      const reaction = { by: "Maya Rao", emoji: "👍" };
      const rows = [
        // Different news each, so none of them is a repeat of another.
        update({ id: "u1", title: "Rent reminder", line: "The landlord says rent is due.", priority: { level: "urgent", why: "Rent is due." }, signals: { starred: true } }),
        update({ id: "u2", title: "Meeting moved", line: "Dana moved the review meeting.", priority: important, signals: { important: true } }),
        update({ id: "u3", title: "Flight booked", line: "The airline confirmed the booking.", signals: { starred: true, important: true } }),
        update({ id: "u4", title: "Warranty extended", line: "The shop extended the warranty.", signals: { important: true } }),
        update({ id: "u5", title: "Parcel delivered", line: "The courier left the parcel.", signals: { reaction } }),
      ];
      render(<MailBriefSections {...props({ brief: part(briefOf([], rows)) })} />);
      screen.getAllByTestId("update-row").forEach(openUpdate);
      const pills = screen.getAllByTestId("update-badge");
      expect(pills.map(pill => pill.getAttribute("data-badge"))).toEqual([
        "urgent",
        "important",
        "starred",
        "marked_important",
        "reaction",
      ]);
      expect(screen.getAllByTestId("update-row")).toHaveLength(5);
    });

    it("opens Why this? from the pill with the line and every fact behind the badge", () => {
      const onWhy = vi.fn();
      const row = update({ id: "u_w", line: "The meeting moved to 10:30.", priority: important, signals: { starred: true } });
      render(<MailBriefSections {...props({ brief: part(briefOf([], [row])), onWhy })} />);
      openUpdate();
      fireEvent.click(screen.getByTestId("update-badge"));
      const target = onWhy.mock.calls[0]![0];
      expect(target.reason).toBe("The meeting moved to 10:30.");
      expect(target.lines).toEqual([
        { label: "Important", text: "The meeting time changed." },
        { label: "Mailbox", text: "You starred this conversation." },
      ]);
    });

    it("says how many times the same notice came", () => {
      render(<MailBriefSections {...props({ brief: part(briefOf([], [update({ id: "u_r", repeatCount: 5 })])) })} />);
      openUpdate();
      expect(screen.getByTestId("update-repeat")).toHaveTextContent("Repeated 5 times");
    });
  });

  describe("an attention card is finished", () => {
    afterEach(() => vi.useRealTimers());

    it("shows the complete summary and amount in the detail", () => {
      const item = attention("s", { summary: "Asked by Acme Billing · Rs. 8,400 · Due 15 December" });
      render(<MailBriefSections {...props({ brief: part(briefOf([item])) })} />);
      expect(screen.queryByTestId("attention-summary")).toBeNull();
      expect(openDetail().getByTestId("attention-summary")).toHaveTextContent("Asked by Acme Billing · Rs. 8,400 · Due 15 December");
    });

    it("draws nothing for a card whose finding was saved before summaries existed", () => {
      render(<MailBriefSections {...props({ brief: part(briefOf([attention("old")])) })} />);
      expect(openDetail().queryByTestId("attention-summary")).toBeNull();
    });

    it("opens Why this? with who asked whom, what is owed, and the date counted from today", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
      const onWhy = vi.fn();
      const item = attention("w", {
        kind: "reply",
        person: "Maya Rao",
        askedRole: "direct",
        title: "Confirm Atlas demo time",
        due: { date: "2026-12-09", role: "needed_by", label: "Needed by 9 December" },
      });
      render(<MailBriefSections {...props({ brief: part(briefOf([item])), onWhy })} />);
      fireEvent.click(openDetail().getByTestId("why-this"));
      const target = onWhy.mock.calls[0]![0];
      expect(target.reason).toContain("Maya Rao asked you directly.");
      expect(target.lines).toEqual([
        { label: "What to do", text: "Confirm Atlas demo time" },
        { label: "Due", text: "Needed by Dec 9. That was yesterday." },
      ]);
    });
  });

  it("draws each kind of update differently: a tick, a change, a document", () => {
    const kinds = ["approval", "confirmation", "change", "received"] as const;
    render(
      <MailBriefSections
        {...props({ brief: part(briefOf([], kinds.map(kind => update({ id: `upd_${kind}`, kind, title: `${kind} notice from ${kind} desk`, line: `The ${kind} desk wrote about ${kind} things.`, person: `${kind} desk`, action: { kind: "none", sourceId: null, draft: null } })))) })}
      />,
    );
    const icons = screen.getAllByTestId("update-row").map(row => row.querySelector("[data-kind]")?.getAttribute("data-kind"));
    expect(icons).toEqual([...kinds]);
  });

  it("never tells the owner that updates or actions could not be verified, and never claims nothing happened", () => {
    const base = briefOf([attention("a")], [update()]);
    for (const recovering of [true, false]) {
      const { unmount } = render(
        <MailBriefSections
          {...props({ brief: part({ ...base, incomplete: ["updates", "attention"], verification: { threads: 1, recovering } }) })}
        />,
      );
      expect(screen.queryByText(/could not be verified/i)).toBeNull();
      expect(screen.queryByText(/Checking some (updates|actions) again/i)).toBeNull();
      // What did verify is still drawn.
      expect(screen.getAllByTestId("update-row")).toHaveLength(1);
      unmount();
    }
    // With nothing verified and something unsettled, the section is quiet: no failure line, no "No changes to report".
    render(
      <MailBriefSections
        {...props({ brief: part({ ...briefOf([], []), incomplete: ["updates"], verification: { threads: 1, recovering: false } }) })}
      />,
    );
    expect(screen.queryByText(/could not be verified/i)).toBeNull();
    expect(screen.queryByText("No changes to report.")).toBeNull();
  });

  it("shows a notice that came several times in different words as one row that says how many", () => {
    const google = (id: string, title: string, line: string) => update({ id, kind: "confirmation", title, line, person: "Google", evidence: [evidence(id, { from: "Google" })], action: { kind: "none", sourceId: null, draft: null } });
    const rows = [
      google("g1", "Google Account access granted to Hushh", "Google reports that Hushh was allowed access to some of your Google Account data."),
      google("g2", "Linked Google Account security alert", "Google reports that Hushh was granted access to your linked Google account."),
      google("g3", "Google Account access granted", "Google reports that Muse and Hushh were allowed access to some of your Google Account data."),
      google("g4", "Google Account access granted to Hushh", "Google reports that you allowed Hushh access to some of your Google Account data."),
    ];
    render(<MailBriefSections {...props({ brief: part(briefOf([], rows)) })} />);
    expect(screen.getAllByTestId("update-row")).toHaveLength(1);
    openUpdate();
    expect(screen.getByTestId("update-repeat")).toHaveTextContent("Repeated 4 times");
  });

  it("lets a Recent update be held and moved to keep or remove it, and plain when removal is not offered", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(<MailBriefSections {...props({ brief: part(briefOf([], [update()])), updateActions: { remove, restore: vi.fn() } })} />);
    const row = screen.getByRole("group", { name: "Proposal approved" });
    expect(screen.getByTestId("update-row")).toContainElement(row);
    // The row's own buttons still work.
    openUpdate();
    expect(screen.getByTestId("update-view-email")).toBeEnabled();
    fireEvent.keyDown(row, { key: "Delete" });
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(remove).toHaveBeenCalledOnce());
    expect(remove.mock.calls[0]![0]).toMatchObject([{ id: "upd_1" }]);
    unmount();
    render(<MailBriefSections {...props({ brief: part(briefOf([], [update()])) })} />);
    expect(screen.queryByRole("group", { name: "Proposal approved" })).toBeNull();
    expect(screen.getByTestId("update-row").tagName).toBe("LI");
  });
});

describe("freshness", () => {
  it("carries no Updated line and no manual Refresh: saved findings show at once and sync in the background", () => {
    render(<MailBriefSections {...props({ brief: part(briefOf([attention("a")])) })} />);
    expect(screen.queryByTestId("brief-updated")).toBeNull();
    expect(screen.queryByTestId("brief-refresh")).toBeNull();
    expect(screen.queryByRole("button", { name: /Refresh/ })).toBeNull();
    expect(screen.queryByText(/Updated/)).toBeNull();
  });

  it("claims no time before a read has succeeded", () => {
    render(<MailBriefSections {...props({ brief: part<MailBrief>(null, { status: "loading" }) })} />);
    expect(screen.queryByTestId("brief-updated")).toBeNull();
  });
});

describe("reaching for a draft button", () => {
  it("hints once a mouse is over it, the keyboard is on it or a finger goes down, and never sends anything", () => {
    const onDraftIntent = vi.fn();
    const onDraft = vi.fn();
    render(<MailBriefSections {...props({ onDraftIntent, onDraft })} />);
    const button = screen.getByTestId("attention-action");

    // jsdom has no PointerEvent, so the pointer type is put on the event the way a browser would.
    const pointer = (make: typeof createEvent.pointerOver, pointerType: string) => {
      const event = make(button);
      Object.defineProperty(event, "pointerType", { value: pointerType });
      fireEvent(button, event);
    };
    pointer(createEvent.pointerOver, "touch");
    expect(onDraftIntent).not.toHaveBeenCalled();
    pointer(createEvent.pointerOver, "mouse");
    fireEvent.focus(button);
    pointer(createEvent.pointerDown, "touch");

    expect(onDraftIntent).toHaveBeenCalledTimes(3);
    expect(onDraftIntent).toHaveBeenCalledWith(expect.objectContaining({ key: "att_a", sourceId: sid("a") }));
    expect(onDraft).not.toHaveBeenCalled();
  });

  it("is left alone where no surface asked for it", () => {
    render(<MailBriefSections {...props()} />);
    expect(() => {
      fireEvent.pointerEnter(screen.getByTestId("attention-action"), { pointerType: "mouse" });
      fireEvent.focus(screen.getByTestId("attention-action"));
    }).not.toThrow();
  });
});
