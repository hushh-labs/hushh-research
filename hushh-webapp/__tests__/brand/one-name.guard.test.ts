import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import pending from "./one-name.pending.json";

// The product is called One (founder ruling, Dec 15, 2026, hushh-labs/hushh-research#11025;
// epic #11095). "Agent One" is the former name. This guard fails when the app writes it again.
//
// It matches the two words as a phrase, in any case, with a space or a no-break space
// between them. Code names are not the phrase: agent-one-card, AgentOneOnboarding and
// agent_one all pass. A capital right after the phrase still counts, so run-together text
// such as "Agent OneOverview" is caught. So is the phrase broken across two lines ("Agent"
// ends one line, "One" starts the next, after any comment marker), and the plural.
//
// The same guard, with the same rules, covers hushh-search-console
// (src/lib/one/one-name.guard.test.ts there).

const PHRASE = /(?<![\w-])agent[  ]one/gi;
const WRAP_HEAD = /(?<![\w-])agent[ \t ]*$/i;
const WRAP_MARKER = /^[ \t]*(?:(?:\/\/|#|\*|>)[ \t]*)?/;
const WRAP_TAIL = /^[ \t]*(?:(?:\/\/|#|\*|>)[ \t]*)?ones?(?![a-z0-9_-])/i;

/** Every mention of the former name in one line of text. */
export function mentions(line: string): string[] {
  const found: string[] = [];
  for (const match of line.matchAll(PHRASE)) {
    const end = (match.index ?? 0) + match[0].length;
    const next = line[end] ?? "";
    // A lowercase letter, digit, "_" or "-" after it makes a longer word or a code name;
    // a capital starts the next word of run-together text. The plural is still the name.
    const plural = /s/i.test(next) && !/[a-z0-9_-]/i.test(line[end + 1] ?? "");
    if (/[a-z0-9_-]/.test(next) && !plural) continue;
    found.push(match[0]);
  }
  return found;
}

type Allowance = {
  /** A file, or a folder ending in "/", relative to hushh-webapp. */
  path: string;
  /** When set, only this text is allowed, not the whole file. */
  text?: RegExp;
  reason: string;
};

// Places that keep the former name on purpose. Each one must still be needed, or the
// "every allowance is still needed" test fails and it has to be deleted.
export const ALLOWED: Allowance[] = [
  {
    path: "__tests__/components/calendar-invitations.test.tsx",
    text: /Chris {1,2}Onboarding X(?: |\\u00a0)Agent One/g,
    reason: "a third-party calendar event title, used to prove the app shows the provider's title as written",
  },
  { path: "__tests__/brand/one-name.guard.test.ts", reason: "this guard names the words it forbids" },
  // Published card art is never edited in place (public/wallet/artwork/README.md): older
  // cached app bundles and public asset URLs still load v1 to v3. New code loads v4, which reads ONE.
  ...(["nws", "profile", "referral"] as const).flatMap((kind) =>
    [1, 2, 3].map((version) => ({
      path: `public/wallet/artwork/${kind}-v${version}.svg`,
      reason: "published card art kept as it shipped, for cached app bundles and existing asset URLs",
    })),
  ),
];

// Files that still hold the former name and are swept by a later slice of epic #11095, or
// wait on a decision. Each slice deletes its own group. A listed file that no longer holds
// the name fails the build, so the list only ever shrinks.
type PendingGroup = { why: string; files: string[] };
const PENDING = pending as Record<string, PendingGroup>;

function candidates(): string[] {
  try {
    return execFileSync(
      "git",
      [
        "grep",
        "-lIP",
        "-e",
        "(?i)(?<![\\w-])agent[ \\x{a0}]one",
        "-e",
        "(?i)(?<![\\w-])agent[ \\t\\x{a0}]*$",
        "--",
        ".",
      ],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    )
      .split("\n")
      .filter(Boolean);
  } catch (error) {
    // git grep exits 1 when nothing matches.
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

const covers = (allowance: Allowance, file: string) =>
  file === allowance.path || (allowance.path.endsWith("/") && file.startsWith(allowance.path));

/**
 * Each line of a text, plus each pair of lines a line break splits the name across. A
 * pair carries its two lines as parts, so a mention inside either line is not counted
 * twice.
 */
function readings(content: string): { text: string; parts: string[] }[] {
  const lines = content.split("\n");
  const out = lines.map((line) => ({ text: line, parts: [] as string[] }));
  lines.forEach((line, i) => {
    const following = lines[i + 1];
    if (following === undefined || !WRAP_HEAD.test(line) || !WRAP_TAIL.test(following)) return;
    const next = following.replace(WRAP_MARKER, "");
    out.push({ text: `${line.trimEnd()} ${next}`, parts: [line, next] });
  });
  return out;
}

/** The lines of a file that still name the former name once the allowances are applied. */
export function offendingLines(file: string, content: string): string[] {
  const rules = ALLOWED.filter((allowance) => covers(allowance, file));
  if (rules.some((rule) => !rule.text)) return [];
  const count = (line: string) => mentions(rules.reduce((text, rule) => text.replace(rule.text!, ""), line)).length;
  return readings(content)
    .filter(({ text, parts }) => count(text) > parts.reduce((sum, part) => sum + count(part), 0))
    .map(({ text }) => text);
}

const pendingFiles = new Map<string, string>();
for (const [group, { files }] of Object.entries(PENDING)) for (const file of files) pendingFiles.set(file, group);

describe("the product is called One", () => {
  it("names One everywhere in the app outside the listed allowances and pending files", () => {
    const offenders: string[] = [];
    for (const file of candidates()) {
      if (pendingFiles.has(file)) continue;
      for (const line of offendingLines(file, readFileSync(file, "utf8"))) {
        offenders.push(`${file}: ${line.trim().slice(0, 160)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("gives every allowance a reason, a real path and a current use", () => {
    const files = candidates();
    for (const allowance of ALLOWED) {
      expect(allowance.reason.length, allowance.path).toBeGreaterThan(10);
      expect(existsSync(allowance.path), allowance.path).toBe(true);
      const used = files.some((file) => {
        if (!covers(allowance, file)) return false;
        if (!allowance.text) return true;
        return new RegExp(allowance.text.source, allowance.text.flags).test(readFileSync(file, "utf8"));
      });
      expect(used, `allowance no longer needed: ${allowance.path}`).toBe(true);
    }
  });

  it("gives every pending group a reason and lists only files that still hold the former name", () => {
    const stale: string[] = [];
    for (const [group, { why }] of Object.entries(PENDING)) expect(why.length, group).toBeGreaterThan(10);
    for (const [file, group] of pendingFiles) {
      const content = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (offendingLines(file, content).length === 0) stale.push(`${group}: ${file}`);
    }
    expect(stale).toEqual([]);
  });

  it("catches the former name and nothing else", () => {
    expect(mentions('aria-label="Agent One"')).toEqual(["Agent One"]);
    expect(mentions('aria-label="Ask agent one anything"')).toEqual(["agent one"]);
    expect(mentions("Talk to Agent One")).toEqual(["Agent One"]);
    expect(mentions('<text letter-spacing="15.6">AGENT ONE</text>')).toEqual(["AGENT ONE"]);
    expect(mentions("Agent One's Vault is locked.")).toEqual(["Agent One"]);
    expect(mentions("Agent OneOverview")).toEqual(["Agent One"]);
    expect(mentions("two people's Agent Ones")).toEqual(["Agent One"]);
    expect(mentions("/wallet/agent-one-card-profile.html AgentOneOnboarding agent_one")).toEqual([]);
    expect(mentions('data-agent-dock="one-agent-dock"')).toEqual([]);
    expect(mentions("an agent onesie")).toEqual([]);
  });

  it("catches the former name broken across two lines", () => {
    expect(offendingLines("a.ts", "// prepared by Agent\n// One while you sleep")).toHaveLength(1);
    expect(offendingLines("a.ts", " * sold to Agent\n * One's users")).toHaveLength(1);
    expect(offendingLines("a.ts", "an agent\nonerous")).toEqual([]);
    expect(offendingLines("a.ts", "Agent One here\nnothing")).toEqual(["Agent One here"]);
  });

  it("applies allowances to their own text only", () => {
    const fixture = "__tests__/components/calendar-invitations.test.tsx";
    expect(offendingLines(fixture, 'it.each(["Chris Onboarding X Agent One"])')).toEqual([]);
    expect(offendingLines(fixture, 'expect(title).toBe("Talk to Agent One")')).toHaveLength(1);
    expect(offendingLines("app/layout.tsx", 'title: "Hussh One | Agent One",')).toHaveLength(1);
  });
});
