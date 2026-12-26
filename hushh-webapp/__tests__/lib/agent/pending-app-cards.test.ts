import { expect, it } from "vitest";

import { putActionCard, type ChatActionCard } from "@/lib/agent/chat-action-cards";
import { cardsKeptBeside, preparedOnce, restorableAppCard } from "@/lib/agent/pending-app-cards";

const ID = "0d5c2c4e-8f1b-5a57-9f0d-000000000001";
const message = (to: string, body: string, clientMessageId = ID) => ({ actionId: "messages.send_direct",
  slots: { recipientPersonRef: to, recipientName: to, body, clientMessageId, proposalId: `for ${body}` } });
const connect = { actionId: "connect.send_request", slots: { person: "Neelesh", people: [
  { name: "Neelesh Rao", personRef: `cp1.${"m".repeat(80)}`, relationship: "none" }] } };

it("shows an action prepared twice once, as its newest proposal, and never merges two different ones", () => {
  const again = message("asha", "Running late", "0d5c2c4e-8f1b-5a57-9f0d-000000000002");
  const events = [message("asha", "Running late"), message("priya", "Running late"), message("asha", "At 5"), again];
  expect(preparedOnce(events)).toEqual(events.slice(1));
});

it("replaces only the card a newer reply corrects", () => {
  const held = [message("asha", "Running late"), message("priya", "At 5"), connect].map((event) => ({ event }));
  const [asha, priya, neelesh] = held;
  expect(cardsKeptBeside(held, [message("asha", "Ten minutes late")])).toEqual([priya, neelesh]);
  // Nothing newer was prepared, so nothing leaves.
  expect(cardsKeptBeside(held, [])).toEqual(held);
  // Someone new means the owner moved on. No old button may reach a person they left out.
  expect(cardsKeptBeside(held, [message("asha", "Hi"), message("sam", "Hi")])).toEqual([]);
  // With two waiting for one person, nothing says which one was corrected.
  const both = [asha!, { event: message("asha", "At 5") }];
  expect(cardsKeptBeside(both, [message("asha", "At 6")])).toEqual(both);
});

it("brings a card back live only when doing it twice changes nothing", () => {
  expect(restorableAppCard(connect.actionId, connect.slots)).toBe(true);
  expect(restorableAppCard("messages.send_direct", message("asha", "Hi").slots)).toBe(true);
  expect(restorableAppCard("messages.send_direct", message("asha", "Hi", "not-an-id").slots)).toBe(false);
  expect(restorableAppCard("circle_chat.send", message("asha", "Hi").slots)).toBe(false);
});

it("keeps every app and email card of an answer, and one goal", () => {
  const app = (id: string, body = "Hi"): ChatActionCard => ({ id, kind: "app",
    directive: { id, kind: "action", payload: { ...message("asha", body).slots } } });
  const mail = (id: string): ChatActionCard => ({ id, kind: "unavailable", of: "mail" });
  const goal = (id: string): ChatActionCard => ({ id, kind: "unavailable", of: "goal" });
  const cards = [app("a"), app("b"), mail("m"), mail("n"), goal("g"), goal("h"), app("a", "Changed")]
    .reduce<ChatActionCard[]>((all, card) => putActionCard(all, card), []);
  expect(cards.map(({ id }) => id).sort()).toEqual(["a", "b", "h", "m", "n"]);
  expect(cards.find(({ id }) => id === "a")).toEqual(app("a", "Changed"));
});
