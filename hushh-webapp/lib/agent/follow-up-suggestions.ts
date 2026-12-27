/**
 * Next steps: two to four choices One wrote in the same model response as its
 * answer, carried by the `suggest_follow_ups` tool result.
 *
 * The server validates them and ends the turn; this parser only admits what the
 * server marked `shown`, with the same bounds, so a malformed result renders
 * nothing rather than a garbled button. A tap sends `prompt` as an ordinary typed
 * turn, so every approval rule still applies. Next steps are turn content and are
 * never logged.
 */
export const FOLLOW_UP_TOOL_NAME = "suggest_follow_ups" as const;

export type NextActionKind = "reply" | "time" | "ask" | "connect";
export type NextAction = {
  /** What the button says. */
  label: string;
  /** What a tap sends as the person's own next message. */
  prompt: string;
  kind: NextActionKind;
};

const MIN_ACTIONS = 2;
const MAX_ACTIONS = 4;
const MAX_LABEL_CHARS = 80;
const MAX_PROMPT_CHARS = 240;
const KINDS: readonly string[] = ["reply", "time", "ask", "connect"] satisfies NextActionKind[];
const CONTROL = /[\x00-\x1f\x7f]/;

function parseRecord(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null;
}

const line = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim() === value && value.length > 0 &&
  value.length <= max && !CONTROL.test(value);

/**
 * The buttons to show, or null when the list does not hold 2 to 4 valid ones. A fourth button
 * arrives apart from the first three, because older apps show nothing for a longer list.
 */
export function readNextActions(listed: unknown, more?: unknown): NextAction[] | null {
  const raw: unknown = Array.isArray(listed) && Array.isArray(more) ? [...listed, ...more] : listed;
  if (!Array.isArray(raw) || raw.length < MIN_ACTIONS || raw.length > MAX_ACTIONS) return null;
  const actions: NextAction[] = [];
  for (const item of raw) {
    // A private agent from before the typed list sends plain words.
    const { label, prompt, kind } = typeof item === "string"
      ? { label: item, prompt: item, kind: "reply" }
      : parseRecord(item) ?? {};
    if (!line(label, MAX_LABEL_CHARS) || !line(prompt, MAX_PROMPT_CHARS)) return null;
    actions.push({
      label, prompt, kind: KINDS.includes(kind as string) ? kind as NextActionKind : "reply",
    });
  }
  return new Set(actions.map(({ label }) => label.toLowerCase())).size === actions.length ? actions : null;
}

export function parseFollowUpSuggestions(content: unknown): NextAction[] | null {
  const result = parseRecord(content);
  if (result?.status !== "shown") return null;
  return readNextActions(result.nextActions ?? result.suggestions, result.moreActions);
}
