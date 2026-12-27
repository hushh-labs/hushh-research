/**
 * The `Label: value` facts inside Soul.md, addressed one at a time.
 *
 * Soul.md is free Markdown and most of it is prose, so there is no field model
 * to read. But the facts this product writes itself -- the ones the identity
 * intake stores -- are written as labelled bullets (`- Date of birth: ...`),
 * and a label is a stable address. This reads exactly those, so a narrow
 * question can be answered from one labelled fact instead of handing over the
 * whole personal document.
 *
 * Deliberately conservative:
 *   * only `- Label: value` bullets, so ordinary prose is never mistaken for a
 *     recorded fact;
 *   * fenced code is skipped, so a pasted sample is not read as the person;
 *   * the LAST bullet with a label wins, because corrections are appended
 *     rather than rewritten in place (`insertSoulFacts`).
 *
 *   * in the paged memory.md only the core pages describe the owner; a topic
 *     page may hold a relative's `Date of birth`. The identity page wins.
 *
 * Pure and import-safe: callers supply the already-decrypted Markdown.
 */

import { insertSoulFacts } from "./soul-document";
import { isMemoryV2Markdown, parseMemoryV2, serializeMemoryV2 } from "./memory-v2";

export interface SoulLabelledFact {
  /** The label exactly as written, for display and for source references. */
  label: string;
  value: string;
}

/** Lower-case, collapsed, punctuation-free: `Date of Birth` and `date of birth` are one address. */
export function soulFactKey(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, " ").replace(/[\s.:]+$/, "");
}

const LABELLED_BULLET = /^\s{0,3}[-*]\s+([^:\n]{1,64}?)\s*:\s*(.+?)\s*$/;

const OWNER_PAGES = ["memory", "soul", "style", "identity"];

export function readLabelledSoulFacts(
  markdown: string | null | undefined,
): Map<string, SoulLabelledFact> {
  if (markdown && isMemoryV2Markdown(markdown)) {
    const parsed = parseMemoryV2(markdown);
    const bodyOf = (slug: string) => parsed.ok ? (parsed.pages.find(page => page.slug === slug)?.body ?? "") : "";
    return new Map(OWNER_PAGES.flatMap(slug => [...readLabelledLines(bodyOf(slug))]));
  }
  return readLabelledLines(markdown);
}

function readLabelledLines(markdown: string | null | undefined): Map<string, SoulLabelledFact> {
  const facts = new Map<string, SoulLabelledFact>();
  for (const { label, value } of labelledLines(markdown?.split("\n") ?? [])) {
    // The starter files mark an empty answer this way. It is not a fact.
    if (value.toLowerCase() === "not set") facts.delete(soulFactKey(label));
    else facts.set(soulFactKey(label), { label, value });
  }
  return facts;
}

function* labelledLines(lines: string[]) {
  let fence: { marker: string; size: number } | null = null;
  for (const [index, line] of lines.entries()) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      const marker = delimiter[1]![0]!;
      if (!fence) fence = { marker, size: delimiter[1]!.length };
      else if (marker === fence.marker && delimiter[1]!.length >= fence.size && !delimiter[2]!.trim())
        fence = null;
      continue;
    }
    if (fence) continue;
    const match = LABELLED_BULLET.exec(line);
    if (!match) continue;
    const label = match[1]!.trim();
    const value = match[2]!.trim();
    if (!label || !value) continue;
    yield { index, label, value };
  }
}

/** Visit owner labels in winning order, leaving topic pages, prose and code samples alone. */
export function rewriteOwnerLabels(
  markdown: string,
  rewrite: (key: string, line: string, latest: boolean) => string | null,
): string {
  const seen = new Set<string>();
  const rewriteBody = (body: string) => {
    const lines = body.split("\n");
    const result: (string | null)[] = lines.slice();
    for (const { index, label } of [...labelledLines(lines)].reverse()) {
      const key = soulFactKey(label);
      const next = rewrite(key, lines[index]!, !seen.has(key));
      seen.add(key);
      result[index] = next;
    }
    return result.filter(line => line !== null).join("\n");
  };
  if (!isMemoryV2Markdown(markdown)) return rewriteBody(markdown);
  const parsed = parseMemoryV2(markdown);
  if (!parsed.ok) throw new Error("Memory pages could not be read.");
  let changed = false;
  for (const slug of [...OWNER_PAGES].reverse()) {
    const page = parsed.pages.find(item => item.slug === slug);
    if (!page) continue;
    const body = rewriteBody(page.body);
    if (page.body !== body) { page.body = body; changed = true; }
  }
  return changed ? serializeMemoryV2(parsed.pages) : markdown;
}

/**
 * Whole years between a recorded birth date and today.
 *
 * Returns null for anything that is not a real past date, because a wrong age
 * is a wrong answer rather than a missing one. The birth date itself is the
 * caller's to withhold: this returns only the number of years.
 */
export function ageFromDateOfBirth(
  dateOfBirth: string | null | undefined,
  now: Date = new Date(),
): number | null {
  const value = String(dateOfBirth || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const born = new Date(Date.UTC(year, month - 1, day));
  if (
    born.getUTCFullYear() !== year ||
    born.getUTCMonth() !== month - 1 ||
    born.getUTCDate() !== day
  )
    return null;
  const today = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  if (born.getTime() > today.getTime()) return null;
  let age = today.getUTCFullYear() - year;
  // The birthday has not happened yet this year.
  const hadBirthday =
    today.getUTCMonth() > month - 1 ||
    (today.getUTCMonth() === month - 1 && today.getUTCDate() >= day);
  if (!hadBirthday) age -= 1;
  return age >= 0 && age < 150 ? age : null;
}

/** Replace/delete a labelled owner fact without altering prose or fenced samples. */
export function setLabelledSoulFact(markdown: string, label: string, value: string, section?: string): string {
  const key = soulFactKey(label);
  const supplied = value.replace(/[\r\n]+/g, " ").trim();
  const text = `${label}: ${supplied}`;
  let found = false;
  const updated = rewriteOwnerLabels(markdown, (candidate, line, latest) => {
    if (candidate !== key) return line;
    found = true;
    return latest && supplied ? `- ${text}` : null;
  });
  if (found || !supplied) return updated;
  if (!isMemoryV2Markdown(markdown)) {
    return section ? insertSoulFacts(markdown, section, [text]) : `${markdown.trimEnd()}\n- ${text}\n`;
  }
  const parsed = parseMemoryV2(markdown);
  const identity = parsed.ok && parsed.pages.find(page => page.slug === "identity");
  if (!parsed.ok || !identity) throw new Error("Memory pages could not be read.");
  identity.body = insertSoulFacts(identity.body, "Owner Profile", [text]);
  return serializeMemoryV2(parsed.pages);
}
