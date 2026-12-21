import type { DraftWriting } from "@/lib/services/mail-followups-service";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";

declare global {
  interface Window {
    mailReviewChoices: (input: { box: FollowupMailbox; source: string; title: string } & DraftWriting) => Promise<string[]>;
  }
}

// Only the provider is synthetic. The review and guidance controls are the production components.
export const MailFollowupsService = {
  directions: async (
    box: FollowupMailbox, source: string, title: string, writing: DraftWriting, signal: AbortSignal,
  ): Promise<string[]> => {
    signal.throwIfAborted();
    const choices = await window.mailReviewChoices({ box, source, title, ...writing });
    signal.throwIfAborted();
    return choices;
  },
};
