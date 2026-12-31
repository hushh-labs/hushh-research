import { describe, expect, it } from "vitest";
import { MEMORY_V2_MAX_CHARS, emptyMemoryV2, onlyAddsTo, parseMemoryV2, readMemoryV2Page, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import {
  MEMORY_INDEX_MAX_BYTES, MEMORY_SENSITIVITY_SCHEMA, MEMORY_SENSITIVITY_SLOT, filterMarkdownAgainstTombstones, fitMemoryIndex, memoryClaimId, mergeOlderNotes, olderMemoryClaimId, pageStatements, preferenceTopicFor, readMemorySensitivity, reconcileMemorySensitivity, reconcileMemoryV3, memoryProvenance, scrubRevisionsAgainstTombstones, uploadsCitedBy, type OlderNotePage,
} from "@/lib/pkm/memory-v3";

const now = new Date("2026-12-24T12:00:00Z");
const memoryWith = (...facts: string[]) => spliceMemoryV2Page(emptyMemoryV2(), "memory",
  `# memory.md\n\n## Facts\n\n${facts.map((fact) => `- ${fact}`).join("\n")}\n\n## Preferences\n\n## Commitments`, { owner: false, now });
const merge = (current: string, older: OlderNotePage[], extra: Partial<Parameters<typeof mergeOlderNotes>[0]> = {}) =>
  mergeOlderNotes({ current, older, deletedFactLabels: [], index: null, revisions: [], now, ...extra });
const classic = (text: string): OlderNotePage => ({ target: "memory", title: "memory.md", text });

describe("the index beside the pages", () => {
  it("uses the same ids as the agent", async () => {
    // Shared with consent-protocol/tests/test_memory_page_tools.py.
    expect(await memoryClaimId("Likes masala chai, no sugar.")).toBe("wcl_84e8bfbf85f771ae");
  });

  it("keeps when and how a fact was first saved, across edits and page moves", async () => {
    const first = memoryWith("Has a dog called Biscuit");
    const one = await reconcileMemoryV3({ previous: null, previousMarkdown: emptyMemoryV2(), markdown: first, source: "chat", now });
    const id = await memoryClaimId("Has a dog called Biscuit");
    expect(one.claims[id]).toEqual({ observed_at: "2026-12-24", source: "chat" });
    const moved = spliceMemoryV2Page(memoryWith(), "pets", "# Pets\n\n- Has a dog called Biscuit", { folder: "lifestyle" });
    const two = await reconcileMemoryV3({ previous: one, previousMarkdown: first, markdown: moved, source: "owner",
      now: new Date("2027-02-01T00:00:00Z") });
    expect(two.claims[id]).toEqual(one.claims[id]);
    expect(two.tombstones).not.toContain(id);
  });

  it("holds no text of a removed fact", async () => {
    const before = memoryWith("Owes Zanzibar 40 dollars");
    const index = await reconcileMemoryV3({ previous: null, previousMarkdown: before, markdown: memoryWith(), source: "chat", now });
    expect(index.tombstones).toEqual([await memoryClaimId("Owes Zanzibar 40 dollars")]);
    expect(JSON.stringify(index)).not.toMatch(/zanzibar/i);
  });

  it("notices a fact an older app removed while it did not know the index", async () => {
    const start = memoryWith("Plays chess on Sundays", "Speaks Hindi");
    const index = await reconcileMemoryV3({ previous: null, previousMarkdown: "", markdown: start, source: "chat", now });
    const byOldApp = memoryWith("Speaks Hindi");
    const later = await reconcileMemoryV3({ previous: index, previousMarkdown: byOldApp, markdown: byOldApp, source: "chat", now });
    expect(later.tombstones).toContain(await memoryClaimId("Plays chess on Sundays"));
  });

  it("excludes feed page rotation from tombstones, scrubs revisions, blocks restore, and keeps sensitivity as a separate root slot", async () => {
    const withFeed = spliceMemoryV2Page(
      spliceMemoryV2Page(memoryWith("Plays Racing Sim 2", "Likes espresso"), "health-log", "# Health\n\n- Knee checkup", { folder: "health", owner: false, now }),
      "feed", "# Feed\n\n## Interests\n- Plays Racing Sim 2\n- Space launches", { folder: "preferences", owner: false, now },
    );
    const rotatedFeed = spliceMemoryV2Page(withFeed, "feed", "# Feed\n\n## Interests\n- Plays Racing Sim 2", { folder: "preferences", owner: false, now });
    const v1 = await reconcileMemoryV3({ previous: null, previousMarkdown: withFeed, markdown: rotatedFeed, source: "chat", now });
    expect(v1.tombstones).not.toContain(await memoryClaimId("Space launches"));

    const afterForget = rotatedFeed.replace("- Plays Racing Sim 2\n", "");
    const v2 = await reconcileMemoryV3({ previous: v1, previousMarkdown: rotatedFeed, markdown: afterForget, source: "chat", now });
    expect(v2.tombstones).toContain(await memoryClaimId("Plays Racing Sim 2"));

    const revisions = [
      { markdown: withFeed, saved_at: now.toISOString(), reason: "chat" },
      { markdown: rotatedFeed.replace("Plays Racing Sim 2", "plays racing sim 2!"), saved_at: now.toISOString(), reason: "chat" },
    ];
    const scrubbed = await scrubRevisionsAgainstTombstones(revisions, v2.tombstones);
    for (const rev of scrubbed) expect(rev.markdown.toLowerCase()).not.toContain("racing sim 2");

    const restored = await filterMarkdownAgainstTombstones(withFeed, v2.tombstones);
    expect(restored.markdown).not.toContain("Racing Sim 2");
    expect(restored.markdown).toContain("Likes espresso");

    const sensitivity = reconcileMemorySensitivity({ previous: null, markdown: afterForget });
    expect(sensitivity.schema_version).toBe(MEMORY_SENSITIVITY_SCHEMA);
    expect(sensitivity.pages["health-log"]).toBe("private");
    // Simulate a 26.12.5 root-record spread save preserving the unknown sibling slot untouched.
    const rootAfter26125Save = { ...{ [MEMORY_SENSITIVITY_SLOT]: sensitivity }, _memory_v2: { markdown: afterForget } };
    expect(readMemorySensitivity(rootAfter26125Save[MEMORY_SENSITIVITY_SLOT])).toEqual(sensitivity);
  });
});

describe("uploaded files", () => {
  const upload = { name: "garden plan.txt", text: "Plants tomatoes in March" };
  it("are named as the source of the facts One wrote from them, until those are gone", async () => {
    const before = memoryWith("Speaks Hindi");
    const after = memoryWith("Speaks Hindi", "Plants tomatoes in March");
    const saved = await reconcileMemoryV3({ previous: null, previousMarkdown: before, markdown: after, source: "import", upload, now });
    const [id] = Object.keys(saved.sources);
    expect(id).toMatch(/^wsr_[0-9a-f]{16}$/);
    expect(saved.claims[await memoryClaimId("Plants tomatoes in March")]).toEqual({ observed_at: "2026-12-24", source: "import", source_id: id });
    // What was already known is not credited to the file.
    expect(saved.claims[await memoryClaimId("Speaks Hindi")]).not.toHaveProperty("source_id");
    expect(await uploadsCitedBy(saved, "- Plants tomatoes in March")).toEqual(["garden plan.txt"]);
    expect(await uploadsCitedBy(saved, "- Speaks Hindi")).toEqual([]);
    const told = [{ name: "garden plan.txt", compiledAt: "2026-12-24T12:00:00.000Z", factIds: [await memoryClaimId("Plants tomatoes in March")] }];
    expect(memoryProvenance(saved)?.uploads).toEqual(told);
    expect(memoryProvenance(saved)?.firstSaved).toEqual(Object.fromEntries(Object.entries(saved.claims).map(([id, { observed_at }]) => [id, observed_at])));
    // Saved before times were kept.
    const dated = { ...saved, sources: { [id!]: { name: "garden plan.txt", added_at: "2026-12-20" } } };
    expect(memoryProvenance(dated)?.uploads).toEqual([{ ...told[0], compiledAt: "2026-12-20" }]);
    expect(memoryProvenance(null)).toBeUndefined();

    const later = await reconcileMemoryV3({ previous: saved, previousMarkdown: after, markdown: after, source: "chat", now });
    expect(later.sources).toEqual(saved.sources);
    const forgotten = await reconcileMemoryV3({ previous: later, previousMarkdown: after, markdown: before, source: "chat", now });
    expect(JSON.stringify(forgotten)).not.toContain("garden");
  });
});

describe("a short memory.md", () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  const memoryBody = (markdown: string) => readMemoryV2Page(markdown, "memory")!.body;
  const linesOf = (markdown: string) => markdown.split("\n").filter((line) => line.trim() && !line.startsWith("<!--")).sort();
  const many = Array.from({ length: 160 }, (_, i) => `Fact ${i} about the house on Elm Street and its garden`);

  it("moves the oldest facts to topic pages and loses none", () => {
    const long = memoryWith("Prefers window seats on flights", ...many);
    expect(bytes(memoryBody(long))).toBeGreaterThan(MEMORY_INDEX_MAX_BYTES);
    const { markdown, changedPages } = fitMemoryIndex(long, now);
    expect(bytes(memoryBody(markdown))).toBeLessThanOrEqual(MEMORY_INDEX_MAX_BYTES);
    expect(changedPages).toEqual(["memory", "preferences-travel", "more-facts"]);
    expect(readMemoryV2Page(markdown, "preferences-travel")!.body).toContain("window seats");
    expect(memoryBody(markdown)).toContain("Fact 159");
    expect(readMemoryV2Page(markdown, "more-facts")!.body).toContain("- Fact 0 ");
    const kept = linesOf(markdown);
    for (const line of linesOf(long)) expect(kept).toContain(line);
    // Already short, so a second pass changes nothing.
    expect(fitMemoryIndex(markdown, now)).toEqual({ markdown, changedPages: [] });
  });

  it("keeps a fact's section and its indented lines", () => {
    const body = `# memory.md\n\n## Family\n\n- Sister Mira\n  - Lives in Pune\n\n## Commitments\n\n${many.map((fact) => `- ${fact}`).join("\n")}`;
    const { markdown } = fitMemoryIndex(spliceMemoryV2Page(emptyMemoryV2(), "memory", body, { owner: false, now }), now);
    const more = readMemoryV2Page(markdown, "more-facts")!.body;
    expect(more.slice(more.indexOf("## Facts"), more.indexOf("## Preferences"))).toContain("- Sister Mira\n  - Lives in Pune");
    expect(more.slice(more.indexOf("## Commitments"))).toContain("- Fact 0 ");
  });

  it("leaves a short page, and one the owner wrote, alone", () => {
    const short = memoryWith("Speaks Hindi");
    expect(fitMemoryIndex(short, now)).toEqual({ markdown: short, changedPages: [] });
    const owned = spliceMemoryV2Page(emptyMemoryV2(), "memory", many.map((fact) => `- ${fact} ${"x".repeat(40)}`).join("\n"), { owner: true, now });
    expect(fitMemoryIndex(owned, now)).toEqual({ markdown: owned, changedPages: [] });
  });
});

