import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildPendingEmailDraftContext,
  getCalendarDirectiveFromToolEvent,
  getGmailEmailDraftPayload,
  mergeOpenEmailDraft,
  getGmailInformationRequestReplyPayload,
  getGmailReplyDraftPayload,
  pruneSupersededConnectorSurfaces,
  shouldSkipDuplicateConnectorContinuation,
} from "@/components/agent/agent-chat-workspace";
import { applyA2uiMessage, ONE_A2UI_CATALOG, type A2uiSurfaces } from "@/lib/a2ui/surface-store";
import { calendarProposalReviewError, calendarProposalReviewExtras, legacyCalendarProposalPayload } from "@/lib/agent/calendar-proposal-review";
import { buildNativeAdkEmailDraftToolEvent, type AgentChatToolEvent } from "@/lib/services/agent-chat-client";

function makeToolEvent(
  toolName: string,
  result: unknown,
  slots: Record<string, unknown> = {},
): AgentChatToolEvent {
  return {
    callId: "call-1",
    actionId: "action-1",
    name: toolName,
    label: toolName,
    execution: "frontend",
    slots,
    message: "",
    requiresConfirmation: false,
    trustedActivationRequired: false,
    raw: {
      toolName,
      result: typeof result === "string" ? result : JSON.stringify(result),
    },
  };
}

