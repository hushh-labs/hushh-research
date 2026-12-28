/**
 * The approved send carries exactly the recipients the owner reviewed: the person replied to, and any
 * Cc or Bcc they chose. Nothing the draft screen merely remembers (when it was written, which
 * option produced it) is handed to the pod as a recipient.
 */

import { describe, expect, it, vi } from "vitest";

import { PodScheduledTasksClient } from "@/lib/services/pod-scheduled-tasks";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";

vi.mock("@/lib/services/api-service", () => ({ ApiService: {} }));

const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const box = { account: "acct", connection: "conn", address: "me@example.test" };
const item = {
  account: "acct", connection: "conn", source_kind: "mail_thread", key: "b".repeat(64), thread: sid("t"), source: sid("s"),
  title: "Choose", participant: "Morgan", debtor: "morgan@example.test", waiting_on: "owner", fulfilment: "A term",
  quote: "Please choose a payment term.", document: null, promised_wording: null,
} as MailFollowup;

async function approve(draft: Parameters<PodScheduledTasksClient["sendMailFollowup"]>[2]) {
  const client = new PodScheduledTasksClient("owner");
  const request = vi.spyOn(client as never, "request" as never).mockRejectedValue(new Error("captured") as never);
  await expect(client.sendMailFollowup(box, item, draft, 1_800_000_000, new AbortController().signal)).rejects.toThrow("captured");
  const [path, init] = request.mock.calls[0] as unknown as [string, { body: string }];
  expect(path).toBe("tasks");
  return JSON.parse(init.body).parameters;
}

describe("the approved send's recipients", () => {
  it("are the reviewed person, Cc and Bcc, and Reply all is a choice the pod re-derives from the email", async () => {
    const parameters = await approve({
      to: "morgan@example.test", subject: "Re: Terms", body: "Thirty days works.",
      cc: ["ankit@example.test"], bcc: ["audit@example.test"], replyAll: true, draftedAt: "2026-12-03T10:00:00.000Z",
    });
    expect(parameters.draft).toEqual({
      to: "morgan@example.test", subject: "Re: Terms", body: "Thirty days works.",
      cc: ["ankit@example.test"], bcc: ["audit@example.test"],
    });
    expect(parameters.reply_all).toBe(true);
  });

  it("add no one when the owner added no one", async () => {
    const parameters = await approve({ to: "morgan@example.test", subject: "Re: Terms", body: "Fine." });
    // Nothing new is sent, so an older pod that does not know these fields still accepts the reply.
    expect(parameters.draft).toEqual({ to: "morgan@example.test", subject: "Re: Terms", body: "Fine." });
    expect("reply_all" in parameters).toBe(false);
    expect("attachments" in parameters).toBe(false);
    expect(JSON.stringify(parameters)).not.toContain("draftedAt");
  });

  it("names each reviewed file by its digest", async () => {
    const file = { id: `att_${"f".repeat(24)}`, name: "plan.pdf", mime: "application/pdf", size: 4, sha256: "d".repeat(64) };
    const parameters = await approve({ to: "morgan@example.test", subject: "Re: Terms", body: "Attached.", attachments: [file] });
    expect(parameters.attachments).toEqual([{ id: file.id, size: 4, sha256: file.sha256 }]);
    expect(parameters.draft).not.toHaveProperty("attachments");
  });
});
