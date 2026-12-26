import { describe, expect, it, vi } from "vitest";
import { emptyMemoryV2, readMemoryV2Page, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { fitMemoryIndex, memoryClaimId, reconcileMemoryV3 } from "@/lib/pkm/memory-v3";

const documentWith = (body: string, owner = false) =>
  spliceMemoryV2Page(emptyMemoryV2(), "memory", body, { owner });
const orientation = (markdown: string) => readMemoryV2Page(markdown, "memory")!.body;

describe("Helium orientation index", () => {
  it("uses a UTF-8 bound offline and preserves duplicate multilingual facts and continuations", () => {
    const fact = "- 東京の家\n  - 🌿";
    const body = ["# memory.md", ...Array(110).fill(fact), "- Most recent"].join("\n");
    const before = documentWith(body);
    const { markdown } = fitMemoryIndex(before);
    expect(new TextEncoder().encode(orientation(markdown)).length).toBeLessThanOrEqual(2000);
    expect(orientation(markdown)).toContain("Most recent");
    expect(orientation(markdown)).toContain("[[more-facts]]");
    expect(readMemoryV2Page(markdown, "more-facts")?.body).toContain(fact);
    expect(markdown.split(fact)).toHaveLength(111);
    expect(fitMemoryIndex(markdown).changedPages).toEqual([]);
  });

  it("counts whole bodies with a supplied tokenizer at the inclusive limit", () => {
    const count = vi.fn((text: string) => Array.from(text).length);
    const body = "- " + "猫".repeat(1998);
    const atLimit = documentWith(body);
    expect(fitMemoryIndex(atLimit, undefined, undefined, count).markdown).toBe(atLimit);
    const overflow = documentWith(["# memory.md", ...Array(500).fill("- 猫猫猫")].join("\n"));
    const { markdown } = fitMemoryIndex(overflow, undefined, undefined, count);
    expect(count).toHaveBeenCalledWith(orientation(markdown));
    expect(count.mock.calls.length).toBeLessThan(20);
    expect(Array.from(orientation(markdown)).length).toBeLessThanOrEqual(2000);
    expect(orientation(markdown).length).toBeGreaterThan(1900);
  });

  it("preserves upload identity and a deleted fact's tombstone across a move", async () => {
    const markdown = documentWith("- Project Atlas\n- " + "語".repeat(800));
    const previous = await reconcileMemoryV3({
      previous: null, previousMarkdown: emptyMemoryV2(), markdown, source: "import",
      upload: { name: "project.md", text: markdown },
    });
    const retired = await memoryClaimId("Retired project");
    const moved = await reconcileMemoryV3({
      previous: { ...previous, tombstones: [retired] }, previousMarkdown: markdown,
      markdown: fitMemoryIndex(markdown).markdown, source: "app",
    });
    expect(moved.claims[await memoryClaimId("Project Atlas")]?.source_id).toMatch(/^wsr_/);
    expect(moved).toEqual({ ...previous, tombstones: [retired] });
  });

  it("does not consume fenced examples or write into protected overflow pages", () => {
    const example = "~~~~text\n- Example\n~~~\n- More example text\n~~~~";
    const before = documentWith(`# memory.md\n${example}\n- ${"語".repeat(800)}`);
    const projected = fitMemoryIndex(before, undefined, undefined, () => NaN).markdown;
    expect(orientation(projected)).toContain(example);
    expect(orientation(projected)).toContain("[[more-facts]]");
    const protectedTopic = spliceMemoryV2Page(before, "more-facts", "# Personal notes", { folder: "notes", owner: true });
    expect(fitMemoryIndex(protectedTopic)).toEqual({ markdown: protectedTopic, changedPages: [] });
  });

  it("leaves owner pages and unmovable overflow intact without partial edits", () => {
    const body = "# memory.md\n" + "手".repeat(800) + "\n- Keep this here";
    for (const before of [documentWith(body), documentWith("- " + "手".repeat(800), true)]) {
      expect(fitMemoryIndex(before)).toEqual({ markdown: before, changedPages: [] });
    }
  });
});
