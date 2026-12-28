import {
  insertMemoryV2Lines, isMemoryV2CorePage, MEMORY_V2_MAX_PAGES, parseMemoryV2,
  serializeMemoryV2, todayIso, type MemoryV2Page,
} from "@/lib/pkm/memory-v2";
import { readLabelledSoulFacts } from "@/lib/pkm/soul-labelled-facts";
import { factKeyOf } from "@/lib/pkm/memory-v3";

const heading = /^#{1,6}\s/;
const bullet = /^[-*+]\s+(\S.*)$/;
const linesOf = (page?: MemoryV2Page) => page?.body.split("\n").filter(line => line.trim()) ?? [];

type Item = {
  page: MemoryV2Page;
  heading: string;
  before?: string;
  after?: string;
  created: boolean;
  deleted: boolean;
};

// A normalized key can disqualify an ambiguous target. It never authorizes a write.
function occurrences(pages: MemoryV2Page[], line: string) {
  const key = factKeyOf(line);
  let count = 0;
  for (const page of pages) {
    for (const candidate of linesOf(page)) {
      if (!heading.test(candidate) && factKeyOf(candidate) === key) count++;
    }
  }
  return count;
}

/** One flat bullet changed in place. Leave prose, nested lists and compound edits to History. */
export function singleMemoryItem(previousMarkdown: string, markdown: string): Item | null {
  const previous = parseMemoryV2(previousMarkdown);
  const saved = parseMemoryV2(markdown);
  if (!previous.ok || !saved.ok) return null;
  const old = new Map(previous.pages.map(page => [page.slug, page]));
  const next = new Map(saved.pages.map(page => [page.slug, page]));
  const changed = [...new Set([...old.keys(), ...next.keys()])]
    .filter(slug => old.get(slug)?.body !== next.get(slug)?.body);
  if (changed.length !== 1) return null;
  const slug = changed[0]!;
  const from = old.get(slug);
  const to = next.get(slug);
  if ((!from || !to) && isMemoryV2CorePage(slug)) return null;
  const left = linesOf(from);
  const right = linesOf(to);
  if ([...left, ...right].some(line => !heading.test(line) && !bullet.test(line))) return null;
  // A newly created (or deleted) topic page can consist of headings and one item.
  if (!from) left.push(...right.filter(line => heading.test(line)));
  if (!to) right.push(...left.filter(line => heading.test(line)));
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  while (Math.min(left.length, right.length) > start && left.at(-1) === right.at(-1)) {
    left.pop();
    right.pop();
  }
  if (left.length - start > 1 || right.length - start > 1) return null;
  const before = left[start];
  const after = right[start];
  if (!before && !after) return null;
  const page = to ?? from!;
  const section = left.slice(0, start).findLast(line => heading.test(line));
  if (!section || linesOf(page).filter(line => line === section).length !== 1) return null;
  for (const line of new Set([before, after])) {
    if (!line) continue;
    const key = factKeyOf(line);
    if (!bullet.test(line) || !key ||
        occurrences(previous.pages, line) !== Number(before !== undefined && factKeyOf(before) === key) ||
        occurrences(saved.pages, line) !== Number(after !== undefined && factKeyOf(after) === key)) return null;
  }
  return { page, heading: section, before, after, created: !from, deleted: !to };
}

/** Invert only the receipt's item on the latest document. The caller still compares and swaps it. */
export function undoMemoryItem(previousMarkdown: string, markdown: string, currentMarkdown: string): string | null {
  if (currentMarkdown === markdown) return previousMarkdown;
  const item = singleMemoryItem(previousMarkdown, markdown);
  const current = parseMemoryV2(currentMarkdown);
  if (!item || !current.ok || serializeMemoryV2(current.pages) !== currentMarkdown) return null;
  const { before, after, page, heading: section } = item;
  const live = current.pages.find(candidate => candidate.slug === page.slug);
  if (before && (!after || factKeyOf(before) !== factKeyOf(after)) && occurrences(current.pages, before)) return null;
  // A forgotten labelled field can be set again with a completely different value.
  // The missing old line alone does not grant permission to restore it over that edit.
  if (before && !after) {
    const label = readLabelledSoulFacts(before).keys().next().value;
    if (label && (isMemoryV2CorePage(page.slug) ? readLabelledSoulFacts(currentMarkdown)
      : readLabelledSoulFacts(live?.body)).has(label)) return null;
  }
  if (item.deleted) {
    if (live || current.pages.length >= MEMORY_V2_MAX_PAGES) return null;
    return serializeMemoryV2([...current.pages, { ...page, updated: todayIso() }]);
  }
  if (!live || live.folder !== page.folder || live.title !== page.title) return null;
  const lines = live.body.split("\n");
  if (lines.filter(line => line === section).length !== 1 ||
      lines.some(line => line.trim() && !heading.test(line) && !bullet.test(line))) return null;
  if (after) {
    const index = lines.indexOf(after);
    if (index < 0 || occurrences(current.pages, after) !== 1 ||
        lines.slice(0, index).findLast(line => heading.test(line)) !== section) return null;
    if (item.created && live.body === page.body && !live.owner) {
      return serializeMemoryV2(current.pages.filter(candidate => candidate !== live));
    }
    lines.splice(index, 1, ...(before ? [before] : []));
  }
  const body = after ? lines.join("\n") : insertMemoryV2Lines(live.body, [{ heading: section, text: before! }]);
  return serializeMemoryV2(current.pages.map(candidate => candidate === live
    ? { ...candidate, body, updated: todayIso() } : candidate));
}
