import { describe, expect, it } from "vitest";
import { searchGuests } from "@/lib/calendar/calendar-guest-search";

const people = [
  { email: "joanna@example.test", name: "Joanna Reed" },
  { email: "priya.nair@example.test", name: "Priya Nair" },
  { email: "anna@example.test", name: "Anna Cole" },
  { email: "rahul@example.test", name: "Rahul Annand" },
  { email: "kristen@example.test", name: "Kristen Lowe" },
  { email: "zoe@example.test", name: null },
];
const names = (typed: string, met?: Map<string, number>) => searchGuests(people, typed, met).people.map(person => person.email.split("@")[0]);

describe("guest search", () => {
  it("puts a name that starts with what was typed first, then a word, then the middle of one", () => {
    expect(names("ann")).toEqual(["anna", "rahul", "joanna"]);
  });

  it("puts the people the owner meets most first among equal matches, and before anything is typed", () => {
    const met = new Map([["priya.nair@example.test", 4], ["zoe@example.test", 2]]);
    expect(names("", met).slice(0, 2)).toEqual(["priya.nair", "zoe"]);
    expect(names("example", new Map([["zoe@example.test", 9]]))[0]).toBe("zoe");
  });

  it("offers close names for a spelling slip, and says they are only close", () => {
    expect(searchGuests(people, "Kirsten")).toEqual({ people: [people[4]], near: true });
    expect(searchGuests(people, "pryia nair")).toEqual({ people: [people[1]], near: true });
    expect(searchGuests(people, "priya").near).toBe(false);
  });

  it("does not guess from a short word, an unrelated word or a typed address", () => {
    for (const typed of ["xq", "wxyzwv", "kirsten@example.test"]) expect(searchGuests(people, typed)).toEqual({ people: [], near: false });
  });
});
