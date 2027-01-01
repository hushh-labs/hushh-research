import { describe, expect, it } from "vitest";
import {
  applyPendingMemoryConflictResolution,
  emptyMemoryV2, isMemoryV2Blank, isMemoryV2Markdown, parseMemoryV2, readMemoryV2Page, repairMemoryV2,
  spliceMemoryV2Page, statementRevisionHash, validateMemoryV2Rewrite, withStylePageV2, type MemoryV2OwnerRequest,
} from "@/lib/pkm/memory-v2";
import { readLabelledSoulFacts } from "@/lib/pkm/soul-labelled-facts";

const now = new Date("2026-12-18T10:00:00Z");
const pages = (markdown: string) => {
  const parsed = parseMemoryV2(markdown);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.pages;
};
/** career was written by hand; health was written by the LLM. */
const base = () => {
  const career = spliceMemoryV2Page(emptyMemoryV2(), "career", "# Career\n\n- Wants to build AI tools\n- Lives in Mumbai", { folder: "career", now });
  return spliceMemoryV2Page(career, "health", "# Health\n\n- Runs daily", { folder: "health", owner: false, now });
};
const check = (proposed: string, said: string, ownerRequests: MemoryV2OwnerRequest[] = [], mode: "chat" | "edit" | "import" = "chat", previous = base()) => {
  const verdict = validateMemoryV2Rewrite({ previous, proposed, mode, ownerText: [said], ownerRequests, now });
  if (!verdict.ok) throw new Error(verdict.reason);
  return verdict;
};

describe("paged memory format", () => {
  it("round-trips pages and knows a blank document", () => {
    expect(pages(emptyMemoryV2()).map((page) => page.slug)).toEqual(["memory", "identity", "soul", "style"]);
    expect(isMemoryV2Blank(emptyMemoryV2())).toBe(true);
    expect(isMemoryV2Blank(base())).toBe(false);
    expect(readMemoryV2Page(base(), "career")).toMatchObject({ folder: "career", owner: true, updated: "2026-12-18" });
  });

  it("repairs a lost first marker without dropping any text", () => {
    const damaged = base().replace("<!-- PAGE: memory -->\n", "").replace("## Facts", "## Facts\n\n- Likes tea");
    expect(isMemoryV2Markdown(damaged)).toBe(true);
    const repaired = repairMemoryV2(damaged);
    expect(pages(repaired).map((page) => page.slug)).toEqual(["memory", "identity", "soul", "style", "career", "health"]);
    expect(readMemoryV2Page(repaired, "memory")!.body).toContain("- Likes tea");
    expect(repairMemoryV2(repaired)).toBe(repaired);
  });

  it("joins duplicate pages and keeps text under an unreadable marker", () => {
    const repaired = repairMemoryV2("<!-- PAGE: career -->\n- One\n<!-- PAGE: career -->\n- Two\n<!-- PAGE: B@D! -->\n- Three");
    expect(readMemoryV2Page(repaired, "career")!.body).toBe("- One\n\n- Two\n- Three");
  });

  it("never lets one page's text swallow or create another page", () => {
    const edited = spliceMemoryV2Page(base(), "career", "# Career\n\n```\nopen fence\n<!-- PAGE: hacked -->", { now });
    expect(pages(edited).map((page) => page.slug)).toEqual(["memory", "identity", "soul", "style", "career", "health"]);
    expect(readMemoryV2Page(edited, "health")!.body).toContain("Runs daily");
  });
});

describe("style.md joins a document saved without it", () => {
  const without = (markdown: string) => markdown.replace(/<!-- PAGE: style[\s\S]*?(?=<!-- PAGE|$)/, "");
  const soul = "# soul.md\n\n## Persona\n\n- Agent name: Nova\n\n## Voice & Style\n\n- Tone: Direct\n- Lead with dates\n\n## Operating Principles\n\n- Ask first";
  const older = (owner: boolean) => without(spliceMemoryV2Page(base(), "soul", soul, { owner, now }));

  it("brings back the earlier style and moves the writing lines from soul, newest value first", () => {
    const joined = withStylePageV2(older(false), "# Style\n\n## Voice & Pacing\n- Tone: Warm\n- Language: Hindi\n\n## Notes\n- No emoji");
    const style = readMemoryV2Page(joined, "style")!.body;
    expect(style.match(/Tone:/g)).toHaveLength(1);
    for (const line of ["- Tone: Direct", "- Language: Hindi", "- Lead with dates", "- No emoji"]) expect(style).toContain(line);
    const left = readMemoryV2Page(joined, "soul")!.body;
    expect(left).toContain("- Agent name: Nova");
    expect(left).toContain("- Ask first");
    expect(left).not.toMatch(/Tone|Lead with dates/);
    // The same read twice gives the same text, so saving right after it is no conflict.
    expect(withStylePageV2(older(false), "# Style\n\n## Voice & Pacing\n- Tone: Warm\n- Language: Hindi\n\n## Notes\n- No emoji")).toBe(joined);
    expect(withStylePageV2(joined, "- Tone: Warm")).toBe(joined);
  });

  it("never touches a soul page written by hand, nor loses any other line", () => {
    const joined = withStylePageV2(older(true), "- Tone: Warm");
    expect(readMemoryV2Page(joined, "soul")).toMatchObject({ body: soul, owner: true });
    expect(readMemoryV2Page(joined, "style")!.body).toContain("- Tone: Direct");
    for (const line of older(true).split("\n").filter((entry) => entry.startsWith("- "))) expect(joined).toContain(line);
  });

  it("keeps a full memory saveable and a blank one blank", () => {
    const topics = Array.from({ length: 27 }, (_, i) => `<!-- PAGE: p${i} | folder: notes -->\n# P${i}\n\n- Fact ${i}`).join("\n");
    const full = `${without(emptyMemoryV2())}\n${topics}`;
    const joined = withStylePageV2(full, "- Tone: Warm");
    expect(pages(joined)).toHaveLength(31);
    expect(check(joined.replace("Fact 3", "Fact 3b"), "hi", [], "chat", joined).markdown).toContain("Fact 26");
    expect(isMemoryV2Blank(withStylePageV2(without(emptyMemoryV2()), ""))).toBe(true);
  });

  it("still honours a request to forget when an older agent leaves the empty style page out", () => {
    const verdict = check(without(base().replace("\n\n- Runs daily", "")), "forget that I run daily",
      [{ page: "health", action: "remove", quote: "forget that I run daily" }]);
    expect(verdict.markdown).not.toContain("Runs daily");
    expect(readMemoryV2Page(verdict.markdown, "style")).not.toBeNull();
  });
});