describe("getCalendarDirectiveFromToolEvent", () => {
  it("rejects undisplayable new fields before Calendar confirmation", () => {
    const payload = legacyCalendarProposalPayload({
      proposal_id: "gcal_weekly", expires_at: "2099-12-02T16:00:00Z",
      plan: { account_id: "default", calendar_id: "primary", title: "Planning",
        start_at: "2026-11-01T17:00:00Z", end_at: "2026-11-01T17:30:00Z",
        time_zone: "America/Los_Angeles", attendees: [], send_updates: false, conflicts: [],
        review_contract: 1, weekly_recurrence: { count: 3 }, recurrence_last_date: "2026-11-15",
        reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 10 }] },
      },
    }, "create");
    expect(calendarProposalReviewError(payload)).toBeNull();
    expect(calendarProposalReviewExtras(payload).weeklyRecurrence?.count).toBe(3);
    for (const broken of [
      { ...payload, reviewContract: undefined },
      { ...payload, weeklyRecurrence: { count: 53, lastDate: "2026-11-15" } },
      { ...payload, reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 40321 }] } },
      { ...payload, reminders: "invalid" },
      { ...payload, allDay: true },
    ]) {
      expect(calendarProposalReviewError(broken)).toContain("incomplete");
      expect(calendarProposalReviewExtras(broken)).toEqual({});
    }
  });

  it("never navigates the chat window to connect Google", () => {
    // The vault key is memory-only: any chat OAuth redirect would drop it.
    const source = readFileSync(
      join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
      "utf8",
    );
    expect(source).not.toContain("window.location.assign(start.authorize_url)");
    expect(source).not.toContain("persistGoogleOAuthSameWindowAttempt");
    expect(source).not.toMatch(/location\.(assign|replace|href\s*=)\([^)]*authorize/);
    const connectAt = source.indexOf("const renderCalendarConnectCard");
    const renderEnd = source.indexOf("const visibleMessages", connectAt);
    expect(connectAt).toBeGreaterThanOrEqual(0);
    expect(renderEnd).toBeGreaterThan(connectAt);
    const block = source.slice(connectAt, renderEnd);
    expect(block).toContain('calendarDirectiveAccountId(payload)');
    expect(block).toContain('requestedAccount !== selectedAccount');
    expect(block).toContain('runDirectiveConnect("calendar", requestedAccount)');
    const runnerAt = source.indexOf("const runDirectiveConnect = ");
    const runner = source.slice(runnerAt, runnerAt + 3_000);
    expect(runner).toContain("connectCalendarInPlace(");
    expect(runner).toContain('purpose: "modify"');
    // A failed Calendar connect is still recorded.
    expect(runner).toContain('"one_calendar_action"');
  });

  it("keeps inline connector recovery in chat via the unified connector adapter registry", () => {
    const source = readFileSync(join(process.cwd(), "components/agent/agent-chat-workspace.tsx"), "utf8");
    const start = source.indexOf("const openConnectorSurface = useCallback(");
    const block = source.slice(start, source.indexOf("const [recoveryCheckedForUid", start));
    expect(block).not.toContain("router.push(ROUTES.CALENDAR)");
    expect(block).toContain("getConnectorAdapter(provider)");
    expect(block).toContain("adapter?.supportsInlineDirectiveConnect");
    expect(block).toContain("connectorContinueRef.current(adapter.provider)");
    expect(block).toContain("connectorInlineConnectRef.current(adapter.provider)");
    expect(block).toContain('trigger?.dataset.connectorAction === "continue"');
  });

  it("resumes connectors silently via typed hidden continuation metadata through the full tool/directive path", () => {
    const source = readFileSync(join(process.cwd(), "components/agent/agent-chat-workspace.tsx"), "utf8");
    const start = source.indexOf("connectorContinueRef.current = (provider: ConnectorContinuationProvider) => {");
    const recovery = source.slice(start, source.indexOf("const submitComposerText", start));
    expect(recovery).toContain("!conversationIdRef.current");
    expect(recovery).toContain("runAgentTurn(spec.prompt, {");
    expect(recovery).toContain("connectorContinuation: { provider: spec.provider, hidden: true }");
    expect(recovery).not.toContain("sendFollowUpTurn(");
    const handlerStart = source.indexOf("const runAgentTurn = async");
    const fullTurn = source.slice(handlerStart, source.indexOf("const sendFollowUpTurn = async", handlerStart));
    expect(fullTurn).toContain("onToolResult:");
    expect(fullTurn).toContain("onSpecialistDirective:");
  });

  it("keeps malformed legacy reviews non-executable without breaking the stream", () => {
    const result = getCalendarDirectiveFromToolEvent(makeToolEvent("propose_calendar_cancellation", {
      status: "confirmation_required", proposal_id: "gcal_bad", expires_at: "2099-12-02T16:00:00Z",
      plan: { account_id: "default", calendar_id: "primary", event_id: "evt-1", time_zone: "UTC", send_updates: true,
        current_event: { title: "Planning", start: { dateTime: "2026-12-02T16:00:00Z" },
          end: { dateTime: "2026-12-02T16:30:00Z" }, attendees: [null] } }, conflicts: [null],
    }));
    expect(result).not.toBeNull();
    expect(calendarProposalReviewError(result!.directive.payload)).toContain("incomplete");
  });

  it("normalizes a complete legacy review into the same confirmable facts", () => {
    const payload = legacyCalendarProposalPayload({ proposal_id: "gcal_complete", expires_at: "2099-12-02T16:00:00Z", plan: {
      account_id: "account-b", calendar_id: "primary", title: "Planning", time_zone: "Asia/Kolkata",
      start_at: "2026-12-02T16:00:00Z", end_at: "2026-12-02T16:30:00Z", attendees: [], send_updates: false,
      conflicts: [],
    } }, "create");
    expect(calendarProposalReviewError(payload)).toBeNull();
    expect(payload).toMatchObject({ accountId: "account-b", calendarId: "primary", attendees: [], sendUpdates: false });
  });

  it("uses the provider's exact IANA zone for a complete legacy cancellation", () => {
    const payload = legacyCalendarProposalPayload({ proposal_id: "gcal_cancel", expires_at: "2099-12-02T16:00:00Z", conflicts: [], plan: {
      account_id: "account-b", calendar_id: "primary", event_id: "evt-1", send_updates: true,
      current_event: { title: "Planning", start: { dateTime: "2026-12-02T16:00:00Z", timeZone: "America/New_York" },
        end: { dateTime: "2026-12-02T16:30:00Z", timeZone: "America/New_York" }, attendees: [] },
    } }, "cancel");
    expect(payload.timeZone).toBe("America/New_York");
    expect(calendarProposalReviewError(payload)).toBeNull();
  });

  it("returns null for non-calendar tools", () => {
    const event = makeToolEvent("search_pkm", { results: [] });
    expect(getCalendarDirectiveFromToolEvent(event)).toBeNull();
  });

  it("extracts explicit directive from backend tool result", () => {
    const directive = {
      kind: "action",
      delegateAgentId: "agent_calendar",
      payload: {
        type: "calendar.execute_proposal",
        proposalId: "gcal_test_explicit",
        action: "create",
        summary: "Schedule 'Study Session' on Friday, Sep 4",
        confirmLabel: "Schedule meeting",
        googleMeet: true,
        expiresAt: "2026-09-04T12:00:00Z",
      },
    };
    const event = makeToolEvent("propose_calendar_event", {
      status: "confirmation_required",
      expires_at: "2099-12-02T16:00:00Z",
      proposal_id: "gcal_test_explicit",
      directive,
      message: "The app is showing the exact calendar change for owner confirmation.",
    });

    const result = getCalendarDirectiveFromToolEvent(event);
    expect(result).toEqual({
      delegateAgentId: "agent_calendar",
      directive: {
        kind: "action",
        payload: directive.payload,
      },
      message: "Schedule 'Study Session' on Friday, Sep 4",
      stateChanged: true,
    });
  });

  it("extracts directive from legacy confirmation_required tool result without explicit directive", () => {
    const event = makeToolEvent("propose_calendar_event", {
      status: "confirmation_required",
      expires_at: "2099-12-02T16:00:00Z",
      proposal_id: "gcal_test_legacy",
      plan: {
        account_id: "account-b", calendar_id: "primary", time_zone: "Asia/Kolkata",
        title: "Study Session",
        start_at: "2026-09-04T16:00:00+05:30",
        end_at: "2026-09-04T17:00:00+05:30",
      },
      conflicts: [],
      message: "The app is showing the exact calendar change for owner confirmation.",
    });

    const result = getCalendarDirectiveFromToolEvent(event);
    expect(result).toMatchObject({
      delegateAgentId: "agent_calendar",
      directive: {
        kind: "action",
        payload: {
          type: "calendar.execute_proposal",
          proposalId: "gcal_test_legacy",
          action: "create",
          confirmLabel: "Schedule meeting",
          googleMeet: true,
        },
      },
      stateChanged: true,
    });
  });

  it("marks confirmLabel as 'Schedule anyway' when conflicts are detected", () => {
    const event = makeToolEvent("propose_calendar_event", {
      status: "confirmation_required",
      expires_at: "2099-12-02T16:00:00Z",
      proposal_id: "gcal_test_conflicts",
      plan: {
        account_id: "account-b", calendar_id: "primary", time_zone: "Asia/Kolkata",
        title: "Study Session",
      },
      conflicts: [{ title: "Existing meeting" }],
    });

    const result = getCalendarDirectiveFromToolEvent(event);
    expect(result?.directive.payload.confirmLabel).toBe("Schedule anyway");
  });

  it("carries structured event fields through the explicit-directive path untouched", () => {
    const directive = {
      kind: "action",
      delegateAgentId: "agent_calendar",
      payload: {
        type: "calendar.execute_proposal",
        proposalId: "gcal_structured",
        action: "create",
        summary: "Schedule 'Planning'",
        confirmLabel: "Schedule meeting",
        googleMeet: true,
        expiresAt: "2026-09-04T12:00:00Z",
        title: "Planning",
        startAt: "2026-08-11T10:00:00+05:30",
        endAt: "2026-08-11T10:30:00+05:30",
        attendees: ["person@example.com"],
        location: "Room 4",
        sendUpdates: true,
        conflicts: [],
      },
    };
    const event = makeToolEvent("propose_calendar_event", {
      status: "confirmation_required",
      expires_at: "2099-12-02T16:00:00Z",
      proposal_id: "gcal_structured",
      directive,
    });

    const result = getCalendarDirectiveFromToolEvent(event);
    expect(result?.directive.payload).toEqual(directive.payload);
  });

  it("normalizes the legacy path to the governed proposal envelope", () => {
    const event = makeToolEvent("propose_calendar_event", {
      status: "confirmation_required",
      expires_at: "2099-12-02T16:00:00Z",
      proposal_id: "gcal_legacy_structured",
      plan: {
        account_id: "account-b", calendar_id: "primary", time_zone: "Asia/Kolkata",
        title: "Study Session",
        start_at: "2026-09-04T16:00:00+05:30",
        end_at: "2026-09-04T17:00:00+05:30",
        attendees: ["a@example.com"],
        location: "Library",
        send_updates: true,
      },
      conflicts: [],
    });

    const result = getCalendarDirectiveFromToolEvent(event);
    expect(result).toMatchObject({
      delegateAgentId: "agent_calendar",
      directive: {
        kind: "action",
        payload: {
          type: "calendar.execute_proposal",
          proposalId: "gcal_legacy_structured",
          action: "create",
          summary: "Schedule “Study Session”",
          confirmLabel: "Schedule meeting",
          googleMeet: true,
          expiresAt: "2099-12-02T16:00:00Z",
        },
      },
      stateChanged: true,
    });
    expect(result?.directive.payload.startAt).toBe("2026-09-04T16:00:00+05:30");
    expect(result?.directive.payload.attendees).toEqual(["a@example.com"]);
    expect(result?.directive.payload.location).toBe("Library");
  });

  it("normalizes a legacy cancel proposal with the actual event details", () => {
    const event = makeToolEvent("propose_calendar_cancellation", {
      status: "confirmation_required",
      expires_at: "2099-12-02T16:00:00Z",
      proposal_id: "gcal_legacy_cancel",
      plan: {
        account_id: "account-b", calendar_id: "primary", time_zone: "Asia/Kolkata",
        event_id: "evt-1",
        send_updates: true,
        current_event: {
          title: "Design review",
          start: { dateTime: "2026-08-11T10:00:00+05:30" },
          end: { dateTime: "2026-08-11T10:30:00+05:30" },
          location: "Room 4",
          attendees: [{ email: "person@example.com", response_status: "accepted" }],
        },
      },
      conflicts: [],
    });

    const result = getCalendarDirectiveFromToolEvent(event);
    expect(result).toMatchObject({
      delegateAgentId: "agent_calendar",
      directive: {
        kind: "action",
        payload: {
          type: "calendar.execute_proposal",
          proposalId: "gcal_legacy_cancel",
          action: "cancel",
          summary: "Cancel “Design review”",
          confirmLabel: "Cancel",
          expiresAt: "2099-12-02T16:00:00Z",
        },
      },
      stateChanged: true,
    });
    expect(result?.directive.payload.eventId).toBe("evt-1");
    expect(result?.directive.payload.attendees).toEqual(["person@example.com"]);
  });

  it("keeps legacy conflicts in the governed confirmation label", () => {
    const event = makeToolEvent("propose_calendar_event", {
      status: "confirmation_required",
      expires_at: "2099-12-02T16:00:00Z",
      proposal_id: "gcal_legacy_conflicts",
      plan: { title: "Study Session" },
      conflicts: [{ title: "Existing meeting", start: { dateTime: "2026-09-04T16:00:00Z" } }],
    });

    const result = getCalendarDirectiveFromToolEvent(event);
    expect(result?.directive.payload).toMatchObject({
      type: "calendar.execute_proposal",
      proposalId: "gcal_legacy_conflicts",
      action: "create",
      summary: "Schedule “Study Session”",
      confirmLabel: "Schedule anyway",
      expiresAt: "2099-12-02T16:00:00Z",
    });
    expect(result?.directive.payload.conflicts).toEqual([{ title: "Existing meeting", startAt: "2026-09-04T16:00:00Z" }]);
  });

  it("extracts connection directive when Google Calendar requires authorization", () => {
    const event = makeToolEvent("propose_calendar_event", {
      status: "connection_required",
      message: "Connect Google Calendar before scheduling.",
    });

    const result = getCalendarDirectiveFromToolEvent(event);
    expect(result).toMatchObject({
      delegateAgentId: "agent_calendar",
      directive: {
        kind: "action",
        payload: {
          type: "calendar.connect",
          accessLevel: "manage",
        },
      },
    });
  });
});

