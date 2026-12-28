import { followupReadGeneration, mailActionsSlot } from "./calendar-followup-resource";
import { readMonitor } from "./calendar-followup-sync";
import { coalescedInsightsRead, insightsResourceKey } from "./calendar-insights-resource";
import { CalendarFollowupsService, type FollowupPreviewRequest } from "@/lib/services/calendar-followups-service";
import type { MeetingAction } from "./calendar-insights-library-model";

type MailActions = Awaited<ReturnType<typeof readMailActions>>;

/**
 * The same requests are not read again for a minute: switching calendars or coming back to Insights
 * reuses them, and concurrent readers share one read. A change the owner makes, a lock or a
 * reconnect drops the copy at once, `force` reads past it, and a partial or still-scanning answer
 * is never kept, nor is "Mail is not connected", which the owner may be about to change. `grant` names the connected login, so a reconnected account starts over.
 */
export async function recentMailActions(
  userId: string, accountId: string, grant: string, getIdToken: () => Promise<string>, today: string, signal: AbortSignal, force = false,
): Promise<MailActions> {
  const slot = mailActionsSlot<MailActions>(userId, accountId, grant, today);
  if (slot.fresh && !force) return slot.fresh;
  const result = await coalescedInsightsRead(insightsResourceKey(userId, ["mail-actions", accountId, grant, today, followupReadGeneration()]), signal,
    async shared => readMailActions(userId, accountId, await getIdToken(), today, shared));
  // A lock or a reconnect while this was being read: what came back belongs to the session before it.
  if (!slot.current()) throw new DOMException("Email requests are out of date", "AbortError");
  if (result.connected && !result.partial && !result.checking) slot.store(result);
  return result;
}

/** Keep owner requests that still need review, including overdue documents.
 * Only expand conversations where the three-item preview omitted work. */
export async function readMailActions(userId: string, accountId: string, token: string, today: string, signal: AbortSignal) {
  const status = await readMonitor(userId, accountId, token, signal);
  const actions: MeetingAction[] = [];
  const titles: Record<string, string> = {};
  const result = { accountId, actions, titles, connected: status.mail_connected, partial: false, checking: false };
  if (!status.mail_connected || !status.monitoring_enabled) return result;
  if (status.monitor_current === false) return { ...result, partial: true };
  result.partial = status.coverage?.coverage === "needs_attention" || status.scan_state === "partial";
  result.checking = !result.partial && (status.scan_state === "pending" || status.coverage?.coverage === "catching_up");
  let offset: number | null = 0;
  for (let page = 0; page < 3 && offset !== null && !signal.aborted; page++) {
    try {
      const list = await CalendarFollowupsService.list(userId, accountId, token, signal, offset, "all");
      offset = list.next_offset ?? null;
      const overflow = list.conversations.filter(conv => conv.active_count > conv.preview_requests.length);
      const expanded = new Map<string, FollowupPreviewRequest[]>();
      for (let i = 0; i < overflow.length && !signal.aborted; i += 3) {
        await Promise.all(overflow.slice(i, i + 3).map(async conv => {
          try {
            const detail = await CalendarFollowupsService.detail(userId, accountId, conv.id, token, signal);
            expanded.set(conv.id, detail.requests);
          } catch { result.partial = true; }
        }));
      }
      for (const conv of list.conversations) {
        const requests = expanded.get(conv.id) ?? conv.preview_requests;
        for (const req of requests) {
          if (req.bucket === "snoozed" || req.bucket === "history") continue;
          if (req.state !== "pending" && req.state !== "needs_review" &&
              !(req.state === "snoozed" && req.bucket)) continue;
          const id = `mail:${accountId}:${req.id}`;
          if (titles[id]) continue;
          const due = req.due_date || req.proposed_date || null;
          actions.push({ id, mail: { accountId, requestId: req.id, waiting: req.responsibility === "other" },
            title: req.title, done: false, series: `mail:${accountId}:${conv.id}`, occurrenceRef: "",
            meetingDate: due || today, due, completedAt: null });
          titles[id] = conv.subject || "Email follow-up";
        }
      }
    } catch { result.partial = true; break; }
  }
  if (offset !== null) result.partial = true;
  return result;
}
