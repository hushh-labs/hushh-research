"use client";

import { CheckCircle, MapPin, XCircle } from "@/components/icons";
import { admittedPortraitSource } from "@/lib/profile/provider-avatar";
import { safeMeetingUrl } from "@/lib/calendar/calendar-url";
import { repeatLabel } from "@/lib/calendar/invitation-series";
import { CalendarJoinLink } from "./calendar-join-link";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import type { CalendarHusshPeople, CalendarHusshPerson } from "@/lib/calendar/calendar-hussh-people";
import { CalendarMeetingIcon, eventTime } from "./calendar-schedule-presentation";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import styles from "./calendar-invitations.module.css";

export function invitationDescription(value?: string | null) {
  // Provider HTML is untrusted. Render text only; never mount its DOM or links.
  const text = (value || "").replace(/<br\s*\/?\s*>/gi, "\n").replace(/<\/p\s*>/gi, "\n").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
  // Calendar also uses paragraph boundaries to separate provider notes.
  return text
    .replace(/&#(?:0*64|x0*40);/gi, "@")
    .replace(/[\p{L}\p{N}_.!#$%&'*+=?^~{|}-]{1,128}@(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}(?![\p{L}\p{N}_])/gu, "")
    .trim();
}

export function invitationDateParts(event: CalendarInvitation, zone: string) {
  const value = event.start?.dateTime || (event.start?.date ? `${event.start.date}T12:00:00Z` : "");
  const date = new Date(value);
  const timeZone = event.start?.date ? "UTC" : zone;
  if (!Number.isFinite(date.getTime())) return null;
  return { month: date.toLocaleDateString("en", { timeZone, month: "short" }), day: date.toLocaleDateString("en", { timeZone, day: "numeric" }),
    weekday: date.toLocaleDateString("en", { timeZone, weekday: "short" }), dateLabel: date.toLocaleDateString(undefined, { timeZone, dateStyle: "full" }) };
}
export function InvitationDate({ event, zone }: { event: CalendarInvitation; zone: string }) {
  const parts = invitationDateParts(event, zone);
  if (!parts) return null;
  return <span className={styles.dateBlock} aria-label={parts.dateLabel}>
    <span>{parts.month.toUpperCase()}</span>
    <strong>{parts.day}</strong>
    <small>{parts.weekday}</small>
  </span>;
}

export type InvitationPeople = CalendarHusshPeople;

export function invitationPerson(people: InvitationPeople, email?: string | null) {
  return people.get(email?.trim().toLowerCase() || "");
}

/** A matched person shows the name Connect shows; the provider label and address are fallbacks. */
export function invitationPersonName(person: CalendarHusshPerson | undefined, ...fallbacks: Array<string | null | undefined>) {
  const values = [person?.displayName, ...fallbacks].map(value => value?.trim()).filter(Boolean);
  const name = values.find(value => !value?.includes("@"));
  if (name) return name;
  return (values[0]?.split("@")[0]?.split("+")[0] || "").split(/[._-]+/).map(part => part.replace(/\d+$/, "")).filter(Boolean)
    .map(part => part[0]!.toUpperCase() + part.slice(1)).join(" ");

}

export function InvitationAvatar({ name, photoUrl, userId, size = "md" }: { name: string; email?: string | null; photoUrl?: string | null; userId?: string | null; size?: "md" | "lg" }) {
  const cleanPhoto = photoUrl?.trim() || "";
  const safePhoto = admittedPortraitSource(cleanPhoto) ? cleanPhoto : null;
  return <CalendarPersonAvatar userId={userId} name={name} photoUrl={safePhoto} className={styles.avatar} size={size} source="hussh" />;
}

export function declineReason(comment?: string | null): string {
  return invitationDescription(comment) || "No reason shared.";
}

function guestStatus(status?: string | null) {
  if (status === "accepted") return "Accepted";
  if (status === "declined") return "Declined";
  if (status === "tentative") return "Maybe";
  if (status === "needsAction") return "Awaiting reply";
  return "Response unavailable";
}

export function CalendarInvitationDetail({ event, zone, people = new Map(), profileUserIds, workspaceLayout = false, accountEmail }: { event: CalendarInvitation; zone: string; people?: InvitationPeople; profileUserIds?: ReadonlySet<string>; workspaceLayout?: boolean; accountEmail?: string | null }) {
  const profileId = (person?: CalendarHusshPerson) => person && profileUserIds?.has(person.userId) ? person.userId : undefined;
  const organizerEmail = event.organizer?.email?.trim().toLowerCase();
  const organizerPerson = invitationPerson(people, event.organizer?.email);
  const organizerName = invitationPersonName(organizerPerson, event.organizer?.displayName, event.organizer?.email) || "Organizer";
  const guests = [...(event.attendees || [])];
  const syntheticOrganizer = (organizerEmail || event.organizer?.displayName) && !guests.some(person => person.organizer || (organizerEmail && person.email?.trim().toLowerCase() === organizerEmail))
    ? { email: event.organizer?.email, display_name: event.organizer?.displayName, response_status: null, comment: null }
    : null;
  if (syntheticOrganizer) guests.unshift(syntheticOrganizer);
  const isOrganizer = (person: typeof guests[number]) => person.organizer || person === syntheticOrganizer || Boolean(organizerEmail && person.email?.trim().toLowerCase() === organizerEmail);
  const rank = (person: typeof guests[number]) => isOrganizer(person) ? 0 : person.response_status === "accepted" ? 1 : 2;
  guests.sort((left, right) => rank(left) - rank(right));
  const counts = {
    yes: guests.filter(person => person.response_status === "accepted").length,
    awaiting: guests.filter(person => guestStatus(person.response_status) === "Awaiting reply").length,
    declined: guests.filter(person => person.response_status === "declined").length,
    maybe: guests.filter(person => person.response_status === "tentative").length,
    unknown: guests.filter(person => guestStatus(person.response_status) === "Response unavailable").length,
  };
  const responseSummary = Object.entries(counts).filter(([, count]) => count > 0).map(([label, count]) => `${count} ${label}`).join(", ");
  const join = event.response_status === "accepted" ? safeMeetingUrl(event.conference_url) : null;
  const provider = event.conference_name || (join ? new URL(join).hostname : "");
  return <article className={styles.detailCard} aria-label={`Invitation details: ${event.title}`}>
    <div className={styles.detailHeading}>
      <InvitationDate event={event} zone={zone} />
      <div className={styles.copy}><h2>{event.title}</h2><p className={styles.muted}>{[repeatLabel(event.recurrence_summary), event.next_time || eventTime(event, zone)].filter(Boolean).join(" · ")}</p>
        {join ? <div className={styles.meeting}><span className={styles.meetingProvider}><CalendarMeetingIcon provider={provider} /><span>{provider}</span></span><CalendarJoinLink url={join} accountEmail={event.account_email || accountEmail} /></div> : null}
      </div>
    </div>
    {event.conflict_summary && <div className={styles.detailSection}><p className={styles.sectionLabel}>Conflicts</p><p>{event.conflict_summary}</p></div>}
    {workspaceLayout ? <>
    {event.description || event.location ? <div className={styles.detailSection}>
      {event.description ? <><p className={styles.sectionLabel}>Description</p><p className={styles.description}>{invitationDescription(event.description).slice(0, 100)}</p>{invitationDescription(event.description).length > 100 && <details><summary>Full description</summary><p className={styles.description}>{invitationDescription(event.description)}</p></details>}</> : null}
      {event.location ? <p className={styles.location}><MapPin aria-hidden className="size-4 shrink-0" />{event.location}</p> : null}
    </div> : null}
    <div className={styles.detailSection}><p className={styles.sectionLabel}>Guests ({guests.length})</p>
      {responseSummary ? <p className={styles.attendeeSummary}>{responseSummary}</p> : null}
      <ul className={styles.guestList} aria-label="Guests">{guests.map((attendee, index) => {
        const person = invitationPerson(people, attendee.email);
        const organizer = isOrganizer(attendee);
        const name = attendee.self ? "You" : invitationPersonName(person, organizer ? event.organizer?.displayName : null, attendee.display_name, attendee.email) || "Guest";
        const photo = person?.photoUrl;
        return <li key={`${attendee.email || "guest"}:${index}`} aria-label={name}>
          <span className={styles.guestAvatar} data-guest-avatar>
            <InvitationAvatar userId={attendee.self ? undefined : profileId(person)} name={name} email={attendee.email} photoUrl={photo} />
            {attendee.response_status === "accepted" ? <CheckCircle aria-hidden="true" weight="fill" data-accepted-indicator className={styles.guestAccepted} /> : null}
            {attendee.response_status === "declined" ? <XCircle aria-hidden="true" weight="fill" data-declined-indicator className={styles.guestDeclined} /> : null}
          </span>
          <span className={styles.guestCopy}><span>{name}</span>{photo ? <span className="sr-only">HUSSH profile photo</span> : null}<small>{organizer ? `Organiser · ${guestStatus(attendee.response_status)}` : guestStatus(attendee.response_status)}</small>{attendee.response_status === "declined" ? <small className={styles.declineReason}>{declineReason(attendee.comment)}</small> : null}</span>
        </li>;
      })}</ul>
    </div></> : <>
    <div className={styles.detailSection}><p className={styles.sectionLabel}>Organiser</p><div className={styles.person}><InvitationAvatar userId={profileId(organizerPerson)} name={organizerName} email={event.organizer?.email} photoUrl={organizerPerson?.photoUrl} size="lg" /><div className={styles.copy}><p>{organizerName}</p></div></div>
      {event.description ? <><p className={`${styles.sectionLabel} ${styles.descriptionLabel}`}>Description</p><p className={styles.description}>{invitationDescription(event.description).slice(0, 100)}</p>{invitationDescription(event.description).length > 100 && <details><summary>Full description</summary><p className={styles.description}>{invitationDescription(event.description)}</p></details>}</> : null}
      {event.location ? <p className={styles.location}><MapPin aria-hidden className="size-4 shrink-0" />{event.location}</p> : null}
    </div>
    <div className={styles.detailSection}><p className={styles.sectionLabel}>Attendees ({event.attendee_count || guests.length || "unavailable"})</p><ul className={styles.attendees}>{guests.map((attendee, index) => <li key={`${attendee.email}:${index}`} data-declined={attendee.response_status === "declined" || undefined}>
      <InvitationAvatar userId={attendee.self ? undefined : profileId(invitationPerson(people, attendee.email))} name={invitationPersonName(invitationPerson(people, attendee.email), attendee.display_name, attendee.email) || "?"} email={attendee.email} photoUrl={invitationPerson(people, attendee.email)?.photoUrl} /><span>{attendee.self ? "You" : invitationPersonName(invitationPerson(people, attendee.email), attendee.display_name, attendee.email)}</span><small>{attendee.response_status === "needsAction" ? "No reply" : guestStatus(attendee.response_status)}</small>{attendee.response_status === "declined" && attendee.comment ? <small className={styles.declineReason}>{declineReason(attendee.comment)}</small> : null}
    </li>)}</ul></div></>}
  </article>;
}
