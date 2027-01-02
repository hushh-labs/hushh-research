import { z } from "zod";

import { mailboxSchema } from "@/lib/mail/mail-followup-model";

/**
 * Where an email in an answer opens: the same sealed address the Mail page uses.
 * It lives only in the live turn. History keeps the words of the answer and nothing else.
 */
const mailRowSchema = mailboxSchema.extend({
  number: z.number().int().min(1).max(50),
  source: z.string().regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/),
  /** Only a freshly verified, owner-assigned request may carry a suggestion. */
  can_reply: z.boolean().optional(),
  draft: z.string().trim().min(1).max(2000).optional().catch(undefined),
  /** Missing when its files could not be checked, which is not the same as having none. */
  files: z.array(z.object({
    index: z.number().int().min(1).nullish(),
    name: z.string().min(1).max(255),
    size: z.number().int().min(0).nullable().catch(null),
    type: z.string().max(127).nullish().catch(null),
  })).max(25).optional().catch(undefined),
});
export type MailRow = z.infer<typeof mailRowSchema>;

/** One bad row costs only itself. */
export function parseMailRows(value: unknown): MailRow[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = new Map<number, MailRow>();
  for (const item of value.slice(0, 50)) {
    const row = mailRowSchema.safeParse(item);
    if (row.success && !rows.has(row.data.number)) rows.set(row.data.number, row.data);
  }
  return rows.size ? [...rows.values()] : undefined;
}

const READ_LINK = /^#one-mail-read-([1-9]|[1-4][0-9]|50)$/i;
export const mailNumberOf = (href: unknown): number | null =>
  typeof href === "string" && READ_LINK.test(href.trim()) ? Number(READ_LINK.exec(href.trim())![1]) : null;

type Node = { type?: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: Node[] };

function linked(node: Node): number[] {
  const own = node.tagName === "a" ? mailNumberOf(node.properties?.href) : null;
  return [...(own === null ? [] : [own]), ...(node.children ?? []).flatMap(linked)];
}

/**
 * The email a line lists, when the line is one email: it starts with the email's link, or with a
 * bold sender and then the link, and names no other email. A mention inside a sentence is not a row.
 */
export function mailRowNumber(node: unknown): number | null {
  const parts = ((node as Node | undefined)?.children ?? []).filter((child) => child.type !== "text" || child.value?.trim());
  const [first, second, third] = parts;
  const link = first?.tagName === "a" ? first
    : first?.tagName === "strong" && second?.tagName === "a" ? second
      : first?.tagName === "strong" && second?.type === "text" && /^[^\p{L}\p{N}]{1,5}$/u.test(second.value ?? "") ? third : undefined;
  const number = link?.tagName === "a" ? mailNumberOf(link.properties?.href) : null;
  return number !== null && linked(node as Node).every((other) => other === number) ? number : null;
}

/**
 * True when the answer's own lines are the list, so a second list of the same emails is left out.
 * While the answer is still being written it is not known yet, and a list that vanishes is worse than none.
 */
export function answerListsMail(
  experience: { type: string; status?: string; mailRows?: readonly MailRow[] }, text: string, writing: boolean,
): boolean {
  return experience.type === "one.connector_read.v1" && experience.status === "ok" && Boolean(experience.mailRows?.length)
    && (writing || /\]\(#one-mail-read-\d+\)/.test(text));
}
