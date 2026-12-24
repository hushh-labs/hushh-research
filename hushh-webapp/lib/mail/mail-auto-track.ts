import { attentionAllowed, cardStamp } from "./mail-reminder-model";
import type { MailBrief } from "./mail-brief-client";
import type { FollowupMailbox, MailFollowup } from "./mail-followup-model";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { TodoListPkmService, type TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import { privateMailAccounts } from "@/lib/services/private-google-connections";

/** Only the specialist qualifies requests. Never use a partial stream or infer eligibility from copy. */
export async function promoteBrief(
  brief: MailBrief,
  box: FollowupMailbox,
  session: TodoWriteParams,
  signal: AbortSignal,
  sessionCurrent: () => boolean,
) {
  const current = () => !signal.aborted && sessionCurrent();
  // New pods verify live sync independently of analysis. Only a complete sync can
  // lend authority to verified threads while unrelated conversations are retried.
  const synced = brief.coverage?.syncComplete ?? (
    !brief.coverage?.mayBePartial && !brief.verification?.recovering && !brief.incomplete?.includes("attention")
  );
  if (
    !current() ||
    brief.account !== box.account ||
    brief.scanInProgress ||
    brief.scanPaused ||
    !synced
  )
    return;
  const eligible = brief.attention.flatMap((card) =>
    card.askedRole === "cc_only"
      ? []
      : card.obligations
          .filter((ask) => ask.autoTrack === true && ask.status === "open" && !ask.resolution)
          .map(ask => ({ ask, id: card.id, stamp: cardStamp(card) })),
  );
  if (!eligible.length) return;
  const saved = await TodoListPkmService.load(session);
  const allowed = attentionAllowed(saved.tasks, box, new Date());
  const origins = new Map<string, { id: string; stamp: string }>();
  const seen = new Set<string>();
  for (const { mailFollowup: item } of saved.tasks) {
    if (!item || item.account !== box.account || item.connection !== box.connection) continue;
    seen.add(JSON.stringify([item.source, item.quote]));
    if (item.next) seen.add(JSON.stringify([item.next.source, item.next.quote]));
  }
  async function verify() {
    const grants = await privateMailAccounts(signal);
    if (
      !current() ||
      !grants.some(
        (row) =>
          row.status === "connected" &&
          row.capabilities.read &&
          row.accountId === box.account &&
          row.credentialId === box.connection,
      )
    )
      throw new Error("Mailbox access changed.");
  }
  const findings: MailFollowup[] = [];
  let incomplete = false;
  for (const { ask, id, stamp } of eligible) {
    if (!current()) return;
    if (!allowed(id, stamp)) continue;
    const evidence = ask.evidence[0];
    if (!evidence || evidence.quote.length < 3 || evidence.quote.length > 500) continue;
    const key = JSON.stringify([evidence.sourceId, evidence.quote]);
    if (seen.has(key)) continue;
    seen.add(key);
    const known = {
      kind: ask.kind,
      title: ask.title,
      reason: ask.reason.slice(0, 220),
      quote: evidence.quote,
      ...(ask.due && { due_date: ask.due.date }),
    };
    try {
      const finding = await MailFollowupsService.track(
        box,
        evidence.sourceId,
        ask.title,
        signal,
        [],
        known,
        true,
      );
      if (
        finding.source !== evidence.sourceId ||
        finding.quote !== known.quote ||
        finding.title !== known.title ||
        finding.account !== box.account ||
        finding.connection !== box.connection ||
        finding.waiting_on !== (known.kind === "reply" ? "owner" : "participant")
      ) {
        incomplete = true;
        continue;
      }
      origins.set(finding.key, { id, stamp });
      findings.push(finding);
    } catch {
      if (!current()) return;
      incomplete = true;
    }
  }
  if (findings.length && current()) {
    await verify();
    const result = await TodoListPkmService.promoteMail(session, box, findings, current, verify, origins);
    if (!result.success) incomplete = true;
  }
  if (incomplete) throw new Error("Some follow-ups could not be verified.");
}
