import type { Blockquote, ListItem, Paragraph, Root, RootContent, Table } from "mdast";

export type ReplyPresentation = {
  /** Only an attached, current reschedule review owns the matching comparison. */
  moveTitle?: string;
  moveLocalStartAt?: string;
  confirmLabel?: string;
  /** Only a completed day read may group its secondary tables. */
  dayBrief?: boolean;
  /** Only visible labels on this message. A tap can send a different prompt. */
  actions: ReadonlySet<string>;
};

export function actionKey(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

// Only plain inline formatting can be redundant. Links, code, nested tasks
// and checked items carry their own meaning and must remain in the answer.
function words(node: RootContent): string | undefined {
  if (node.type === "text") return node.value;
  if (node.type !== "paragraph" && node.type !== "strong" &&
      node.type !== "emphasis" && node.type !== "tableCell") return;
  const parts = node.children.map(words);
  return parts.includes(undefined) ? undefined : parts.join("");
}

function represented(item: ListItem, labels: ReadonlySet<string>): boolean {
  if (item.checked !== false || item.children.length !== 1) return false;
  const label = words(item.children[0]!);
  return Boolean(label && labels.has(actionKey(label)));
}

// Accept only a complete clock, in 24-hour time or the Calendar card's
// 12-hour format. Never parse a sentence or infer a date from model text.
function clockMinutes(value: string): number | undefined {
  const match = /^(\d{1,2})(?::([0-5]\d))?(?: (\S+))?$/u.exec(actionKey(value));
  if (!match) return;
  const hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  if (!match[3]) return match[2] && hour < 24 ? hour * 60 + minute : undefined;
  if (hour < 1 || hour > 12) return;
  const clock = new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: true, timeZone: "UTC" });
  for (const offset of [0, 12]) {
    const period = clock.formatToParts(offset * 3600000).find(part => part.type === "dayPeriod");
    if (period && match[3] === actionKey(period.value)) return (hour % 12 + offset) * 60 + minute;
  }
  return undefined;
}

function repeatsMove(table: Table, title: string, localStart?: string): boolean {
  // Only the title and time may be grouped. Keep warnings, links, rich
  // cells and extra rows in place, even if they share the event's title.
  if (!localStart || !Number.isFinite(Date.parse(localStart))) return false;
  const clock = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):([0-5]\d):00(?:\.0+)?(?:Z|[+-]\d{2}:\d{2})$/u.exec(localStart);
  if (!clock || table.children.length !== 3 || !table.children.every(row =>
    row.children.length === 3 && row.children.every(cell => cell.children.length === 1 &&
      cell.children[0]?.type === "text" && cell.children[0].value.trim()))) return false;
  const expected = actionKey(title);
  const names = table.children[1]!.children;
  if (!expected || names.slice(1).some(cell => actionKey(words(cell) ?? "") !== expected)) return false;
  const times = table.children[2]!.children;
  const before = clockMinutes(words(times[1]!) ?? "");
  const after = clockMinutes(words(times[2]!) ?? "");
  return before !== undefined && before !== after && after === Number(clock[1]) * 60 + Number(clock[2]);
}

function disclosure(label: string, contents: (Table | Paragraph)[]): Blockquote {
  // Emit fixed elements through the markdown pipeline. Model text stays text.
  return {
    type: "blockquote",
    data: { hName: "details", hProperties: { className: ["my-2", "min-w-0"] } },
    children: [
      {
        type: "paragraph",
        data: { hName: "summary", hProperties: { className: ["cursor-pointer", "py-2", "font-medium"] } },
        children: [{ type: "text", value: label }],
      },
      ...contents,
    ],
  };
}

export function isDayBrief(events: readonly { toolBadge?: string; status: string; routine?: boolean }[]): boolean {
  let found = false;
  for (const event of events) {
    if (event.status !== "done") return false;
    if (event.routine) continue;
    if (event.toolBadge !== "read_my_day" || found) return false;
    found = true;
  }
  return found;
}

/** Compose one already parsed Chat reply without altering history, copy or delivery. */
export function remarkReplyPresentation(input: ReplyPresentation) {
  // Include the current review's button even when no suggestions accompany it.
  // Never mutate the caller's labels: the review may close before the next render.
  const presentation = input.moveTitle && input.confirmLabel
    ? { ...input, actions: new Set(input.actions).add(actionKey(input.confirmLabel)) }
    : input;
  return (root: Root) => {
    const source = root.children;
    const shown: RootContent[] = [];
    const tableCount = source.filter(part => part.type === "table").length;
    let tables = 0;
    for (let index = 0; index < source.length; index++) {
      const part = source[index]!;
      if (part.type === "list" && !part.ordered && presentation.actions.size) {
        const remaining = part.children.filter(item => !represented(item, presentation.actions));
        // A preceding heading or bold note may be a condition on the
        // offered actions. Only the actual matching choices are redundant.
        if (!remaining.length) continue;
        part.children = remaining;
      }
      if (part.type === "paragraph" && presentation.moveTitle && presentation.confirmLabel &&
          index === source.length - 1 && shown.length > 0 &&
          actionKey(words(part) ?? "") === actionKey(presentation.confirmLabel)) continue;
      if (part.type === "table") {
        tables++;
        if (presentation.moveTitle && tableCount === 1 && source.length <= 3 &&
            index === 1 && source[0]?.type === "paragraph" && repeatsMove(part, presentation.moveTitle, presentation.moveLocalStartAt)) {
          const tail = source[index + 1];
          const details: (Table | Paragraph)[] = [part];
          // A sentence containing a button name may warn against using it.
          // Only fold a standalone copy of the attached button label.
          const label = presentation.confirmLabel;
          if (tail?.type === "paragraph" && label &&
              actionKey(words(tail) ?? "") === actionKey(label)) {
            details.push(tail);
            index++;
          }
          shown.push(disclosure("Review details", details));
          continue;
        }
        if (tables > 1 && tableCount > 2 && presentation.dayBrief) {
          const heading = part.children[0]?.children.map(cell => words(cell)).filter(Boolean).join(" · ");
          shown.push(disclosure(heading || `Table ${tables}`, [part]));
          continue;
        }
      }
      shown.push(part);
    }
    root.children = shown;
  };
}
