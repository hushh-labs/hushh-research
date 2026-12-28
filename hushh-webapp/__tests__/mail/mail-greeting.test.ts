import { describe, expect, it } from "vitest";

import { namedGreeting } from "@/lib/mail/mail-greeting";

const alex = { name: "Alex Example", address: "alex.example@example.com" };

describe("a greeting that names nobody", () => {
  it("gets the known reader's first name", () => {
    expect(namedGreeting("Hello,\n\nIs the hall free?", alex)).toBe("Hello Alex,\n\nIs the hall free?");
    expect(namedGreeting("Hi there,\nIs the hall free?", { ...alex, name: "Dr. Alex Example" })).toBe("Hi Alex,\n\nIs the hall free?");
  });

  it("is left out when no one's name is known for sure", () => {
    for (const reader of [undefined, { name: "Example Hall", address: "bookings@example.com" }, { name: "alex@example.com", address: "alex@example.com" }])
      expect(namedGreeting("Hello,\n\nIs the hall free?", reader)).toBe("Is the hall free?");
  });

  it("leaves a name, a group, a sentence and a greeting alone as they were written", () => {
    for (const body of ["Hi Sam,\n\nYes.", "Hi all,\n\nYes.", "Hello, is the hall free?", "Good morning,", "Hiring starts Monday.\n\nYes."])
      expect(namedGreeting(body, alex)).toBe(body);
  });
});
