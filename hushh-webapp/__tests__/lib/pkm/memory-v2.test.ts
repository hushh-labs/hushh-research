import { describe, expect, it } from "vitest";
import {
  emptyMemoryV2, isMemoryV2Blank, isMemoryV2Markdown, parseMemoryV2, readMemoryV2Page, repairMemoryV2,
  spliceMemoryV2Page, validateMemoryV2Rewrite, type MemoryV2OwnerRequest,
} from "@/lib/pkm/memory-v2";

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
const check = (proposed: string, said: string, ownerRequests: MemoryV2OwnerRequest[] = [], mode: "chat" | "edit" | "import" = "chat") => {
  const verdict = validateMemoryV2Rewrite({ previous: base(), proposed, mode, ownerText: [said], ownerRequests, now });
  if (!verdict.ok) throw new Error(verdict.reason);
  return verdict;
};

describe("paged memory format", () => {
  it("round-trips pages and knows a blank document", () => {
    expect(pages(emptyMemoryV2()).map((page) => page.slug)).toEqual(["memory", "identity", "soul"]);
    expect(isMemoryV2Blank(emptyMemoryV2())).toBe(true);
    expect(isMemoryV2Blank(base())).toBe(false);
    expect(readMemoryV2Page(base(), "career")).toMatchObject({ folder: "career", owner: true, updated: "2026-12-18" });
  });

  it("repairs a lost first marker without dropping any text", () => {
    const damaged = base().replace("<!-- PAGE: memory -->\n", "").replace("## Facts", "## Facts\n\n- Likes tea");
    expect(isMemoryV2Markdown(damaged)).toBe(true);
    const repaired = repairMemoryV2(damaged);
    expect(pages(repaired).map((page) => page.slug)).toEqual(["memory", "identity", "soul", "career", "health"]);
    expect(readMemoryV2Page(repaired, "memory")!.body).toContain("- Likes tea");
    expect(repairMemoryV2(repaired)).toBe(repaired);
  });

  it("joins duplicate pages and keeps text under an unreadable marker", () => {
    const repaired = repairMemoryV2("<!-- PAGE: career -->\n- One\n<!-- PAGE: career -->\n- Two\n<!-- PAGE: B@D! -->\n- Three");
    expect(readMemoryV2Page(repaired, "career")!.body).toBe("- One\n\n- Two\n- Three");
  });

  it("never lets one page's text swallow or create another page", () => {
    const edited = spliceMemoryV2Page(base(), "career", "# Career\n\n```\nopen fence\n<!-- PAGE: hacked -->", { now });
    expect(pages(edited).map((page) => page.slug)).toEqual(["memory", "identity", "soul", "career", "health"]);
    expect(readMemoryV2Page(edited, "health")!.body).toContain("Runs daily");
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

  it("rejects unreadable markers, too many pages and a collapsed document", () => {
    const reason = (previous: string, proposed: string) => {
      const verdict = validateMemoryV2Rewrite({ previous, proposed, mode: "chat", ownerText: ["hi"] });
      return verdict.ok ? "ok" : verdict.reason.split(":")[0];
    };
    expect(reason(base(), "just some text")).toBe("unparseable");
    const many = base() + Array.from({ length: 30 }, (_, i) => `<!-- PAGE: p${i} | folder: notes -->\n- x`).join("\n");
    expect(reason(base(), many)).toBe("too_many_pages");
    const long = base().replace("- Runs daily", Array.from({ length: 300 }, (_, i) => `- Health detail number ${i}`).join("\n"));
    expect(reason(long, base())).toBe("size_collapsed");
  });
});
