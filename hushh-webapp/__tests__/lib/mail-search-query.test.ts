import { describe, expect, it } from "vitest";

import { mailSearchQuery } from "@/lib/mail/mail-search-model";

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
