import { describe, expect, it } from "vitest";

import { normalizeCodeLanguage, tokenizeCode } from "@/lib/agent/code-highlight";

describe("code-highlight", () => {
  const samples: Array<[string, string]> = [
    ["ts", 'export async function sum(a: number, b: number): Promise<number> {\n  // add\n  return a + b;\n}'],
    ["python", 'import pandas as pd\n# load\ndf = pd.read_csv("out.csv")\nprint(len(df))'],
    ["bash", 'curl -sS -H "Authorization: Bearer $TOKEN" "https://api.example.com" -o out.csv'],
    ["json", '{\n  "ok": true,\n  "count": 42,\n  "label": "ready"\n}'],
    ["yaml", "# config\nname: hussh-one\nretries: 3\nenabled: true"],
    ["sql", "SELECT id, amount FROM ledger WHERE amount > 100 ORDER BY id DESC;"],
    ["html", '<!-- hero -->\n<section class="card">Hello</section>'],
    ["css", "/* token */\n.card { color: var(--app-accent); padding: 16px; }"],
    ["swift", 'struct Holding { let symbol: String; let shares: Double = 12.5 }'],
    ["kotlin", 'data class Holding(val symbol: String, val shares: Int = 10)'],
    ["go", 'package main\nfunc add(a int, b int) int { return a + b }'],
    ["rust", 'pub fn add(a: i32, b: i32) -> i32 { a + b }'],
    ["java", 'public final class App { public static void main(String[] args) {} }'],
    ["markdown", "# Heading\n> Quote\nUse `code` and **bold**."],
  ];

  it("reproduces input byte-for-byte across every supported language", () => {
    for (const [lang, sample] of samples) {
      const tokens = tokenizeCode(sample, lang);
      expect(tokens.map((t) => t.value).join("")).toBe(sample);
      expect(tokens.some((t) => t.kind !== "plain")).toBe(true);
    }
  });

  it("normalizes common language aliases and falls back cleanly for unknown languages", () => {
    expect(normalizeCodeLanguage("tsx")).toBe("ts");
    expect(normalizeCodeLanguage("shell")).toBe("bash");
    expect(normalizeCodeLanguage("py")).toBe("python");
    expect(normalizeCodeLanguage("yml")).toBe("yaml");
    expect(normalizeCodeLanguage("unknown-lang")).toBeNull();
    expect(tokenizeCode("plain text", "unknown-lang")).toEqual([
      { kind: "plain", value: "plain text" },
    ]);
  });
});
