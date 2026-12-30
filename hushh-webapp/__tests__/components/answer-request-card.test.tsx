import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { m, REQUEST, OTHER_REQUEST, FULL_COVERAGE, PARTIAL_COVERAGE, deferred } from "./fixtures/answer-request-card";
import { AnswerRequestCard } from "@/components/consent/answer-request-card";
import { DirectMessageSharedLedgerProvider } from "@/components/direct-messages/direct-message-shared-ledger-context";

it.each(["owner", "request"] as const)(
  "restores cached search text before revalidation and excludes a different %s",
  async (boundary) => {
    const report = vi.fn();
    const state = {
      role: "owner",
      requestStatus: "answered",
      question: "A cached question",
    };
    m.state.mockResolvedValue(state);

    function Frame({
      show = true,
      requestId = REQUEST,
    }: {
      show?: boolean;
      requestId?: string;
    }) {
      return (
        <DirectMessageSharedLedgerProvider>
          {show ? (
            <AnswerRequestCard
              requestId={requestId}
              messagesLane
              onSearchTextChange={report}
            />
          ) : null}
        </DirectMessageSharedLedgerProvider>
      );
    }

    const view = render(<Frame />);
    await screen.findByText(state.question);
    await waitFor(() => expect(report).toHaveBeenLastCalledWith(state.question));

    view.rerender(<Frame show={false} />);
    expect(report).toHaveBeenLastCalledWith(null);

    const held = deferred<typeof state>();
    m.state.mockReturnValue(held.promise);
    report.mockClear();

    view.rerender(<Frame />);
    expect(screen.getByText(state.question)).toBeVisible();
    expect(report).toHaveBeenLastCalledWith(state.question);

    view.rerender(<Frame show={false} />);
    expect(report).toHaveBeenLastCalledWith(null);
    report.mockClear();
    if (boundary === "owner") {
      m.uid = "owner-b";
      m.epoch++;
      m.authGeneration++;
    }
    view.rerender(
      <Frame requestId={boundary === "request" ? OTHER_REQUEST : REQUEST} />,
    );
    expect(screen.queryByText(state.question)).not.toBeInTheDocument();
    expect(report).not.toHaveBeenCalledWith(state.question);

    view.unmount();
    await act(async () => held.resolve(state));
  },
);

it.each(["owner", "requester"])("shows pending and unchanged Messages refresh feedback for the %s", async role => {
  const state = { role, requestStatus: "answered", question: "Fixture question" };
  m.state.mockResolvedValue(state);
  m.payment.mockResolvedValue({ requestStatus: "answered", orderStatus: "delivered", preparationStatus: "ready", amountCents: 1000 });
  render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  const button = await screen.findByRole("button", { name: "Refresh question" });
  const read = deferred<typeof state>();
  m.state.mockReturnValueOnce(read.promise);
  const before = m.state.mock.calls.length;
  fireEvent.click(button);
  expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled();
  fireEvent.click(button);
  await waitFor(() => expect(m.state.mock.calls.length).toBe(before + 1));
  expect(screen.getByText("Fixture question")).toBeVisible();
  await act(async () => read.resolve(state));
  expect(await screen.findByText("Up to date.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Refresh question" })).toBeEnabled();
  expect(m.checkout).not.toHaveBeenCalled();
  expect(m.sweep).not.toHaveBeenCalled();
});

