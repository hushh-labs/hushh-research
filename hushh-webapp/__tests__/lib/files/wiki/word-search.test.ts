import { describe, expect, it } from "vitest";
import { bestMatchingLine, containsEveryWord, highlightWords, searchWords } from "@/lib/files/wiki/word-search";

describe("whole-word search", () => {
  it("matches words, not parts of words, in any script", () => {
    expect(containsEveryWord("My career", searchWords("car"))).toBe(false);
    expect(containsEveryWord("Sold my CAR.", searchWords("car"))).toBe(true);
    expect(containsEveryWord("मुझे चाय पसंद है", searchWords("चाय"))).toBe(true);
  });
  it("needs every word somewhere in the file", () => {
    expect(containsEveryWord("likes tea\nlives in Pune", searchWords("pune tea"))).toBe(true);
    expect(containsEveryWord("likes tea", searchWords("pune tea"))).toBe(false);
  });
  it("picks the line with most words and marks only whole words", () => {
    const words = searchWords("green tea");
    expect(bestMatchingLine("- Likes tea\n- Drinks **green tea** daily", words)).toBe("Drinks green tea daily");
    expect(highlightWords("teapot tea", ["tea"])).toEqual([{ text: "teapot ", hit: false }, { text: "tea", hit: true }]);
  });
  it("keeps the match visible in a long line", () => {
    expect(bestMatchingLine(`${"word ".repeat(80)}target ${"word ".repeat(80)}`, ["target"])).toContain("target");
  });
});
