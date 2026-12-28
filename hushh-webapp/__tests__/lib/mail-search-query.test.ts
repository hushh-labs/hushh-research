import { describe, expect, it } from "vitest";

import { MailPeople, mailSearchQuery, spellingQueries } from "@/lib/mail/mail-search-model";

const long = (name: string) => `${name.repeat(12)}@a-rather-long-company-name.example`;

describe("the search sent to Gmail", () => {
  it("leaves out the last addresses of a person when they do not fit, and never asks for everything", () => {
    const person = { name: "Ada", address: long("ada"), also: ["b", "c", "d", "e", "f"].map((letter) => long(letter.repeat(6))) };
    const query = mailSearchQuery({ text: "", person });
    expect(query).toContain(`from:${person.address}`);
    expect(query).toContain(`to:${person.address}`);
    expect(query).not.toContain(person.also[4]);
    expect(query.length).toBeLessThanOrEqual(512);
  });
});

describe("a misspelled search", () => {
  const box = { account: "a", connection: "c", address: "me@example.com" };
  const people = new MailPeople();
  people.add([["Pinterest", "Ideas for your week"], ["Orbit", "Your invoice for March"], ["Lina", "Planet talk"], ["Omar", "Planes and trains"]].map(([sender, subject], at) => ({
    source: `ms1.${at}`, thread_ref: String(at), sender: sender!, sender_address: null, subject: subject!, preview: "", received_at: null, unread: false, starred: false, has_attachment: false, message_count: 1, box,
  })));

  it("takes the one closest word from mail already read, and says when there is more than one", () => {
    expect(people.spelled("Pintrest")).toEqual({ texts: ["Pinterest"], clear: true });
    expect(people.spelled("orbit invoce")).toEqual({ texts: ["orbit invoice"], clear: true });
    expect(people.spelled("plane")).toEqual({ texts: ["Planet", "Planes"], clear: false });
  });

  it.each(["\"Pintrest\"", "from:pintrest", "-pintrest", "pintrest OR orbit", "pintrest@example.com", "pintrest 2026", "Pinterest", "pin", "zebra"])("leaves %s as it was written", (text) => {
    expect(people.spelled(text).texts).toEqual([]);
  });

  it("asks about each word one slip away, in queries the agent takes", () => {
    const asked = spellingQueries("pintrest");
    const near = asked.flatMap((query) => query.slice(1, -1).split(" "));
    expect(near).toEqual(expect.arrayContaining(["pinterest", "pintret", "pitnrest", "pintrast", "pintrests"]));
    expect(near).not.toContain("pintrest");
    expect(new Set(near).size).toBe(near.length);
    expect(asked.every((query) => query.length <= 512)).toBe(true);
  });

  it.each([["orbit snapcht", "snapcht"], ["cat", null], ["from:snapcht", null], ["snapcht 2026", null]])("%s has %s left to look up", (text, word) => {
    expect(people.unknown(text)).toBe(word);
  });
});