describe("getGmailInformationRequestReplyPayload", () => {
  it("keeps a source-bound One reply body on the live tool event", () => {
    const event = makeToolEvent(
      "open_gmail_information_request_reply",
      { status: "draft_opened" },
      { body: "Here are the requested details." },
    );

    expect(getGmailInformationRequestReplyPayload(event)).toEqual({
      body: "Here are the requested details.",
    });
  });

  it("rejects ordinary Gmail draft events", () => {
    expect(
      getGmailInformationRequestReplyPayload(
        makeToolEvent("open_gmail_email_draft", { status: "draft_opened" }, { body: "Nope" }),
      ),
    ).toBeNull();
  });
});

describe("getGmailReplyDraftPayload", () => {
  const validRef = `rs1.${"A".repeat(48)}`;

  it("extracts server-pinned source_mail_ref and envelope from open_gmail_reply_draft", () => {
    const event = makeToolEvent(
      "open_gmail_reply_draft",
      {
        status: "draft_opened",
        source_mail_ref: validRef,
        recipient_display: "Ravi Gupta <ravi@sequoia.example>",
        subject: "Re: Term sheet catchup",
      },
      { ordinal: 1, body: "Tuesday 3pm works great!" },
    );

    expect(getGmailReplyDraftPayload(event)).toEqual({
      sourceMailRef: validRef,
      to: "Ravi Gupta <ravi@sequoia.example>",
      subject: "Re: Term sheet catchup",
      body: "Tuesday 3pm works great!",
    });
  });

  it("keeps the exact address and every Cc of a reply to all", () => {
    // A private agent refuses a reply whose To is a name or whose Cc is missing.
    const event = makeToolEvent(
      "open_gmail_reply_draft",
      {
        status: "draft_opened",
        source_mail_ref: validRef,
        to: "ravi@sequoia.example",
        recipient_display: "Ravi Gupta",
        cc: "mia@sequoia.example, lee@sequoia.example",
        subject: "Re: Term sheet catchup",
      },
      { ordinal: 1, body: "Works for me." },
    );
    expect(getGmailReplyDraftPayload(event)).toMatchObject({
      to: "ravi@sequoia.example",
      cc: "mia@sequoia.example, lee@sequoia.example",
    });
  });

  it("refuses malformed or unsealed reply refs and non-opened statuses", () => {
    expect(
      getGmailReplyDraftPayload(
        makeToolEvent(
          "open_gmail_reply_draft",
          { status: "draft_opened", source_mail_ref: "raw-provider-id" },
          { ordinal: 1, body: "Hi" },
        ),
      ),
    ).toBeNull();
    expect(
      getGmailReplyDraftPayload(
        makeToolEvent(
          "open_gmail_reply_draft",
          { status: "source_changed", source_mail_ref: validRef },
          { ordinal: 1, body: "Hi" },
        ),
      ),
    ).toBeNull();
  });
});