describe("adding older notes", () => {
  it("adds every surviving fact and keeps every line of today's memory", async () => {
    const current = memoryWith("Lives in Austin");
    const older = Array.from({ length: 60 }, (_, index) => `Fact number ${index} about project ${index * 7}`);
    const result = await merge(current, [classic(older.map((fact) => `- ${fact}`).join("\n"))]);
    expect(result.added).toHaveLength(60);
    for (const fact of [...older, "Lives in Austin"]) expect(result.markdown).toContain(fact);
    const pages = parseMemoryV2(current);
    if (!pages.ok) throw new Error(pages.error);
    for (const page of pages.pages) expect(onlyAddsTo(page.body, readMemoryV2Page(result.markdown, page.slug)!.body)).toBe(true);
  });

  it("adds nothing the second time", async () => {
    const older = [classic("- Runs every morning\n- Allergic to peanuts")];
    const once = await merge(memoryWith(), older);
    const twice = await merge(once.markdown, older);
    expect(twice).toMatchObject({ markdown: once.markdown, added: [] });
  });

  it("never brings back a fact the owner removed, however that was recorded", async () => {
    const tombstoned = await reconcileMemoryV3({ previous: null, previousMarkdown: memoryWith("Divorced in 2019"),
      markdown: memoryWith(), source: "chat", now });
    const result = await merge(memoryWith(), [
      classic("- Divorced in 2019\n- Salary: 90k\n- Smokes sometimes\n- Collects stamps"),
      { target: "wiki", title: "Private", text: "DIVORCED in 2019!" },
    ], { index: tombstoned, deletedFactLabels: ["salary"],
      revisions: [{ markdown: memoryWith("Smokes sometimes"), saved_at: now.toISOString(), reason: "chat_idle" }] });
    expect(result.added).toEqual(["Collects stamps"]);
    expect(result.removedOrReplaced).toBe(4);
    expect(result.markdown).not.toMatch(/divorced|salary|smokes/i);
  });

  it("lets today's value win over an older one", async () => {
    const current = spliceMemoryV2Page(memoryWith(), "identity", "# identity.md\n\n## Owner Profile\n\n- Location: Austin");
    const result = await merge(current, [{ target: "identity", title: "identity.md", text: "- Location: Boston\n- Job title: Designer" }]);
    expect(result.added).toEqual(["Job title: Designer"]);
    expect(result.markdown).not.toContain("Boston");
  });

  it("files preferences by topic and wiki pages in their folder", async () => {
    const result = await merge(memoryWith(), [
      classic("- Prefers aisle seats on flights\n- Likes masala chai with breakfast\n- Prefers short answers\n- Prefers generic allergy medicine"),
      { target: "wiki", title: "Garden Plan", folder: "projects/home", text: "# Garden Plan\nPlant tomatoes in March." },
      { target: "wiki", title: "Memory", folder: "root", text: "- Owns a kayak" },
    ]);
    expect(readMemoryV2Page(result.markdown, "preferences-travel")).toMatchObject({ folder: "preferences" });
    expect(readMemoryV2Page(result.markdown, "preferences-food")!.body).toContain("masala chai");
    expect(readMemoryV2Page(result.markdown, "garden-plan")).toMatchObject({ folder: "projects", title: "Garden Plan" });
    const memory = readMemoryV2Page(result.markdown, "memory")!.body;
    // Health is not routed to a topic page, and a wiki page can never take over a core file.
    for (const kept of ["Prefers short answers", "allergy medicine", "Owns a kayak"]) expect(memory).toContain(kept);
  });

  it("stops at the size limit and says how much did not fit", async () => {
    const long = Array.from({ length: 1_200 }, (_, index) => `- Note ${index} ${"x".repeat(90)}`).join("\n");
    const result = await merge(memoryWith("Lives in Austin"), [classic(long)]);
    expect(result.markdown.length).toBeLessThanOrEqual(MEMORY_V2_MAX_CHARS);
    expect(result.noRoom).toBeGreaterThan(0);
    expect(result.added.length + result.noRoom).toBe(1_200);
  });

  it("does not carry over a password", async () => {
    const result = await merge(memoryWith(), [classic("- Wifi password: hunter2-Secret!\n- Has two cats")]);
    expect(result.markdown).not.toContain("hunter2");
    expect(result.added).toContain("Has two cats");
  });
});

