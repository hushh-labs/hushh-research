import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  OneVoicePanel,
  isHandoffResult,
  isSosPublishStep,
  panelHasContent,
  selectPanelResult,
} from "@/components/one-voice/one-voice-panel";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { ApiService } from "@/lib/services/api-service";
import {
  executeDirective,
  type DirectiveOutcome,
} from "@/lib/one-voice/directives";
import type { ServerFrame } from "@/lib/one-voice/protocol";
import { reduceVoiceSession } from "@/lib/one-voice/session-reducer";
import {
  INITIAL_VOICE_SESSION_STATE,
  type NameEditOutcome,
  type VoiceSessionController,
  type VoiceSessionState,
} from "@/lib/one-voice/session-types";

vi.mock("@/components/agent/agent-voice-waveform", () => ({
  AgentVoiceWaveform: () => <div data-testid="waveform" />,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const NOW = Date.parse("2026-09-15T10:00:00.000Z");

// The pending card disables Confirm once `expires_at` passes in real time, so
// the clock is pinned to the same instant the frames are stamped with.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

function replay(
  frames: ServerFrame[],
  from: VoiceSessionState = INITIAL_VOICE_SESSION_STATE,
): VoiceSessionState {
  let state = reduceVoiceSession(from, {
    type: "connecting",
    conversationId: "conv_1",
  });
  for (const frame of frames)
    state = reduceVoiceSession(state, { type: "server", frame, now: NOW });
  return state;
}

const ready: ServerFrame = {
  type: "session.ready",
  protocol_version: "one-voice-v1",
  session_id: "sess_SECRET",
  conversation_id: "conv_1",
  model: "gemini-live",
  resumed: false,
  idle_timeout_ms: 60_000,
  session_max_ms: 600_000,
  pending_actions: [],
  setup_progress: null,
  output_mime_type: "audio/pcm;rate=24000",
};

function controller(
  overrides: Partial<VoiceSessionController> = {},
): VoiceSessionController {
  return {
    enabled: true,
    state: INITIAL_VOICE_SESSION_STATE,
    start: vi.fn(async () => undefined),
    stop: vi.fn(),
    setMuted: vi.fn(),
    interrupt: vi.fn(),
    sendText: vi.fn(),
    confirmPending: vi.fn(async () => undefined),
    cancelPending: vi.fn(),
    chooseCandidate: vi.fn(),
    clearView: vi.fn(),
    reportClientStep: vi.fn(),
    ...overrides,
  };
}

describe("OneVoicePanel", () => {
  it("never shows Done from transcript text or a bare complete state", () => {
    const state = replay([
      ready,
      {
        type: "transcript.input",
        text: "Share my location with Priya",
        final: true,
        turn_id: "t1",
      },
      {
        type: "transcript.output",
        text: "Done, I've shared your location with Priya.",
        final: true,
        turn_id: "t1",
      },
      { type: "state", state: "complete", turn_id: "t1" },
    ]);
    render(<OneVoicePanel state={state} controller={controller()} />);
    expect(screen.getByRole("log")).toHaveTextContent(
      "Done, I've shared your location with Priya.",
    );
    expect(screen.queryByTestId("one-voice-tool-result")).toBeNull();
    expect(screen.queryByTestId("one-voice-tool-result-headline")).toBeNull();
    expect(selectPanelResult(state)).toBeNull();
  });

  it("shows Done only from tool.result ok:true with a success status", () => {
    const state = replay([
      ready,
      {
        type: "tool.started",
        call_id: "c1",
        tool: "rename_circle",
        args_public: {},
      },
      {
        type: "tool.result",
        call_id: "c1",
        tool: "rename_circle",
        status: "renamed",
        ok: true,
        result_public: {
          status: "renamed",
          spoken_facts: ["Renamed Family to Home."],
        },
      },
    ]);
    render(<OneVoicePanel state={state} controller={controller()} />);
    expect(
      screen.getByTestId("one-voice-tool-result-headline"),
    ).toHaveTextContent("Done");
    expect(screen.getByText("Renamed Family to Home.")).toBeInTheDocument();
  });

  it("shows the mail answer and the messages it came from, on the panel", () => {
    // The payload a real read produces: `items` are the owner's rows, `sources`
    // are the refs the interpreter cited, `coverage` is the server's own count.
    // Ten were returned and three cited -- the count the person hears and reads
    // must be ten, because three is a fact about the interpreter.
    const state = replay([
      ready,
      { type: "tool.started", call_id: "m1", tool: "read_mail", args_public: {} },
      {
        type: "tool.result",
        call_id: "m1",
        tool: "read_mail",
        status: "ok",
        ok: true,
        result_public: {
          status: "ok",
          spoken_facts: ["I found 10 messages."],
          ui_refresh: ["mail"],
          answer: "Priya asked about the Q3 deck and needs it by Friday.",
          sources: [
            { source_ref: "mail:1", label: "Mail", kind: "metadata" },
            { source_ref: "mail:2", label: "Mail", kind: "metadata" },
            { source_ref: "mail:3", label: "Mail", kind: "metadata" },
          ],
          items: Array.from({ length: 10 }, (_, index) => ({
            source_ref: `mail:${index + 1}`,
            subject: `Subject ${index + 1}`,
            sender: "Priya Nair",
            received_at: "2026-09-15T08:00:00.000Z",
            unread: index === 0,
          })),
          coverage: {
            operation: "search_inbox",
            mailbox: "inbox",
            unit: "messages",
            assessed: 10,
            returned: 10,
            cited: 3,
            matches_beyond_page: false,
            items_omitted: false,
            content_shortened: false,
            content_depth: "metadata",
            one_page_only: true,
          },
          truncated: false,
          metadata_only: true,
        },
      },
    ]);
    render(<OneVoicePanel state={state} controller={controller()} />);

    const card = screen.getByTestId("one-voice-tool-result");
    expect(card).toHaveAttribute("data-tool", "read_mail");
    expect(
      screen.getByText(
        "Priya asked about the Q3 deck and needs it by Friday.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Subject 1")).toBeInTheDocument();
    // All ten are reachable. Showing eight while saying ten is the same untruth
    // as counting citations instead of messages.
    expect(screen.getByLabelText("Mail").children).toHaveLength(10);
    expect(screen.getByTestId("one-voice-mail-coverage")).toHaveTextContent(
      "10 messages",
    );
    expect(card.textContent).not.toContain("3 messages");
    // A read is not a thing that got "Done".
    expect(screen.queryByTestId("one-voice-tool-result-headline")).toBeNull();
  });

  it("a spoken open keeps the mail list on screen", () => {
    const mailFrames: ServerFrame[] = [
      ready,
      { type: "tool.started", call_id: "m1", tool: "read_mail", args_public: {} },
      {
        type: "tool.result",
        call_id: "m1",
        tool: "read_mail",
        status: "ok",
        ok: true,
        result_public: {
          status: "ok",
          spoken_facts: ["I read your 2 newest messages."],
          answer: "Two findings.",
          sources: [],
          items: [
            { source_ref: "mail:1", subject: "Q3 deck", sender: "Priya" },
            { source_ref: "mail:2", subject: "March invoice", sender: "Acme" },
          ],
          coverage: { unit: "messages", returned: 2, scope: "newest" },
          offer_revision: 7,
          conversation_id: "conv_1",
        },
      },
      // "Open the second one" dispatches; it does not answer. Rendering it as a
      // card would replace the list with a result that has nothing to show, and
      // take away the very rows the ordinal refers to.
      { type: "tool.started", call_id: "m2", tool: "open_mail", args_public: {} },
      {
        type: "tool.result",
        call_id: "m2",
        tool: "open_mail",
        status: "mail_open_dispatched",
        ok: true,
        result_public: {
          status: "mail_open_dispatched",
          spoken_facts: ["Opening it."],
          ordinal: 2,
          offer_revision: 7,
          conversation_id: "conv_1",
        },
      },
    ];
    const state = replay(mailFrames);
    render(<OneVoicePanel state={state} controller={controller()} />);

    const card = screen.getByTestId("one-voice-tool-result");
    expect(card).toHaveAttribute("data-tool", "read_mail");
    expect(screen.getByLabelText("Mail").children).toHaveLength(2);
    expect(screen.getByText("Two findings.")).toBeInTheDocument();
    expect(card.textContent).not.toContain("Opening it.");
  });

  it("a spoken open on the next turn still finds the list it names and opens the row", async () => {
    // Regression: the person's new words cleared the answer slot, so the list
    // unmounted before the open_mail directive arrived and nothing was left on
    // screen to open. Frames are replayed in the order the relay sends them:
    // the directive goes out before the dispatch's own receipt.
    const binding = { ordinal: 2, offerRevision: 7, conversationId: "conv_1" };
    const openMail = vi.fn(async () => ({
      sourceRef: "mail:2",
      subject: "March invoice",
      sender: "Acme",
      receivedAt: null,
      body: "Invoice 4471 is overdue.",
      bodyTruncated: false,
    }));
    const setActiveMail = vi.fn();
    const control = controller({ openMail, setActiveMail });
    const directivePayload = {
      ordinal: 2,
      offer_revision: 7,
      conversation_id: "conv_1",
    };
    const step = (state: VoiceSessionState, frames: ServerFrame[]) =>
      frames.reduce(
        (next, frame) =>
          reduceVoiceSession(next, { type: "server", frame, now: NOW }),
        state,
      );

    const shown = replay([
      ready,
      { type: "transcript.input", text: "What's in my inbox?", final: true, turn_id: "t1" },
      { type: "tool.started", call_id: "m1", tool: "read_mail", args_public: {}, turn_id: "t1" },
      {
        type: "tool.result",
        call_id: "m1",
        tool: "read_mail",
        status: "ok",
        ok: true,
        turn_id: "t1",
        result_public: {
          status: "ok",
          spoken_facts: ["I read your 2 newest messages."],
          answer: "Two findings.",
          sources: [],
          items: [
            { source_ref: "mail:1", subject: "Q3 deck", sender: "Priya" },
            { source_ref: "mail:2", subject: "March invoice", sender: "Acme" },
          ],
          coverage: { unit: "messages", returned: 2, scope: "newest" },
          offer_revision: 7,
          conversation_id: "conv_1",
        },
      },
      { type: "turn", state: "model_end", turn_id: "t1" },
    ]);
    const { rerender } = render(
      <OneVoicePanel state={shown} controller={control} />,
    );
    expect(screen.getByLabelText("Mail").children).toHaveLength(2);

    const spoken = step(shown, [
      { type: "transcript.input", text: "Open the second one", final: true, turn_id: "t2" },
      { type: "tool.started", call_id: "m2", tool: "open_mail", args_public: { ordinal: 2 }, turn_id: "t2" },
      {
        type: "ui_directive",
        directive_id: "dir-open",
        kind: "open_mail",
        turn_id: "t2",
        payload: directivePayload,
      },
    ]);
    expect(spoken.activeInputTurnId).toBe("t2");
    rerender(<OneVoicePanel state={spoken} controller={control} />);
    // The list the ordinal refers to is still on screen.
    expect(screen.getByLabelText("Mail").children).toHaveLength(2);

    // The provider runs the directive through the same module.
    let outcome: DirectiveOutcome | undefined;
    await act(async () => {
      outcome = await executeDirective("open_mail", directivePayload, {
        pathname: null,
      });
    });
    expect(outcome).toEqual({ handled: true, status: "opened" });
    expect(openMail.mock.calls).toEqual([[binding]]);
    expect(screen.getByText("Invoice 4471 is overdue.")).toBeInTheDocument();
    // The opened row is what "reply to it" now means.
    expect(setActiveMail).toHaveBeenLastCalledWith(binding);

    // The dispatch's receipt arrives last and does not take the list, or the
    // open row, off the screen.
    const settled = step(spoken, [
      {
        type: "tool.result",
        call_id: "m2",
        tool: "open_mail",
        status: "mail_open_dispatched",
        ok: true,
        turn_id: "t2",
        result_public: {
          status: "mail_open_dispatched",
          spoken_facts: ["Opening it."],
          ...directivePayload,
        },
      },
    ]);
    rerender(<OneVoicePanel state={settled} controller={control} />);
    expect(screen.getByLabelText("Mail").children).toHaveLength(2);
    expect(screen.getByText("Invoice 4471 is overdue.")).toBeInTheDocument();
  });

  it("a spoken draft open finds the drafts list it names and opens the draft through openDraft", async () => {
    const binding = { ordinal: 2, offerRevision: 8, conversationId: "conv_1" };
    const openDraft = vi.fn(async () => ({
      toLabel: "Arjun",
      to: ["arjun@example.com"],
      cc: [],
      bcc: [],
      subject: "Rent",
      body: "Sending October's share today.",
      bodyTruncated: false,
      updatedAt: null,
    }));
    const openMail = vi.fn();
    const setActiveMail = vi.fn();
    const control = controller({ openMail, openDraft, setActiveMail });
    const directivePayload = {
      ordinal: 2,
      offer_revision: 8,
      conversation_id: "conv_1",
    };
    const step = (state: VoiceSessionState, frames: ServerFrame[]) =>
      frames.reduce(
        (next, frame) =>
          reduceVoiceSession(next, { type: "server", frame, now: NOW }),
        state,
      );

    const shown = replay([
      ready,
      { type: "transcript.input", text: "Show my drafts", final: true, turn_id: "t1" },
      { type: "tool.started", call_id: "d1", tool: "list_drafts", args_public: {}, turn_id: "t1" },
      {
        type: "tool.result",
        call_id: "d1",
        tool: "list_drafts",
        status: "ok",
        ok: true,
        turn_id: "t1",
        result_public: {
          status: "ok",
          spoken_facts: ["You have 2 drafts."],
          items: [
            { source_ref: "draft:1", to: "Priya", subject: "Diwali plans" },
            { source_ref: "draft:2", to: "Arjun", subject: "Rent" },
          ],
          coverage: { returned: 2, has_more: false },
          offer_revision: 8,
          conversation_id: "conv_1",
        },
      },
      { type: "turn", state: "model_end", turn_id: "t1" },
      { type: "transcript.input", text: "Open the second one", final: true, turn_id: "t2" },
      {
        type: "ui_directive",
        directive_id: "dir-draft",
        kind: "open_draft",
        turn_id: "t2",
        payload: directivePayload,
      },
    ]);
    const { rerender } = render(
      <OneVoicePanel state={shown} controller={control} />,
    );
    expect(screen.getByLabelText("Drafts").children).toHaveLength(2);

    let outcome: DirectiveOutcome | undefined;
    await act(async () => {
      outcome = await executeDirective("open_draft", directivePayload, {
        pathname: null,
      });
    });
    expect(outcome).toEqual({ handled: true, status: "opened" });
    expect(openDraft.mock.calls).toEqual([[binding]]);
    expect(openMail).not.toHaveBeenCalled();
    expect(screen.getByText("Sending October's share today.")).toBeInTheDocument();
    // A draft is never "this email" for a reply.
    expect(
      setActiveMail.mock.calls.filter(([hint]) => hint !== null),
    ).toEqual([]);

    const settled = step(shown, [
      {
        type: "tool.result",
        call_id: "d2",
        tool: "open_draft",
        status: "draft_open_dispatched",
        ok: false,
        turn_id: "t2",
        result_public: {
          status: "draft_open_dispatched",
          spoken_facts: ["Opening it."],
          ...directivePayload,
        },
      },
    ]);
    rerender(<OneVoicePanel state={settled} controller={control} />);
    expect(screen.getByLabelText("Drafts").children).toHaveLength(2);
    expect(screen.getByText("Sending October's share today.")).toBeInTheDocument();
  });

  it("hides a confirmation_required result behind the pending card and confirms through the controller", async () => {
    const control = controller();
    const state = replay([
      ready,
      {
        type: "tool.started",
        call_id: "c1",
        tool: "share_with",
        args_public: {},
      },
      {
        type: "tool.result",
        call_id: "c1",
        tool: "share_with",
        status: "confirmation_required",
        ok: false,
        result_public: {
          status: "confirmation_required",
          needs: "confirmation",
          spoken_facts: ["Should I share with Priya?"],
        },
      },
      {
        type: "pending_action",
        pending_action_id: "pa_SECRET",
        tool: "share_with",
        gateway_action_id: "location.share_selected",
        tier: "voice",
        summary: "Share your location with Priya Sharma for 1 hour",
        args: {},
        status: "pending",
        shown_at: null,
        expires_at: new Date(NOW + 120_000).toISOString(),
        result: null,
        risk_level: "medium",
        requires_tap: false,
        entities: [
          {
            kind: "person",
            user_id: "usr_SECRET",
            display_name: "Priya Sharma",
            relationship: "connected",
          },
        ],
        receipt_token: "rt_SECRET",
      },
    ]);
    const { container } = render(
      <OneVoicePanel state={state} controller={control} />,
    );
    expect(state.phase).toBe("confirming");
    expect(screen.queryByTestId("one-voice-tool-result")).toBeNull();
    expect(screen.getByTestId("one-voice-pending-action")).toHaveFocus();
    expect(
      screen.getByTestId("one-voice-pending-instruction"),
    ).toHaveTextContent(/^Tap Confirm to continue$/);
    expect(container.textContent).not.toMatch(
      /usr_SECRET|pa_SECRET|rt_SECRET|sess_SECRET/,
    );
    // The confirmed entity is shown inside the card, not duplicated above it.
    expect(screen.getAllByTestId("one-voice-entity-card")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("one-voice-pending-confirm"));
    await waitFor(() =>
      expect(control.confirmPending).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(screen.getByTestId("one-voice-pending-cancel")).toBeEnabled(),
    );
    fireEvent.click(screen.getByTestId("one-voice-pending-cancel"));
    expect(control.cancelPending).toHaveBeenCalledTimes(1);
    expect(
      isHandoffResult({ status: "tap_required" }, { candidatePicker: null }),
    ).toBe(true);
  });

  it("keeps the drafts list beside the send card it is about, then shows the result", () => {
    // Regression: the card's confirmation result took the answer slot, so the
    // list disappeared and "send draft 2" was approved with no draft 2 on screen.
    const listed = replay([
      ready,
      { type: "transcript.input", text: "Show my drafts", final: true, turn_id: "t1" },
      {
        type: "tool.result",
        call_id: "d1",
        tool: "list_drafts",
        status: "ok",
        ok: true,
        turn_id: "t1",
        result_public: {
          status: "ok",
          spoken_facts: ["You have 2 drafts."],
          items: [
            { source_ref: "draft:1", to: "Priya Sharma", subject: "Diwali plans" },
            { source_ref: "draft:2", to: "Arjun", subject: "Rent" },
          ],
          coverage: { returned: 2, has_more: false },
          offer_revision: 8,
          conversation_id: "conv_1",
        },
      },
      { type: "turn", state: "model_end", turn_id: "t1" },
      { type: "transcript.input", text: "Send the second one", final: true, turn_id: "t2" },
      {
        type: "pending_action",
        pending_action_id: "pa_1",
        tool: "send_draft",
        gateway_action_id: "email.chat.turn",
        tier: "voice",
        summary: "send draft 2 in your list now",
        args: { ordinal: 2 },
        status: "pending",
        shown_at: null,
        expires_at: new Date(NOW + 120_000).toISOString(),
        result: null,
        risk_level: "medium",
        requires_tap: false,
        entities: [],
        turn_id: "t2",
      },
      {
        type: "tool.result",
        call_id: "s1",
        tool: "send_draft",
        status: "confirmation_required",
        ok: false,
        turn_id: "t2",
        result_public: {
          status: "confirmation_required",
          needs: "confirmation",
          spoken_facts: ["Send draft 2 in your list now?"],
        },
      },
    ]);
    const view = render(<OneVoicePanel state={listed} controller={controller()} />);
    expect(screen.getByTestId("one-voice-pending-action")).toBeInTheDocument();
    const drafts = screen.getByLabelText("Drafts");
    expect(drafts.children).toHaveLength(2);
    expect(drafts.textContent).toContain("Arjun");
    view.unmount();

    const sent = [
      { type: "turn", state: "model_end", turn_id: "t2" },
      { type: "transcript.input", text: "Yes", final: true, turn_id: "t3" },
      {
        type: "pending_action.resolved",
        pending_action_id: "pa_1",
        status: "executed",
        result_public: { status: "draft_sent", spoken_facts: ["Sent."] },
      },
    ] as ServerFrame[];
    const done = sent.reduce(
      (next, frame) => reduceVoiceSession(next, { type: "server", frame, now: NOW }),
      listed,
    );
    render(<OneVoicePanel state={done} controller={controller()} />);
    expect(screen.queryByTestId("one-voice-pending-action")).toBeNull();
    expect(screen.queryByLabelText("Drafts")).toBeNull();
    expect(screen.getByTestId("one-voice-tool-result")).toHaveTextContent("Sent.");
  });

  it("removes the confirmation card when resolved and tool.result carry the same payload", () => {
    const pendingFrame: ServerFrame = {
      type: "pending_action",
      pending_action_id: "pa_1",
      tool: "delete_circle",
      gateway_action_id: "location.delete_circle",
      tier: "tap",
      summary: "Delete the Family circle",
      args: {},
      status: "pending",
      shown_at: null,
      expires_at: null,
      result: null,
      risk_level: "high",
      requires_tap: true,
      entities: [],
    };
    const payload = {
      status: "deleted",
      spoken_facts: ["Deleted the Family circle."],
    };
    const state = replay([
      ready,
      pendingFrame,
      {
        type: "pending_action.resolved",
        pending_action_id: "pa_1",
        status: "executed",
        result_public: payload,
      },
      {
        type: "tool.result",
        call_id: null,
        tool: "delete_circle",
        status: "deleted",
        ok: true,
        result_public: { ...payload },
      },
    ]);
    render(<OneVoicePanel state={state} controller={controller()} />);
    expect(screen.queryByTestId("one-voice-pending-action")).toBeNull();
    expect(screen.getAllByTestId("one-voice-tool-result")).toHaveLength(1);
    expect(
      screen.getByTestId("one-voice-tool-result-headline"),
    ).toHaveTextContent("Done");
    expect(screen.queryByTestId("one-voice-pending-confirm")).toBeNull();
  });

  it("retires only the matching Circle confirmation when its terminal result arrives", () => {
    const pendingActionId = "pa-circle";
    const payload = {
      status: "created",
      spoken_facts: ["Created the Goa Circle."],
    };
    const state = replay([
      ready,
      {
        type: "pending_action",
        pending_action_id: pendingActionId,
        tool: "create_circle",
        gateway_action_id: "location.create_circle",
        tier: "voice",
        summary: "create a circle called Goa Circle",
        args: {},
        status: "pending",
        shown_at: null,
        expires_at: null,
        result: null,
        risk_level: "low",
        requires_tap: false,
        entities: [],
      },
      {
        type: "tool.result",
        call_id: null,
        pending_action_id: pendingActionId,
        tool: "create_circle",
        status: "created",
        ok: true,
        result_public: payload,
      },
    ]);

    expect(state.pendingAction?.resolvedStatus).toBe("executed");
    expect(state.pendingAction?.receiptToken).toBeNull();
    render(<OneVoicePanel state={state} controller={controller()} />);
    expect(screen.queryByTestId("one-voice-pending-action")).toBeNull();
    expect(screen.queryByTestId("one-voice-pending-confirm")).toBeNull();
    expect(screen.getAllByTestId("one-voice-tool-result")).toHaveLength(1);
    expect(screen.getByTestId("one-voice-tool-result")).toHaveAttribute(
      "data-tool",
      "create_circle",
    );
    expect(screen.getByText("Created the Goa Circle.")).toBeInTheDocument();
  });

  it("shows an Edit name refusal under the input, or as a toast once the relay cancelled the card", async () => {
    const toastError = vi.spyOn(morphyToast, "error").mockImplementation(() => "toast");
    const card: ServerFrame = {
      type: "pending_action",
      pending_action_id: "pa-edit",
      tool: "create_circle",
      gateway_action_id: "location.create_circle",
      tier: "voice",
      summary: "create a circle called Hush Garage V04",
      args: { name: "Hush Garage V04", kind: "other" },
      status: "pending",
      shown_at: null,
      expires_at: null,
      result: null,
      risk_level: "medium",
      requires_tap: false,
      entities: [],
    };
    let state = replay([{ ...ready, features: ["name_edit"] } as ServerFrame, card]);
    const refusals: Array<(outcome: NameEditOutcome) => void> = [];
    const control = controller({
      submitNameEdit: vi.fn(() => new Promise<NameEditOutcome>((resolve) => refusals.push(resolve))),
    });
    const view = render(<OneVoicePanel state={state} controller={control} />);
    fireEvent.click(screen.getByTestId("one-voice-edit-name"));
    fireEvent.change(screen.getByTestId("one-voice-name-edit-input"), {
      target: { value: "HUSSH GARAGE V04" },
    });

    // Refused before the cancel: the card and its editor are still there.
    fireEvent.click(screen.getByTestId("one-voice-name-edit-review"));
    await act(async () => {
      refusals[0]!({ status: "rejected", reasonCode: "invalid_name", message: "Not that name.", pendingActionId: null });
    });
    expect(screen.getByTestId("one-voice-name-edit-error")).toHaveTextContent("Not that name.");
    expect(toastError).not.toHaveBeenCalled();

    // Refused after the relay cancelled the card: the editor has gone with it.
    fireEvent.click(screen.getByTestId("one-voice-name-edit-review"));
    state = replay(
      [{ type: "pending_action.resolved", pending_action_id: "pa-edit", status: "cancelled", result_public: null }],
      state,
    );
    view.rerender(<OneVoicePanel state={state} controller={control} />);
    expect(screen.queryByTestId("one-voice-name-edit")).toBeNull();
    const message = "I couldn't prepare a card with that name. Please try again.";
    await act(async () => {
      refusals[1]!({ status: "rejected", reasonCode: "storage_unavailable", message, pendingActionId: null });
    });
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(message);
    toastError.mockRestore();
  });

  it("routes the candidate picker to chooseCandidate and 'None of these' to null", () => {
    const control = controller();
    const state = replay([
      ready,
      {
        type: "candidate_picker",
        kind: "person",
        question: "Which Alex?",
        candidates: [
          {
            user_id: "usr_a",
            display_name: "Alex Chen",
            relationship: "connected",
          },
          {
            user_id: "usr_b",
            display_name: "Alex Rivera",
            relationship: "none",
          },
        ],
      },
    ]);
    render(<OneVoicePanel state={state} controller={control} />);
    fireEvent.click(screen.getAllByRole("radio")[1]!);
    expect(control.chooseCandidate).toHaveBeenCalledWith("usr_b");
    expect(screen.getAllByRole("radio")[1]).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(screen.getByTestId("one-voice-candidate-none"));
    expect(control.chooseCandidate).toHaveBeenLastCalledWith(null);
  });

  it("shows a mic-permission error with settings and retry wired to the controller", () => {
    const control = controller();
    const onOpenSettings = vi.fn();
    const onDismissError = vi.fn();
    let state = replay([ready]);
    state = reduceVoiceSession(state, {
      type: "local_error",
      error: {
        code: "not_allowed",
        message: "Microphone access is blocked.",
        recoverable: false,
      },
    });
    render(
      <OneVoicePanel
        state={state}
        controller={control}
        onOpenSettings={onOpenSettings}
        onDismissError={onDismissError}
      />,
    );
    expect(state.phase).toBe("error");
    fireEvent.click(screen.getByTestId("one-voice-error-open-settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("one-voice-error-retry"));
    expect(control.start).toHaveBeenCalledWith({ source: "retry" });
    fireEvent.click(screen.getByTestId("one-voice-error-dismiss"));
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });

  it("renders no result card for a location_updates_pending result; the settled result gets the card", () => {
    const pending = replay([
      ready,
      { type: "state", state: "executing" },
      {
        type: "tool.started",
        call_id: "c-device",
        tool: "resume_device_location_updates",
        args_public: {},
      },
      {
        type: "tool.result",
        call_id: "c-device",
        tool: "resume_device_location_updates",
        status: "location_updates_pending",
        ok: false,
        result_public: { status: "location_updates_pending" },
      },
    ]);
    expect(pending.lastResult?.status).toBe("location_updates_pending");
    expect(
      isHandoffResult(
        { status: "location_updates_pending" },
        { candidatePicker: null },
      ),
    ).toBe(true);
    expect(selectPanelResult(pending)).toBeNull();
    const { unmount } = render(
      <OneVoicePanel state={pending} controller={controller()} />,
    );
    expect(screen.queryByTestId("one-voice-tool-result")).toBeNull();
    expect(screen.queryByTestId("one-voice-tool-result-headline")).toBeNull();
    unmount();

    const settled = replay(
      [
        {
          type: "tool.result",
          call_id: "c-device",
          tool: "resume_device_location_updates",
          status: "on",
          ok: true,
          result_public: { status: "on", spoken_facts: ["Location is on."] },
        },
        { type: "state", state: "complete" },
      ],
      pending,
    );
    expect(selectPanelResult(settled)).toMatchObject({
      tool: "resume_device_location_updates",
      ok: true,
      result: { status: "on" },
    });
    render(<OneVoicePanel state={settled} controller={controller()} />);
    expect(
      screen.getByTestId("one-voice-tool-result-headline"),
    ).toHaveTextContent("Done");
    expect(screen.getByText("Location is on.")).toBeInTheDocument();
  });

  it("reports whether there is anything to show and never covers the page", () => {
    expect(panelHasContent(INITIAL_VOICE_SESSION_STATE)).toBe(false);
    const state = replay([
      ready,
      { type: "transcript.input", text: "Hi", final: false, turn_id: "t1" },
    ]);
    expect(panelHasContent(state)).toBe(true);
    render(<OneVoicePanel state={state} controller={controller()} />);
    const panel = screen.getByTestId("one-voice-panel");
    expect(panel.className).toContain("max-h-[min(52dvh,420px)]");
    expect(panel.className).toContain("overflow-y-auto");
    expect(panel.className).toContain("bottom-chrome-surface");
    expect(panel.className).not.toContain("backdrop-blur");
    expect(panel.className).not.toContain("fixed");
    expect(panel.className).not.toContain("inset-0");
  });
});

describe("OneVoicePanel: Save My Soul", () => {
  const sosCard: ServerFrame = {
    type: "pending_action",
    pending_action_id: "pa_SECRET_sos",
    tool: "trigger_save_my_soul",
    gateway_action_id: "location.trigger_sos",
    tier: "tap",
    summary: "Send a Save My Soul alert to Priya Nair and Rahul Mehta",
    args: {},
    status: "pending",
    shown_at: null,
    expires_at: new Date(NOW + 120_000).toISOString(),
    result: null,
    risk_level: "high",
    requires_tap: true,
    entities: [],
    receipt_token: "rt_SECRET",
  };
  const armed = {
    status: "sos_grants_created",
    spoken_facts: [
      "Alert armed for Priya Nair and Rahul Mehta; sending your position now.",
    ],
    grant_ids: ["grant_SECRET_a", "grant_SECRET_b"],
    armed: [
      { grant_id: "grant_SECRET_a", user_id: "usr_SECRET_a", display_name: "Priya Nair" },
      { grant_id: "grant_SECRET_b", user_id: "usr_SECRET_b", display_name: "Rahul Mehta" },
    ],
    client_step: {
      kind: "publish_location_envelopes",
      purpose: "sos",
      sos: true,
      grant_ids: ["grant_SECRET_a", "grant_SECRET_b"],
    },
  };
  const armedFrames: ServerFrame[] = [
    ready,
    { type: "state", state: "confirming" },
    sosCard,
    { type: "state", state: "executing" },
    {
      type: "pending_action.resolved",
      pending_action_id: "pa_SECRET_sos",
      status: "executed",
      result_public: armed,
    },
    {
      type: "tool.result",
      call_id: null,
      tool: "trigger_save_my_soul",
      status: "sos_grants_created",
      ok: false,
      result_public: { ...armed },
    },
    {
      type: "client_step.request",
      step_id: "step_SECRET",
      kind: "publish_location_envelopes",
      payload: {
        purpose: "sos",
        sos: true,
        grant_ids: ["grant_SECRET_a", "grant_SECRET_b"],
        grants: [
          { grant_id: "grant_SECRET_a", user_id: "usr_SECRET_a", key_id: "k_a" },
          { grant_id: "grant_SECRET_b", user_id: "usr_SECRET_b", key_id: "k_b" },
        ],
        timeout_s: 25,
      },
      timeout_s: 25,
    },
    { type: "state", state: "listening" },
  ];

  it("shows the armed card and 'Sending your position…' while the device publishes, never Done or a failure", () => {
    const state = replay(armedFrames);
    expect(state.clientStep?.stepId).toBe("step_SECRET");
    expect(isSosPublishStep(state.clientStep)).toBe(true);
    const { container } = render(
      <OneVoicePanel state={state} controller={controller()} />,
    );
    expect(screen.getByTestId("one-voice-pending-resolved")).toHaveTextContent(
      "Armed · sending your position",
    );
    expect(screen.getByTestId("one-voice-sos-publishing")).toHaveTextContent(
      "Sending your position…",
    );
    // One SOS result card, in the pending tone.
    expect(screen.getAllByTestId("one-voice-tool-result")).toHaveLength(1);
    expect(screen.getByTestId("one-voice-tool-result")).toHaveAttribute(
      "data-tone",
      "pending",
    );
    expect(container.textContent).not.toContain("Done");
    expect(container.textContent).not.toContain("didn't go through");
    expect(container.textContent).not.toMatch(/\bSent\b/);
    expect(container.textContent).not.toMatch(
      /grant_SECRET|usr_SECRET|pa_SECRET|rt_SECRET|step_SECRET/,
    );
    expect(screen.queryByTestId("one-voice-pending-confirm")).toBeNull();
  });

  it("the publishing phase alone is enough to open the panel, and it clears when the step is reported", () => {
    const state = reduceVoiceSession(replay([ready]), {
      type: "server",
      frame: {
        type: "client_step.request",
        step_id: "s1",
        kind: "publish_location_envelopes",
        payload: { purpose: "sos", sos: true, grant_ids: ["g1"] },
        timeout_s: 25,
      },
      now: NOW,
    });
    expect(panelHasContent(state)).toBe(true);
    const { unmount } = render(
      <OneVoicePanel state={state} controller={controller()} />,
    );
    expect(screen.getByTestId("one-voice-sos-publishing")).toBeInTheDocument();
    unmount();

    const done = reduceVoiceSession(state, {
      type: "client_step_done",
      stepId: "s1",
    });
    expect(panelHasContent(done)).toBe(false);
    render(<OneVoicePanel state={done} controller={controller()} />);
    expect(screen.queryByTestId("one-voice-sos-publishing")).toBeNull();
  });

  it("only a Save My Soul publish step shows the phase; a check-in publish does not", () => {
    expect(
      isSosPublishStep({
        stepId: "s",
        kind: "publish_location_envelopes",
        payload: { purpose: "check_in", grant_ids: ["g1"] },
        timeoutS: 25,
      }),
    ).toBe(false);
    expect(
      isSosPublishStep({
        stepId: "s",
        kind: "publish_location_envelopes",
        payload: { sos: true, grant_ids: ["g1"] },
        timeoutS: 25,
      }),
    ).toBe(true);
    expect(
      isSosPublishStep({
        stepId: "s",
        kind: "register_recipient_key",
        payload: { purpose: "sos" },
        timeoutS: 25,
      }),
    ).toBe(false);
    expect(isSosPublishStep(null)).toBe(false);
  });

  it("after the socket closes mid-publish the card and the result read unconfirmed, and nothing spins", () => {
    const base = replay(armedFrames);
    const closed = reduceVoiceSession(base, {
      type: "closed",
      code: 1000,
      reason: "local:stop",
      now: NOW,
    });
    expect(closed.clientStep).toBeNull();
    const { container } = render(
      <OneVoicePanel state={closed} controller={controller()} />,
    );
    expect(screen.queryByTestId("one-voice-sos-publishing")).toBeNull();
    expect(screen.getByTestId("one-voice-pending-resolved")).toHaveTextContent(
      "Couldn't confirm delivery",
    );
    expect(screen.getAllByTestId("one-voice-tool-result")).toHaveLength(1);
    expect(
      screen.getByTestId("one-voice-tool-result-headline"),
    ).toHaveTextContent("Couldn't confirm delivery");
    expect(screen.getByTestId("one-voice-tool-result")).toHaveAttribute(
      "data-tone",
      "neutral",
    );
    expect(container.textContent).toContain(
      "The connection dropped before delivery was confirmed.",
    );
    expect(container.textContent).not.toMatch(
      /\bSent\b|Not sent|sending your position|Done|didn't go through/,
    );
    expect(container.querySelector(".animate-spin")).toBeNull();
    expect(container.textContent).not.toMatch(/grant_SECRET|usr_SECRET/);
  });

  it("replaces the armed card with the verified report: Sent only for sos_sent, one card either way", () => {
    const base = replay(armedFrames);
    const partial = {
      status: "sos_partial",
      spoken_facts: [
        "Your position reached Priya Nair.",
        "Your position has not reached Rahul Mehta; their share is armed but nothing was sent to them.",
      ],
      delivered: ["Priya Nair"],
      not_alerted: ["Rahul Mehta"],
      delivered_grant_ids: ["grant_SECRET_a"],
      not_alerted_grant_ids: ["grant_SECRET_b"],
      alert_active: true,
      device_step: { status: "ok", late: false },
    };
    const partlySent = replay(
      [
        {
          type: "pending_action.resolved",
          pending_action_id: "pa_SECRET_sos",
          status: "executed",
          result_public: partial,
        },
        {
          type: "tool.result",
          call_id: null,
          tool: "report_save_my_soul_delivery",
          status: "sos_partial",
          ok: true,
          result_public: { ...partial },
        },
        { type: "state", state: "complete" },
      ],
      reduceVoiceSession(base, { type: "client_step_done", stepId: "step_SECRET" }),
    );
    expect(partlySent.toolTimeline).toHaveLength(1);
    const { container, unmount } = render(
      <OneVoicePanel state={partlySent} controller={controller()} />,
    );
    expect(screen.queryByTestId("one-voice-sos-publishing")).toBeNull();
    expect(screen.getByTestId("one-voice-pending-resolved")).toHaveTextContent(
      "Partly sent",
    );
    expect(screen.getAllByTestId("one-voice-tool-result")).toHaveLength(1);
    expect(
      screen.getByTestId("one-voice-tool-result-headline"),
    ).toHaveTextContent("Partly sent");
    expect(screen.getByRole("list", { name: "Reached" })).toHaveTextContent(
      "Priya Nair",
    );
    expect(screen.getByRole("list", { name: "Not reached" })).toHaveTextContent(
      "Rahul Mehta",
    );
    expect(container.textContent).not.toContain("Done");
    expect(container.textContent).not.toMatch(/grant_SECRET|usr_SECRET/);
    unmount();

    const sent = {
      status: "sos_sent",
      spoken_facts: ["Your position reached Priya Nair and Rahul Mehta."],
      delivered: ["Priya Nair", "Rahul Mehta"],
      not_alerted: [],
      alert_active: true,
    };
    const fullySent = replay(
      [
        {
          type: "pending_action.resolved",
          pending_action_id: "pa_SECRET_sos",
          status: "executed",
          result_public: sent,
        },
        {
          type: "tool.result",
          call_id: null,
          tool: "report_save_my_soul_delivery",
          status: "sos_sent",
          ok: true,
          result_public: { ...sent },
        },
      ],
      reduceVoiceSession(base, { type: "client_step_done", stepId: "step_SECRET" }),
    );
    render(<OneVoicePanel state={fullySent} controller={controller()} />);
    expect(screen.getByTestId("one-voice-pending-resolved")).toHaveTextContent(
      "Sent",
    );
    expect(screen.getAllByTestId("one-voice-tool-result")).toHaveLength(1);
    expect(
      screen.getByTestId("one-voice-tool-result-headline"),
    ).toHaveTextContent("Sent");
    expect(screen.getByTestId("one-voice-tool-result")).toHaveAttribute(
      "data-tone",
      "success",
    );

    const notSent = { status: "sos_not_sent", not_alerted: ["Priya Nair", "Rahul Mehta"], alert_active: true };
    const failed = replay(
      [
        {
          type: "pending_action.resolved",
          pending_action_id: "pa_SECRET_sos",
          status: "failed",
          result_public: notSent,
        },
        {
          type: "tool.result",
          call_id: null,
          tool: "report_save_my_soul_delivery",
          status: "sos_not_sent",
          ok: false,
          result_public: { ...notSent },
        },
      ],
      reduceVoiceSession(base, { type: "client_step_done", stepId: "step_SECRET" }),
    );
    cleanup();
    render(<OneVoicePanel state={failed} controller={controller()} />);
    expect(screen.getByTestId("one-voice-pending-resolved")).toHaveTextContent(
      "Not sent",
    );
    expect(screen.getAllByTestId("one-voice-tool-result")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("Not sent");
    expect(screen.queryByText("Done")).toBeNull();
  });

  it("re-approves standing read before restarting Voice when consent_reapproval_required is active", async () => {
    const reapproveSpy = vi
      .spyOn(ApiService, "reapprovePersonalAgentStandingRead")
      .mockResolvedValue({ success: true, scope: "pkm.read" });
    const ctrl = controller();
    const state: VoiceSessionState = {
      ...INITIAL_VOICE_SESSION_STATE,
      phase: "error",
      error: {
        code: "consent_reapproval_required",
        message:
          "Voice needs your approval to read your private details again after a recent reset.",
        recoverable: false,
      },
    };

    render(<OneVoicePanel state={state} controller={ctrl} />);
    const approveButton = screen.getByTestId("one-voice-error-retry");
    expect(approveButton).toHaveTextContent("Approve & try again");

    await act(async () => {
      fireEvent.click(approveButton);
    });

    await waitFor(() => {
      expect(reapproveSpy).toHaveBeenCalledTimes(1);
      expect(ctrl.start).toHaveBeenCalledWith({ source: "retry" });
    });
    reapproveSpy.mockRestore();
  });
});