describe("getGmailEmailDraftPayload", () => {
  it("uses One's active tool-call draft without storing it in a directive", () => {
    const draft = getGmailEmailDraftPayload(
      makeToolEvent("open_gmail_email_draft", { status: "draft_opened" }, {
        request: "Send a hello email",
        to: "person@example.com",
        subject: "Hello",
        body: "Hello there",
      }),
    );

    expect(draft).toEqual({
      instruction: "Send a hello email",
      driveFileId: null,
      initialDraft: {
        to: "person@example.com",
        cc: "",
        bcc: "",
        subject: "Hello",
        body: "Hello there",
      },
      gmailSend: null,
    });
  });

  it("opens no card when the server refused the draft", () => {
    const slots = { request: "Email Sharu the plan", to: "Sharu", body: "The plan" };
    for (const result of [
      { status: "invalid_draft", message: "Keep the draft within the supported size." },
      { result: JSON.stringify({ status: "recipient_not_found" }) },
      { status: "a_status_this_client_does_not_know" },
    ]) {
      expect(getGmailEmailDraftPayload(makeToolEvent("open_gmail_email_draft", result, slots))).toBeNull();
    }
    // Negative control: the same call opens once the server says draft_opened.
    expect(
      getGmailEmailDraftPayload(makeToolEvent("open_gmail_email_draft", { status: "draft_opened" }, slots)),
    ).not.toBeNull();
  });

  it("lets the server's resolved envelope win over the model's recipients", () => {
    const draft = getGmailEmailDraftPayload(
      makeToolEvent("open_gmail_email_draft", {
        status: "draft_opened",
        envelope: { to: "Sharu <sharu@example.com>", cc: "", bcc: "" },
        recipients: [{ name: "Sharu", role: "to" }],
        gmail_send: "connect_required",
      }, { request: "Email Sharu the plan", to: "Sharu", cc: "pat@example.com", subject: "Plan", body: "Hi" }),
    );

    expect(draft?.initialDraft).toEqual({
      to: "Sharu <sharu@example.com>", cc: "", bcc: "", subject: "Plan", body: "Hi",
    });
    expect(draft?.gmailSend).toBe("connect_required");
  });

  it("keeps the model's draft for a result-less event or a malformed envelope", () => {
    const slots = { request: "Email Pat", to: "pat@example.com" };
    for (const result of [undefined, { status: "draft_opened", envelope: { to: "a@example.com\nBcc: b@example.com" } }]) {
      const draft = getGmailEmailDraftPayload(makeToolEvent("open_gmail_email_draft", result, slots));
      expect(draft?.initialDraft?.to).toBe("pat@example.com");
      expect(draft?.gmailSend).toBeNull();
    }
  });

  it("retains a resolved recipient while the bounded Email Draft Writer fills the missing body", () => {
    const draft = getGmailEmailDraftPayload(
      makeToolEvent("open_gmail_email_draft", { status: "draft_opened" }, {
        request: "Send a hello email",
        to: "pat@example.com",
        cc: "other@example.com",
        subject: "Hello",
      }),
    );

    expect(draft?.initialDraft).toEqual({
      to: "pat@example.com", cc: "other@example.com", bcc: "", subject: "Hello", body: "",
    });
  });

  it("opens editable card payload for open_gmail_forward_draft", () => {
    const draft = getGmailEmailDraftPayload(
      makeToolEvent("open_gmail_forward_draft", {
        status: "draft_opened",
        envelope: { to: "ca@example.com", cc: "ops@example.com", bcc: "" },
        draft: {
          instruction: "Forward: Fwd: Invoice",
          to: "ca@example.com",
          cc: "ops@example.com",
          bcc: "",
          subject: "Fwd: Invoice",
          body: "FYI\n\nOriginal invoice",
        },
      }, {}),
    );
    expect(draft).toEqual({
      instruction: "Forward: Fwd: Invoice",
      driveFileId: null,
      initialDraft: {
        to: "ca@example.com",
        cc: "ops@example.com",
        bcc: "",
        subject: "Fwd: Invoice",
        body: "FYI\n\nOriginal invoice",
      },
      gmailSend: null,
    });
  });
});

