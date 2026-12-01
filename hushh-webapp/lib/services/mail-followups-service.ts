import { parseMailBrief } from "@/lib/mail/mail-brief-client";
import { parseSSEBlocks } from "@/lib/streaming/sse-parser";
import { z } from "zod";
import { notifyMailGrantsChanged, readOwnerConnectorWithWake } from "./private-google-connections";
import { ApiService } from "./api-service";
import {
  evidenceSchema,
  followupSchema,
  mailboxSchema,
  sourceListSchema,
  type FollowupMailbox,
  type MailFollowup,
} from "@/lib/mail/mail-followup-model";

function mailFollowupsClient() {
  async function responseFor(
    path: string,
    body: object,
    signal: AbortSignal,
    stream = false,
  ) {
    signal.throwIfAborted();
    const init = {
      method: "POST",
      cache: "no-store" as const,
      signal,
      headers: { "Content-Type": "application/json", ...(stream && { Accept: "text/event-stream" }) },
      body: JSON.stringify(body),
    };
    const request = () => ApiService.ownerPodRequest(
      "gmail/followups/" + path,
      init,
      stream,
      undefined,
      undefined,
      () => !signal.aborted,
    );
    const response = ["brief", "recent", "search", "open", "check", "draft"].includes(path)
      ? await readOwnerConnectorWithWake(request, signal, true)
      : await request();
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      const code = error?.detail?.code;
      if (response.status === 409 && ["MAIL_CONNECTION_CHANGED", "MAIL_RECONNECT_REQUIRED", "MAIL_CONNECT_REQUIRED"].includes(code)) {
        if (!signal.aborted) notifyMailGrantsChanged("recheck");
        throw new Error("Mailbox access changed. Check your connection.");
      }
      if (path === "track" && response.status === 422)
        throw new Error("Choose an email that includes the promise, or describe what you’re waiting for.");
      if (code === "MAIL_DRAFT_MODEL_ACCESS_UNAVAILABLE")
        throw new Error("The AI service couldn’t authorize this draft. Try again.");
      if (path === "draft")
        throw new Error("Couldn’t prepare this draft. Try again.");
      if (path === "check" || path === "track")
        throw new Error("Mail could not finish checking this email. Try again.");
      throw new Error("Couldn’t load this email. Try again.");
    }
    return response;
  }
  async function read<T>(path: string, body: object, schema: z.ZodType<T>, signal: AbortSignal) {
    const response = await responseFor(path, body, signal);
    const result = schema.parse(await response.json());
    signal.throwIfAborted();
    return result;
  }
  const selection = ({ account, connection }: FollowupMailbox) => ({
    account,
    connection,
  });
  return {
    brief: async (box: FollowupMailbox, signal: AbortSignal, onVerified?: (wire: unknown, partial?: boolean) => void) => {
      const response = await responseFor("brief", selection(box), signal, true);
      const accept = (wire: unknown, partial: boolean) => {
        signal.throwIfAborted();
        const brief = parseMailBrief(wire);
        if (brief.account !== box.account) throw new Error("Mailbox changed.");
        onVerified?.(wire, partial);
        return brief;
      };
      if (!response.headers?.get("content-type")?.startsWith("text/event-stream"))
        return accept(await response.json(), false);
      if (!response.body) throw new Error("Mail scan could not start.");
      const reader = response.body.getReader();
      // Web fetch releases its header timeout after admission. Close the body promptly
      // if the owner switches mailboxes while the model is still assessing a batch.
      const cancelRead = () => { void reader.cancel().catch(() => undefined); };
      signal.addEventListener("abort", cancelRead, {once: true});
      const decoder = new TextDecoder();
      let tail = "";
      try {
        signal.throwIfAborted();
        for (;;) {
          const part = await reader.read();
          signal.throwIfAborted();
          if (part.done) throw new Error("Mail scan stopped before it finished.");
          const parsed = parseSSEBlocks(decoder.decode(part.value, {stream: true}), tail);
          tail = parsed.remainder;
          for (const frame of parsed.events) {
            const wire = JSON.parse(frame.data);
            if (frame.event === "error") {
              if (["MAIL_CONNECTION_CHANGED", "MAIL_RECONNECT_REQUIRED", "MAIL_CONNECT_REQUIRED"].includes(wire.code))
                notifyMailGrantsChanged("recheck");
              throw new Error("Mail could not finish this scan.");
            }
            if (frame.event !== "brief" || typeof wire.scan?.complete !== "boolean") throw new Error("Invalid mail scan.");
            const brief = accept(wire, !wire.scan.complete);
            // A paused scan ends its stream on purpose, with its place saved: the caller asks again.
            if (wire.scan.complete || wire.scan.paused === true) return brief;
          }
        }
      } finally {
        signal.removeEventListener("abort", cancelRead);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
    recent: (box: FollowupMailbox, signal: AbortSignal) =>
      read("recent", selection(box), sourceListSchema, signal),
    account: (account: string, connection: string, signal: AbortSignal) =>
      read("account", { account, connection }, mailboxSchema, signal),
    search: (box: FollowupMailbox, query: string, signal: AbortSignal) =>
      read("search", { ...selection(box), query }, sourceListSchema, signal),
    open: (box: FollowupMailbox, source: string, signal: AbortSignal) =>
      read("open", { ...selection(box), source }, evidenceSchema, signal),
    summary: (box: FollowupMailbox, source: string, signal: AbortSignal) =>
      read("open", { ...selection(box), source, summarize: true }, evidenceSchema.extend({ summary: z.string().min(1).max(4000) }), signal),
    check: (box: FollowupMailbox, item: MailFollowup, signal: AbortSignal) =>
      read(
        "check",
        {
          ...selection(box),
          source: item.source,
          fulfilment: item.fulfilment,
          quote: item.quote,
          document: item.document,
          debtor: item.debtor,
        },
        z.object({
          source: z
            .string()
            .regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/)
            .nullable(),
          filename: z.string().max(255).nullable(),
          review: z.boolean().optional(),
          /** A file arrived that this agent could not read: the promise stays open for the owner to review. */
          arrived: z
            .object({ source: z.string().regex(/^ms1\.[A-Za-z0-9_-]{16,2044}$/), filename: z.string().min(1).max(255) })
            .optional(),
        }),
        signal,
      ),
    document: (
      box: FollowupMailbox,
      source: string,
      filename: string,
      signal: AbortSignal,
    ) =>
      read(
        "document",
        { ...selection(box), source, filename },
        z.object({ content: z.string().min(1) }),
        signal,
      ),
    draft: (
      box: FollowupMailbox,
      source: string,
      expectation: string,
      signal: AbortSignal,
    ) =>
      read(
        "draft",
        { ...selection(box), source, expectation },
        z.object({
          to: z.string().email(),
          subject: z.string().max(998),
          body: z.string().max(12000),
        }),
        signal,
      ),
    track: (
      box: FollowupMailbox,
      source: string,
      expectation: string,
      signal: AbortSignal,
      trackedQuotes: string[] = [],
    ) =>
      read(
        "track",
        {
          ...selection(box),
          source,
          expectation,
          tracked_quotes: trackedQuotes,
        },
        followupSchema,
        signal,
      ),
  };
}
export const MailFollowupsService = mailFollowupsClient();
