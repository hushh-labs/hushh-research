/** Gmail drafts behind the Follow-ups specs: one, kept as it was written. */
import type { FollowupMailbox, MailFollowup } from "@/lib/mail/mail-followup-model";
import type { DraftNames, SavedDraft } from "../../lib/mail/mail-saved-drafts";

export { DraftRefused, readOnlyReason, SaveUnconfirmed } from "../../lib/mail/mail-saved-drafts";

type Draft = NonNullable<MailFollowup["draft"]>;
export async function saveMailDraft() { return { content: "saved", names: { draft: "draft-1", source: "ms1.saved" } }; }
export async function readSavedDraft(_box: FollowupMailbox, draft: Draft, names: DraftNames, answering?: string): Promise<SavedDraft> {
  return {
    ...names, to: draft.to, cc: (draft.cc ?? []).join(", "), bcc: (draft.bcc ?? []).join(", "), subject: draft.subject, body: draft.body,
    formatted: false, reply: Boolean(answering), answers: answering ?? null, attachments: [], read_only: null,
  };
}
export async function openSavedDraft() { throw new Error("Not in these specs."); }
export async function deleteMailDraft() {}