describe("mergeOpenEmailDraft", () => {
  const openDraft = {
    to: "pat@example.com",
    cc: "team@example.com",
    bcc: "",
    subject: "Launch notes",
    body: "User edited body text",
    driveFileId: "drive-file-1",
  };

  it("preserves user-typed fields when a partial follow-up updates only cc", () => {
    expect(
      mergeOpenEmailDraft(
        openDraft,
        { to: "", cc: "priya@example.com", bcc: "", subject: "", body: "" },
        null,
      ),
    ).toEqual({
      to: "pat@example.com",
      cc: "priya@example.com",
      bcc: "",
      subject: "Launch notes",
      body: "User edited body text",
      driveFileId: "drive-file-1",
    });
  });

  it("removes a Cc or file the person asked to remove, and nothing else", () => {
    const event = buildNativeAdkEmailDraftToolEvent(
      {
        callId: "call-1",
        toolName: "open_gmail_email_draft",
        response: {
          status: "draft_opened",
          envelope: { to: "pat@example.com", cc: "", bcc: "" },
          draft: { instruction: "Take the team off Cc", to: "pat@example.com", subject: "", body: "" },
          cleared: ["cc", "drive_file_id", "body"],
        },
      },
      "conversation-1",
    );
    const payload = getGmailEmailDraftPayload(event)!;
    expect(payload.cleared).toEqual(["cc", "drive_file_id"]);
    expect(
      mergeOpenEmailDraft(
        { ...openDraft, bcc: "me@example.com" },
        payload.initialDraft,
        payload.driveFileId,
        payload.cleared,
      ),
    ).toEqual({
      to: "pat@example.com",
      cc: "",
      bcc: "me@example.com",
      subject: "Launch notes",
      body: "User edited body text",
    });
  });

  it("does not bleed stale cc, bcc, subject, or driveFileId when starting a fresh email to a different recipient", () => {
    expect(
      mergeOpenEmailDraft(
        openDraft,
        {
          to: "alex@example.com",
          cc: "",
          bcc: "",
          subject: "Lunch tomorrow?",
          body: "Want to grab lunch at noon?",
        },
        null,
      ),
    ).toEqual({
      to: "alex@example.com",
      cc: "",
      bcc: "",
      subject: "Lunch tomorrow?",
      body: "Want to grab lunch at noon?",
    });
  });

  it("preserves edited body when changing only the recipient", () => {
    expect(
      mergeOpenEmailDraft(
        openDraft,
        { to: "alex@example.com", cc: "", bcc: "", subject: "", body: "" },
        null,
      ),
    ).toEqual({
      to: "alex@example.com",
      cc: "team@example.com",
      bcc: "",
      subject: "Launch notes",
      body: "User edited body text",
      driveFileId: "drive-file-1",
    });
  });
});

