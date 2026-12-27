import { expect, it } from "vitest";
import { cleanMailboxName, mailboxNames, readMailboxNames, withMailboxName } from "../mailbox-names";

const named = (addresses: string[], saved: Parameters<typeof mailboxNames>[1] = []) => addresses.map(mailboxNames(addresses, saved).nameOf);

it("starts as Personal for a Gmail address and Work for any other", () => {
  expect(named(["alex@gmail.com", "Alex@Example.com"])).toEqual(["Personal", "Work"]);
  expect(named(["alex@googlemail.com"])).toEqual(["Personal"]);
  // Not a Gmail address, only close to one.
  expect(named(["alex@gmail.com.example.com"])).toEqual(["Work"]);
});

it("tells apart mailboxes that would be called the same", () => {
  expect(named(["alex@example.com", "alex@example.org"])).toEqual(["Work", "Work · example.org"]);
  expect(named(["alex@example.com", "sam@example.com"])).toEqual(["Work", "Work · sam"]);
  expect(named(["alex@gmail.com", "sam@gmail.com"])).toEqual(["Personal", "Personal · sam"]);
  // The owner's own name is never taken by another mailbox.
  expect(named(["alex@example.com", "sam@gmail.com"], [{ address: "sam@gmail.com", name: "work" }])).toEqual(["Work · example.com", "work"]);
  // Two devices can save the same name.
  const twice = [{ address: "alex@example.com", name: "Shop" }, { address: "alex@example.org", name: "Shop" }];
  expect(named(["alex@example.com", "alex@example.org"], twice)).toEqual(["Shop", "Shop · example.org"]);
});

it("leaves an address alone that is not one of the owner's mailboxes, and adds no name beside a single one", () => {
  const one = mailboxNames(["alex@example.com", null], []);
  expect(one.nameOf("sam@example.com")).toBe("sam@example.com");
  expect(one.fullOf("alex@example.com")).toBe("alex@example.com");
  expect(mailboxNames(["alex@example.com", "alex@gmail.com"], []).fullOf("alex@gmail.com")).toBe("Personal (alex@gmail.com)");
});

it("keeps a name short and by address, and goes back to the starting one when emptied", () => {
  expect(cleanMailboxName("  Side\n  shop ")).toBe("Side shop");
  expect(Array.from(cleanMailboxName("🙂".repeat(60)))).toHaveLength(24);
  const saved = withMailboxName([], " Alex@Example.com ", "Studio");
  expect(saved).toEqual([{ address: "alex@example.com", name: "Studio" }]);
  expect(withMailboxName(saved, "alex@example.com", "  ")).toEqual([]);
  expect(withMailboxName(saved, "alex@example.com", "Work")).toEqual([]);
  expect(readMailboxNames([...saved, null, { address: "x", name: "y" }, { address: "sam@example.com" }])).toEqual(saved);
  expect(readMailboxNames("no")).toEqual([]);
});
