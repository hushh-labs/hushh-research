import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConnectPersonCard, type ConnectPersonCardProps } from "@/components/agent/connect-person-card";
import { nativeActionReview } from "@/lib/agent/action-directive-summary";
import {
  connectCardContinuation,
  connectCardProgress,
  connectCardSentText,
  connectCardStatus,
  connectPersonCard,
  moveConnectCard,
  namesConnectRecipients,
  restoreRecipient,
  sendConnectCardRequest,
  type ConnectCardOutcome,
  type ConnectCardPerson,
  type ConnectCardStatus,
  type ConnectCardStatuses,
} from "@/lib/agent/connect-person-card";
import { typedYesAllowed } from "@/lib/agent/typed-confirmation";
import { ApiService } from "@/lib/services/api-service";

const REF = `cp1.${"a".repeat(80)}`;
const OTHER_REF = `cp1.${"b".repeat(80)}`;
const menasri: ConnectCardPerson = {
  name: "Menasri Vale",
  personRef: REF,
  relationship: "none",
  photoUrl: null,
  role: "Product designer",
  mutualConnections: 2,
};
const pema: ConnectCardPerson = { ...menasri, name: "Pema Holt", personRef: OTHER_REF, role: null };

function slots(people: unknown[], more = {}) {
  return { person: "x", people, resume: true, otherQuestion: false, ...more };
}

const CARD = { conversationId: "chat-1", proposalId: "card-1" };

/** The card with the one status map a chat keeps for it. */
function show(
  people: ConnectCardPerson[],
  outcome: ConnectCardOutcome = { kind: "sent" },
  onPending?: ConnectPersonCardProps["onPending"],
) {
  const onSend = vi.fn(async () => outcome);
  const onOpenConnect = vi.fn();
  const held: { statuses: ConnectCardStatuses } = { statuses: {} };
  const progress = () => connectCardProgress(held.statuses, CARD, people);
  function Chat() {
    const [statuses, setStatuses] = useState<ConnectCardStatuses>({});
    const move = (person: ConnectCardPerson, next: ConnectCardStatus) => {
      const after = moveConnectCard(held.statuses, CARD, [person], next);
      const changed = after !== held.statuses;
      held.statuses = after;
      setStatuses(after);
      return changed;
    };
    return (
      <ConnectPersonCard
        people={people}
        statusOf={(person) => connectCardStatus(statuses, CARD, person)}
        onSend={(list) => list.forEach(async (person) => { if (move(person, { kind: "sending" })) move(person, await onSend()); })}
        onDecline={(list) => list.forEach((person) => move(person, { kind: "declined" }))}
        onOpenConnect={onOpenConnect}
        onPending={onPending}
      />
    );
  }
  render(<Chat />);
  return { onSend, onOpenConnect, progress };
}

const tap = async (element: HTMLElement) => act(async () => { fireEvent.click(element); });

describe("connection card slots", () => {
  it("keeps public facts only and refuses anything it cannot read", () => {
    const card = connectPersonCard("connect.send_request", slots([
      { ...menasri, photoUrl: "http://plain.example/x.png", email: "private@example.com", userId: "uid-1" },
    ]));
    expect(card).toEqual({ people: [menasri], resume: true, otherQuestion: false });

    for (const people of [[], [{ ...menasri, personRef: "uid-1" }], [menasri, { name: "" }], Array(4).fill(menasri)]) {
      expect(connectPersonCard("connect.send_request", slots(people))).toBeNull();
      expect(nativeActionReview("connect.send_request", slots(people))).toBeNull();
    }
    expect(connectPersonCard("messages.send_direct", slots([menasri]))).toBeNull();
    // A request by name keeps its existing review.
    expect(connectPersonCard("connect.send_request", { person: "Menasri" })).toBeNull();
    expect(nativeActionReview("connect.send_request", { person: "Menasri" })?.summary).toContain("Menasri");
  });

  it("takes a typed yes unless the owner always wants to tap", () => {
    const allowed = (requireTapConfirmation: boolean) =>
      typedYesAllowed("connect.send_request", { trustedActivationRequired: false, requireTapConfirmation });
    expect([allowed(false), allowed(true)]).toEqual([true, false]);
  });

  it("tells the server only who was declined", () => {
    expect(connectCardContinuation([])).toEqual({ provider: "connections", hidden: true });
    expect(connectCardContinuation([menasri])).toEqual({ provider: "connections", hidden: true, declined: [REF] });
    expect(connectCardSentText([menasri, pema])).toBe("Connection request sent to Menasri Vale and Pema Holt.");
  });
});

