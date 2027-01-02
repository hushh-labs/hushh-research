import { z } from "zod";

import { filtersForAgent, isFiltered, type MailFilters } from "@/lib/mail/mail-filters";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import {
  MAIL_PAGE_SIZE,
  mailChoiceSchema,
  mailInboxActionResultSchema,
  mailInboxPageSchema,
  mailMenuSchema,
  type MailChoice,
  type MailFolder,
  type MailInboxAction,
  type MailInboxActionResult,
  type MailInboxPage,
  type MailMenu,
} from "@/lib/mail/mail-inbox-model";
import { receiptMonthSchema, type ReceiptMonth } from "@/lib/mail/mail-receipt-month";
import { forgetConversations } from "@/lib/mail/prepared-conversation";
import { ApiService } from "./api-service";
import { notifyMailGrantsChanged, readOwnerConnectorWithWake } from "./private-google-connections";

/** Thrown by `act` when the mailbox was connected without permission to change mail. */
export class MailChangePermissionError extends Error {
  override name = "MailChangePermissionError";
}
/** Thrown by `act` when Gmail may or may not have applied the change. Never retry it blindly. */
export class MailOutcomeUnknownError extends Error {
  override name = "MailOutcomeUnknownError";
}
/** The owner's private agent is older than the Inbox. Nothing was read or changed. */
export class MailInboxNotAvailableError extends Error {
  override name = "MailInboxNotAvailableError";
}
/** The next-page position is no longer valid. Load the folder or search again from its first page. */
export class MailPageExpiredError extends Error {
  override name = "MailPageExpiredError";
}

const CONNECTION_CODES = new Set([
  "GMAIL_MAILBOX_CONNECTION_CHANGED",
  "GMAIL_NOT_CONNECTED",
  "GMAIL_RECONNECT_REQUIRED",
  "MAIL_ACCOUNT_CHANGED",
  "MAIL_CONNECTION_CHANGED",
  "MAIL_CONNECT_REQUIRED",
  "MAIL_RECONNECT_REQUIRED",
]);

const failureSchema = z.object({ detail: z.object({ code: z.string() }) });
const proposalSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("confirmation_required"),
    proposal_id: z.string().regex(/^gmod_[A-Za-z0-9_-]{16,64}$/),
    action: z.string(),
  }),
  // Every conversation was already gone, so there is nothing to confirm.
  z.object({ status: z.literal("no_match"), action: z.string() }),
]);
const confirmationSchema = z.object({
  proposalId: z.string(),
  kind: z.literal("gmail_mailbox"),
  result: mailInboxActionResultSchema.extend({ status: z.literal("executed") }),
});

async function failureCode(response: Response): Promise<string | null> {
  const parsed = failureSchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.detail.code : null;
}

/** A list of email: a folder, a search, or one of the owner's own labels in this mailbox. */
export type MailListAsked = { folder: MailFolder; query?: string; filters?: MailFilters; label?: string };

function listBody(box: FollowupMailbox, { folder, query: words, filters, label }: MailListAsked) {
  const query = words?.trim();
  return {
    account: box.account,
    connection: box.connection,
    folder,
    ...(label && { label }),
    ...(query && { query }),
    ...(filters && isFiltered(filters) && { filters: filtersForAgent(filters) }),
  };
}

/** The errors that mean the same thing for a read and for a change. Nothing was changed by either. */
function knownFailure(code: string | null): Error | null {
  if (code === "GMAIL_MODIFY_PERMISSION_REQUIRED")
    return new MailChangePermissionError("Allow One to change your mail to continue.");
  if (code === "GMAIL_MAILBOX_NOT_STARTED") return new Error("Couldn't make this change. Try again.");
  if (code && CONNECTION_CODES.has(code)) {
    notifyMailGrantsChanged("recheck");
    return new Error("Mailbox access changed. Check your connection.");
  }
  return null;
}

function post(path: string, body: object | null, signal: AbortSignal | null, isCurrent?: () => boolean) {
  return ApiService.ownerPodRequest(
    path,
    {
      method: "POST",
      cache: "no-store",
      ...(signal && { signal }),
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    },
    false,
    undefined,
    undefined,
    isCurrent,
  );
}

const outcomeUnknown = () =>
  new MailOutcomeUnknownError("Gmail didn't confirm this change. Check Gmail before trying again.");

