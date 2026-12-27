import { describe, expect, it } from "vitest";
import { applyReply } from "@/lib/mail/mail-followup-transitions";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const ref = (letter: string) => "ms1." + letter.repeat(24);
let made = 0;
function ask(quote: string, source = ref("r")) {
  return {
    key: String(++made).padStart(64, "0"), account: "x", connection: "y", source, thread: ref("t"),
    source_kind: "mail_thread", title: "Send the form", quote, waiting_on: "owner", participant: "Lab",
    debtor: "owner@example.test", fulfilment: "Send the form", document: null, due_date: null, promised_wording: null,
  } as unknown as MailFollowup;
}
const create = (item: MailFollowup) =>
  ({ id: item.key, status: "pending", revision: 1, title: item.title, mailFollowup: item }) as unknown as TodoItem;
const watched = { ...create(ask("I will review it.", ref("a"))) };
watched.mailFollowup = { ...watched.mailFollowup!, watching: true };

const apply = (rows: TodoItem[], ...asks: MailFollowup[]) =>
  applyReply(rows, watched, { asks }, "2026-12-24T00:00:00Z", create);

describe("a request found again in the same reply", () => {
  const whole = ask("Please send the signed form by Friday.");
  const saved = apply([watched], whole);

  it("is not added twice when its words are cut differently", () => {
    expect(saved).toHaveLength(2);
    expect(apply(saved, ask("send the signed  form by Friday"))).toBe(saved);
  });

  it("is not brought back after the owner finished or removed it", () => {
    for (const status of ["done", "deleted"] as const) {
      const rows = saved.map((row) => (row.id === whole.key ? { ...row, status } : row));
      expect(apply(rows, ask("send the signed form by Friday"))).toBe(rows);
    }
  });

  it("keeps a different request, and the same words in another email", () => {
    expect(apply(saved, ask("Can you confirm the address?"))).toHaveLength(3);
    expect(apply(saved, ask("Please send the signed form by Friday.", ref("s")))).toHaveLength(3);
  });

  it("keeps a longer quote that asks for more than the saved one", () => {
    const rows = apply([watched], ask("send the form"));
    expect(apply(rows, ask("Send the form and sign the lease."))).toHaveLength(3);
    expect(apply(saved, ask("Hi, please send the signed form by Friday."))).toBe(saved);
  });

  it("keeps two requests one answer lists, even when one quote holds the other", () => {
    expect(apply([watched], ask("Send the form and sign the lease."), ask("sign the lease"))).toHaveLength(3);
  });
});
