import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { memoryFileEntries } from "@/components/profile/memory-files-home";
import {
  CORE_AGENT_MARKDOWN_IDS,
  CORE_AGENT_MARKDOWN_META,
} from "@/lib/pkm/agent-core-markdown-files";
import { MEMORY_V2_CORE_PAGES } from "@/lib/pkm/memory-v2";

/**
 * First-principles architecture ratchets for Memory -> Files and the 4 Core Files.
 *
 * Enforces:
 * - Ratchet A: Progressive emergence with zero hardcoded empty placeholder folders
 *   ("dreams", "hooks", "channels", "subscriptions") or "Nothing here yet" stubs
 *   in Memory -> Files (`memory-files-home.tsx` and `files-workspace.tsx`).
 * - Ratchet B: Exact 4-Core-Files parity ({memory.md, identity.md, soul.md, style.md})
 *   across frontend constants and backend `core_files_tools.py`.
 */

const EXPECTED_CORE_FILES = [
  "memory.md",
  "identity.md",
  "soul.md",
  "style.md",
] as const;

const EXPECTED_CORE_SLUGS = ["memory", "identity", "soul", "style"] as const;

const FORBIDDEN_PLACEHOLDER_FOLDER_RE =
  /["'`](?:dreams|hooks|channels|subscriptions)["'`]/gi;

const FORBIDDEN_EMPTY_STUB_RE = /nothing\s+here\s+yet/gi;

function readWebappFile(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), "utf8");
}

function findPlaceholderFolderViolations(
  source: string,
  filename: string,
): string[] {
  const violations: string[] = [];

  for (const match of source.matchAll(FORBIDDEN_PLACEHOLDER_FOLDER_RE)) {
    const line = source.slice(0, match.index ?? 0).split("\n").length;
    violations.push(
      `${filename}:${line} declares forbidden static placeholder folder literal ${match[0]}. ` +
        `Folders in Memory -> Files must emerge only from real encrypted owner pages.`,
    );
  }

  for (const match of source.matchAll(FORBIDDEN_EMPTY_STUB_RE)) {
    const line = source.slice(0, match.index ?? 0).split("\n").length;
    violations.push(
      `${filename}:${line} contains forbidden empty placeholder stub "${match[0]}". ` +
        `Never ship static empty placeholder folder trees in Memory -> Files.`,
    );
  }

  return violations;
}

function validateCoreFileSet(
  actual: readonly string[],
  sourceLabel: string,
): string[] {
  const expected = new Set<string>(EXPECTED_CORE_FILES);
  const actualSet = new Set(actual);
  const missing = [...expected].filter((id) => !actualSet.has(id));
  const extra = [...actualSet].filter((id) => !expected.has(id));
  const errors: string[] = [];
  if (missing.length > 0) {
    errors.push(`${sourceLabel} is missing required Core Files: ${missing.join(", ")}`);
  }
  if (extra.length > 0) {
    errors.push(`${sourceLabel} contains unexpected Core Files: ${extra.join(", ")}`);
  }
  if (actual.length !== EXPECTED_CORE_FILES.length) {
    errors.push(
      `${sourceLabel} must declare exactly ${EXPECTED_CORE_FILES.length} Core Files (found ${actual.length})`,
    );
  }
  return errors;
}

function extractBackendCanonicalCoreFiles(pythonSource: string): string[] {
  const blockMatch = pythonSource.match(
    /_CANONICAL_CORE_FILES\s*:\s*dict\[str,\s*str\]\s*=\s*\{([\s\S]*?)\}/,
  );
  if (!blockMatch) {
    return [];
  }
  const values = new Set<string>();
  for (const pair of blockMatch[1]!.matchAll(/:\s*["']([^"']+\.md)["']/g)) {
    values.add(pair[1]!);
  }
  return [...values].sort();
}

describe("First-principles Memory -> Files ratchets", () => {
  it("Ratchet A: forbids hardcoded placeholder folders and empty stubs in Memory -> Files surfaces", () => {
    const targets = [
      "components/profile/memory-files-home.tsx",
      "components/files/files-workspace.tsx",
    ];
    const violations = targets.flatMap((file) =>
      findPlaceholderFolderViolations(readWebappFile(file), file),
    );
    expect(violations).toEqual([]);
  });

  it("Ratchet A (runtime): renders only the 4 Core Files and zero folders when owner has no topic pages", () => {
    const entries = memoryFileEntries([], [], CORE_AGENT_MARKDOWN_IDS);
    const folders = entries.filter((entry) => entry.kind === "folder");
    const files = entries
      .filter((entry) => entry.kind === "file")
      .map((entry) => entry.doc);

    expect(folders).toEqual([]);
    expect(files).toEqual([...EXPECTED_CORE_FILES]);
  });

  it("Ratchet A (negative control): detects Muse placeholder folder arrays and Nothing here yet stubs", () => {
    const badFixture = `
      const DEFAULT_FOLDERS = ["dreams", "hooks", "channels", "subscriptions"];
      const EMPTY_COPY = "Nothing here yet";
    `;
    const violations = findPlaceholderFolderViolations(
      badFixture,
      "synthetic-regression.tsx",
    );
    expect(violations).toHaveLength(5);
    expect(violations.some((msg) => msg.includes('"dreams"'))).toBe(true);
    expect(violations.some((msg) => msg.includes('"hooks"'))).toBe(true);
    expect(violations.some((msg) => msg.includes('"channels"'))).toBe(true);
    expect(violations.some((msg) => msg.includes('"subscriptions"'))).toBe(true);
    expect(violations.some((msg) => msg.includes("Nothing here yet"))).toBe(true);

    // Legitimate hook imports must not trigger false positives.
    const cleanImport = `import { useAuth } from "@/hooks/use-auth";`;
    expect(findPlaceholderFolderViolations(cleanImport, "clean.tsx")).toEqual([]);
  });

  it("Ratchet B: preserves exact 4-Core-Files contract parity across frontend and backend", () => {
    expect(validateCoreFileSet(CORE_AGENT_MARKDOWN_IDS, "CORE_AGENT_MARKDOWN_IDS")).toEqual([]);
    expect(
      validateCoreFileSet(Object.keys(CORE_AGENT_MARKDOWN_META), "CORE_AGENT_MARKDOWN_META"),
    ).toEqual([]);
    expect([...MEMORY_V2_CORE_PAGES]).toEqual([...EXPECTED_CORE_SLUGS]);

    const backendCoreFilesPath = path.resolve(
      process.cwd(),
      "../consent-protocol/hushh_mcp/one_adk/core_files_tools.py",
    );
    if (fs.existsSync(backendCoreFilesPath)) {
      const pythonSource = fs.readFileSync(backendCoreFilesPath, "utf8");
      const backendCoreFiles = extractBackendCanonicalCoreFiles(pythonSource);
      expect(
        validateCoreFileSet(
          backendCoreFiles,
          "consent-protocol/hushh_mcp/one_adk/core_files_tools.py:_CANONICAL_CORE_FILES",
        ),
      ).toEqual([]);
    }
  });

  it("Ratchet B (negative control): fails loudly if style.md is dropped to a 3-file list", () => {
    const regressedThreeFiles = ["memory.md", "identity.md", "soul.md"];
    const errors = validateCoreFileSet(regressedThreeFiles, "synthetic-core-files");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((msg) => msg.includes("style.md"))).toBe(true);
  });
});