it("shows changed and failed Messages refresh results without discarding the readable card", async () => {
  const state = { role: "requester", requestStatus: "answered", question: "Fixture question" };
  m.state.mockResolvedValue(state);
  m.payment.mockResolvedValue({ requestStatus: "answered", orderStatus: "delivered", preparationStatus: "ready", amountCents: 1000 });
  render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  fireEvent.click(await screen.findByRole("button", { name: "Refresh question" }));
  await screen.findByText("Up to date.");
  m.state.mockResolvedValue({ ...state, requestStatus: "revoked" });
  fireEvent.click(screen.getByRole("button", { name: "Refresh question" }));
  expect(await screen.findByText("Question updated.")).toBeVisible();
  m.state.mockRejectedValueOnce(new Error("Network unavailable"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh question" }));
  expect(await screen.findByText("Couldn’t refresh. Try again.")).toBeVisible();
  expect(screen.getByText("Fixture question")).toBeVisible();
  expect(screen.getByRole("button", { name: "Refresh question" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh question" }));
  expect(await screen.findByText("Up to date.")).toBeVisible();
});

it.each(["owner", "request", "vault", "auth episode"])("retires Messages refresh feedback on a %s change", async boundary => {
  const state = { role: "owner", requestStatus: "answered", question: "Fixture question" };
  m.state.mockResolvedValue(state);
  const view = render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  const button = await screen.findByRole("button", { name: "Refresh question" });
  const read = deferred<typeof state>();
  m.state.mockReturnValueOnce(read.promise);
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled());
  if (boundary === "owner") { m.uid = "owner-b"; m.epoch++; }
  if (boundary === "vault") { m.vaultToken = "changed-token"; m.epoch++; }
  if (boundary === "auth episode") m.authGeneration++;
  view.rerender(<AnswerRequestCard requestId={boundary === "request" ? OTHER_REQUEST : REQUEST} messagesLane />);
  await act(async () => read.resolve({ ...state, requestStatus: "revoked" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Refreshing…" })).not.toBeInTheDocument());
  expect(screen.queryByText("Question updated.")).not.toBeInTheDocument();
  expect(screen.queryByText("Up to date.")).not.toBeInTheDocument();
});

it("keeps legacy refresh behavior when the Messages option is omitted", async () => {
  const state = { role: "owner", requestStatus: "answered", question: "Fixture question" };
  m.state.mockResolvedValue(state);
  render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Refresh question" }));
  await waitFor(() => expect(m.state).toHaveBeenCalledTimes(2));
  expect(screen.queryByText("Up to date.")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Refresh question" })).toBeEnabled();
});

it("offers a primary refresh and a dismiss action for a closed Consent request", async () => {
  const onClose = vi.fn();
  m.state.mockResolvedValue({ role: "owner", requestStatus: "revoked", question: "Fixture question" });
  render(<AnswerRequestCard requestId={REQUEST} onClose={onClose} />);

  const refresh = await screen.findByRole("button", { name: "Refresh question" });
  expect(refresh).toHaveAttribute("data-ui-primary");
  expect(refresh).toHaveAttribute("data-ui-action-size", "flow");
  const close = screen.getByRole("button", { name: "Close", exact: true });
  expect(close).toHaveAttribute("data-ui-action-size", "action");
  expect(close).not.toHaveAttribute("data-ui-primary");
  fireEvent.click(close);
  expect(onClose).toHaveBeenCalledOnce();
  expect(m.state).toHaveBeenCalledOnce();
});

it.each(["auth", "vault"])("retires a held Messages refresh on %s events without a parent render", async boundary => {
  // The memory service keeps one listener of its own for the life of the app.
  const before = [m.authListeners.size, m.vaultListeners.size];
  const state = { role: "owner", requestStatus: "answered", question: "Fixture question" };
  m.state.mockResolvedValue(state);
  const view = render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  const button = await screen.findByRole("button", { name: "Refresh question" });
  const read = deferred<typeof state>();
  m.state.mockReturnValueOnce(read.promise);
  fireEvent.click(button);
  await waitFor(() => expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled());
  act(() => {
    if (boundary === "auth") { m.authGeneration++; for (const listener of m.authListeners) listener(); }
    else { m.epoch++; for (const listener of m.vaultListeners) listener(); }
  });
  expect(screen.getByRole("button", { name: "Refresh question" })).toBeEnabled();
  await act(async () => read.resolve({ ...state, requestStatus: "revoked" }));
  expect(screen.queryByText("Question updated.")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh question" }));
  expect(await screen.findByText("Up to date.")).toBeVisible();
  view.unmount();
  expect([m.authListeners.size, m.vaultListeners.size]).toEqual(before);
});

it("does not call an owner inbox failure a successful Messages refresh", async () => {
  const state = { role: "owner", requestStatus: "answered", question: "Fixture question" };
  m.state.mockResolvedValue(state);
  render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  const button = await screen.findByRole("button", { name: "Refresh question" });
  m.inbox.mockRejectedValueOnce(new Error("Inbox unavailable"));
  fireEvent.click(button);
  expect(await screen.findByText("Couldn’t refresh. Try again.")).toBeVisible();
  expect(screen.queryByText("Up to date.")).not.toBeInTheDocument();
  expect(screen.getByText("Fixture question")).toBeVisible();
});
it("explains that preparation is waiting on the requester rather than retrying owner memory", async () => {
  m.state.mockResolvedValue({ role: "owner", requestStatus: "approved", question: "Fixture question", requesterKeyReady: false, deliveryRecipientKeyId: null });
  render(<AnswerRequestCard requestId={REQUEST} />);
  expect(await screen.findByText(/Waiting for the requester to open this question/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Prepare answer" })).toBeDisabled();
  expect(m.sweep).not.toHaveBeenCalled();
  expect(m.checkout).not.toHaveBeenCalled();
});

it("repairs secure receiving only for the requester without replaying approval or payment", async () => {
  m.state.mockResolvedValue({ role: "requester", requestStatus: "approved", question: "Fixture question", requesterKeyReady: false, deliveryRecipientKeyId: null });
  m.payment.mockResolvedValue({ requestStatus: "approved", orderStatus: null, preparationStatus: "preparing", amountCents: 1000 });
  render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Enable secure receiving" }));
  await waitFor(() => expect(m.setup).toHaveBeenCalledWith(expect.objectContaining({ userId: m.uid, vaultOwnerToken: m.vaultToken, isCurrent: expect.any(Function) })));
  expect(m.checkout).not.toHaveBeenCalled();
  expect(m.sweep).not.toHaveBeenCalled();
});

it("withholds Pay on a device without the staged recipient key", async () => {
  m.keyId.mockResolvedValue("another-device-key");
  m.state.mockResolvedValue({ role: "requester", requestStatus: "approved", question: "Fixture question", coverage: FULL_COVERAGE });
  m.payment.mockResolvedValue({ requestStatus: "approved", orderStatus: null, preparationStatus: "ready", amountCents: 1000 });
  render(<AnswerRequestCard requestId={REQUEST} />);
  expect(await screen.findByText(/This device cannot receive the prepared answer/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /^Pay / })).toBeNull();
  expect(m.setup).not.toHaveBeenCalled();
  expect(m.checkout).not.toHaveBeenCalled();
});

it.each(["unmount", "auth episode"])("retires receiving setup after %s and coalesces rapid clicks", async change => {
  m.state.mockResolvedValue({ role: "requester", requestStatus: "approved", question: "Fixture question", requesterKeyReady: false, deliveryRecipientKeyId: null });
  m.payment.mockResolvedValue({ requestStatus: "approved", orderStatus: null, preparationStatus: "preparing", amountCents: 1000 });
  const work = deferred<void>();
  m.setup.mockReturnValue(work.promise);
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  const button = await screen.findByRole("button", { name: "Enable secure receiving" });
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(m.setup).toHaveBeenCalledTimes(1));
  const isCurrent = m.setup.mock.calls[0]![0].isCurrent;
  expect(isCurrent()).toBe(true);
  if (change === "unmount") view.unmount();
  else m.authGeneration++;
  expect(isCurrent()).toBe(false);
  await act(async () => work.resolve());
  expect(m.checkout).not.toHaveBeenCalled();
});

it("permits explicit receiving repair for a server-confirmed revoked staging key", async () => {
  m.state.mockResolvedValue({ role: "requester", requestStatus: "approved", question: "Fixture question", requesterKeyReady: false, deliveryRecipientKeyId: "revoked-key", deliveryRecipientKeyActive: false });
  m.payment.mockResolvedValue({ requestStatus: "approved", orderStatus: null, preparationStatus: "preparing", amountCents: 1000 });
  render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Enable secure receiving" }));
  await waitFor(() => expect(m.setup).toHaveBeenCalledTimes(1));
  expect(m.checkout).not.toHaveBeenCalled();
});
it.each(["lock", "owner", "request"])(
  "does not decrypt when %s changes while an envelope is pending",
  async (change) => {
    const read = deferred<unknown>();
    m.answer.mockReturnValue(read.promise);
    const view = render(<AnswerRequestCard requestId={REQUEST} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
    await waitFor(() => expect(m.answer).toHaveBeenCalledTimes(1));
    if (change !== "request") m.epoch++;
    if (change === "lock") m.unlocked = false;
    else if (change === "owner") m.uid = "owner-b";
    view.rerender(<AnswerRequestCard requestId={change === "request" ? OTHER_REQUEST : REQUEST} />);
    await act(async () => {
      read.resolve({ recipientKeyId: "fixture-envelope" });
      await read.promise;
    });
    expect(m.decrypt).not.toHaveBeenCalled();
    expect(screen.queryByText(/SYNTHETIC_ANSWER/)).not.toBeInTheDocument();
  },
);
it("does not publish decrypted plaintext after locking during crypto", async () => {
  const decrypted = deferred<unknown>();
  m.decrypt.mockReturnValue(decrypted.promise);
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  await waitFor(() => expect(m.decrypt).toHaveBeenCalledTimes(1));
  m.unlocked = false;
  m.epoch++;
  view.rerender(<AnswerRequestCard requestId={REQUEST} />);
  await act(async () => {
    decrypted.resolve({ answer: "SYNTHETIC_ANSWER" });
    await decrypted.promise;
  });
  expect(screen.queryByText(/SYNTHETIC_ANSWER/)).not.toBeInTheDocument();
});
it("answers only after an explicit owner action and fences a changed session during auth", async () => {
  m.payment.mockResolvedValue(null);
  m.state.mockResolvedValue({
    role: "owner",
    requestStatus: "answering",
    question: "Fixture question",
  });
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  const write = await screen.findByRole("button", { name: "Write answer" });
  expect(m.sweep).not.toHaveBeenCalled();
  const token = deferred<string>();
  m.token.mockReturnValueOnce(token.promise);
  fireEvent.click(write);
  m.epoch++;
  m.vaultToken = "replacement-fixture-token";
  view.rerender(<AnswerRequestCard requestId={REQUEST} />);
  await act(async () => {
    token.resolve("fixture-id-token");
    await token.promise;
  });
  expect(m.sweep).not.toHaveBeenCalled();
});
it("drops previously decrypted display on same-owner custody replacement", async () => {
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  await screen.findByText(/SYNTHETIC_ANSWER/);
  m.epoch++;
  m.vaultToken = "replacement-fixture-token";
  view.rerender(<AnswerRequestCard requestId={REQUEST} />);
  expect(screen.queryByText(/SYNTHETIC_ANSWER/)).not.toBeInTheDocument();
});

// Request intake and payments are independent gates, so an approved, priced
// request can exist in a deployment that cannot charge for it. Offering Pay
// there is a dead control: checkout 503s. The price and Cancel must survive,
// because the request itself is intact and /cancel is ungated.
it("shows the price but no Pay control while payments are paused", async () => {
  m.gates.mockResolvedValue({ requests: true, payments: false, payouts: false });
  m.state.mockResolvedValue({
    role: "requester",
    requestStatus: "approved",
    question: "Fixture question",
    coverage: FULL_COVERAGE,
  });
  m.payment.mockResolvedValue({
    requestStatus: "approved",
    orderStatus: "awaiting_payment",
    preparationStatus: "ready",
    reconciliationRequired: false,
    amountCents: 1000,
    answerDeadlineHours: 72,
  });
  render(<AnswerRequestCard requestId={REQUEST} />);
  expect(
    await screen.findByText(/Paying for answers is not switched on here yet/),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: /^Pay / })).toBeNull();
  expect(screen.getByText(/\$10/)).toBeVisible();
  expect(
    screen.getByRole("button", { name: /Cancel request/ }),
  ).toBeVisible();
  expect(m.checkout).not.toHaveBeenCalled();
});

// Negative control: with payments on, the same state still offers Pay, so
// the gate cannot be satisfied by simply never rendering checkout.
it("still offers Pay when payments are on", async () => {
  m.state.mockResolvedValue({
    role: "requester",
    requestStatus: "approved",
    question: "Fixture question",
    coverage: FULL_COVERAGE,
  });
  m.payment.mockResolvedValue({
    requestStatus: "approved",
    orderStatus: "awaiting_payment",
    preparationStatus: "ready",
    reconciliationRequired: false,
    amountCents: 1000,
    answerDeadlineHours: 72,
  });
  render(<AnswerRequestCard requestId={REQUEST} />);
  expect(await screen.findByRole("button", { name: /^Pay /})).toBeVisible();
  expect(screen.queryByText(/not switched on here yet/)).toBeNull();
});

it("shows included and omitted labels before Pay for a narrowed answer", async () => {
  m.state.mockResolvedValue({
    role: "requester", requestStatus: "approved",
    question: "What are your age, sex and location?",
    coverage: PARTIAL_COVERAGE,
  });
  m.payment.mockResolvedValue({
    requestStatus: "approved", orderStatus: "awaiting_payment",
    preparationStatus: "ready", reconciliationRequired: false, amountCents: 1000,
  });
  render(<AnswerRequestCard requestId={REQUEST} />);
  expect(await screen.findByRole("button", { name: "Pay $10" })).toBeVisible();
  expect(screen.getByText("Included in this answer: Sex, Saved places.")).toBeVisible();
  expect(screen.getByText("Not included in this answer: Age.")).toBeVisible();
  expect(screen.queryByText(/Age not recorded/)).toBeNull();
});

it.each([undefined, { included: [], notIncluded: PARTIAL_COVERAGE.notIncluded }])(
  "withholds Pay when participant coverage is absent or malformed (%s)",
  async coverage => {
    m.state.mockResolvedValue({ role: "requester", requestStatus: "approved",
      question: "What are your age, sex and location?", coverage });
    m.payment.mockResolvedValue({ requestStatus: "approved", orderStatus: "awaiting_payment",
      preparationStatus: "ready", reconciliationRequired: false, amountCents: 1000 });
    render(<AnswerRequestCard requestId={REQUEST} />);
    expect(await screen.findByText(/Answer coverage could not be verified/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Pay / })).toBeNull();
    expect(m.checkout).not.toHaveBeenCalled();
  },
);


it.each(["preparing", "empty", undefined])(
  "does not offer payment without a nonempty completed staged answer (%s)",
  async (preparationStatus) => {
    m.state.mockResolvedValue({ role: "requester", requestStatus: "approved", question: "Fixture question" });
    m.payment.mockResolvedValue({ requestStatus: "approved", orderStatus: "awaiting_payment",
      amountCents: 1000, preparationStatus, reconciliationRequired: false });
    render(<AnswerRequestCard requestId={REQUEST} />);
    await screen.findByRole("button", { name: "Refresh question" });
    expect(screen.queryByRole("button", { name: /^Pay / })).toBeNull();
    expect(m.checkout).not.toHaveBeenCalled();
    if (preparationStatus === "empty") {
      expect(screen.getByRole("status")).toHaveTextContent("Answer not found");
    } else {
      expect(screen.getByRole("status")).toHaveTextContent("being prepared");
      expect(screen.getByRole("status")).not.toHaveTextContent("Answer not found");
    }
  },
);

it("retries a failed requester status read without treating it as an absent answer", async () => {
  m.payment.mockRejectedValueOnce(new Error("temporary status failure"));
  render(<AnswerRequestCard requestId={REQUEST} />);
  expect(await screen.findByText(/Payment status could not be checked/)).toBeVisible();
  expect(screen.queryByText(/Answer not found/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh question" }));
  expect(await screen.findByRole("button", { name: "Open answer" })).toBeVisible();
  expect(m.payment).toHaveBeenCalledTimes(2);
});

it("keeps retrying paid preparation through a status failure until the answer arrives", async () => {
  vi.useFakeTimers();
  const answering = { role: "requester", requestStatus: "answering", question: "Fixture question" };
  m.state.mockResolvedValueOnce(answering).mockResolvedValueOnce(answering);
  m.payment
    .mockResolvedValueOnce({ requestStatus: "answering", orderStatus: "paid", preparationStatus: "ready",
      reconciliationRequired: false, amountCents: 1000 })
    .mockRejectedValueOnce(new Error("temporary status failure"));
  render(<AnswerRequestCard requestId={REQUEST} />);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.getByRole("status")).toHaveTextContent("Paid");
  expect(screen.queryByRole("button", { name: "Open answer" })).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByText(/Payment status could not be checked/)).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByRole("button", { name: "Open answer" })).toBeVisible();
  expect(m.payment).toHaveBeenCalledTimes(3);
});

it("renders the purchased answer as readable Markdown and excludes internal envelope records", async () => {
  m.decrypt.mockResolvedValue({ version: 1, answerMode: "agent",
    answer: "## Your answer\n\nYour age is **32**.",
    memory: "INTERNAL_MEMORY_DEBUG", approvedInformation: { age: 32, internal: "INTERNAL_SCOPE_DEBUG" },
    sourceRevisions: { identity: 7 } });
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  expect(await screen.findByRole("heading", { name: "Your answer" })).toBeVisible();
  expect(screen.getByText("32", { selector: "strong" })).toBeVisible();
  expect(view.container).not.toHaveTextContent("INTERNAL_MEMORY_DEBUG");
  expect(view.container).not.toHaveTextContent("INTERNAL_SCOPE_DEBUG");
  expect(view.container).not.toHaveTextContent("approvedInformation");
  expect(view.container).not.toHaveTextContent("sourceRevisions");
});

it("requires requester unlock and resumes the selected answer with the new session", async () => {
  m.unlocked = false;
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  expect(screen.getByRole("dialog", { name: "Requester unlock" })).toHaveAttribute("data-allow-creation", "false");
  expect(m.answer).not.toHaveBeenCalled();
  expect(m.decrypt).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Unlock fixture" }));
  view.rerender(<AnswerRequestCard requestId={REQUEST} />);
  expect(await screen.findByText("SYNTHETIC_ANSWER")).toBeVisible();
  expect(m.answer).toHaveBeenCalledWith("fixture-id-token", REQUEST);
  expect(m.decrypt).toHaveBeenCalledWith({ userId: "owner-a", envelope: { recipientKeyId: "fixture-envelope" } });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each(["close", "owner", "request"])("drops a pending requester open on %s before unlock", async (change) => {
  m.unlocked = false;
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  if (change === "close") fireEvent.click(screen.getByRole("button", { name: "Close unlock" }));
  if (change === "owner") { m.uid = "owner-b"; m.epoch++; }
  const nextRequest = change === "request" ? OTHER_REQUEST : REQUEST;
  view.rerender(<AnswerRequestCard requestId={nextRequest} />);
  m.unlocked = true;
  m.epoch++;
  view.rerender(<AnswerRequestCard requestId={nextRequest} />);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(m.answer).not.toHaveBeenCalled();
  expect(m.decrypt).not.toHaveBeenCalled();
  expect(screen.queryByText("SYNTHETIC_ANSWER")).toBeNull();
});

it("does not decrypt an old request after the selection changes during authentication", async () => {
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  await screen.findByRole("button", { name: "Open answer" });
  const token = deferred<string>();
  m.token.mockReturnValueOnce(token.promise);
  fireEvent.click(screen.getByRole("button", { name: "Open answer" }));
  view.rerender(<AnswerRequestCard requestId={OTHER_REQUEST} />);
  await act(async () => { token.resolve("fixture-id-token"); await token.promise; });
  expect(m.answer).not.toHaveBeenCalled();
  expect(m.decrypt).not.toHaveBeenCalled();
});


it("does not publish decrypted plaintext from the previous question after selection changes", async () => {
  const decrypted = deferred<unknown>();
  m.decrypt.mockReturnValueOnce(decrypted.promise);
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  await waitFor(() => expect(m.decrypt).toHaveBeenCalledTimes(1));
  view.rerender(<AnswerRequestCard requestId={OTHER_REQUEST} />);
  await act(async () => {
    decrypted.resolve({ version: 1, answerMode: "agent", answer: "OLD_QUESTION_ANSWER" });
    await decrypted.promise;
  });
  expect(screen.queryByText("OLD_QUESTION_ANSWER")).toBeNull();
});

it.each(["https://example.test/avatar.png", "data:image/png;base64,aW1hZ2U="])("renders the sealed, explicitly approved profile photo (%s)", async photoUrl => {
  m.decrypt.mockResolvedValue({ version: 1, answerMode: "agent", answer: "Synthetic Ava's approved profile.", approvedScopes: ["attr.identity.identity_profile.full_name", "attr.identity.identity_profile.profile_photo_url"], ownerIdentity: { displayName: "Synthetic Ava", photoUrl } });
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  expect(await screen.findByRole("figure", { name: "Approved profile photo" })).toHaveTextContent("Synthetic Ava");
  expect(screen.getByText("Synthetic Ava's approved profile.")).toBeInTheDocument();
  m.unlocked = false; m.epoch++;
  view.rerender(<AnswerRequestCard requestId={REQUEST} />);
  expect(screen.queryByRole("figure", { name: "Approved profile photo" })).not.toBeInTheDocument();
});
it.each([["attr.identity.other.profile_photo_url", "https://example.test/avatar.png"], ["attr.identity.identity_profile.profile_photo_url", "data:image/svg+xml;base64,PHN2Zz4="], ["attr.identity.identity_profile.profile_photo_url", "javascript:alert(1)"]])("does not render an unapproved or unsupported image", async (scope, photoUrl) => {
  m.decrypt.mockResolvedValue({ version: 1, answerMode: "agent", answer: "Readable answer", approvedScopes: [scope], ownerIdentity: { displayName: "Synthetic Ava", photoUrl } });
  render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  await screen.findByText("Readable answer");
  expect(screen.queryByRole("figure", { name: "Approved profile photo" })).not.toBeInTheDocument();
});


it("loads the canonical avatar only after verified release and clears it on account change", async () => {
  class ImageProbe extends EventTarget {
    static instances: ImageProbe[] = [];
    src = "";
    complete = false;
    naturalWidth = 0;
    referrerPolicy = "";
    constructor() { super(); ImageProbe.instances.push(this); }
    settle() { this.complete = true; this.naturalWidth = 1; this.dispatchEvent(new Event("load")); }
  }
  vi.stubGlobal("Image", ImageProbe);
  const photoUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZe0AAAAASUVORK5CYII=";
  m.state.mockResolvedValue({ role: "requester", requestStatus: "approved", question: "Name and photo", coverage: FULL_COVERAGE });
  m.payment.mockResolvedValue({ requestStatus: "approved", orderStatus: "checkout_open", preparationStatus: "ready", amountCents: 1000 });
  m.decrypt.mockResolvedValue({ version: 1, answerMode: "agent", answer: "Gemini composed profile answer.", approvedScopes: ["attr.identity.identity_profile.full_name", "attr.identity.identity_profile.profile_photo_url"], ownerIdentity: { displayName: "Synthetic Ava", photoUrl } });
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  await screen.findByRole("button", { name: "Pay $10" });
  expect(screen.queryByRole("figure", { name: "Approved profile photo" })).toBeNull();
  expect(m.answer).not.toHaveBeenCalled();
  expect(ImageProbe.instances).toHaveLength(0);
  m.state.mockResolvedValue({ role: "requester", requestStatus: "answered", question: "Name and photo" });
  m.payment.mockResolvedValue({ requestStatus: "answered", orderStatus: "paid", preparationStatus: "ready", amountCents: 1000 });
  fireEvent(window, new Event("focus"));
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  await waitFor(() => expect(ImageProbe.instances.length).toBeGreaterThan(0));
  const image = ImageProbe.instances.at(-1)!;
  expect(image.src).toBe(photoUrl);
  expect(image.referrerPolicy).toBe("no-referrer");
  act(() => image.settle());
  expect(await screen.findByRole("img", { name: "Synthetic Ava's profile photo" })).toHaveAttribute("src", photoUrl);
  expect(screen.getByRole("figure", { name: "Approved profile photo" })).toHaveTextContent("Synthetic Ava");
  m.uid = "other-requester"; m.epoch++;
  view.rerender(<AnswerRequestCard requestId={REQUEST} />);
  expect(screen.queryByRole("img", { name: "Synthetic Ava's profile photo" })).toBeNull();
  expect(screen.queryByText("Gemini composed profile answer.")).toBeNull();
});

it("does not use an unapproved name as a photo caption", async () => {
  m.decrypt.mockResolvedValue({ version: 1, answerMode: "agent", answer: "Your approved photo.", approvedScopes: ["attr.identity.identity_profile.profile_photo_url"], ownerIdentity: { displayName: "UNAPPROVED_NAME", photoUrl: "https://example.test/photo.png" } });
  render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open answer" }));
  expect(await screen.findByRole("figure", { name: "Approved profile photo" })).toHaveTextContent("Profile");
  expect(screen.queryByText("UNAPPROVED_NAME")).toBeNull();
});

// `/payment` is the requester's lane only; the backend 404s it for the owner
// by design. Polling it anyway on a fixed 3s interval is exactly the request
// storm seen in production logs, for a call whose answer never changes.
it("never polls the requester-only payment endpoint for the owner's own view", async () => {
  vi.useFakeTimers();
  m.state.mockResolvedValue({ role: "owner", requestStatus: "approved", question: "Fixture question" });
  render(<AnswerRequestCard requestId={REQUEST} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByRole("button", { name: "Prepare answer" })).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(m.payment).not.toHaveBeenCalled();
});

// Most "Preparation could not finish" failures are one transient revision
// conflict that a fresh reread clears; a bounded automatic retry should
// absorb that without the owner ever seeing an error.
it("retries a transient preparation failure automatically and confirms success", async () => {
  vi.useFakeTimers();
  m.state.mockResolvedValue({ role: "owner", requestStatus: "approved", question: "Fixture question" });
  m.sweep
    .mockResolvedValueOnce({ delivered: 0, empty: 0, skipped: 1, retry: 0 })
    .mockResolvedValueOnce({ delivered: 0, empty: 0, skipped: 1, retry: 0 })
    .mockResolvedValueOnce({ delivered: 1, empty: 0, skipped: 0, retry: 0 });
  render(<AnswerRequestCard requestId={REQUEST} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  fireEvent.click(screen.getByRole("button", { name: "Prepare answer" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(m.sweep).toHaveBeenCalledTimes(3);
  expect(screen.getByText(/Answer prepared/)).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});

// A genuinely missing fact must read clean, not like a stuck failure: the
// owner is told plainly, and nothing is charged.
it("shows a clean confirmation when the memory genuinely has no matching fact", async () => {
  vi.useFakeTimers();
  m.state.mockResolvedValue({ role: "owner", requestStatus: "approved", question: "Fixture question" });
  m.sweep.mockResolvedValue({ delivered: 0, empty: 1, skipped: 0, retry: 0 });
  render(<AnswerRequestCard requestId={REQUEST} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  fireEvent.click(screen.getByRole("button", { name: "Prepare answer" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(screen.getByText(/Answer not present in their memory/)).toBeVisible();
  expect(m.sweep).toHaveBeenCalledTimes(1);
});

// "Retry preparation" is a real failure signal, not the default label: it
// must appear only once the bounded automatic attempts are exhausted.
it("offers Retry preparation only after automatic attempts are exhausted", async () => {
  vi.useFakeTimers();
  m.state.mockResolvedValue({ role: "owner", requestStatus: "approved", question: "Fixture question" });
  m.sweep.mockResolvedValue({ delivered: 0, empty: 0, skipped: 1, retry: 0 });
  render(<AnswerRequestCard requestId={REQUEST} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  fireEvent.click(screen.getByRole("button", { name: "Prepare answer" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(m.sweep).toHaveBeenCalledTimes(3);
  expect(screen.getByRole("button", { name: "Retry preparation" })).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("Preparation could not finish");
});


it.each(["cancelled", "declined", "expired", "revoked", "not_found", "answered", "approved", "answering"])(
  "keeps canonical owner %s state when an outdated inbox still offers review", async requestStatus => {
    m.state.mockResolvedValue({ role: "owner", requestStatus, question: "Current request" });
    m.inbox.mockResolvedValue([{ requestId: REQUEST, status: "awaiting_owner", question: "Outdated request" }]);
    render(<AnswerRequestCard requestId={REQUEST} />);
    expect(await screen.findByText("Current request")).toBeVisible();
    expect(screen.queryByText("Owner review")).not.toBeInTheDocument();
    expect(m.checkout).not.toHaveBeenCalled();
    expect(m.sweep).not.toHaveBeenCalled();
  },
);

it.each(["pending_resolution", "awaiting_owner", "awaiting_owner_engagement"])(
  "retains owner review for canonical %s requests", async requestStatus => {
    m.state.mockResolvedValue({ role: "owner", requestStatus, question: "Current request", requesterDisplayName: "Audit requester", createdAt: "2026-12-20T12:00:00Z", expiresAt: "2026-12-24T12:00:00Z" });
    m.inbox.mockResolvedValue([{ requestId: REQUEST, status: "awaiting_owner", question: "Current request" }]);
    render(<AnswerRequestCard requestId={REQUEST} />);
    expect(await screen.findByText("Owner review")).toBeVisible();
    expect(screen.getByTestId("answer-request-status-pill")).toHaveTextContent("Pending");
    expect(screen.getByText(/From Audit requester/)).toHaveTextContent(/Sent.+Expires/);
  },
);

it("never offers owner review to a requester with an outdated inbox entry", async () => {
  m.inbox.mockResolvedValue([{ requestId: REQUEST, status: "awaiting_owner", question: "Outdated request" }]);
  render(<AnswerRequestCard requestId={REQUEST} />);
  expect(await screen.findByRole("button", { name: "Open answer" })).toBeVisible();
  expect(screen.queryByText("Owner review")).not.toBeInTheDocument();
});


it("clears stale owner review when a failed inbox refresh finds a cancelled request", async () => {
  m.state.mockResolvedValue({ role: "owner", requestStatus: "awaiting_owner", question: "Current request" });
  m.inbox.mockResolvedValue([{ requestId: REQUEST, status: "awaiting_owner", question: "Current request" }]);
  render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  expect(await screen.findByText("Owner review")).toBeVisible();
  m.state.mockResolvedValue({ role: "owner", requestStatus: "cancelled", question: "Current request" });
  m.inbox.mockRejectedValueOnce(new Error("Inbox unavailable"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh question" }));
  await waitFor(() => expect(screen.queryByText("Owner review")).not.toBeInTheDocument());
  expect(m.checkout).not.toHaveBeenCalled();
  expect(m.sweep).not.toHaveBeenCalled();
});


it("keeps effective expired status and actions when the payment row awaits the expiry sweep", async () => {
  m.state.mockResolvedValue({ role: "requester", requestStatus: "expired", question: "Expired question", expiresAt: "2026-12-12T00:00:00Z" });
  m.payment.mockResolvedValue({ requestStatus: "awaiting_owner", orderStatus: null, preparationStatus: "pending", amountCents: 1000 });
  render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  await screen.findByText("Expired question");
  expect(screen.getByTestId("answer-request-status-pill")).toHaveTextContent("Expired");
  expect(screen.queryByRole("button", { name: "Cancel request" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Pay|Unlock answer/ })).not.toBeInTheDocument();
  expect(m.checkout).not.toHaveBeenCalled();
});

it("preserves a newer terminal payment status instead of replacing it with expiry", async () => {
  m.state.mockResolvedValue({ role: "requester", requestStatus: "expired", question: "Closed question" });
  m.payment.mockResolvedValue({ requestStatus: "revoked", orderStatus: "refunded", preparationStatus: "ready", amountCents: 1000 });
  render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  await screen.findByText("Closed question");
  expect(screen.getByTestId("answer-request-status-pill")).toHaveTextContent("Revoked");
  expect(screen.queryByRole("button", { name: "Cancel request" })).not.toBeInTheDocument();
});

it("shows Cancelled before token lookup and acknowledgement, then rolls back a rejected cancellation", async () => {
  const state = { role: "requester", requestStatus: "awaiting_owner", question: "Cancellation question" };
  const payment = { requestStatus: "awaiting_owner", orderStatus: null, preparationStatus: "pending", amountCents: 1000 };
  m.state.mockResolvedValue(state); m.payment.mockResolvedValue(payment);
  render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  const button = await screen.findByRole("button", { name: "Cancel request" });
  const token = deferred<string>(); m.token.mockReturnValueOnce(token.promise);
  let reject!: (error: Error) => void;
  m.cancel.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
  fireEvent.click(button);
  expect(screen.getByTestId("answer-request-status-pill")).toHaveTextContent("Cancelled");
  expect(m.cancel).not.toHaveBeenCalled();
  await act(async () => token.resolve("fixture-id-token"));
  expect(m.cancel).toHaveBeenCalledOnce();
  expect(screen.getByTestId("answer-request-status-pill")).toHaveTextContent("Cancelled");
  await act(async () => reject(new Error("Cancellation unavailable")));
  expect(screen.getByTestId("answer-request-status-pill")).toHaveTextContent("Pending");
  expect(screen.getByRole("alert")).toHaveTextContent("Cancellation unavailable");
  expect(screen.getByRole("button", { name: "Cancel request" })).toBeEnabled();
});

it("does not roll a failed old cancellation into a different request", async () => {
  m.state.mockResolvedValue({ role: "requester", requestStatus: "awaiting_owner", question: "Cancellation question" });
  m.payment.mockResolvedValue({ requestStatus: "awaiting_owner", orderStatus: null, preparationStatus: "pending", amountCents: 1000 });
  const view = render(<AnswerRequestCard requestId={REQUEST} messagesLane />);
  const button = await screen.findByRole("button", { name: "Cancel request" });
  let reject!: (error: Error) => void;
  m.cancel.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
  await act(async () => fireEvent.click(button));
  m.state.mockResolvedValue({ role: "requester", requestStatus: "answered", question: "Different request" });
  m.payment.mockResolvedValue({ requestStatus: "answered", orderStatus: "delivered", preparationStatus: "ready", amountCents: 1000 });
  view.rerender(<AnswerRequestCard requestId={OTHER_REQUEST} messagesLane />);
  await screen.findByText("Different request");
  await act(async () => reject(new Error("Old cancellation failed")));
  expect(screen.getByTestId("answer-request-status-pill")).toHaveTextContent("Answered");
  expect(screen.queryByText("Old cancellation failed")).not.toBeInTheDocument();
});

const APPROVED = { role: "owner", requestStatus: "approved", question: "Fixture question" };
const NOTHING_TO_CLAIM = { delivered: 0, empty: 0, skipped: 0, retry: 0 };

it("recognizes an already prepared answer on reopening", async () => {
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: true });
  render(<AnswerRequestCard requestId={REQUEST} initialPresentation={APPROVED as never} />);
  expect(screen.queryByRole("button", { name: "Prepare answer" })).toBeNull();
  await screen.findByText("Fixture question");
  expect(screen.getByText(/Answer prepared/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Prepare answer|Retry preparation/ })).toBeNull();
  expect(m.sweep).not.toHaveBeenCalled();
  expect(m.payment).not.toHaveBeenCalled();
});

it("keeps the sealed file view for a prepared file", async () => {
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: true, answerSourceKind: "vault_blob" });
  render(<AnswerRequestCard requestId={REQUEST} />);
  expect(await screen.findByText(/Reply sealed and staged/)).toBeVisible();
  expect(screen.queryByText(/Answer prepared/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Prepare answer" })).toBeNull();
});

it("keeps Write answer once payment is waiting on the owner", async () => {
  m.state.mockResolvedValue({ ...APPROVED, requestStatus: "answering", answerPrepared: true });
  m.sweep.mockResolvedValue({ ...NOTHING_TO_CLAIM, delivered: 1 });
  render(<AnswerRequestCard requestId={REQUEST} />);
  fireEvent.click(await screen.findByRole("button", { name: "Write answer" }));
  await waitFor(() => expect(m.sweep).toHaveBeenCalledTimes(1));
});

it("accepts an answer prepared elsewhere while this card was open", async () => {
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: false });
  render(<AnswerRequestCard requestId={REQUEST} />);
  const prepare = await screen.findByRole("button", { name: "Prepare answer" });
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: true });
  fireEvent.click(prepare);
  expect(await screen.findByText(/Answer prepared/)).toBeVisible();
  expect(m.sweep).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("accepts an answer staged by another device during the attempt", async () => {
  vi.useFakeTimers();
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: false });
  m.sweep.mockImplementation(async () => {
    m.state.mockResolvedValue({ ...APPROVED, answerPrepared: true });
    return NOTHING_TO_CLAIM;
  });
  render(<AnswerRequestCard requestId={REQUEST} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  fireEvent.click(screen.getByRole("button", { name: "Prepare answer" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByText(/Answer prepared/)).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each([undefined, false])("does not infer preparation from an empty queue when the server says %s", async answerPrepared => {
  vi.useFakeTimers();
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared });
  m.sweep.mockResolvedValue(NOTHING_TO_CLAIM);
  render(<AnswerRequestCard requestId={REQUEST} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  fireEvent.click(screen.getByRole("button", { name: "Prepare answer" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(screen.getByRole("alert")).toHaveTextContent("Preparation could not finish");
  expect(screen.queryByText(/Answer prepared/)).toBeNull();
  // The failure clears only when the server later confirms the answer.
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: true });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/Answer prepared/)).toBeVisible();
});

it("offers preparation again when a prepared answer stops being valid", async () => {
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: true });
  render(<AnswerRequestCard requestId={REQUEST} />);
  await screen.findByText(/Answer prepared/);
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: false });
  fireEvent.click(screen.getByRole("button", { name: "Refresh question" }));
  expect(await screen.findByRole("button", { name: "Prepare answer" })).toBeVisible();
  expect(screen.queryByText(/Answer prepared/)).toBeNull();
});

it("keeps a real refresh failure visible beside the prepared status", async () => {
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: true });
  render(<AnswerRequestCard requestId={REQUEST} />);
  await screen.findByText(/Answer prepared/);
  m.state.mockRejectedValue(new Error("Request unavailable"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh question" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Request unavailable");
  expect(screen.getByText(/Answer prepared/)).toBeVisible();
  expect(m.sweep).not.toHaveBeenCalled();
});

it.each(["owner", "request"])("drops a prepared status that arrives after the %s changes", async change => {
  m.state.mockResolvedValue({ ...APPROVED, answerPrepared: false });
  const view = render(<AnswerRequestCard requestId={REQUEST} />);
  await screen.findByRole("button", { name: "Prepare answer" });
  const late = deferred<unknown>();
  m.state.mockReturnValueOnce(late.promise);
  fireEvent.click(screen.getByRole("button", { name: "Prepare answer" }));
  await waitFor(() => expect(m.state).toHaveBeenCalledTimes(2));
  if (change === "owner") { m.uid = "owner-b"; m.epoch++; m.authGeneration++; }
  view.rerender(<AnswerRequestCard requestId={change === "request" ? OTHER_REQUEST : REQUEST} />);
  await act(async () => late.resolve({ ...APPROVED, answerPrepared: true }));
  expect(screen.queryByText(/Answer prepared/)).toBeNull();
});