describe("ConnectPersonCard", () => {
  it("shows a safe profile and sends only on a tap, once", async () => {
    const { onSend, progress } = show([menasri]);
    expect(screen.getByText("Menasri Vale")).toBeTruthy();
    expect(screen.getByText("Product designer · 2 mutual connections")).toBeTruthy();
    expect(screen.getByText("On Hussh · Not connected yet")).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();

    const button = screen.getByRole("button", { name: "Send request to Menasri Vale" });
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(progress()).toMatchObject({ sent: [menasri], declined: [], settled: true });
    expect(screen.queryByTestId("connect-person-send")).toBeNull();
  });

  it("takes No thanks without sending", async () => {
    const { onSend, progress } = show([menasri]);
    await tap(screen.getByTestId("connect-person-decline"));
    expect(onSend).not.toHaveBeenCalled();
    expect(progress()).toMatchObject({ sent: [], declined: [menasri], settled: true });
  });

  it("shows a waiting request with nothing to send again", () => {
    show([{ ...menasri, relationship: "pending_outgoing" }]);
    expect(screen.getByRole("status").textContent).toBe("Request pending");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["pending_outgoing", "Request pending", ["Cancel request"], "Cancel request", "cancel"],
    ["pending_incoming", "Wants to connect", ["Decline", "Accept"], "Decline", "reject"],
    ["pending_incoming", "Wants to connect", ["Decline", "Accept"], "Accept", "accept"],
  ] as const)("routes %s through %s controls %j on %s", async (relationship, status, buttons, label, action) => {
    const person = { ...menasri, relationship };
    const onPending = vi.fn();
    const { onSend, onOpenConnect } = show([person], undefined, onPending);
    expect(screen.getByRole("status").textContent).toBe(status);
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(buttons);
    await tap(screen.getByRole("button", { name: label }));
    expect(onPending).toHaveBeenCalledExactlyOnceWith(person, action);
    expect(onSend).not.toHaveBeenCalled();
    expect(onOpenConnect).not.toHaveBeenCalled();
  });

  it("points to Connect when they already asked", async () => {
    const { onOpenConnect } = show([{ ...menasri, relationship: "pending_incoming" }]);
    expect(screen.queryByTestId("connect-person-send")).toBeNull();
    await tap(screen.getByTestId("connect-person-open-connect"));
    expect(onOpenConnect).toHaveBeenCalledOnce();
  });

  it("asks once for everyone, after leaving out anyone skipped", async () => {
    const { onSend, progress } = show([menasri, pema]);
    expect(screen.getAllByTestId("connect-person-send")).toHaveLength(1);
    expect(screen.getByTestId("connect-person-send").textContent).toBe("Send all 2");
    const [, second] = screen.getAllByTestId("connect-person-card-row");
    await tap(within(second!).getByTestId("connect-person-skip"));
    expect(progress().settled).toBe(false);
    // One person left: nothing to skip, and the button says so.
    expect(screen.queryByTestId("connect-person-skip")).toBeNull();
    expect(screen.getByTestId("connect-person-send").textContent).toBe("Send request");
    await tap(screen.getByTestId("connect-person-send"));
    expect(onSend).toHaveBeenCalledOnce();
    expect(progress()).toMatchObject({ sent: [menasri], declined: [pema], settled: true });
  });

  it.each([[false, 1], [true, 0]])("keeps a retry only where one can work (final=%s)", async (final, buttons) => {
    const { progress } = show([menasri], { kind: "failed", message: "That did not go through.", final });
    await tap(screen.getByTestId("connect-person-send"));
    expect(screen.getByRole("alert").textContent).toBe("That did not go through.");
    expect(screen.queryAllByTestId("connect-person-send")).toHaveLength(buttons);
    // A card that can no longer work settles, so nothing is left waiting for a tap.
    expect(progress()).toMatchObject({ sent: [], declined: [], settled: final });
  });
});

