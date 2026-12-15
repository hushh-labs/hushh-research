"use client";

import { useEffect, useRef, useState } from "react";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { copyWhenReady, linkAddress } from "@/lib/calendar/calendar-booking-link-model";
import { ownerRequest, type Account, type Link, type Review, type Schedule, type Settings, type Shift } from "@/lib/services/calendar-booking-links";

const control = "rounded-xl border bg-background px-3 py-2 w-full mt-1";
const button = "rounded-full border px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50";
const primary = "rounded-full bg-primary px-4 py-2 font-semibold text-primary-foreground disabled:opacity-50";
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function shifts(value: Shift[] = []) {
  return value.map((shift) => shift.start + "–" + shift.end).join(", ") || "Off";
}

/** Hours One proposed, shown for the owner to confirm. They are changed by asking One, not edited here. */
function ScheduleSummary({ schedule }: { schedule: Schedule }) {
  return (
    <div className="space-y-2">
      <strong>{schedule.name} · {schedule.time_zone}</strong>
      {DAYS.map((name, index) => (
        <div key={name} className="flex flex-wrap items-center gap-2 py-1">
          <span className="min-w-12 font-medium">{name}</span>
          {shifts(schedule.weekly[String(index)])}
        </div>
      ))}
      <h4 className="font-medium">Date overrides</h4>
      {Object.keys(schedule.overrides).sort().map((date) => (
        <div key={date} className="flex flex-wrap items-center gap-2 py-1">
          <span className="min-w-12 font-medium">{date}</span>
          {shifts(schedule.overrides[date])}
        </div>
      ))}
    </div>
  );
}

/** The review One prepares in chat: the owner reads it, may change where it books, and confirms. */
export function BookingReview({ getIdToken, reviewId, close }: {
  getIdToken: () => Promise<string>;
  reviewId: string;
  close?: () => void;
}) {
  const getToken = useRef(getIdToken);
  useEffect(() => { getToken.current = getIdToken; });
  const [review, setReview] = useState<Review>();
  const [event, setEvent] = useState<Settings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState<Link>();
  const [done, setDone] = useState(false);

  useEffect(() => {
    let active = true;
    void getToken.current()
      .then((token) => ownerRequest<Review>(token, { action: "preview", id: reviewId }))
      .then((data) => { if (active) { setReview(data); setEvent(data.event); } })
      .catch((failure) => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [reviewId]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  async function confirm() {
    if (!review) return;
    setBusy(true);
    setError("");
    try {
      const result = await ownerRequest<Link>(await getToken.current(), {
        action: "confirm",
        id: review.id,
        ...(event ? { destination_account_id: event.destination_account_id, conflict_account_ids: event.conflict_account_ids } : {}),
      });
      setDone(true);
      if (result.public_token) setSaved(result);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Try again.");
    } finally {
      setBusy(false);
    }
  }

  const accounts: Account[] = review?.accounts ?? [];
  const schedule = review?.schedule || review?.schedule_preview;
  const patch = (changes: Partial<Settings>) => event && setEvent({ ...event, ...changes });

  return (
    <SurfaceCard className="mx-auto my-3 w-full min-w-0 max-w-[calc(var(--app-shell-agent)-2*var(--page-inline-gutter-standard))] space-y-3 p-4 text-sm [overflow-wrap:anywhere] [&_input]:min-w-0 [&_input]:max-w-full [&_select]:min-w-0 [&_button]:max-w-full">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-base font-semibold">Review Calendar settings</strong>
        {close && <button className={button} onClick={close}>Close</button>}
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {done ? (
        <div role="status">
          {saved ? (
            <>
              {saved.event.title} ·{" "}
              <button className={button} onClick={() => void copyWhenReady(Promise.resolve(linkAddress(saved))).then((ok) => setCopied(ok))}>
                {copied ? "Copied!" : "Copy Link"}
              </button>
            </>
          ) : "Hours saved."}
        </div>
      ) : (
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          {event && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label>Title<input className={control} readOnly value={event.title} /></label>
                <label>Duration in minutes<input className={control} type="number" readOnly value={event.duration_minutes} /></label>
                <label>Location
                  <select disabled className={control} value={event.location_config.kind}>
                    {["google_meet", "in_person", "phone", "custom_link"].map((kind) => (
                      <option key={kind} value={kind}>{kind === "google_meet" ? "Google Meet" : kind.replace("_", " ")}</option>
                    ))}
                  </select>
                </label>
                <label>Destination Account
                  <select
                    className={control}
                    value={event.destination_account_id}
                    onChange={(change) => patch({ destination_account_id: change.target.value, conflict_account_ids: Array.from(new Set([...event.conflict_account_ids, change.target.value])) })}
                  >
                    {accounts.filter((account) => account.writable).map((account) => (
                      <option key={account.id} value={account.id}>{account.label}</option>
                    ))}
                  </select>
                </label>
                {event.location_config.kind !== "google_meet" && (
                  <label>Location details<input className={control} readOnly value={event.location_config.value} /></label>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                Check conflicts on{" "}
                {accounts.map((account) => (
                  <label key={account.id}>
                    <input
                      disabled={account.id === event.destination_account_id}
                      type="checkbox"
                      checked={event.conflict_account_ids.includes(account.id)}
                      onChange={(change) => patch({
                        conflict_account_ids: change.target.checked
                          ? [...event.conflict_account_ids, account.id]
                          : event.conflict_account_ids.filter((id) => id !== account.id),
                      })}
                    />{" "}
                    {account.label}
                  </label>
                ))}
              </div>
              {!event.destination_account_id && <p>Connect a writable Google Calendar account.</p>}
              <div className="space-y-1">
                <p>{event.description}</p>
                <p>
                  {event.is_active ? "Active" : "Paused"} · {event.requires_owner_confirmation ? "Requires approval" : "Instant booking"} ·{" "}
                  {event.max_uses ? "Single use" : "Reusable"} · {event.expires_at ? new Date(event.expires_at).toLocaleString() : "No expiry"}
                </p>
                <p>
                  {event.minimum_notice_minutes} min notice · {event.booking_window_days} days ahead · {event.before_buffer_minutes} / {event.after_buffer_minutes} min buffers ·{" "}
                  {event.slot_interval_minutes || event.duration_minutes} min steps · {event.daily_booking_limit || "Unlimited"} per day
                </p>
                {event.custom_questions.map((question) => <p key={question}>{question}</p>)}
              </div>
            </>
          )}
          {schedule && <ScheduleSummary schedule={schedule} />}
          {review && (
            <button className={primary} disabled={!!event && !event.destination_account_id} onClick={() => void confirm()}>Confirm</button>
          )}
        </fieldset>
      )}
    </SurfaceCard>
  );
}