it("routes only real preferences", () => {
  expect(preferenceTopicFor("Loves jazz music")?.slug).toBe("preferences-entertainment");
  expect(preferenceTopicFor("Works at a restaurant")).toBeNull();
});

// Shared with consent-protocol/tests/test_memory_page_tools.py.
const DIFFERENT_FACTS = [
  ["Blood type is A+.", "wcl_981b21f16f24f025", "Blood type is A-.", "wcl_5fa36ab4a915b1f6"],
  ["Writes C++ at work", "wcl_02d148fe0da14cc3", "Writes C# at work", "wcl_6bfd9c1d81a8130a"],
  ["Left lens is -2.5", "wcl_53017b2b1baf7773", "Left lens is +2.5", "wcl_4bd424e86aece31a"],
  ["Rent is $900", "wcl_fc88ce67c80edee2", "Rent is €900", "wcl_f326ed0f4744e7ab"],
  ["Tips 20% at lunch", "wcl_1364a787800848fc", "Tips 20 at lunch", "wcl_df4c758e9a334629"],
  ["Works 9-5", "wcl_ae649ca5a2c04e5c", "Works 9.5", "wcl_78efb47893385369"],
  ["Resting pulse > 60", "wcl_f1512a3dc1a8f05c", "Resting pulse < 60", "wcl_918cf051e02132be"],
  ["👍 olives", "wcl_d6279d168d0647d6", "👎 olives", "wcl_65787dd99f322cef"],
  ["Got A* in maths", "wcl_7c7a3a3957b626fc", "Got A in maths", "wcl_86747a836351cfc6"],
] as const;

