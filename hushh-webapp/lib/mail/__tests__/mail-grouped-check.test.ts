import { describe, expect, it } from "vitest";
import type { MailBrief } from "../mail-brief-client";
import { keepPlaces, slowDownMs } from "../mail-grouped-check";

const brief = (...ids: string[]) =>
  ({ attention: ids.map((id) => ({ id })), updates: [] }) as unknown as MailBrief;

describe("checking a mailbox read in groups", () => {
  it("backs off to about a minute with a random extra", () => {
    expect([1, 2, 3, 7, 20].map((n) => slowDownMs(n, () => 0))).toEqual([1000, 2000, 4000, 60000, 60000]);
    expect(slowDownMs(1, () => 1)).toBe(2000);
  });

  it("leaves shown cards where they are, drops gone ones and adds new ones after", () => {
    expect(keepPlaces(brief("a", "b", "c"), brief("new", "c", "a")).attention.map((i) => i.id))
      .toEqual(["a", "c", "new"]);
    expect(keepPlaces(undefined, brief("x")).attention).toHaveLength(1);
  });
});
