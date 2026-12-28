import { expect, it } from "vitest";
import { emptyMemoryV2, readMemoryV2Page, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { undoMemoryItem } from "../memory-item-undo";

const facts = (...items: string[]) => emptyMemoryV2().replace("## Facts", ["## Facts", "", ...items].join("\n"));
const before = facts("- Lives in Pune");
const after = facts("- Lives in Austin");

it("keeps a later owner edit to a topic created by the save", () => {
  const saved = spliceMemoryV2Page(before, "music", "# Music\n- Plays piano", { owner: false });
  const latest = spliceMemoryV2Page(saved, "music", "# Music\n- Plays piano\n- Plays guitar");
  const undone = undoMemoryItem(before, saved, latest);
  expect(readMemoryV2Page(undone!, "music")).toMatchObject({ owner: true, body: "# Music\n- Plays guitar" });
});

it.each([
  ["edited target", facts("- Lives in London")],
  ["changed spelling", facts("- Lives in AUSTIN.")],
  ["duplicate target", facts("- Lives in Austin", "* Lives in Austin.")],
  ["previous value already restored", facts("- Lives in Austin", "- Lives in Pune")],
  ["moved target", emptyMemoryV2().replace("## Preferences", "## Preferences\n- Lives in Austin")],
  ["nested item", facts("- Lives in Austin", "  - Near the lake")],
  ["malformed document", "broken"],
])("leaves the current version alone for %s", (_reason, current) => {
  expect(undoMemoryItem(before, after, current)).toBeNull();
});

it("never replays a compound save over newer work", () => {
  const batch = facts("- Lives in Austin", "- Plays chess");
  expect(undoMemoryItem(before, batch, facts("- Lives in Austin", "- Plays chess", "- Drinks tea"))).toBeNull();
});

it("refuses to resurrect a forgotten field assigned a newer value", () => {
  const old = facts("- Employer: First");
  const removed = emptyMemoryV2();
  expect(undoMemoryItem(old, removed, facts("- Employer: Second"))).toBeNull();
  expect(undoMemoryItem(old, removed, facts("- Likes strawberries"))).toContain("Employer: First");
});
