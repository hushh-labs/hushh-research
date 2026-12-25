import { describe, expect, it } from "vitest";
import {
  emptyMemoryV2, isMemoryV2Blank, isMemoryV2Markdown, parseMemoryV2, readMemoryV2Page, repairMemoryV2,
  spliceMemoryV2Page, validateMemoryV2Rewrite, withStylePageV2, type MemoryV2OwnerRequest,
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

  it("works for a correction in another language", () => {
    const quote = "मैं अब पुणे में रहता हूँ";
    expect(check(changedCareer(), `सुनो, ${quote}।`, [{ page: "career", action: "correct", quote }]).changedPages).toEqual(["career"]);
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

  it("keeps the new facts when the model opens more pages than there is room for", () => {
    const many = base() + Array.from({ length: 30 }, (_, i) => `<!-- PAGE: p${i} | folder: notes -->\n# P${i}\n\n- Topic fact ${i}`).join("\n");
    const verdict = check(many, "hi");
    const parsed = parseMemoryV2(verdict.markdown);
    expect(parsed.ok && parsed.pages.length).toBe(31);
    for (let i = 0; i < 30; i += 1) expect(verdict.markdown).toContain(`- Topic fact ${i}\n`);
    expect(readMemoryV2Page(verdict.markdown, "memory")!.body).toContain("- Topic fact 29");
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
});