describe("where each person on a card stands", () => {
  it.each(["sent", "accepted", "rejected", "cancelled", "expired", "declined", "unknown"] as const)(
    "preserves a recorded %s without a new send or receipt", outcome => {
      const person: ConnectCardPerson = { ...menasri,
        relationship: outcome === "accepted" || outcome === "rejected" ? "pending_incoming" :
          outcome === "cancelled" ? "pending_outgoing" : "none" };
      const saved = restoreRecipient({}, CARD, person, outcome);
      expect(connectCardStatus(saved, CARD, person)).toEqual({ kind: "recorded", outcome });
      expect(connectCardProgress(saved, CARD, [person])).toMatchObject({
        settled: true, sent: [], unanswered: [], declined: outcome === "declined" ? [person] : [],
      });
      expect(moveConnectCard(saved, CARD, [person], { kind: "sending" })).toBe(saved);
    },
  );

  it("requires a distinct full name in the current turn even for one standing recipient", () => {
    const people = slots([menasri], { resume: false });
    expect(namesConnectRecipients("Connect with Menasri North", people)).toBe(false);
    expect(namesConnectRecipients("Connect with Vale", people)).toBe(false);
    expect(namesConnectRecipients("Menasri Vale or Menasri Vale?", people)).toBe(false);
    expect(namesConnectRecipients("Connect with MENASRI VALE first", people)).toBe(true);
  });

  const kinds = (statuses: ConnectCardStatuses) =>
    [menasri, pema].map((person) => connectCardStatus(statuses, CARD, person).kind);

  it("lets a no answer only for people nobody has answered for", () => {
    let statuses = moveConnectCard({}, CARD, [menasri], { kind: "sending" });
    statuses = moveConnectCard(statuses, CARD, [menasri, pema], { kind: "declined" });
    expect(kinds(statuses)).toEqual(["sending", "declined"]);
    statuses = moveConnectCard(statuses, CARD, [menasri], { kind: "sent" });
    expect(kinds(statuses)).toEqual(["sent", "declined"]);
    // Everything after that changes nothing, including a second send.
    for (const kind of ["declined", "sending", "idle", "sent"] as const) {
      expect(moveConnectCard(statuses, CARD, [menasri, pema], { kind })).toBe(statuses);
    }
  });

  it("keeps the same person on another card or in another chat separate", () => {
    const statuses = moveConnectCard({}, CARD, [menasri], { kind: "declined" });
    for (const other of [{ ...CARD, proposalId: "card-2" }, { ...CARD, conversationId: "chat-2" }]) {
      expect(connectCardStatus(statuses, other, menasri).kind).toBe("idle");
    }
  });

  it("allows another try only after a failure that can work", () => {
    const sending = moveConnectCard({}, CARD, [menasri], { kind: "sending" });
    for (const [final, kind] of [[false, "sending"], [true, "failed"]] as const) {
      const failed = moveConnectCard(sending, CARD, [menasri], { kind: "failed", message: "No.", final });
      expect(kinds(moveConnectCard(failed, CARD, [menasri], { kind: "sending" }))[0]).toBe(kind);
    }
  });
});

describe("sendConnectCardRequest", () => {
  const fetch = vi.spyOn(ApiService, "apiFetch");
  beforeEach(() => { fetch.mockReset(); });
  const input = { idToken: "id", conversationId: "chat-1" };

  it("sends the sealed person and this chat, never an account id", async () => {
    fetch.mockResolvedValue(new Response(JSON.stringify({ request: { id: "r" } })));
    expect(await sendConnectCardRequest(menasri, input)).toEqual({ kind: "sent" });
    const body = JSON.parse(String(fetch.mock.calls[0]![1]!.body));
    expect(body).toMatchObject({ person_ref: REF, conversation_id: "chat-1" });
    expect(body).not.toHaveProperty("addressee_user_id");
  });

  it.each([[410, true], [409, true], [500, false]])("reads a %s refusal", async (status, final) => {
    fetch.mockResolvedValue(new Response(JSON.stringify({ detail: { message: "Refused." } }), { status }));
    expect(await sendConnectCardRequest(menasri, input)).toMatchObject({ kind: "failed", final });
  });

  it("sends nothing without a signed-in owner and a chat", async () => {
    expect(await sendConnectCardRequest(menasri, { ...input, idToken: null })).toMatchObject({ kind: "failed" });
    expect(await sendConnectCardRequest(menasri, { ...input, conversationId: null })).toMatchObject({ kind: "failed" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
