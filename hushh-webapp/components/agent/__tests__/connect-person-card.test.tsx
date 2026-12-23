import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConnectPersonCard } from "@/components/agent/connect-person-card";
import { nativeActionReview } from "@/lib/agent/action-directive-summary";
import {
  connectCardContinuation,
  connectCardSentText,
  connectPersonCard,
  sendConnectCardRequest,
  type ConnectCardOutcome,
  type ConnectCardPerson,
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

function show(people: ConnectCardPerson[], outcome: ConnectCardOutcome = { kind: "sent" }) {
  const onSend = vi.fn(async () => outcome);
  const onAnswered = vi.fn();
  const onOpenConnect = vi.fn();
  render(
    <ConnectPersonCard people={people} onSend={onSend} onAnswered={onAnswered} onOpenConnect={onOpenConnect} />,
  );
  return { onSend, onAnswered, onOpenConnect };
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

  it("never lets a typed yes send a connection request", () => {
    expect(typedYesAllowed("connect.send_request", {
      trustedActivationRequired: false, requireTapConfirmation: false,
    })).toBe(false);
  });

  it("tells the server only who was declined", () => {
    expect(connectCardContinuation([])).toEqual({ provider: "connections", hidden: true });
    expect(connectCardContinuation([menasri])).toEqual({ provider: "connections", hidden: true, declined: [REF] });
    expect(connectCardSentText([menasri, pema])).toBe("Connection request sent to Menasri Vale and Pema Holt.");
  });
});

describe("ConnectPersonCard", () => {
  it("shows a safe profile and sends only on a tap, once", async () => {
    const { onSend, onAnswered } = show([menasri]);
    expect(screen.getByText("Menasri Vale")).toBeTruthy();
    expect(screen.getByText("Product designer · 2 mutual connections")).toBeTruthy();
    expect(screen.getByText("On Hussh · Not connected yet")).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();

    const button = screen.getByRole("button", { name: "Send request to Menasri Vale" });
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onAnswered).toHaveBeenCalledExactlyOnceWith([menasri], []);
    expect(screen.queryByTestId("connect-person-send")).toBeNull();
  });

  it("takes No thanks without sending", async () => {
    const { onSend, onAnswered } = show([menasri]);
    await tap(screen.getByTestId("connect-person-decline"));
    expect(onSend).not.toHaveBeenCalled();
    expect(onAnswered).toHaveBeenCalledExactlyOnceWith([], [menasri]);
  });

  it("shows a waiting request with nothing to send again", () => {
    show([{ ...menasri, relationship: "pending_outgoing" }]);
    expect(screen.getByText("On Hussh · Request pending")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("points to Connect when they already asked", async () => {
    const { onOpenConnect } = show([{ ...menasri, relationship: "pending_incoming" }]);
    expect(screen.queryByTestId("connect-person-send")).toBeNull();
    await tap(screen.getByTestId("connect-person-open-connect"));
    expect(onOpenConnect).toHaveBeenCalledOnce();
  });

  it("answers two people separately and settles after both", async () => {
    const { onAnswered } = show([menasri, pema]);
    const [first, second] = screen.getAllByTestId("connect-person-card-row");
    await tap(within(first!).getByTestId("connect-person-send"));
    expect(onAnswered).not.toHaveBeenCalled();
    await tap(within(second!).getByTestId("connect-person-decline"));
    expect(onAnswered).toHaveBeenCalledExactlyOnceWith([menasri], [pema]);
  });

  it.each([[false, 1], [true, 0]])("keeps a retry only where one can work (final=%s)", async (final, buttons) => {
    const { onAnswered } = show([menasri], { kind: "failed", message: "That did not go through.", final });
    await tap(screen.getByTestId("connect-person-send"));
    expect(screen.getByRole("alert").textContent).toBe("That did not go through.");
    expect(screen.queryAllByTestId("connect-person-send")).toHaveLength(buttons);
    // A card that can no longer work settles, so nothing is left waiting for a tap.
    expect(onAnswered.mock.calls).toEqual(final ? [[[], []]] : []);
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
