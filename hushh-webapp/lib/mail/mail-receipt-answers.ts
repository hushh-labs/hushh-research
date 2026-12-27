import { z } from "zod";

import { DurableResourceError } from "@/lib/services/durable-resource-error";
import { PrivateMailStateService } from "@/lib/services/private-mail-state-service";
import type { FollowupMailbox } from "./mail-followup-model";
import type { Money, ReceiptMonthTotal } from "./mail-receipt-month";
import type { ReceiptStoreSession } from "./receipt-store";

/** What the owner says about an email: they paid this much, or it is not a cost. */
const answerSchema = z.object({
  paid: z.boolean(),
  money: z.object({ currency: z.string().min(1).max(3), minor: z.number().int().safe() }).nullable(),
  /** When the email came. An answer is dropped once no month on screen can need it. */
  at: z.string(),
});
export type ReceiptAnswer = z.infer<typeof answerSchema>;
/** By the sealed reference of the email. It is the same each time the email is read. */
export type ReceiptAnswers = Readonly<Record<string, ReceiptAnswer>>;
const storedSchema = z.object({ version: z.literal(1), answers: z.record(z.string(), answerSchema) });

export type ReceiptAnswerStore = {
  read: (box: FollowupMailbox, signal: AbortSignal) => Promise<ReceiptAnswers>;
  /** Null takes an answer back. */
  save: (box: FollowupMailbox, source: string, answer: ReceiptAnswer | null) => Promise<void>;
};

const KEEP_MS = 367 * 86_400_000;

/** The answers with one changed, without those too old to matter. A record too large to save is refused, never cut. */
export function withAnswer(answers: ReceiptAnswers, source: string, answer: ReceiptAnswer | null, now = Date.now()): ReceiptAnswers {
  const next = Object.entries(answers).filter(([key, { at }]) => key !== source && !(now - Date.parse(at) > KEEP_MS));
  if (answer) next.push([source, answer]);
  return Object.fromEntries(next);
}

/** Kept by the owner's private agent, one record per mailbox, sealed with the vault key before it leaves here. */
export function receiptAnswerStore(session: ReceiptStoreSession): ReceiptAnswerStore {
  const mailbox = (box: FollowupMailbox) => ({ accountId: box.account, credentialId: box.connection });
  const load = async (box: FollowupMailbox, signal?: AbortSignal) => {
    const held = await PrivateMailStateService.read({ ...session, signal }, mailbox(box), "receipt_answers");
    return { revision: held?.revision ?? 0, answers: held ? storedSchema.parse(held.value).answers : {} };
  };
  // One at a time, so two quick answers do not race each other.
  let last: Promise<unknown> = Promise.resolve();
  return {
    read: async (box, signal) => {
      await last; // An answer still being saved is part of what is read.
      return (await load(box, signal)).answers;
    },
    save: (box, source, answer) => {
      const write = async (tries = 3): Promise<void> => {
        const { revision, answers } = await load(box);
        try {
          await PrivateMailStateService.write(session, mailbox(box), "receipt_answers", { version: 1, answers: withAnswer(answers, source, answer) }, revision);
        } catch (error) {
          // Another device answered in between. Its answer is read first, then this one is added.
          if (tries > 1 && error instanceof DurableResourceError && error.code === "stale_version") return write(tries - 1);
          throw error;
        }
      };
      const saving = last.then(() => write());
      last = saving.catch(() => undefined);
      return saving;
    },
  };
}

/** The month with the owner's answers in it. "Paid" speaks only for an email the rules left open. "Not a cost" speaks for any. */
export function applyAnswers(month: ReceiptMonthTotal, answers: ReceiptAnswers): ReceiptMonthTotal {
  const net = new Map(month.net.map(({ currency, minor }) => [currency, minor]));
  // "$" and US dollars look the same on screen, so they are one line.
  const same = (currency: string) => {
    const twin = currency === "$" ? "USD" : currency === "USD" ? "$" : null;
    return twin && !net.has(currency) && net.has(twin) ? twin : currency;
  };
  let { counted, not_counted } = month;
  const rows = month.rows.map((told) => {
    // Answered while only its other mailbox was shown: it is that email, so Undo finds the answer.
    const twin = answers[told.source] ? undefined : told.twins?.find(({ source }) => answers[source]);
    const row = twin ? { ...told, source: twin.source, box: twin.box, thread_ref: twin.thread_ref } : told;
    const answer = answers[row.source];
    if (!answer || (answer.paid && (!answer.money || !row.not_counted))) return row;
    if (!row.not_counted) {
      const { currency, minor } = row.money!;
      net.set(currency, (net.get(currency) ?? 0) - minor);
      counted -= 1;
      return { ...row, not_counted: "removed" as const, answer: "left_out" as const };
    }
    not_counted -= 1;
    if (!answer.paid) return { ...row, answer: "left_out" as const };
    const money: Money = { currency: same(answer.money!.currency), minor: answer.money!.minor };
    net.set(money.currency, (net.get(money.currency) ?? 0) + money.minor);
    counted += 1;
    return { ...row, money, not_counted: null, answer: "paid" as const };
  });
  return { ...month, counted, not_counted, rows, net: [...net].map(([currency, minor]) => ({ currency, minor })) };
}
