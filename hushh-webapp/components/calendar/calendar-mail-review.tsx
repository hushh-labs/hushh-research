"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MailComposer, type MailComposerRequest } from "@/components/gmail/mail-composer";
import { ProfileConnectorsLink } from "@/components/profile/profile-connectors-link";
import { MailEmailDialog } from "@/components/gmail/mail-email-dialog";
import { openCalendarChat } from "@/lib/calendar/calendar-chat-handoff";
import { zoneAbbreviation, upperMeridiem } from "@/lib/calendar/calendar-insights-library-model";
import { rangeLabel } from "@/lib/calendar/calendar-schedule-model";
import { proposalBody } from "@/lib/calendar/calendar-proposal-mail";
import { bookingInstant } from "@/lib/calendar/calendar-booking-time";
import type { MailRequest } from "@/lib/calendar/calendar-mail-requests";
import { completeMailRequest, holdsMailbox, requestExpectation } from "@/lib/calendar/calendar-request-actions";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { VaultContext } from "@/lib/vault/vault-context";
import { MeetingTimeFields, type ReadMeetingDay } from "./calendar-followup-meeting-review";
import { RequestDetail } from "./calendar-followups-dialog";
import { InsightsFrame } from "./calendar-insights-sheets";
import sheet from "./calendar-insights-sheets.module.css";

/** Only the owner's words go to the existing Drive search in One. No mail text becomes a command. */
export function FindDocuments({ busy }: { busy: boolean }) {
  const [query, setQuery] = useState("");
  return <div className="space-y-2">
    <label className="grid gap-1 text-[12px]">Find documents in Drive
      <Input type="search" value={query} maxLength={160} placeholder="File name or topic"
        onChange={event => setQuery(event.target.value)} />
    </label>
    <Button type="button" className="rounded-[9px]" size="compact" variant="outline" disabled={busy || !query.trim()}
      onClick={() => openCalendarChat("Search my connected Google Drive for " + JSON.stringify(query.trim()) +
        ". Show matching files for my review. Do not send, attach or share anything.")}>Search Drive with One</Button>
  </div>;
}

const shortDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day)
  ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`)) : "";

function proposedTime(proposal: MailRequest["proposal"]) {
  if (!proposal) return "";
  try {
    const { date, start, end, timeZone } = proposal;
    const a = Date.parse(bookingInstant(date, start, timeZone));
    const b = Date.parse(bookingInstant(date, end, timeZone));
    return [shortDay(date), upperMeridiem(rangeLabel(a, b, timeZone)) + " " + zoneAbbreviation(timeZone, a),
      String((b - a) / 60000) + " min"].join(" · ");
  } catch { return ""; }
}

/** One request from email, answered from Calendar: the email, a reply, a time or done. */
export function CalendarMailReview({ readDay, request, zone, busy, onClose, onReview }: {
  readDay?: ReadMeetingDay; request: MailRequest; zone: string; busy: boolean; onClose: () => void;
  onReview: (start: string, end: string, timeZone: string) => void;
}) {
  // Read without requiring either provider: only saving needs an unlocked session, and it says so.
  const mail = usePrivateMailSession();
  const vault = useContext(VaultContext);
  const [view, setView] = useState<"detail" | "email">("detail");
  const [reply, setReply] = useState<MailComposerRequest | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState("");
  const work = useRef<AbortController | null>(null);
  useEffect(() => () => work.current?.abort(), []);
  // Read again at each save, so a reconnect during one is seen.
  const lanes = useRef(mail?.readableLanes);
  useEffect(() => { lanes.current = mail?.readableLanes; }, [mail?.readableLanes]);
  const { box, source, action } = request;
  const waiting = Boolean(action.mail?.waiting);
  const account = mail?.accounts?.find(row => row.accountId === box.account);
  const checked = mail?.private && !mail.inventoryFailed && !mail.resolving && !mail.revalidating;
  const needsMail = checked && (!account || account.credentialId !== box.connection ||
    account.status !== "connected" || !account.capabilities.manage);
  const proposed = proposedTime(request.proposal);
  const due = action.due ? shortDay(action.due) : "";
  const from = [`${waiting ? "Waiting on" : "From"} ${request.person || "Mail"}`, proposed ? "" : shortDay(request.askedOn)].filter(Boolean).join(" · ");

  /** A reply goes to the message the owner chose. Only the one that asked carries the ask with it. */
  const draft = (target = source) => {
    if (!target) return;
    setReply(target === source
      ? { kind: "reply", box, source: target, subject: action.title, to: null,
        ask: { expectation: requestExpectation(request), obligations: [{ title: action.title, reason: request.detail, status: "open" }] } }
      : { kind: "reply", box, source: target, subject: "", to: null });
  };
  const done = async () => {
    const userId = mail?.owner, vaultKey = vault?.getVaultKey(), vaultOwnerToken = vault?.vaultOwnerToken;
    if (!userId || !vaultKey || !vaultOwnerToken) { setFailed("Unlock your vault to save this."); return; }
    const controller = new AbortController();
    work.current = controller;
    setSaving(true);
    setFailed("");
    try {
      await completeMailRequest({ userId, vaultKey, vaultOwnerToken }, request, controller.signal, () => holdsMailbox(lanes.current, request.box));
      toast("Marked done.");
      onClose();
    } catch (error) {
      if (!controller.signal.aborted) setFailed(error instanceof Error ? error.message : "This could not be saved. Try again.");
    } finally {
      if (!controller.signal.aborted) setSaving(false);
    }
  };

  const answers = <>
    <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${sheet.pill} ${sheet.soft}`}
      disabled={busy || saving} onClick={() => void done()}>{saving ? "Saving…" : "Mark done"}</MorphyButton>
    {request.meeting && source && !waiting && needsMail ? <>
      <span>{account ? "Reconnect Mail to send a proposal." : "Connect Mail to send a proposal."}</span>
      <ProfileConnectorsLink connectorId="gmail" onClick={onClose} className={`${sheet.pill} ${sheet.soft}`}>
        {account ? "Reconnect Mail" : "Connect Mail"}
      </ProfileConnectorsLink>
    </> : source ? <MorphyButton type="button" variant="none" effect="fade" size="compact" className={`${sheet.pill} ${request.meeting ? sheet.soft : sheet.primary}`}
      disabled={busy || saving} onClick={() => waiting ? setView("email") : draft()}>{waiting ? "View mail" : "Draft reply"}</MorphyButton> : null}
  </>;

  return <>
    {reply ? <MailComposer request={reply} boxes={[box]} onClose={() => setReply(null)} mobilePresentation="dialog" showSender />
      : view === "email" && source ? <MailEmailDialog box={box} source={source} sender={request.person} onReply={draft} onClose={() => setView("detail")} />
      : <InsightsFrame title={action.title} onClose={onClose} plain canvas="card">
        <RequestDetail title={action.title} from={from} quote={proposed ? undefined : request.quote} note={proposed || request.detail} failed={failed}
          sendBy={due ? `${waiting ? "Expected by" : request.meeting ? "Reply by" : request.documents ? "Send by" : "Due"} ${due}` : ""}
          links={source && !waiting ? [{ label: "View email", run: () => setView("email") }] : []}
          actions={request.meeting ? null : answers}>
          {request.meeting ? <MeetingTimeFields key={JSON.stringify(request.proposal)} readDay={readDay} proposal={request.proposal} zone={zone} busy={busy || saving} onReview={onReview}
            onPropose={source && !waiting && !needsMail ? (start, end, timeZone) => setReply({
              kind: "reply", box, source, subject: action.title, to: null,
              initialBody: proposalBody(request.person, { start_at: start, end_at: end }, timeZone),
            }) : undefined}
            buttonClassName={`${sheet.pill} ${sheet.primary}`} trailing={answers} /> : null}
          {request.documents && !waiting ? <FindDocuments busy={busy || saving} /> : null}
        </RequestDetail>
      </InsightsFrame>}
  </>;
}
