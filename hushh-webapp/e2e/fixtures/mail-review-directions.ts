import type { DraftWriting } from "@/lib/services/mail-followups-service";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";

import { MailFollowupsService as boundary } from "./mail-followups-boundaries";
export { ReplyRefused, SendRefused, SendUnconfirmed } from "./mail-followups-boundaries";

export const MAIL_FOLLOWUP_TEMPLATE = "agent_email.send_followup.v1";
export const areScheduledTasksAvailable = () => true;
export { formatLocalScheduleDateTime, isScheduledTaskId, scheduledRunBlockMessage } from "../../lib/services/pod-scheduled-tasks";
export class PodScheduleError extends Error {}
export class PodScheduledTasksClient {
  async status() { return { available: false, tasks: [], templates: [] }; }
}

declare global {
  interface Window {
    mailReviewDraft: (input: { box: FollowupMailbox; source: string; signer?: string; writing?: DraftWriting }) =>
      Promise<{ to: string; subject: string; body: string }>;
    mailReviewChoices: (input: { box: FollowupMailbox; source: string; title: string } & DraftWriting) => Promise<string[]>;
  }
}

// Only the provider is synthetic. The review and guidance controls are the production components.
export const MailFollowupsService = {
  ...boundary,
  draft: async (
    box: FollowupMailbox, source: string, _expectation: string, signal: AbortSignal,
    { writing, signer }: { writing?: DraftWriting; signer?: string },
  ) => {
    signal.throwIfAborted();
    const draft = await window.mailReviewDraft({ box, source, writing, signer });
    signal.throwIfAborted();
    return draft;
  },
  sendReply: async () => {
    document.documentElement.dataset.sent = "true";
    throw new Error("Review must never send.");
  },
  directions: async (
    box: FollowupMailbox, source: string, title: string, writing: DraftWriting, signal: AbortSignal,
  ): Promise<string[]> => {
    signal.throwIfAborted();
    const choices = await window.mailReviewChoices({ box, source, title, ...writing });
    signal.throwIfAborted();
    return choices;
  },
};