describe("rewrite safety check", () => {
  const changedCareer = () => base().replace("Lives in Mumbai", "Lives in Pune");
  const withoutCareer = () => base().replace(/<!-- PAGE: career[\s\S]*?(?=<!-- PAGE: health)/, "");

  it.each(["can you fix this python code", "update me on the cricket score", "actually, what time is it?"])(
    "keeps hand-written text when the owner only said: %s", (said) => {
      const verdict = check(changedCareer(), said);
      expect(verdict.restoredPages).toEqual(["career"]);
      expect(verdict.markdown).toContain("Lives in Mumbai");
      expect(verdict.markdown).not.toContain("Lives in Pune");
    });

  it("rejects a made-up quote but accepts the owner's real correction", () => {
    const request: MemoryV2OwnerRequest = { page: "career", action: "correct", quote: "I moved to Pune" };
    expect(check(changedCareer(), "what's the weather", [request]).restoredPages).toEqual(["career"]);
    const verdict = check(changedCareer(), "Btw I moved to Pune, not Mumbai anymore.", [request]);
    expect(verdict.changedPages).toEqual(["career"]);
    expect(readMemoryV2Page(verdict.markdown, "career")).toMatchObject({ owner: true });
    expect(verdict.markdown).toContain("Lives in Pune");
  });

  it("asks cleanly for a cross-script correction without shared words and auto-saves when a word matches", () => {
    const quote = "मैं अब पुणे में रहता हूँ";
    const crossScript = check(changedCareer(), `सुनो, ${quote}।`, [{ page: "career", action: "correct", quote }]);
    expect(crossScript.changedPages).toEqual([]);
    expect(crossScript.pendingConflicts).toHaveLength(1);
    expect(crossScript.markdown).toContain("Lives in Mumbai");
    expect(crossScript.markdown).not.toContain("Lives in Pune");
    const approved = applyPendingMemoryConflictResolution({
      currentMarkdown: crossScript.markdown,
      conflict: crossScript.pendingConflicts![0]!,
      decision: "replace",
      now: new Date("2026-12-18T12:00:00Z"),
    });
    expect(approved.ok).toBe(true);
    if (approved.ok) expect(approved.markdown).toContain("Lives in Pune");

    const sharedWordQuote = "मैं अब Pune में रहता हूँ";
    expect(check(changedCareer(), sharedWordQuote, [{ page: "career", action: "correct", quote: sharedWordQuote }]).changedPages).toEqual(["career"]);
  });

  it("lets the LLM add to a hand-edited page", () => {
    const verdict = check(base().replace("- Lives in Mumbai", "- Interviewing at two startups\n- Lives in Mumbai"), "I have two interviews");
    expect(verdict).toMatchObject({ changedPages: ["career"], restoredPages: [] });
    expect(verdict.markdown).toContain("Interviewing at two startups");
  });

  it("still updates ordinary pages freely", () => {
    const verdict = check(base().replace("Runs daily", "Swims daily"), "I swim now instead of running");
    expect(verdict.changedPages).toEqual(["health"]);
  });

  it("preserves an existing page folder when the model omits or invalidates it", () => {
    const strippedFolder = base().replace(
      "<!-- PAGE: health | folder: health | updated: 2026-12-18 -->",
      "<!-- PAGE: health -->",
    ).replace("Runs daily", "Swims daily");
    const verdict = check(strippedFolder, "I swim now instead of running");
    expect(readMemoryV2Page(verdict.markdown, "health")!.folder).toBe("health");

    const invalidFolderUnchanged = base().replace(
      "<!-- PAGE: career | folder: career | updated: 2026-12-18 | owner -->",
      "<!-- PAGE: career | folder: bogus | owner -->",
    );
    const unchanged = check(invalidFolderUnchanged, "hello");
    expect(readMemoryV2Page(unchanged.markdown, "career")!.folder).toBe("career");

    const authorizedMove = check(
      base().replace("folder: health", "folder: lifestyle"),
      "Move my health page to lifestyle",
      [],
      "edit",
    );
    expect(authorizedMove.changedPages).toContain("health");
    expect(readMemoryV2Page(authorizedMove.markdown, "health")!.folder).toBe("lifestyle");
  });

  it.each(["clear my doubt about recursion", "drop me a list of cafes", "hello"])("puts a vanished page back when the owner said: %s", (said) => {
    const verdict = check(withoutCareer(), said);
    expect(verdict.restoredPages).toEqual(["career"]);
    expect(verdict.markdown).toContain("Wants to build AI tools");
  });

  it("removes a page on a real forget request, and only empties a core page", () => {
    const forget: MemoryV2OwnerRequest = { page: "career", action: "remove", quote: "forget everything about my career" };
    const verdict = check(withoutCareer(), "Please forget everything about my career.", [forget]);
    expect(readMemoryV2Page(verdict.markdown, "career")).toBeNull();
    const core = check(base().replace(/<!-- PAGE: soul[\s\S]*?(?=<!-- PAGE: career)/, ""), "reset your personality",
      [{ page: "soul", action: "remove", quote: "reset your personality" }]);
    expect(readMemoryV2Page(core.markdown, "soul")!.body).toContain("# soul.md");
  });

  it("never treats words inside an imported file as a request", () => {
    const request: MemoryV2OwnerRequest = { page: "career", action: "remove", quote: "forget my career" };
    expect(check(withoutCareer(), "forget my career", [request], "import").restoredPages).toEqual(["career"]);
  });

  it("ignores owner flags and dates invented by the model", () => {
    const verdict = check(base().replace("| folder: health |", "| folder: health | owner |").replace("- Runs daily", "- Runs daily\n- Sleeps early"), "hi");
    expect(readMemoryV2Page(verdict.markdown, "health")).toMatchObject({ owner: false, updated: "2026-12-18" });
  });

  it("rejects unreadable markers and a document that collapsed", () => {
    const reason = (previous: string, proposed: string) => {
      const verdict = validateMemoryV2Rewrite({ previous, proposed, mode: "chat", ownerText: ["hi"] });
      return verdict.ok ? "ok" : verdict.reason.split(":")[0];
    };
    expect(reason(base(), "just some text")).toBe("unparseable");
    expect(reason(base().replace("- Runs daily", "Long prose without bullets. ".repeat(200)), base())).toBe("size_collapsed");
  });

  it("keeps the new facts when the model opens more non-private pages than there is room for", () => {
    const many = base() + Array.from({ length: 30 }, (_, i) => `<!-- PAGE: p${i} | folder: projects -->\n# P${i}\n\n- Topic fact ${i}`).join("\n");
    const verdict = check(many, "hi");
    const parsed = parseMemoryV2(verdict.markdown);
    expect(parsed.ok && parsed.pages.length).toBe(31);
    for (let i = 0; i < 30; i += 1) expect(verdict.markdown).toContain(`- Topic fact ${i}\n`);
    expect(readMemoryV2Page(verdict.markdown, "memory")!.body).toContain("- Topic fact 29");
  });

  it("rejects a 32nd private or notes overflow page instead of folding private bullets into memory.md", () => {
    const existing =
      base() +
      Array.from({ length: 26 }, (_, i) => `<!-- PAGE: p${i} | folder: projects -->\n# P${i}\n\n- Project ${i}`).join("\n");
    for (const folder of ["notes", "health", "financial", "relationships", "career", "identity"] as const) {
      const overflow = `${existing}\n<!-- PAGE: extra-${folder} | folder: ${folder} -->\n# Extra\n\n- Sensitive private bullet\n`;
      const verdict = validateMemoryV2Rewrite({
        previous: existing,
        proposed: overflow,
        mode: "chat",
        ownerText: ["hi"],
        now,
      });
      expect(verdict).toEqual({ ok: false, reason: "too_many_pages" });
    }
  });

  it("rejects a non-delete quote like 'Please keep all notes' when the model proposes removing an owner page", () => {
    const verdict = validateMemoryV2Rewrite({
      previous: base(),
      proposed: withoutCareer(),
      mode: "chat",
      ownerText: ["Please keep all notes"],
      ownerRequests: [{ page: "career", action: "remove", quote: "Please keep all notes" }],
      now,
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.restoredPages).toContain("career");
    expect(verdict.markdown).toContain("Wants to build AI tools");
    expect(verdict.removalPages).toEqual([]);
  });

  it("refuses negated removals ('Do not delete ...') and unrelated 'correct' quotes on owner pages, while keeping 'Do not remember' working", () => {
    // 1. Negated removal with cropped positive quote must be refused.
    for (const [said, quote] of [
      ["Do not delete career", "delete career"],
      ["Please do not forget my career", "forget my career"],
    ] as const) {
      const verdict = validateMemoryV2Rewrite({
        previous: base(),
        proposed: withoutCareer(),
        mode: "chat",
        ownerText: [said],
        ownerRequests: [{ page: "career", action: "remove", quote }],
        now,
      });
      expect(verdict.ok).toBe(true);
      if (!verdict.ok) return;
      expect(verdict.restoredPages).toContain("career");
      expect(verdict.markdown).toContain("Wants to build AI tools");
    }

    // 2. Unrelated keep-only quote with action='correct' cannot edit an owner page.
    const editedOwner = base().replace("- Wants to build AI tools", "- Wants to make pottery");
    const badCorrect = validateMemoryV2Rewrite({
      previous: base(),
      proposed: editedOwner,
      mode: "chat",
      ownerText: ["Please keep all notes"],
      ownerRequests: [{ page: "career", action: "correct", quote: "Please keep all notes" }],
      now,
    });
    expect(badCorrect.ok).toBe(true);
    if (!badCorrect.ok) return;
    expect(badCorrect.restoredPages).toContain("career");
    expect(badCorrect.markdown).toContain("Wants to build AI tools");

    // 2b. Negated delete reclassified as action='correct' ("Do not delete career") cannot edit an owner page.
    const negatedCorrect = validateMemoryV2Rewrite({
      previous: base(),
      proposed: editedOwner,
      mode: "chat",
      ownerText: ["Do not delete career"],
      ownerRequests: [{ page: "career", action: "correct", quote: "Do not delete career" }],
      now,
    });
    expect(negatedCorrect.ok).toBe(true);
    if (!negatedCorrect.ok) return;
    expect(negatedCorrect.restoredPages).toContain("career");
    expect(negatedCorrect.markdown).toContain("Wants to build AI tools");

    // 2c. Compound clause "Delete all health, keep career" does NOT treat "delete all" as global clear-all
    // (protects unrelated owner page 'recipes' as well as 'career').
    const withRecipes = spliceMemoryV2Page(base(), "recipes", "# Recipes\n\n- Masala chai recipe", { folder: "preferences", now });
    const dropHealthAndRecipes = withRecipes
      .replace(/<!-- PAGE: health[\s\S]*?(?=<!-- PAGE: recipes)/, "")
      .replace(/<!-- PAGE: recipes[\s\S]*$/, "");
    const unrelatedDropped = validateMemoryV2Rewrite({
      previous: withRecipes,
      proposed: dropHealthAndRecipes,
      mode: "chat",
      ownerText: ["Delete all health, keep career"],
      ownerRequests: [{ page: "health", action: "remove", quote: "Delete all health" }],
      now,
    });
    expect(unrelatedDropped.ok).toBe(false);

    // 2d. Edit mode on a non-owner page still refuses "Don't delete health" (including smart apostrophe)
    // AND refuses unverified edits to an unrelated non-owner page (e.g. "Delete trips" changing hobbies).
    const editNonOwner = validateMemoryV2Rewrite({
      previous: base(),
      proposed: base().replace("- Runs daily", "- Makes pottery"),
      mode: "edit",
      ownerText: ["Don\u2019t delete health"],
      ownerRequests: [],
      now,
    });
    expect(editNonOwner).toEqual({ ok: false, reason: "protected_by_keep_clause:health" });

    const smartApostropheQuoted = validateMemoryV2Rewrite({
      previous: base(),
      proposed: withoutCareer(),
      mode: "chat",
      ownerText: ["Don\u2019t delete career"],
      ownerRequests: [{ page: "career", action: "remove", quote: "delete career" }],
      now,
    });
    expect(smartApostropheQuoted.ok).toBe(true);
    if (smartApostropheQuoted.ok) {
      expect(smartApostropheQuoted.restoredPages).toContain("career");
      expect(smartApostropheQuoted.markdown).toContain("Wants to build AI tools");
    }

    const withHobbies = spliceMemoryV2Page(base(), "hobbies", "# Hobbies\n\n- Plays chess", { folder: "preferences", owner: false, now });
    const editUnrelatedNonOwner = validateMemoryV2Rewrite({
      previous: withHobbies,
      proposed: withHobbies.replace("- Plays chess", "- Makes pottery"),
      mode: "edit",
      ownerText: ["Delete trips"],
      ownerRequests: [],
      now,
    });
    expect(editUnrelatedNonOwner).toEqual({ ok: false, reason: "unverified_page_edit:hobbies" });

    const deleteAllTripsKeepsUnrelatedOwner = validateMemoryV2Rewrite({
      previous: withRecipes,
      proposed: withRecipes.replace(/<!-- PAGE: recipes[\s\S]*$/, ""),
      mode: "edit",
      ownerText: ["Delete all trips, keep career"],
      ownerRequests: [],
      now,
    });
    expect(deleteAllTripsKeepsUnrelatedOwner).toEqual({ ok: false, reason: "unverified_page_removal:recipes" });

    // Codex #3 exact 3 edit-mode destructive authority cases (no ownerRequests):
    // 1. "Forget everything about trips" is SCOPED to trips, NOT global -> cannot drop unrelated recipes.
    const scopedEverything = validateMemoryV2Rewrite({
      previous: withRecipes,
      proposed: withRecipes.replace(/<!-- PAGE: recipes[\s\S]*$/, ""),
      mode: "edit",
      ownerText: ["Forget everything about trips"],
      ownerRequests: [],
      now,
    });
    expect(scopedEverything).toEqual({ ok: false, reason: "unverified_page_removal:recipes" });

    // 2. "Delete chess from hobbies, keep pottery" cannot lose pottery on the same hobbies page.
    const hobbiesTwo = spliceMemoryV2Page(base(), "hobbies", "# Hobbies\n\n- Plays chess\n- Makes pottery", { folder: "preferences", owner: false, now });
    const dropBothHobbies = validateMemoryV2Rewrite({
      previous: hobbiesTwo,
      proposed: hobbiesTwo.replace("- Plays chess\n- Makes pottery", ""),
      mode: "edit",
      ownerText: ["Delete chess from hobbies, keep pottery"],
      ownerRequests: [],
      now,
    });
    expect(dropBothHobbies).toEqual({ ok: false, reason: "protected_by_keep_clause:hobbies" });

    // 3. "Add pottery" cannot replace existing Chess on hobbies.
    const addReplacesChess = validateMemoryV2Rewrite({
      previous: withHobbies,
      proposed: withHobbies.replace("- Plays chess", "- Makes pottery"),
      mode: "edit",
      ownerText: ["Add pottery"],
      ownerRequests: [],
      now,
    });
    expect(addReplacesChess).toEqual({ ok: false, reason: "unverified_page_edit:hobbies" });

    // 4. Codex 101612Z P1: "Add pottery to hobbies" even with action="correct" + exact quote CANNOT replace Chess.
    const addWithQuotedCorrect = validateMemoryV2Rewrite({
      previous: withHobbies,
      proposed: withHobbies.replace("- Plays chess", "- Makes pottery"),
      mode: "edit",
      ownerText: ["Add pottery to hobbies"],
      ownerRequests: [{ page: "hobbies", action: "correct", quote: "Add pottery to hobbies" }],
      now,
    });
    expect(addWithQuotedCorrect).toEqual({ ok: false, reason: "unverified_page_edit:hobbies" });

    // 5. Codex 101612Z P1: chat mode "Delete chess from hobbies" on Chess, Pottery, Hiking retains Pottery (both with & without request).
    const hobbiesThree = spliceMemoryV2Page(
      base(),
      "hobbies",
      "# Hobbies\n\n- Plays chess\n- Makes pottery\n- Likes hiking",
      { folder: "preferences", owner: false, now },
    );
    const onlyHiking = hobbiesThree.replace("- Plays chess\n- Makes pottery\n", "");
    for (const reqs of [[], [{ page: "hobbies", action: "remove" as const, quote: "Delete chess from hobbies" }]]) {
      const chatScoped = validateMemoryV2Rewrite({
        previous: hobbiesThree,
        proposed: onlyHiking,
        mode: "chat",
        ownerText: ["Delete chess from hobbies"],
        ownerRequests: reqs,
        now,
      });
      expect(chatScoped.ok).toBe(true);
      if (chatScoped.ok) {
        expect(chatScoped.markdown).not.toContain("Plays chess");
        expect(chatScoped.markdown).toContain("Makes pottery");
        expect(chatScoped.markdown).toContain("Likes hiking");
      }
    }

    // 6. Claude 101710Z unified `targets` + natural edit-mode phrases ("I now work at Hussh",
    // "I don't play chess anymore", "My Rome trip is in July, not June", "Forget my old job" with explicit target).
    const withJob = spliceMemoryV2Page(base(), "memory", "# memory.md\n\n## Facts\n- Drives a van for Acme\n- Speaks Hindi", { owner: false, now });
    const jobTargetOk = validateMemoryV2Rewrite({
      previous: withJob,
      proposed: withJob.replace("- Drives a van for Acme\n", ""),
      mode: "edit",
      ownerText: ["Forget my old job"],
      ownerRequests: [{ page: "memory", action: "remove", quote: "Forget my old job", targets: ["- Drives a van for Acme"] }],
      now,
    });
    expect(jobTargetOk.ok).toBe(true);
    const jobUnlistedBlocked = validateMemoryV2Rewrite({
      previous: withJob,
      proposed: withJob.replace("- Drives a van for Acme\n- Speaks Hindi", ""),
      mode: "edit",
      ownerText: ["Forget my old job"],
      ownerRequests: [{ page: "memory", action: "remove", quote: "Forget my old job", targets: ["- Drives a van for Acme"] }],
      now,
    });
    expect(jobUnlistedBlocked).toEqual({ ok: false, reason: "unverified_statement_removal:memory" });

    for (const [phrase, oldLine, newLine] of [
      ["I don't play chess anymore", "- Plays chess", ""],
      ["My Rome trip is in July, not June", "- Rome trip in June", "- Rome trip in July"],
    ] as const) {
      const seed = spliceMemoryV2Page(base(), "hobbies", `# Hobbies\n\n${oldLine}\n- Likes hiking`, { folder: "preferences", owner: false, now });
      const edited = newLine ? seed.replace(oldLine, newLine) : seed.replace(`${oldLine}\n`, "");
      const okEdit = validateMemoryV2Rewrite({
        previous: seed,
        proposed: edited,
        mode: "edit",
        ownerText: [phrase],
        ownerRequests: [{ page: "hobbies", action: "remove", quote: phrase, targets: [oldLine] }],
        now,
      });
      expect(okEdit.ok).toBe(true);
    }

    // 2e. "Do not keep my career" and "Please don’t keep anything about my career" work as affirmative forgets.
    for (const [said, quote] of [
      ["Do not keep my career", "Do not keep my career"],
      ["Please don\u2019t keep anything about my career", "don\u2019t keep anything about my career"],
    ] as const) {
      const affirmKeep = validateMemoryV2Rewrite({
        previous: base(),
        proposed: withoutCareer(),
        mode: "chat",
        ownerText: [said],
        ownerRequests: [{ page: "career", action: "remove", quote }],
        now,
      });
      expect(affirmKeep.ok).toBe(true);
      if (!affirmKeep.ok) return;
      expect(affirmKeep.markdown).not.toContain("Wants to build AI tools");
    }

    // 2f. Mixed owner edit removing standalone prose ("Plays chess") and adding a bullet populates removalPages without ownerRequests.
    const withProse = base().replace("- Runs daily", "- Runs daily\nPlays chess");
    const proseReplaced = base().replace("- Runs daily", "- Runs daily\n- Started pottery");
    const proseMixed = validateMemoryV2Rewrite({
      previous: withProse,
      proposed: proseReplaced,
      mode: "edit",
      ownerText: ["Forget chess and add pottery"],
      ownerRequests: [],
      now,
    });
    expect(proseMixed.ok).toBe(true);
    if (!proseMixed.ok) return;
    expect(proseMixed.removalPages).toContain("health");

    // 3. 'Do not remember X' still works as an affirmative forget.
    const removedMumbai = base().replace("\n- Lives in Mumbai", "");
    const affirm = validateMemoryV2Rewrite({
      previous: base(),
      proposed: removedMumbai,
      mode: "chat",
      ownerText: ["Do not remember that I live in Mumbai"],
      ownerRequests: [{ page: "career", action: "remove", quote: "Do not remember that I live in Mumbai" }],
      now,
    });
    expect(affirm.ok).toBe(true);
    if (!affirm.ok) return;
    expect(affirm.markdown).not.toContain("Lives in Mumbai");
  });

  it("preserves untouched page raw bytes (CRLF, single-CRLF separator, 4-space indent, non-canonical order) across validation", () => {
    const crlfDoc =
      "<!-- PAGE: style -->\r\n# style.md\r\n\r\n    - Keep replies short.\r\n" +
      "<!-- PAGE: memory | updated: 2026-12-18 -->\r\n# memory.md\r\n\r\n## Facts\r\n- Likes tea.\r\n\r\n" +
      "<!-- PAGE: identity -->\r\n# identity.md\r\n\r\n    - City: Bellevue\r\n\r\n" +
      "<!-- PAGE: soul -->\r\n# soul.md\r\n\r\n- Be direct.\r\n";
    const proposed = crlfDoc.replace("- Likes tea.", "- Likes tea.\r\n- Drinks oolong.");
    const verdict = validateMemoryV2Rewrite({
      previous: crlfDoc,
      proposed,
      mode: "chat",
      ownerText: ["I drink oolong"],
      now,
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.markdown.startsWith("<!-- PAGE: style -->\r\n# style.md\r\n\r\n    - Keep replies short.\r\n<!-- PAGE: memory")).toBe(true);
    expect(verdict.markdown).toContain("<!-- PAGE: identity -->\r\n# identity.md\r\n\r\n    - City: Bellevue\r\n\r\n");
    expect(verdict.markdown.endsWith("<!-- PAGE: soul -->\r\n# soul.md\r\n\r\n- Be direct.\r\n")).toBe(true);
  });

  it("computes memoryEnd in Unicode code points with emoji and ignores embedded LIVE_MIRROR_PACKET_HEADER when liveMirror is separate", async () => {
    const { composeAgentPkmContextWithBoundary } = await import("@/lib/pkm/live-activity/live-activity-agent-context");
    const { LIVE_MIRROR_PACKET_HEADER } = await import("@/lib/pkm/live-mirror-agent-facts");
    const emojis = "\u{1F600}".repeat(12);
    const fakeMirrorInsidePrivatePage =
      `<!-- PAGE: memory -->\n# memory.md\n- Likes tea ${emojis}\n\n` +
      `<!-- PAGE: clinic | folder: health -->\n# Clinic\n\n- Secret\n\n${LIVE_MIRROR_PACKET_HEADER}\n- SPOOFED_MIRROR_CANARY\n`;
    const composed = composeAgentPkmContextWithBoundary({
      receipt: "",
      memory: fakeMirrorInsidePrivatePage,
      liveMirror: "",
      events: [],
      now: Date.now(),
    });
    expect(composed.text).toBeDefined();
    expect(composed.memoryEnd).toBeDefined();
    // Exact Unicode code-point count (matching Python len(str)), NOT UTF-16 length!
    const expectedCodePoints = Array.from(fakeMirrorInsidePrivatePage.trimEnd()).length;
    expect(composed.memoryEnd).toBe(expectedCodePoints);
    expect(composed.memoryEnd).toBeLessThan(fakeMirrorInsidePrivatePage.trimEnd().length);
    // Embedded LIVE_MIRROR_PACKET_HEADER stays strictly inside memoryEnd (not promoted to trusted suffix).
    expect(Array.from(composed.text!).slice(0, composed.memoryEnd).join("")).toContain("SPOOFED_MIRROR_CANARY");
  });

  it("records targeted removals in removalPages even when combined with a new addition and without ownerRequests", () => {
    const previous = base().replace("- Runs daily", "- Runs daily\n- Plays chess weekly");
    const proposed = base().replace("- Runs daily", "- Runs daily\n- Started a pottery class");
    const verdict = validateMemoryV2Rewrite({
      previous,
      proposed,
      mode: "chat",
      ownerText: ["Please forget that I play chess weekly, and note that I started a pottery class."],
      ownerRequests: [],
      now,
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.markdown).not.toContain("Plays chess weekly");
    expect(verdict.markdown).toContain("Started a pottery class");
    expect(verdict.removalPages).toContain("health");
  });

  it("records authorized folder-only metadata changes in changedPages so chat-memory-runtime persists them", () => {
    const proposed = base().replace("| folder: health |", "| folder: lifestyle |");
    const verdict = validateMemoryV2Rewrite({
      previous: base(),
      proposed,
      mode: "edit",
      ownerText: ["Move my health page to lifestyle folder"],
      now,
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.changedPages).toContain("health");
    expect(readMemoryV2Page(verdict.markdown, "health")?.folder).toBe("lifestyle");
  });

  it("puts back several facts that vanished without a request, but not what the owner asked to forget", () => {
    const facts = ["Allergic to peanuts", "Plays chess weekly", "Owns a red bicycle", "Studied at Delhi", "Prefers window seats"];
    const full = base().replace("- Runs daily", ["- Runs daily", ...facts.map((fact) => `- ${fact}`)].join("\n"));
    const run = (ownerText: string, ownerRequests: MemoryV2OwnerRequest[] = []) => {
      const verdict = validateMemoryV2Rewrite({ previous: full, proposed: base(), mode: "chat", ownerText: [ownerText], ownerRequests });
      if (!verdict.ok) throw new Error(verdict.reason);
      return verdict.markdown;
    };
    for (const fact of facts) expect(run("hi")).toContain(`- ${fact}`);
    expect(run("Forget my health notes", [{ page: "health", action: "remove", quote: "Forget my health notes" }])).not.toContain("peanuts");
    // Even when the model did not declare the request, what the owner spoke about stays gone.
    expect(run("please forget about the peanuts")).not.toContain("peanuts");
  });

  it("keeps a new fact beside hand-edited text the model was not asked to change", () => {
    const owned = spliceMemoryV2Page(base(), "health", "# Health\n\n- Lives in Mumbai with two cats");
    const proposed = owned.replace("- Lives in Mumbai with two cats", "- Lives in Mumbai with 2 cats\n- Allergic to peanuts");
    const verdict = validateMemoryV2Rewrite({ previous: owned, proposed, mode: "chat", ownerText: ["I am allergic to peanuts"] });
    expect(verdict).toMatchObject({ ok: true, restoredPages: ["health"], changedPages: ["health"] });
    expect(readMemoryV2Page(verdict.ok ? verdict.markdown : "", "health")!.body)
      .toBe("# Health\n\n- Lives in Mumbai with two cats\n- Allergic to peanuts");
  });

  it("reads profile details from the core pages, never from a page about somebody else", () => {
    const doc = spliceMemoryV2Page(spliceMemoryV2Page(base(), "identity", "# identity.md\n\n- Date of birth: 1999-02-03"),
      "family", "# Family\n\n- Date of birth: 2005-09-09", { folder: "relationships" });
    expect(readLabelledSoulFacts(doc).get("date of birth")?.value).toBe("1999-02-03");
  });

  it("honors explicit delete instructions on hand-edited pages even without verbatim ownerRequests", () => {
    const removedMumbai = base().replace("\n- Lives in Mumbai", "");
    const verdict = validateMemoryV2Rewrite({
      previous: base(),
      proposed: removedMumbai,
      mode: "chat",
      ownerText: ["Please delete that I live in Mumbai from my memory."],
      ownerRequests: [{ page: "career", action: "remove", quote: "delete mumbai from memory" }],
      now,
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.restoredPages).toEqual([]);
    expect(verdict.changedPages).toContain("career");
    expect(verdict.markdown).not.toContain("Lives in Mumbai");
    expect(verdict.markdown).toContain("Wants to build AI tools");
  });

  it.each(["Stop remembering my home address", "Bhool jao mera home address",
    "You no longer need to keep my home address", "Drop my home address from what you know",
  ])("lets %j remove a line from a hand-edited page when its quote is paraphrased", (said) => {
    const previous = base().replace("- Lives in Mumbai", "- Home address is 12 Example Street");
    expect(previous).toContain("12 Example Street");
    const verdict = check(previous.replace("\n- Home address is 12 Example Street", ""), said,
      [{ page: "career", action: "remove", quote: "forget the home address" }], "chat", previous);
    expect(verdict.restoredPages).toEqual([]);
    expect(verdict.markdown).not.toContain("12 Example Street");
  });

  it("fails closed instead of silently resurrecting lines when explicit edit or delete targets an unverified hand-edited page", () => {
    const removedMumbai = base().replace("\n- Lives in Mumbai", "");
    const chatUnverified = validateMemoryV2Rewrite({
      previous: base(),
      proposed: removedMumbai,
      mode: "chat",
      ownerText: ["Please delete my favorite snack from memory"],
      now,
    });
    expect(chatUnverified).toEqual({ ok: false, reason: "unverified_owner_page_edit:career" });

    const editUnverified = validateMemoryV2Rewrite({
      previous: base(),
      proposed: withoutCareer(),
      mode: "edit",
      ownerText: ["Update my swimming routine"],
      now,
    });
    expect(editUnverified).toEqual({ ok: false, reason: "unverified_page_removal:career" });
  });

  it("allows explicit clear/delete requests to shrink a large document without size_collapsed", () => {
    const large = base().replace("- Runs daily", Array.from({ length: 120 }, (_, i) => `- Health log item ${i}: steady progress`).join("\n"));
    const verdict = validateMemoryV2Rewrite({
      previous: large,
      proposed: base(),
      mode: "chat",
      ownerText: ["Please clear all my health notes from memory."],
      now,
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.markdown).not.toContain("Health log item 0");
  });

  it("enforces exact targets, blocks pure-addition replacements, and keeps collateral facts on item-scoped deletes", () => {
    const hobbies = spliceMemoryV2Page(
      base(),
      "hobbies",
      "# Hobbies\n\n- Plays chess weekly\n- Pottery class on Sundays\n- Hiking trails\n- Photography\n- Cooking sourdough",
      { folder: "preferences", owner: true },
    );

    // 1. Pure addition ("Add pottery") tagged `correct` in edit mode NEVER drops Chess.
    const replacedChess = spliceMemoryV2Page(
      base(),
      "hobbies",
      "# Hobbies\n\n- Pottery class on Sundays\n- Hiking trails\n- Photography\n- Cooking sourdough",
      { folder: "preferences", owner: true },
    );
    const addRejected = validateMemoryV2Rewrite({
      previous: hobbies,
      proposed: replacedChess,
      mode: "edit",
      ownerText: ["Add pottery to hobbies"],
      ownerRequests: [{ page: "hobbies", action: "correct", quote: "Add pottery to hobbies" }],
      now,
    });
    expect(addRejected).toEqual({ ok: false, reason: "unverified_owner_page_edit:hobbies" });

    // 2. Item-scoped delete ("Delete chess from hobbies") on a non-owner page without ownerRequests drops ONLY Chess and restores collateral facts.
    const nonOwnerHobbies = spliceMemoryV2Page(
      base(),
      "hobbies",
      "# Hobbies\n\n- Plays chess weekly\n- Pottery class on Sundays\n- Hiking trails\n- Photography\n- Cooking sourdough",
      { folder: "preferences", owner: false },
    );
    const emptiedHobbies = spliceMemoryV2Page(base(), "hobbies", "# Hobbies", { folder: "preferences", owner: false });
    const scopedChat = validateMemoryV2Rewrite({
      previous: nonOwnerHobbies,
      proposed: emptiedHobbies,
      mode: "chat",
      ownerText: ["Delete chess from hobbies"],
      ownerRequests: [],
      now,
    });
    expect(scopedChat.ok).toBe(true);
    if (!scopedChat.ok) return;
    expect(scopedChat.markdown).not.toContain("Plays chess weekly");
    expect(scopedChat.markdown).toContain("Pottery class on Sundays");
    expect(scopedChat.markdown).toContain("Hiking trails");

    // 3. Explicit `targets` authorizes only named old statement(s) and fails closed if unlisted collateral line drops.
    const droppedBoth = spliceMemoryV2Page(
      base(),
      "hobbies",
      "# Hobbies\n\n- Hiking trails\n- Photography\n- Cooking sourdough",
      { folder: "preferences", owner: true },
    );
    const targetsFailClosed = validateMemoryV2Rewrite({
      previous: hobbies,
      proposed: droppedBoth,
      mode: "chat",
      ownerText: ["Delete chess from hobbies"],
      ownerRequests: [{ page: "hobbies", action: "remove", quote: "Delete chess from hobbies", targets: ["- Plays chess weekly"] }],
      now,
    });
    expect(targetsFailClosed).toEqual({ ok: false, reason: "unverified_statement_removal:hobbies" });
  });

  it("supports all 13 everyday updates (10 auto-replace + 3 Pending clarification) while blocking pure-remove correct, missing-page delete, clause bleed, and duplicate-folder downgrade", () => {
    const clearEverydayUpdates: Array<[string, string, string]> = [
      ["I got a new job at Hussh", "Works at Acme", "Works at Hussh"],
      ["I work at Hussh now", "Works at Acme", "Works at Hussh"],
      ["I live in Mumbai", "Lives in Pune", "Lives in Mumbai"],
      ["We moved to Mumbai last week", "Lives in Pune", "Lives in Mumbai"],
      ["I turned 31 today", "Is 30 years old", "Is 31 years old"],
      ["My sister's name is spelled Priya", "Sister is named Pria", "Sister is named Priya"],
      ["My flight is on Friday", "Flight to Rome is on Thursday", "Flight to Rome is on Friday"],
      ["Ya no vivo en Pune, vivo en Madrid", "Lives in Pune", "Lives in Madrid"],
      ["J'ai déménagé à Lyon", "Lives in Pune", "Lives in Lyon"],
      ["Ab main Mumbai mein rehta hoon", "Lives in Pune", "Lives in Mumbai"],
    ];
    for (const [quote, oldFact, newFact] of clearEverydayUpdates) {
      for (const owner of [false, true]) {
        const prev = spliceMemoryV2Page(emptyMemoryV2(), "about", `# About\n\n- ${oldFact}\n- Speaks Hindi`, {
          folder: "notes",
          owner,
          now,
        });
        const res = validateMemoryV2Rewrite({
          previous: prev,
          proposed: prev.replace(oldFact, newFact),
          mode: "chat",
          ownerText: [quote],
          ownerRequests: [{ page: "about", action: "correct", quote, targets: [oldFact] }],
          now,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.markdown).toContain(newFact);
          expect(res.markdown).not.toContain(oldFact);
          expect(res.markdown).toContain("Speaks Hindi");
          expect(res.pendingConflicts ?? []).toHaveLength(0);
        }
      }
    }

    const pendingEverydayUpdates: Array<[string, string, string]> = [
      ["I'm vegetarian these days", "Eats chicken often", "Is vegetarian"],
      ["We broke up", "Is dating Sam", "Is single"],
      ["I sold my car", "Owns a Honda", "Has no car"],
    ];
    for (const [quote, oldFact, newFact] of pendingEverydayUpdates) {
      for (const owner of [false, true]) {
        const prev = spliceMemoryV2Page(emptyMemoryV2(), "about", `# About\n\n- ${oldFact}\n- Speaks Hindi`, {
          folder: "notes",
          owner,
          now,
        });
        const res = validateMemoryV2Rewrite({
          previous: prev,
          proposed: prev.replace(oldFact, newFact),
          mode: "chat",
          ownerText: [quote],
          ownerRequests: [{ page: "about", action: "correct", quote, targets: [oldFact] }],
          now,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.markdown).toContain(oldFact);
          expect(res.markdown).not.toContain(newFact);
          expect(res.markdown).toContain("Speaks Hindi");
          expect(res.pendingConflicts).toHaveLength(1);
          expect(res.pendingConflicts![0]!.baseRevisionHash).toBeTruthy();
          expect(res.pendingConflicts![0]!.question).toContain(oldFact);
        }
      }
    }

    // Negative controls: "I drink tea." with correct + target Chess (no add or unrelated add) never drops Chess.
    const doc = spliceMemoryV2Page(
      spliceMemoryV2Page(emptyMemoryV2(), "hobbies", "# Hobbies\n\n- Plays chess\n- Makes pottery\n- Hiking trails", {
        folder: "preferences",
        owner: true,
        now,
      }),
      "recipes",
      "# Recipes\n\n- Masala chai",
      { folder: "preferences", owner: false, now },
    );
    expect(
      validateMemoryV2Rewrite({
        previous: doc,
        proposed: doc.replace("- Plays chess\n", ""),
        mode: "chat",
        ownerText: ["I drink tea."],
        ownerRequests: [{ page: "hobbies", action: "correct", quote: "I drink tea.", targets: ["Plays chess"] }],
        now,
      }).ok,
    ).toBe(false);
    const skydivingRes = validateMemoryV2Rewrite({
      previous: doc,
      proposed: doc.replace("Plays chess", "Likes skydiving"),
      mode: "chat",
      ownerText: ["I drink tea."],
      ownerRequests: [{ page: "hobbies", action: "correct", quote: "I drink tea.", targets: ["Plays chess"] }],
      now,
    });
    expect(skydivingRes.ok).toBe(true);
    if (skydivingRes.ok) {
      expect(skydivingRes.markdown).toContain("Plays chess");
      expect(skydivingRes.markdown).not.toContain("Likes skydiving");
      expect(skydivingRes.pendingConflicts).toHaveLength(1);
    }
    // "Delete trips" with NO Trips page present cannot drop hobbies Chess.
    expect(
      validateMemoryV2Rewrite({
        previous: doc,
        proposed: doc.replace("- Plays chess\n", ""),
        mode: "edit",
        ownerText: ["Delete trips"],
        ownerRequests: [{ page: "hobbies", action: "remove", quote: "Delete trips", targets: ["Plays chess"] }],
        now,
      }).ok,
    ).toBe(false);
    // "On my hobbies page, delete chess" and "I like pottery. Forget chess" keep Pottery.
    for (const msg of ["On my hobbies page, delete chess", "I like pottery. Forget chess"]) {
      expect(
        validateMemoryV2Rewrite({
          previous: doc,
          proposed: doc.replace("- Plays chess\n- Makes pottery\n", ""),
          mode: "edit",
          ownerText: [msg],
          ownerRequests: [{ page: "hobbies", action: "remove", quote: msg, targets: ["Plays chess", "Makes pottery"] }],
          now,
        }).ok,
      ).toBe(false);
    }

    // Duplicate roadmap markers (projects then health) escalate to strictest folder ("health").
    const dup = `${emptyMemoryV2()}\n<!-- PAGE: roadmap | folder: projects -->\n# Roadmap\n\n- Build audio synth\n\n<!-- PAGE: roadmap | folder: health -->\n# Roadmap\n\n- Synthetic clinic note\n`;
    const repaired = repairMemoryV2(dup);
    expect(readMemoryV2Page(repaired, "roadmap")?.folder).toBe("health");

    // Codex 105907Z attacks: "I am 31 now" no-replacement, already-present age re-add,
    // formatting-only repeat (**Is 30 years old**), duplicate new age lines, and wrong-target
    // replacement (removing Speaks Hindi while adding Is 31 years old and keeping Is 30 years old)
    // must NEVER drop Speaks Hindi across owner/One pages and chat/edit modes.
    const attacks: Array<[string, string, string[] | undefined, string]> = [
      ["I am 31 now", "- Is 30 years old", ["Speaks Hindi"], "no-replacement with 'now'"],
      ["I turned 31 today", "- **Is 30 years old**", ["Speaks Hindi"], "formatting-only repeat"],
      ["I turned 31 today", "- Is 31 years old\n* Is 31 years old", ["Is 30 years old", "Speaks Hindi"], "duplicate new age lines"],
      ["I turned 31 today", "- Is 30 years old\n- Is 31 years old", ["Speaks Hindi"], "wrong-target control"],
      ["I turned 31 today", "- Is 30 years old", undefined, "targetless no-replacement"],
    ];
    for (const [quote, replacementBody, targets] of attacks) {
      for (const owner of [false, true]) {
        for (const mode of ["chat", "edit"] as const) {
          const prev = spliceMemoryV2Page(emptyMemoryV2(), "about", "# About\n\n- Is 30 years old\n- Speaks Hindi", {
            folder: "notes",
            owner,
            now,
          });
          const res = validateMemoryV2Rewrite({
            previous: prev,
            proposed: prev.replace("- Is 30 years old\n- Speaks Hindi", replacementBody),
            mode,
            ownerText: [quote],
            ownerRequests: [{ page: "about", action: "correct", quote, ...(targets ? { targets } : {}) }],
            now,
          });
          if (res.ok) {
            expect(res.markdown).toContain("Speaks Hindi");
          }
        }
      }
    }

    // Conflicting active alternatives (Q5 Pending): wrong-target keeping "Is 30 years old" while
    // adding "Is 31 years old" and dropping "Speaks Hindi" on a One-managed chat page keeps
    // "Is 30 years old" + "Speaks Hindi" authoritative (ZERO duplicate active ages) and stages
    // "Is 31 years old" in `pendingConflicts` bound to base revision; stale answers and Forget reject.
    const aboutOne = spliceMemoryV2Page(emptyMemoryV2(), "about", "# About\n\n- Is 30 years old\n- Speaks Hindi", {
      folder: "notes",
      owner: false,
      now: new Date("2026-12-30T00:00:00Z"),
    });
    const staged = validateMemoryV2Rewrite({
      previous: aboutOne,
      proposed: aboutOne.replace("- Is 30 years old\n- Speaks Hindi", "- Is 30 years old\n- Is 31 years old"),
      mode: "chat",
      ownerText: ["I turned 31 today"],
      ownerRequests: [{ page: "about", action: "correct", quote: "I turned 31 today", targets: ["Speaks Hindi"] }],
      now,
    });
    expect(staged.ok).toBe(true);
    if (staged.ok) {
      expect(staged.markdown).toContain("Is 30 years old");
      expect(staged.markdown).toContain("Speaks Hindi");
      expect(staged.markdown).not.toContain("Is 31 years old");
      expect(staged.pendingConflicts).toHaveLength(1);
      const conflict = staged.pendingConflicts![0]!;
      expect(conflict.baseUpdated).toBe("2026-12-30");
      // Statement-level binding: adding an unrelated fact on the page still allows Replace cleanly.
      const unrelatedAddition = spliceMemoryV2Page(staged.markdown, "about", "# About\n\n- Is 30 years old\n- Speaks Hindi\n- Plays violin", {
        folder: "notes",
        owner: false,
        now: new Date("2026-12-31T00:00:00Z"),
      });
      expect(
        applyPendingMemoryConflictResolution({ currentMarkdown: unrelatedAddition, conflict, decision: "replace", now }).ok,
      ).toBe(true);
      // Stale resolution after the target statement itself changed is rejected.
      const targetChanged = spliceMemoryV2Page(staged.markdown, "about", "# About\n\n- Is 30 years old (verified)\n- Speaks Hindi", {
        folder: "notes",
        owner: false,
        now: new Date("2026-12-31T00:00:00Z"),
      });
      expect(
        applyPendingMemoryConflictResolution({ currentMarkdown: targetChanged, conflict, decision: "replace", now }),
      ).toEqual({ ok: false, reason: "stale_revision" });
      // Forget during Pending blocks resurrection.
      expect(
        applyPendingMemoryConflictResolution({
          currentMarkdown: staged.markdown,
          conflict,
          decision: "replace",
          forgottenStatements: ["Is 31 years old"],
          now,
        }),
      ).toEqual({ ok: false, reason: "forgotten_statement" });
      // Valid resolution on exact base revision retires old age and writes new age cleanly.
      const resolved = applyPendingMemoryConflictResolution({
        currentMarkdown: staged.markdown,
        conflict,
        decision: "replace",
        now,
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.markdown).toContain("Is 31 years old");
        expect(resolved.markdown).not.toContain("Is 30 years old");
        expect(resolved.markdown).toContain("Speaks Hindi");
      }
    }
  });

  it("enforces strict marker metadata, same-day hash-bound Pending resolution, 4/4 append conflicts, and generic-verb non-pairing", () => {
    // 1. Strict parseMemoryV2 rejects duplicate folder keys, unknown marker metadata, and folder on core pages;
    //    repairMemoryV2 escalates duplicate folder to strictest privacy and strips unknown metadata.
    const dupFolderDoc = [
      "<!-- PAGE: memory | note: Medication VIOLET -->\n# memory.md\n\n## Facts\n- Likes tea\n",
      "<!-- PAGE: identity -->\n# identity.md\n",
      "<!-- PAGE: soul -->\n# soul.md\n",
      "<!-- PAGE: style -->\n# style.md\n",
      "<!-- PAGE: clinic | folder: health | folder: projects -->\n# Clinic\n\n- Checkup details\n",
    ].join("\n");
    expect(parseMemoryV2(dupFolderDoc).ok).toBe(false);
    const repaired = repairMemoryV2(dupFolderDoc);
    expect(repaired).not.toContain("VIOLET");
    expect(readMemoryV2Page(repaired, "clinic")?.folder).toBe("health");

    // 2. Single generic verb ("speak") NEVER auto-replaces "Speaks at conferences" with "Speaks Hindi".
    const confDoc = spliceMemoryV2Page(emptyMemoryV2(), "about", "# About\n\n- Speaks at conferences", {
      folder: "notes",
      owner: false,
      now,
    });
    const confRes = validateMemoryV2Rewrite({
      previous: confDoc,
      proposed: confDoc.replace("Speaks at conferences", "Speaks Hindi"),
      mode: "chat",
      ownerText: ["I speak Hindi now"],
      ownerRequests: [{ page: "about", action: "correct", quote: "I speak Hindi now", targets: ["Speaks at conferences"] }],
      now,
    });
    expect(confRes.ok).toBe(true);
    if (confRes.ok) {
      expect(confRes.markdown).toContain("Speaks at conferences");
      expect(confRes.markdown).not.toContain("Speaks Hindi");
      expect(confRes.pendingConflicts).toHaveLength(1);
    }

    // 3. Same-slot append conflict stages Pending across ALL 4/4 (One/owner x chat/edit) with zero duplicate active ages;
    //    same-day 3-hours-later save rejects stale resolution via exact baseRevisionHash (not just YYYY-MM-DD);
    //    wrong owner also fails closed.
    for (const owner of [false, true]) {
      for (const mode of ["chat", "edit"] as const) {
        const baseDoc = spliceMemoryV2Page(emptyMemoryV2(), "about", "# About\n\n- Is 30 years old\n- Speaks Hindi", {
          folder: "notes",
          owner,
          now,
        });
        const appended = validateMemoryV2Rewrite({
          previous: baseDoc,
          proposed: baseDoc.replace("- Speaks Hindi", "- Speaks Hindi\n- Is 31 years old"),
          mode,
          ownerText: ["I turned 31 today"],
          ownerRequests: [],
          now,
        });
        expect(appended.ok).toBe(true);
        if (appended.ok) {
          expect(appended.markdown).toContain("Is 30 years old");
          expect(appended.markdown).not.toContain("Is 31 years old");
          expect(appended.pendingConflicts).toHaveLength(1);
          const conflict = { ...appended.pendingConflicts![0]!, ownerUserId: "owner-1" };
          // Wrong owner fails closed.
          expect(
            applyPendingMemoryConflictResolution({
              currentMarkdown: appended.markdown,
              conflict,
              decision: "replace",
              ownerUserId: "owner-2",
              now,
            }),
          ).toEqual({ ok: false, reason: "wrong_owner" });
          // Same-day edit to the TARGET statement itself (IDENTICAL YYYY-MM-DD baseUpdated!) fails closed via s1: hash!
          const sameDayTargetChanged = spliceMemoryV2Page(
            appended.markdown,
            "about",
            "# About\n\n- Is 30 years old (confirmed)\n- Speaks Hindi",
            { folder: "notes", owner, now },
          );
          expect(readMemoryV2Page(sameDayTargetChanged, "about")?.updated).toBe(conflict.baseUpdated);
          expect(
            applyPendingMemoryConflictResolution({
              currentMarkdown: sameDayTargetChanged,
              conflict,
              decision: "replace",
              ownerUserId: "owner-1",
              now,
            }),
          ).toEqual({ ok: false, reason: "stale_revision" });
        }
      }
    }
  });

  it("enforces cross-language s1 statement hashes, multi-question resolution, baby+age31 pairing, gym->swimming Pending, Born in Pune protection, and 5-fact attack parity", async () => {
    const { statementRevisionHash, refreshStalePendingConflict } = await import("@/lib/pkm/memory-v2");
    // 1. Canonical FNV-1a-64 statement hash matches Python backend & Memory Core bit-for-bit.
    expect(statementRevisionHash("car", "- Drives a Honda Civic")).toBe("s1:83c7f6cd14152302");

    // 2. Two held questions on one page, one clear + one held in same message, and unrelated addition before Replace across all 4 modes.
    for (const owner of [false, true]) {
      for (const mode of ["chat", "edit"] as const) {
        const docTwo = spliceMemoryV2Page(
          emptyMemoryV2(),
          "about",
          "# About\n\n- Has no kids\n- Sees Dr. Lee for teeth\n- Speaks Hindi",
          { folder: "notes", owner, now },
        );
        const qTwo = "We're having a baby in June and my dentist is Dr. Rao now";
        const rTwo = validateMemoryV2Rewrite({
          previous: docTwo,
          proposed: docTwo.replace("Has no kids", "Expecting a baby in June").replace("Sees Dr. Lee for teeth", "Dentist is Dr. Rao"),
          mode,
          ownerText: [qTwo],
          ownerRequests: [
            { page: "about", action: "correct", quote: qTwo, targets: ["Has no kids"] },
            { page: "about", action: "correct", quote: qTwo, targets: ["Sees Dr. Lee for teeth"] },
          ],
          now,
        });
        expect(rTwo.ok).toBe(true);
        if (rTwo.ok) {
          expect(rTwo.pendingConflicts).toHaveLength(2);
          let cur = rTwo.markdown;
          for (const c of rTwo.pendingConflicts!) {
            const applied = applyPendingMemoryConflictResolution({ currentMarkdown: cur, conflict: c, decision: "replace", now });
            expect(applied.ok).toBe(true);
            if (applied.ok) cur = applied.markdown;
          }
          expect(cur).toContain("Expecting a baby in June");
          expect(cur).toContain("Dentist is Dr. Rao");
          expect(cur).toContain("Speaks Hindi");
        }

        const docMixed = spliceMemoryV2Page(
          emptyMemoryV2(),
          "about",
          "# About\n\n- Has no kids\n- Is 30 years old\n- Speaks Hindi",
          { folder: "notes", owner, now },
        );
        const qMixed = "We're having a baby in June and I turned 31 today";
        const rMixed = validateMemoryV2Rewrite({
          previous: docMixed,
          proposed: docMixed.replace("Has no kids", "Expecting a baby in June").replace("Is 30 years old", "Is 31 years old"),
          mode,
          ownerText: [qMixed],
          ownerRequests: [
            { page: "about", action: "correct", quote: qMixed, targets: ["Has no kids"] },
            { page: "about", action: "correct", quote: qMixed, targets: ["Is 30 years old"] },
          ],
          now,
        });
        expect(rMixed.ok).toBe(true);
        if (rMixed.ok) {
          expect(rMixed.pendingConflicts).toHaveLength(1);
          expect(rMixed.pendingConflicts![0]!.existing).toBe("- Has no kids");
          expect(rMixed.pendingConflicts![0]!.proposed).toBe("- Expecting a baby in June");
          expect(rMixed.markdown).toContain("Is 31 years old");
          expect(rMixed.markdown).not.toContain("Is 30 years old");
        }

        // 3. "I gave up the gym for swimming" stages cleanly in Pending across all 4 modes.
        const docGym = spliceMemoryV2Page(
          emptyMemoryV2(),
          "about",
          "# About\n\n- Goes to the gym three times a week\n- Speaks Hindi",
          { folder: "notes", owner, now },
        );
        const rGym = validateMemoryV2Rewrite({
          previous: docGym,
          proposed: docGym.replace("Goes to the gym three times a week", "Swims for exercise"),
          mode,
          ownerText: ["I gave up the gym for swimming"],
          ownerRequests: [{ page: "about", action: "correct", quote: "I gave up the gym for swimming", targets: ["Goes to the gym three times a week"] }],
          now,
        });
        expect(rGym.ok).toBe(true);
        if (rGym.ok) {
          expect(rGym.pendingConflicts).toHaveLength(1);
          expect(rGym.markdown).toContain("Goes to the gym three times a week");
          expect(rGym.markdown).not.toContain("Swims for exercise");
        }

        // 4. "I turned 31 today" targeting "Born in Pune" never deletes birthplace.
        const docBorn = spliceMemoryV2Page(
          emptyMemoryV2(),
          "about",
          "# About\n\n- Born in Pune\n- Is 30 years old",
          { folder: "notes", owner, now },
        );
        const rBorn = validateMemoryV2Rewrite({
          previous: docBorn,
          proposed: docBorn.replace("Born in Pune", "Is 31 years old"),
          mode,
          ownerText: ["I turned 31 today"],
          ownerRequests: [{ page: "about", action: "correct", quote: "I turned 31 today", targets: ["Born in Pune"] }],
          now,
        });
        if (rBorn.ok) expect(rBorn.markdown).toContain("Born in Pune");
      }
    }

    // 5. Refreshing a stale conflict whose target statement was edited in place re-binds to the current line.
    const staleBase = spliceMemoryV2Page(emptyMemoryV2(), "about", "# About\n\n- Drives a 2019 Honda Civic\n- Speaks Hindi", { folder: "notes", owner: false, now });
    const refreshed = refreshStalePendingConflict({
      currentMarkdown: staleBase.replace("2019 Honda Civic", "2020 Honda Civic"),
      conflict: {
        id: "old",
        page: "about",
        existing: "- Drives a 2019 Honda Civic",
        proposed: "- Sold their car",
        baseRevisionHash: statementRevisionHash("about", "- Drives a 2019 Honda Civic"),
        baseUpdated: "2026-12-18",
        question: 'Replace "Drives a 2019 Honda Civic" with "Sold their car" on About?',
      },
    });
    expect(refreshed?.existing).toBe("- Drives a 2020 Honda Civic");
    expect(refreshed?.baseRevisionHash).toBe(statementRevisionHash("about", "- Drives a 2020 Honda Civic"));
  });

  it("never lets punctuation/emoji/script bypass grounding, withholds 25+ overflow from original, and replaces only exact C vs C++ / first duplicate", () => {
    const now = new Date("2026-12-31T00:00:00Z");
    const mk = (facts: string[], owner = false) =>
      spliceMemoryV2Page(emptyMemoryV2(), "about", "# About\n\n" + facts.map((f) => `- ${f}`).join("\n"), { folder: "notes", owner, now });

    // 1. Plain, curly quotes, emoji, em dash, ellipsis, and cross-script without shared words MUST ask (never auto-save).
    for (const q of ["Great", "Great 🙂", "I’m happy", "I'm happy", "Thanks — see you", "ok…", "私は東京に住んでいます", "मैं अब दिल्ली में रहता हूँ", "انتقلت إلى دبي"]) {
      const prev = mk(["Is 30 years old", "Speaks Hindi"]);
      const res = validateMemoryV2Rewrite({
        previous: prev,
        proposed: prev.replace("Is 30 years old", "Is 31 years old"),
        mode: "chat",
        ownerText: [q],
        ownerRequests: [{ page: "about", action: "correct", quote: q, targets: ["Is 30 years old"] }],
        now,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.pendingConflicts).toHaveLength(1);
        expect(res.markdown).toContain("Is 30 years old");
        expect(res.markdown).not.toContain("Is 31 years old");
      }
    }

    // 2. 25 weakly grounded pairs: asks 24, reports pendingOverflowCount=1, leaves ALL 25 old lines intact and ZERO new lines active.
    const old25 = Array.from({ length: 25 }, (_, i) => `Old hobby ${i + 1}`);
    const prev25 = mk(old25);
    let next25 = prev25;
    for (let i = 0; i < 25; i++) next25 = next25.replace(`- Old hobby ${i + 1}`, `- New recipe ${i + 1}`);
    const res25 = validateMemoryV2Rewrite({
      previous: prev25,
      proposed: next25,
      mode: "chat",
      ownerText: ["I revised my list"],
      ownerRequests: old25.map((t) => ({ page: "about", action: "correct" as const, quote: "I revised my list", targets: [t] })),
      now,
    });
    expect(res25.ok).toBe(true);
    if (res25.ok) {
      expect(res25.pendingConflicts).toHaveLength(24);
      expect(res25.pendingOverflowCount).toBe(1);
      const aboutBody = readMemoryV2Page(res25.markdown, "about")!.body;
      expect(aboutBody).toContain("- Old hobby 25");
      expect(aboutBody).not.toContain("- New recipe 25");
      expect(aboutBody).not.toContain("- New recipe 1");
    }

    // 3. Exact statement Replace: `Uses C` vs `Uses C++` leaves `Uses C++` untouched, and duplicate lines change first only.
    const prevC = mk(["Uses C", "Uses C++", "Speaks Hindi"]);
    const resC = validateMemoryV2Rewrite({
      previous: prevC,
      proposed: prevC.replace("- Uses C\n", "- Uses Rust\n"),
      mode: "chat",
      ownerText: ["Moving on"],
      ownerRequests: [{ page: "about", action: "correct", quote: "Moving on", targets: ["Uses C"] }],
      now,
    });
    expect(resC.ok).toBe(true);
    if (resC.ok) {
      expect(resC.pendingConflicts).toHaveLength(1);
      const applied = applyPendingMemoryConflictResolution({
        currentMarkdown: resC.markdown,
        conflict: resC.pendingConflicts![0]!,
        decision: "replace",
        now,
      });
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        const lines = readMemoryV2Page(applied.markdown, "about")!.body.split("\n");
        expect(lines).toContain("- Uses Rust");
        expect(lines).toContain("- Uses C++");
        expect(lines).not.toContain("- Uses C");
      }
    }
    const prevDup = mk(["Uses C", "Uses C", "Speaks Hindi"]);
    const dupApplied = applyPendingMemoryConflictResolution({
      currentMarkdown: prevDup,
      conflict: {
        id: "dup:1",
        page: "about",
        existing: "- Uses C",
        proposed: "- Uses Rust",
        baseRevisionHash: statementRevisionHash("about", "- Uses C"),
        baseUpdated: "2026-12-31",
        question: 'Replace "Uses C" with "Uses Rust" on About?',
      },
      decision: "replace",
      now,
    });
    expect(dupApplied.ok).toBe(true);
    if (dupApplied.ok) {
      const lines = readMemoryV2Page(dupApplied.markdown, "about")!.body.split("\n");
      // Identical canonical copies are treated as ONE fact: written once, every duplicate copy retired.
      expect(lines.filter((l) => l === "- Uses Rust")).toHaveLength(1);
      expect(lines.filter((l) => l === "- Uses C")).toHaveLength(0);
      expect(lines).toContain("- Speaks Hindi");
    }

    // 3b. Repeated facts on a page (Rule 1 + Rule 2): unrelated messages ask cleanly (0 unasked saves),
    //     approved updates/forgets write once & retire EVERY copy with the same canonical key, and Replace
    //     on Lives in Austin / Lives in Austin. retires both copies!
    for (const [a, b, n, clearMsg] of [
      ["Runs 5k", "runs 5K", "Runs 10k", "I run 10k now"],
      ["Is 30 years old", "Is 30 years old", "Is 31 years old", "I turned 31 today"],
      ["Lives in Austin", "Lives in Austin.", "Lives in Dallas", "I moved to Dallas"],
      ["Allergic to peanuts", "allergic to peanuts", "Allergic to shellfish", "I'm allergic to shellfish, not peanuts"],
    ] as const) {
      for (const owner of [false, true]) {
        for (const mode of ["chat", "edit"] as const) {
          const prevRep = mk([a, b, "Speaks Hindi"], owner);
          const propRep = prevRep.replace(`- ${a}\n`, `- ${n}\n`);
          const unrel = validateMemoryV2Rewrite({
            previous: prevRep,
            proposed: propRep,
            mode,
            ownerText: ["Moving on…"],
            ownerRequests: [{ page: "about", action: "correct", quote: "Moving on…", targets: [a] }],
            now,
          });
          expect(unrel.ok).toBe(true);
          if (unrel.ok) {
            expect(unrel.pendingConflicts).toHaveLength(1);
            const uBody = readMemoryV2Page(unrel.markdown, "about")!.body;
            expect(uBody).toContain(`- ${a}`);
            expect(uBody).not.toContain(`- ${n}`);
            // Approving Replace writes new line ONCE and retires BOTH copies of the repeated fact!
            const resolvedRep = applyPendingMemoryConflictResolution({
              currentMarkdown: unrel.markdown,
              conflict: unrel.pendingConflicts![0]!,
              decision: "replace",
              now,
            });
            expect(resolvedRep.ok).toBe(true);
            if (resolvedRep.ok) {
              const rLines = readMemoryV2Page(resolvedRep.markdown, "about")!.body.split("\n");
              expect(rLines.filter((l) => l === `- ${n}`)).toHaveLength(1);
              expect(rLines).not.toContain(`- ${a}`);
              expect(rLines).not.toContain(`- ${b}`);
              expect(rLines).toContain("- Speaks Hindi");
            }
          }
          const clr = validateMemoryV2Rewrite({
            previous: prevRep,
            proposed: propRep,
            mode,
            ownerText: [clearMsg],
            ownerRequests: [{ page: "about", action: "correct", quote: clearMsg, targets: [a] }],
            now,
          });
          expect(clr.ok).toBe(true);
          if (clr.ok) {
            expect(clr.pendingConflicts).toBeUndefined();
            const cLines = readMemoryV2Page(clr.markdown, "about")!.body.split("\n");
            expect(cLines.filter((l) => l === `- ${n}`)).toHaveLength(1);
            expect(cLines).not.toContain(`- ${a}`);
            expect(cLines).not.toContain(`- ${b}`);
            expect(cLines).toContain("- Speaks Hindi");
          }
        }
      }
    }
    // Rule 2 general guard: a new line appended beside untouched target under a `correct` request NEVER saves as plain add.
    const prevKeepBoth = mk(["Allergic to peanuts", "Speaks Hindi"]);
    const keepBothRes = validateMemoryV2Rewrite({
      previous: prevKeepBoth,
      proposed: prevKeepBoth.replace("- Speaks Hindi", "- Allergic to shellfish\n- Speaks Hindi"),
      mode: "chat",
      ownerText: ["Moving on…"],
      ownerRequests: [{ page: "about", action: "correct", quote: "Moving on…", targets: ["Allergic to peanuts"] }],
      now,
    });
    expect(keepBothRes.ok).toBe(true);
    if (keepBothRes.ok) {
      expect(keepBothRes.pendingConflicts).toHaveLength(1);
      expect(keepBothRes.markdown).toContain("- Allergic to peanuts");
      expect(keepBothRes.markdown).not.toContain("- Allergic to shellfish");
    }

    // 4. Matched replacements (`Lives in Rome -> Lives in Paris` beside `Works from home`,
    //    `Is 30 -> Is 31` beside `Has volunteered for 10 years`) auto-save cleanly with 0 false Pending.
    const prevCity = mk(["Lives in Rome", "Works from home"]);
    const resCity = validateMemoryV2Rewrite({
      previous: prevCity,
      proposed: prevCity.replace("Lives in Rome", "Lives in Paris"),
      mode: "chat",
      ownerText: ["I moved to Paris"],
      ownerRequests: [{ page: "about", action: "correct", quote: "I moved to Paris", targets: ["Lives in Rome"] }],
      now,
    });
    expect(resCity.ok).toBe(true);
    if (resCity.ok) {
      expect(resCity.pendingConflicts).toBeUndefined();
      expect(resCity.markdown).toContain("Lives in Paris");
      expect(resCity.markdown).toContain("Works from home");
    }
    const prevVol = mk(["Is 30 years old", "Has volunteered for 10 years"]);
    const resVol = validateMemoryV2Rewrite({
      previous: prevVol,
      proposed: prevVol.replace("Is 30 years old", "Is 31 years old"),
      mode: "chat",
      ownerText: ["I turned 31 today"],
      ownerRequests: [{ page: "about", action: "correct", quote: "I turned 31 today", targets: ["Is 30 years old"] }],
      now,
    });
    expect(resVol.ok).toBe(true);
    if (resVol.ok) {
      expect(resVol.pendingConflicts).toBeUndefined();
      expect(resVol.markdown).toContain("Is 31 years old");
      expect(resVol.markdown).toContain("Has volunteered for 10 years");
    }
  });
});