describe("facts that differ only by a symbol", () => {
  it.each(DIFFERENT_FACTS)("keeps %s and its counterpart", async (one, oneId, other, otherId) => {
    expect([await memoryClaimId(one), await memoryClaimId(other)]).toEqual([oneId, otherId]);
    expect(pageStatements(`- ${one}\n- ${other}\n- ${one}`)).toEqual([one, other]);
    // What the agent learned in the background reaches the saved memory, once.
    const merged = await merge(memoryWith(one), [classic(`- ${other}`)]);
    expect(merged.added).toEqual([other]);
    expect((await merge(merged.markdown, [classic(`- ${one}\n- ${other}`)])).added).toEqual([]);
  });

  it.each([["Blood type is A-", "blood type is **A−**."], ["Rent is $900", "Rent is $ 900!"], ["Likes masala chai, no sugar.", "likes masala chai no sugar"], ["A well-known fact", "A well known fact"]])(
    "still treats %s and %s as one fact", async (one, other) => {
      expect(await memoryClaimId(one)).toBe(await memoryClaimId(other));
    });
});

describe("an index saved before symbols counted", () => {
  const fact = "Blood type is A+";
  const markdown = memoryWith(fact);
  const saved = async (over: object = {}) => ({ schema_version: "one.memory.wiki.v3" as const, sources: {},
    claims: { [await olderMemoryClaimId(fact)]: { observed_at: "2026-10-01", source: "chat" as const } }, tombstones: [], ...over });
  const save = (previous: unknown, from: string, to: string, source: "chat" | "owner" = "chat") =>
    reconcileMemoryV3({ previous, previousMarkdown: from, markdown: to, source, now });

  it("keeps the day and source of the fact, and does not call it removed", async () => {
    const index = await save(await saved(), markdown, markdown);
    expect(index.claims).toEqual({ [await memoryClaimId(fact)]: { observed_at: "2026-10-01", source: "chat" } });
    expect(index.tombstones).toEqual([]);
    expect(await save(index, markdown, markdown)).toEqual(index);
    const both = memoryWith(fact, "Blood type is A-");
    expect(Object.keys((await save(index, markdown, both)).claims)).toHaveLength(2);
    expect(Object.keys((await save(await saved(), markdown, both)).claims)).toHaveLength(2);
  });

  it("names the uploaded file before the next save too", async () => {
    const source_id = "wsr_0123456789abcdef";
    const index = await saved({ sources: { [source_id]: { name: "results.txt", added_at: "2026-10-01" } },
      claims: { [await olderMemoryClaimId(fact)]: { observed_at: "2026-10-01", source: "import", source_id } } });
    expect(await uploadsCitedBy(index, `- ${fact}`)).toEqual(["results.txt"]);
    expect(memoryProvenance(await save(index, markdown, markdown))?.uploads[0]?.factIds).toEqual([await memoryClaimId(fact)]);
  });

  it("gives an old entry to neither of two facts it could mean, nor takes it from a plain one", async () => {
    const both = memoryWith(fact, "Blood type is A-");
    const index = await save(await saved(), both, both);
    expect(Object.values(index.claims).map(({ source }) => source)).toEqual(["app", "app"]);
    expect(index.tombstones).toEqual([]);
    const plain = memoryWith(fact, "Blood type is A");
    const kept = await save(await saved(), plain, plain);
    expect(kept.claims[await memoryClaimId("Blood type is A")]).toEqual({ observed_at: "2026-10-01", source: "chat" });
  });

  it("still refuses a fact the owner removed, until the owner writes it again", async () => {
    const removed = await saved({ claims: {}, tombstones: [await olderMemoryClaimId(fact)] });
    await expect(save(removed, memoryWith(), markdown)).rejects.toThrow("MEMORY_REMOVED_FACT");
    expect((await merge(memoryWith(), [classic(`- ${fact}`)], { index: removed })).added).toEqual([]);
    expect(Object.keys((await save(removed, memoryWith(), markdown, "owner")).claims)).toHaveLength(1);
    // A removal made now is exact.
    const index = await save(await save(await saved(), markdown, markdown), markdown, memoryWith());
    expect(index.tombstones).toEqual([await memoryClaimId(fact)]);
    expect((await merge(memoryWith(), [classic(`- ${fact}\n- Blood type is A-`)], { index })).added).toEqual(["Blood type is A-"]);
  });

  it("lets a symbol be added to a fact that had none", async () => {
    const plain = memoryWith("Blood type is A");
    const index = await save(null, plain, plain);
    expect(Object.keys((await save(index, plain, markdown)).claims)).toEqual([await memoryClaimId(fact)]);
  });
});