describe("buildPendingEmailDraftContext", () => {
  const draft = {
    to: "pat@example.com",
    cc: "priya@example.com",
    bcc: "",
    subject: "Details",
    body: "The details are attached.",
    driveFileId: "drive-file-1",
  };

  it("tells One exactly what the person sees on the card", () => {
    expect(buildPendingEmailDraftContext(draft, null, false)).toEqual({
      to: "pat@example.com",
      cc: "priya@example.com",
      bcc: "",
      subject: "Details",
      body: "The details are attached.",
      driveFileId: "drive-file-1",
      sourceBound: false,
    });
  });

  it("tells One who is copied on a reply to all", () => {
    const envelope = { to: "ravi@sequoia.example", cc: "mia@sequoia.example", subject: "Re: Plan" };
    expect(buildPendingEmailDraftContext(draft, envelope, true)).toMatchObject(envelope);
  });

  it("uses the server-derived envelope for a reply to the selected Gmail request", () => {
    expect(
      buildPendingEmailDraftContext(
        { ...draft, to: "", cc: "", subject: "" },
        { to: "requester@example.com", subject: "Re: Verification" },
        true,
      ),
    ).toEqual({
      to: "requester@example.com",
      cc: "",
      bcc: "",
      subject: "Re: Verification",
      body: "The details are attached.",
      sourceBound: true,
    });
  });

  it("keeps a generic Gmail reply's sealed source across revisions without retargeting KYC", () => {
    const sourceMailRef = "rs1.nX4-qL9_c2VhbGVkLXJlcGx5LXNvdXJjZQ";
    const envelope = { to: "original@example.com", subject: "Re: Original thread" };
    expect(buildPendingEmailDraftContext({ ...draft, sourceMailRef }, envelope, true)).toEqual({
      ...envelope, cc: "", bcc: "", body: draft.body, sourceBound: true, sourceMailRef,
    });
    for (const invalid of ["provider-thread-id", ` ${sourceMailRef}`, `rs1.${"a".repeat(2045)}`]) {
      expect(buildPendingEmailDraftContext({ ...draft, sourceMailRef: invalid }, envelope, true)).toBeNull();
    }
    expect(buildPendingEmailDraftContext({ ...draft, sourceMailRef }, null, false)).toBeNull();
    expect(buildPendingEmailDraftContext({ ...draft, sourceMailRef, sourceWorkflowId: "kyc-workflow" }, envelope, true)).toBeNull();
    expect(buildPendingEmailDraftContext({ ...draft, sourceWorkflowId: "kyc-workflow" }, envelope, true))
      .not.toHaveProperty("sourceMailRef");
  });

  it("sends nothing when no draft is on screen", () => {
    expect(buildPendingEmailDraftContext(null, null, false)).toBeNull();
    expect(
      buildPendingEmailDraftContext(
        { to: "", cc: "", bcc: "", subject: "", body: "  " },
        null,
        false,
      ),
    ).toBeNull();
  });
});

