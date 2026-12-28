/**
 * Decides, from a table's own cells, how much room it needs to be read.
 *
 * A table that needs more room than its box used to scroll sideways, which cut
 * addresses mid-word and hid the last columns. It now shows one labelled block
 * per row instead (`stacked` in app/globals.css). The estimate is made once per
 * render from the text, so nothing is measured while an answer streams in.
 */

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

/** `phone` and `narrow` match the container widths of the `stacked` variant. */
export type TableStack = "phone" | "narrow" | "always";

const CHARACTER_PX = 6.5;
const CELL_PADDING_PX = 24;
/** A short label stays on one line. Longer text wraps, but not to a sliver. */
const SHORT_LABEL_CHARACTERS = 18;
const PROSE_CHARACTERS = 14;
const SMALLEST_BOX_PX = 288;
const PHONE_PX = 344;
const NARROW_PX = 608;

const elements = (node: HastNode, ...tags: string[]) =>
  (node.children ?? []).filter((child) => child.type === "element" && tags.includes(child.tagName ?? ""));

const textOf = (node: HastNode): string => node.value ?? (node.children ?? []).map(textOf).join("");

function charactersNeeded(cell: HastNode): number {
  const text = textOf(cell).trim();
  const longestWord = Math.max(0, ...text.split(/\s+/).map((word) => word.length));
  if (cell.tagName === "th") return longestWord;
  return text.length <= SHORT_LABEL_CHARACTERS ? text.length : Math.max(longestWord, PROSE_CHARACTERS);
}

export function tableStack(rows: HastNode[][]): TableStack | undefined {
  const columns: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      columns[index] = Math.max(columns[index] ?? 0, charactersNeeded(cell));
    });
  }
  const width = columns.reduce((total, count) => total + count * CHARACTER_PX + CELL_PADDING_PX, 0);
  if (width <= SMALLEST_BOX_PX) return undefined;
  if (width <= PHONE_PX) return "phone";
  return width <= NARROW_PX ? "narrow" : "always";
}

/** Lets an address that still has to wrap do it after a dot or before the "@", never mid-word. */
function breakAddresses(node: HastNode): void {
  for (const link of node.children ?? []) {
    if (link.tagName !== "a" || !String(link.properties?.href ?? "").startsWith("mailto:")) {
      breakAddresses(link);
      continue;
    }
    link.children = (link.children ?? []).flatMap((child) => {
      const at = child.type === "text" ? (child.value ?? "").indexOf("@") : -1;
      if (at < 1) return [child];
      const pieces = [...child.value!.slice(0, at).split(/(?<=\.)/), child.value!.slice(at)];
      return pieces.flatMap((value, index): HastNode[] => [
        ...(index ? [{ type: "element", tagName: "wbr", properties: {}, children: [] }] : []),
        { type: "text", value },
      ]);
    });
  }
}

function fitTable(table: HastNode): void {
  const rows = elements(table, "thead", "tbody").flatMap((group) =>
    elements(group, "tr").map((row) => elements(row, "th", "td")),
  );
  const labels = (rows[0] ?? []).map((cell) => textOf(cell).trim());
  const stack = tableStack(rows);
  if (stack) table.properties = { ...table.properties, dataStack: stack };
  for (const cell of rows.slice(1)) {
    cell.forEach((node, index) => {
      if (labels[index]) node.properties = { ...node.properties, dataLabel: labels[index] };
      breakAddresses(node);
    });
  }
}

export function rehypeTableFit() {
  const walk = (node: HastNode): void => {
    if (node.tagName === "table") return fitTable(node);
    node.children?.forEach(walk);
  };
  return walk;
}
