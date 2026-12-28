import { describe, expect, it } from "vitest";
import { rankMemoryHits, rankOverview, visibleHits } from "@/lib/files/wiki/search-suggestions";

const hit = (slug: string, ...lines: string[]) => ({
  page: { slug, title: slug }, lines: lines.map(text => ({ text })),
});

describe("Files memory suggestions", () => {
  it("ranks the precise line before cutting the list to five", () => {
    const weak = Array.from({ length: 6 }, (_, i) => hit(String(i), "Blue notebook", "Mango jam"));
    const rows = rankMemoryHits([...weak, hit("project", "Blue pen", "Blue Mango project")], "blue mango");
    expect(visibleHits(rows, true)).toHaveLength(7);
    expect(visibleHits(rows, false).map(r => r.pageId)).toEqual(["project", "0", "1", "2", "3"]);
    expect(rows[0]?.tldr).toBe("Blue Mango project");
  });
  it("keeps equal evidence in order and leaves the full list available", () => {
    const hits = Array.from({ length: 8 }, (_, i) => hit(String(i), "Dubai hotel"));
    const rows = rankMemoryHits(hits, "dubai hotel");
    expect(visibleHits(rows, false).map(row => row.pageId)).toEqual(["0", "1", "2", "3", "4"]);
    expect(visibleHits(rows, true).map(row => row.pageId)).toEqual(hits.map(row => row.page.slug));
  });

  it("uses the strongest matching line with canonical Unicode and keeps weak ties stable", () => {
    const hits = [hit("a", "Café menu", "Zürich"), hit("b", "Café menu", "Cafe\u0301 Zürich at noon")];
    const rows = rankMemoryHits(hits, "CAFÉ Zürich");
    expect(rows[0]).toMatchObject({ pageId: "b", tldr: "Cafe\u0301 Zürich at noon" });
    expect(rankMemoryHits(hits, "afé").map(row => row.pageId)).toEqual(["a", "b"]);
  });

  it("does not introduce a body snippet on metadata-only hits", () => {
    expect(rankMemoryHits([hit("travel")], "travel")[0]?.tldr).toBe("");
  });
  it("preserves the original overview records and stable ties", () => {
    const a = { title: "Notebook", tldr: "Coffee in Pune", pageId: "1" };
    const b = { ...a, pageId: "2" };
    const c = { title: "Pune", pageId: "3" };
    const result = rankOverview(Object.freeze([a, b, c]), "pune");
    expect(result).toEqual([c, a, b]);
    expect(result[0]).toBe(c);
  });
});