describe("pruneSupersededConnectorSurfaces & continuation dedupe", () => {
  function connectorSurface(provider: string, status: string, surfaceId = `conn-${provider}-${status}`): A2uiSurfaces {
    const surfaces = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        catalogId: ONE_A2UI_CATALOG,
        surfaceId,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: provider === "calendar" ? "Google Calendar" : "Gmail",
            children: ["badge"],
          },
          {
            id: "badge",
            component: "StatusBadge",
            label: status === "connected" ? "Connected" : "Not connected",
            semanticRole: status === "connected" ? "success" : "action",
          },
        ],
        dataModel: {
          surfaceKind: "connector_status",
          provider,
          status,
        },
      },
    });
    expect(surfaces.has(surfaceId)).toBe(true);
    return surfaces;
  }

  function assistantMsg(id: string, overrides: Record<string, unknown> = {}) {
    return {
      id,
      role: "assistant" as const,
      text: "Reply",
      status: "done" as const,
      time: "12:00",
      ...overrides,
    };
  }

  it("deduplicates stacked same-provider connector cards across turns while preserving other providers", () => {
    const turn1Cal = connectorSurface("calendar", "connect_required", "cal-turn1");
    const turn1Gmail = connectorSurface("gmail", "connected", "gmail-turn1");
    const combinedTurn1 = new Map([...turn1Cal, ...turn1Gmail]);
    const turn2Cal = connectorSurface("calendar", "connected", "cal-turn2");

    const turn1 = assistantMsg("a-1", {
      text: "No, Google Calendar is not connected yet.",
      nativeSurfaces: combinedTurn1,
      structuredExperiences: [
        {
          id: "exp-cal-1",
          experience: {
            type: "one.workspace_connector_setup.v1" as const,
            provider: "calendar" as const,
            status: "connect_required" as const,
          },
        },
      ],
    });
    const turn2 = assistantMsg("a-2", {
      text: "Google Calendar is now connected.",
      nativeSurfaces: turn2Cal,
      structuredExperiences: [
        {
          id: "exp-cal-2",
          experience: {
            type: "one.workspace_connector_setup.v1" as const,
            provider: "calendar" as const,
            status: "manage_available" as const,
          },
        },
      ],
    });

    const pruned = pruneSupersededConnectorSurfaces([turn1 as never, turn2 as never]);
    expect(pruned[0]!.text).toBe("No, Google Calendar is not connected yet.");
    expect(pruned[0]!.nativeSurfaces?.has("cal-turn1")).toBe(false);
    expect(pruned[0]!.nativeSurfaces?.has("gmail-turn1")).toBe(true);
    expect(pruned[0]!.structuredExperiences).toEqual([]);
    // Turn 2 is untouched and preserves object identity.
    expect(pruned[1]).toBe(turn2);
    expect(pruned[1]!.nativeSurfaces?.has("cal-turn2")).toBe(true);
  });

  it("retires a stale connect_required card once an adjacent settled continuation answer arrives without emitting a second card", () => {
    const turn1 = assistantMsg("a-1", {
      text: "No, Google Calendar is not connected yet.",
      nativeSurfaces: connectorSurface("calendar", "connect_required", "cal-turn1"),
    });
    const turn2Settled = assistantMsg("a-2", {
      text: "Google Calendar is now connected. What would you like to check?",
      status: "done",
    });

    const pruned = pruneSupersededConnectorSurfaces([turn1 as never, turn2Settled as never]);
    expect(pruned[0]!.nativeSurfaces).toBeUndefined();
    expect(pruned[1]).toBe(turn2Settled);

    // Negative control 1: keep Turn 1's card while Turn 2 is still streaming.
    const turn2Streaming = assistantMsg("a-2", { text: "", status: "streaming" });
    const whileStreaming = pruneSupersededConnectorSurfaces([turn1 as never, turn2Streaming as never]);
    expect(whileStreaming[0]).toBe(turn1);
    expect(whileStreaming[0]!.nativeSurfaces?.has("cal-turn1")).toBe(true);

    // Negative control 2: keep Turn 1's card when a visible user question separates the turns.
    const userTurn = { id: "u-2", role: "user" as const, text: "What is the weather?", status: "done" as const, time: "12:01" };
    const weatherReply = assistantMsg("a-3", { text: "72 degrees and sunny." });
    const separated = pruneSupersededConnectorSurfaces([turn1 as never, userTurn as never, weatherReply as never]);
    expect(separated[0]).toBe(turn1);
    expect(separated[0]!.nativeSurfaces?.has("cal-turn1")).toBe(true);
  });

  it("blocks duplicate connector continuations for the same provider inside the cooldown window without blocking other providers", () => {
    const busy = new Set<"calendar" | "gmail">();
    const lastAt = new Map<"calendar" | "gmail", number>();

    expect(shouldSkipDuplicateConnectorContinuation("calendar", 10_000, busy, lastAt)).toBe(false);
    // Immediate duplicate from secondary grant event / callback is skipped.
    expect(shouldSkipDuplicateConnectorContinuation("calendar", 10_050, busy, lastAt)).toBe(true);
    // Independent provider is unaffected.
    expect(shouldSkipDuplicateConnectorContinuation("gmail", 10_050, busy, lastAt)).toBe(false);
    // Active in-flight provider stays blocked even after cooldown.
    busy.add("calendar");
    expect(shouldSkipDuplicateConnectorContinuation("calendar", 20_000, busy, lastAt)).toBe(true);
    busy.delete("calendar");
    // Allowed again once idle and past cooldown.
    expect(shouldSkipDuplicateConnectorContinuation("calendar", 20_000, busy, lastAt)).toBe(false);
  });
});
