import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const WEBAPP = join(__dirname, "..", "..");

/**
 * Characters that fit on two lines.
 *
 * The toast is 22rem wide with 16px of padding a side, and the title is 13px
 * medium: about 45 characters a line on desktop, about 43 on a 360px phone.
 * 86 is the phone number, because the phone is where a toast covers the most
 * of what someone was looking at.
 */
const TWO_LINE_BUDGET = 86;

const TOAST_CALL =
  /toast\.(?:success|error|info|warning|message)\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g;

const TOAST_PROMISE_CALL = /toast\.promise\s*\(/g;
const PROMISE_OPTION_LITERAL =
  /\b(loading|success|error)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g;

/**
 * The options object of a toast.promise call: from the `{` after the first
 * top-level comma to its matching `}`, quote- and brace-aware so a `}` inside
 * a template hole or a nested object does not end it early. Returns "" when
 * the call has no object literal in that position.
 */
function promiseOptions(src: string, callEnd: number): string {
  let depth = 0;
  let quote: string | null = null;
  let objectStart = -1;
  for (let i = callEnd; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (objectStart === -1) {
      if (c === "(" || c === "[") depth += 1;
      else if (c === ")" || c === "]") {
        if (depth === 0) return "";
        depth -= 1;
      } else if (c === "{" && depth === 0) objectStart = i;
      else if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      if (depth === 0) return src.slice(objectStart, i + 1);
      depth -= 1;
    }
  }
  return "";
}

/** What a literal toast string renders as, for measuring against the budget. */
function renderedLength(literal: string): { rendered: string; length: number } {
  const rendered = literal
    .slice(1, -1)
    // A ${name} renders to something; assume a modest display name
    // rather than pretending an interpolation costs nothing.
    .replace(/\$\{[^}]*\}/g, "Xxxxxxxx")
    .replace(/\\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { rendered, length: rendered.length };
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (
      entry === "node_modules" ||
      entry === ".next" ||
      entry === "__tests__" ||
      entry.startsWith(".")
    ) {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe("toast text", () => {
  it("wraps full messages inside a scrollable half-screen limit", () => {
    const sonner = readFileSync(
      join(WEBAPP, "components", "ui", "sonner.tsx"),
      "utf8",
    );

    expect(sonner).toMatch(/title:\s*"break-words /);
    expect(sonner).toMatch(/description:\s*"break-words /);
    expect(sonner).not.toMatch(/line-clamp-|\btruncate\b/);
    expect(sonner).toMatch(/content:\s*"[^"]*max-h-\[50dvh\][^"]*overflow-y-auto/);
  });

  it("keeps literal titles within the two-line copy budget", () => {
    const offenders: string[] = [];

    for (const dir of ["app", "components", "lib", "packages"]) {
      for (const file of sourceFiles(join(WEBAPP, dir))) {
        const src = readFileSync(file, "utf8");
        const relative = file.slice(WEBAPP.length + 1);
        for (const match of src.matchAll(TOAST_CALL)) {
          const { rendered, length } = renderedLength(match[1]!);
          if (length > TWO_LINE_BUDGET) {
            offenders.push(`${relative} (${length}): ${rendered.slice(0, 80)}…`);
          }
        }
        for (const call of src.matchAll(TOAST_PROMISE_CALL)) {
          const options = promiseOptions(src, call.index! + call[0].length);
          for (const option of options.matchAll(PROMISE_OPTION_LITERAL)) {
            const { rendered, length } = renderedLength(option[2]!);
            if (length > TWO_LINE_BUDGET) {
              offenders.push(
                `${relative} toast.promise ${option[1]} (${length}): ${rendered.slice(0, 80)}…`,
              );
            }
          }
        }
      }
    }

    expect(
      offenders,
      `Shorten these toast titles to fit two lines.\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("keeps inline descriptions out of unsolicited toasts", () => {
    const offenders: string[] = [];

    for (const dir of ["app", "components", "lib", "packages"]) {
      for (const file of sourceFiles(join(WEBAPP, dir))) {
        const src = readFileSync(file, "utf8");
        for (const call of src.matchAll(/\btoast(?:\.\w+)?\s*\(/g)) {
          // Only the options object of THIS call. A `description` in a type
          // annotation or a nested object is none of this rule's business —
          // searching for one without knowing its call is how the first
          // attempt at this ate a function signature.
          const rest = src.slice(call.index! + call[0].length);
          const close = rest.indexOf(");");
          const args = close === -1 ? rest.slice(0, 600) : rest.slice(0, close);
          if (/^[^)]*,\s*\{[^}]*\bdescription\s*:/s.test(args)) {
            if (
              /label:\s*"Review",\s*onClick:\s*\([^)]*\)\s*=>\s*\{[^{}]*$/.test(src.slice(0, call.index!)) &&
              /\bdescription:\s*memoryChangeSummary\(/.test(args)
            ) continue;
            const line = src.slice(0, call.index!).split("\n").length;
            offenders.push(`${file.slice(WEBAPP.length + 1)}:${line}`);
          }
        }
      }
    }

    expect(
      offenders,
      `Keep the message in the title until the user asks for details.\n${offenders.join("\n")}`,
    ).toEqual([]);
  });
});