export const MailInboxService = {
  /** What this mailbox's receipts add up to since a day. The agent reads them by fixed rules and says which ones it added. */
  async receiptsSince(box: FollowupMailbox, since: Date, signal: AbortSignal, before?: Date): Promise<ReceiptMonth> {
    signal.throwIfAborted();
    const body = { credential_id: box.connection, since: Math.floor(since.getTime() / 1000),
      ...(before && { before: Math.floor(before.getTime() / 1000) }) };
    const response = await readOwnerConnectorWithWake(
      () => post(`connectors/gmail/accounts/${box.account}/receipts/month`, body, signal, () => !signal.aborted),
      signal,
    );
    // An older agent does not know this read.
    if (response.status === 404 || response.status === 422)
      throw new MailInboxNotAvailableError("Your private agent needs an update to show this.");
    if (!response.ok) throw new Error("Couldn't add up your receipts.");
    return receiptMonthSchema.parse(await response.json());
  },

  /** One page of conversations. `folder` "all" with a query is search. */
  async page(
    box: FollowupMailbox,
    input: MailListAsked & { cursor?: string | null; limit?: number },
    signal: AbortSignal,
  ): Promise<MailInboxPage> {
    signal.throwIfAborted();
    const narrowed = Boolean(input.filters && isFiltered(input.filters));
    const body = {
      ...listBody(box, input),
      ...(input.cursor && { cursor: input.cursor }),
      ...(input.limit && { limit: input.limit }),
    };
    const response = await readOwnerConnectorWithWake(
      () => post("gmail/followups/inbox", body, signal, () => !signal.aborted),
      signal,
      true,
    );
    if (!response.ok) {
      if (response.status === 404)
        throw new MailInboxNotAvailableError("Your private agent needs an update to show this.");
      const code = await failureCode(response);
      // An older agent only knows whole pages.
      if (code === "INVALID_MAIL_REQUEST" && input.limit) return MailInboxService.page(box, { ...input, limit: undefined }, signal);
      // An older agent knows the Inbox but not its newer sections or filters, and refuses both.
      if (code === "INVALID_MAIL_REQUEST" && (narrowed || ["important", "promotions", "receipts", "label"].includes(input.folder)))
        throw new MailInboxNotAvailableError("Your private agent needs an update to show this.");
      if (code === "MAIL_PAGE_TOKEN_EXPIRED")
        throw new MailPageExpiredError("This list is out of date. Load it again.");
      throw knownFailure(code) ?? new Error("Couldn't load your mail. Try again.");
    }
    const page = mailInboxPageSchema.parse(await response.json());
    signal.throwIfAborted();
    return page;
  },

  /** The newest conversations of a list, up to 500, by name alone. None of them is read. */
  async choose(box: FollowupMailbox, input: MailListAsked, signal: AbortSignal): Promise<MailChoice> {
    signal.throwIfAborted();
    const response = await post("gmail/followups/inbox", { ...listBody(box, input), choose: true }, signal, () => !signal.aborted);
    if (!response.ok) {
      const code = await failureCode(response);
      // An older agent does not know this.
      if (response.status === 404 || code === "INVALID_MAIL_REQUEST")
        throw new MailInboxNotAvailableError("Your private agent needs an update to select more.");
      throw knownFailure(code) ?? new Error("Couldn't select more. Try again.");
    }
    return mailChoiceSchema.parse(await response.json());
  },

  /** The receipts count and the owner's own labels of one mailbox. An older agent refuses this. */
  async menu(box: FollowupMailbox, signal: AbortSignal): Promise<MailMenu> {
    signal.throwIfAborted();
    const response = await post("gmail/followups/account", { account: box.account, connection: box.connection, mail_menu: true }, signal, () => !signal.aborted);
    if (!response.ok) throw new Error("Couldn't load labels.");
    return z.object({ menu: mailMenuSchema }).parse(await response.json()).menu;
  },

  /**
   * Change 1 to 50 whole conversations. The owner's tap is the approval: the agent prepares one
   * single-use change, and this confirms it once. An abort before the confirmation changes nothing.
   * After it, the change is left to finish and is never sent again. `undo` takes back only what the
   * change before it moved, where a Restore brings back the whole conversation.
   */
  async act(
    box: FollowupMailbox,
    action: MailInboxAction,
    sources: readonly string[],
    signal: AbortSignal,
    undo = false,
  ): Promise<MailInboxActionResult> {
    const chosen = [...new Set(sources)];
    if (!chosen.length || chosen.length > MAIL_PAGE_SIZE)
      throw new RangeError(`Choose 1 to ${MAIL_PAGE_SIZE} conversations.`);
    signal.throwIfAborted();
    const prepare = (terms: { undo?: true }) => post(
      "actions/gmail/mailbox",
      { action, account: box.account, connection: box.connection, sources: chosen, ...terms },
      signal,
      () => !signal.aborted,
    );
    const exact = undo && (action === "trash" || action === "untrash");
    let prepared = await prepare(exact ? { undo: true } : {});
    // An older agent refuses the word it does not know. Nothing has changed yet, so it is asked its own way.
    if (exact && prepared.status === 422) prepared = await prepare({});
    if (!prepared.ok) {
      if (prepared.status === 404)
        throw new MailInboxNotAvailableError("Your private agent needs an update to change mail here.");
      throw knownFailure(await failureCode(prepared)) ?? new Error("Couldn't make this change. Try again.");
    }
    const proposal = proposalSchema.parse(await prepared.json());
    signal.throwIfAborted();
    if (proposal.action !== action) throw new Error("Couldn't make this change. Try again.");
    if (proposal.status === "no_match") return { action, done: [], failed: chosen };

    let confirmed: Response;
    try {
      confirmed = await post(`actions/${proposal.proposal_id}/confirm`, null, null);
    } catch {
      throw outcomeUnknown();
    } finally {
      forgetConversations();
    }
    if (!confirmed.ok) throw knownFailure(await failureCode(confirmed)) ?? outcomeUnknown();
    const receipt = confirmationSchema.safeParse(await confirmed.json().catch(() => null));
    if (!receipt.success || receipt.data.proposalId !== proposal.proposal_id || receipt.data.result.action !== action)
      throw outcomeUnknown();
    const { done, failed } = receipt.data.result;
    const answered = new Set([...done, ...failed]);
    // Every conversation that was asked for must be accounted for exactly once.
    if (answered.size !== done.length + failed.length || answered.size !== chosen.length || chosen.some((source) => !answered.has(source)))
      throw outcomeUnknown();
    return { action, done, failed };
  },
};
