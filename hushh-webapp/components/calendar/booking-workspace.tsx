"use client";
import type { GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { useState, useEffect, useId, useRef } from "react";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import {
  MorphyCombobox,
  type MorphyComboboxOption,
} from "@/lib/morphy-ux/ui/searchable-combobox";
import {
  ownerRequest,
  bookingUrl,
  type Settings,
  type Workspace,
  type Link,
  type Review,
  type Schedule,
  type Shift,
  type Account,
} from "@/lib/services/calendar-booking-links";
function limitLabel(limit: unknown) {
  if (limit === 1) return "Single use";
  if (limit == null) return "Reusable";
  return typeof limit === "number" && limit > 1 ? `${limit} uses` : "Limited use";
}
const control = "rounded-xl border bg-background px-3 py-2 w-full mt-1";
const LOCATION_OPTIONS: readonly MorphyComboboxOption[] = (
  ["google_meet", "in_person", "phone", "custom_link"] as const
).map((k) => ({
  value: k,
  label: k === "google_meet" ? "Google Meet" : k.replace("_", " "),
}));
const button =
  "rounded-full border px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50";
const primary =
  "rounded-full bg-primary px-4 py-2 font-semibold text-primary-foreground disabled:opacity-50";
function defaults(accounts: Account[]): Settings {
  const writable = accounts.filter((a) => a.writable);
  return {
    title: "30 Min Meeting",
    duration_minutes: 30,
    location_config: { kind: "google_meet", value: "" },
    destination_account_id:
      (writable.find((a) => a.id === "default") || writable[0])?.id || "",
    conflict_account_ids: accounts.map((a) => a.id),
    requires_owner_confirmation: false,
    custom_questions: [],
    before_buffer_minutes: 0,
    after_buffer_minutes: 0,
    minimum_notice_minutes: 60,
    booking_window_days: 30,
  };
}
function shifts(value: Shift[] = []) {
  return value.map((v) => v.start + "–" + v.end).join(", ") || "Off";
}
function ScheduleEditor({
  value,
  onSave,
  review = false,
}: {
  value: Schedule;
  onSave: (s: Schedule) => void;
  review?: boolean;
}) {
  const [schedule, setSchedule] = useState(value);
  const [date, setDate] = useState("");
  function row(key: string, label: string, kind: "weekly" | "overrides") {
    const values = schedule[kind][key] || [];
    function update(next: Shift[]) {
      setSchedule({ ...schedule, [kind]: { ...schedule[kind], [key]: next } });
    }
    return (
      <div key={key} className="flex flex-wrap items-center gap-2 py-1">
        <span className="min-w-12 font-medium">{label}</span>
        {review ? (
          shifts(values)
        ) : (
          <>
            {!values.length && "Off"}
            {values.map((v, i) => (
              <div key={i} className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                {(["start", "end"] as const).map((k) => (
                  <input
                    key={k}
                    aria-label={label + " " + k}
                    className="rounded-lg border bg-background p-1"
                    type="time"
                    value={v[k]}
                    onChange={(e) =>
                      update(
                        values.map((item, j) =>
                          j === i ? { ...item, [k]: e.target.value } : item,
                        ),
                      )
                    }
                  />
                ))}
                <button
                  aria-label={"Remove shift " + label}
                  onClick={() => update(values.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </div>
            ))}
            <button
              className={button}
              onClick={() =>
                update([
                  ...values,
                  {
                    start: values.length ? "14:00" : "09:00",
                    end: values.length ? "18:00" : "17:00",
                  },
                ])
              }
            >
              + Shift
            </button>
            {kind === "overrides" && (
              <button
                onClick={() => {
                  const overrides = { ...schedule.overrides };
                  delete overrides[key];
                  setSchedule({ ...schedule, overrides });
                }}
              >
                Reset
              </button>
            )}
          </>
        )}
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <strong>
        {schedule.name} · {schedule.time_zone}
      </strong>
      {!review && (
        <label className="block">
          Time zone
          <input
            className={control}
            value={schedule.time_zone}
            onChange={(e) =>
              setSchedule({ ...schedule, time_zone: e.target.value })
            }
          />
        </label>
      )}
      {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((name, i) =>
        row(String(i), name, "weekly"),
      )}
      <h4 className="font-medium">Date overrides</h4>
      {Object.keys(schedule.overrides)
        .sort()
        .map((d) => row(d, d, "overrides"))}
      {!review && (
        <>
          <input
            type="date"
            className="rounded-xl border bg-background p-2"
            value={date}
            aria-label="Override date"
            onChange={(e) => setDate(e.target.value)}
          />
          <button
            className={button}
            disabled={!date}
            onClick={() =>
              setSchedule({
                ...schedule,
                overrides: { ...schedule.overrides, [date]: [] },
              })
            }
          >
            Block day
          </button>
          <div>
            <button className={primary} onClick={() => onSave(schedule)}>
              Confirm hours
            </button>
          </div>
        </>
      )}
    </div>
  );
}
export function BookingWorkspace({
  getIdToken,
  reviewId,
  status,
  close,
}: {
  getIdToken: () => Promise<string>;
  status?: GoogleCalendarStatus;
  reviewId?: string;
  close?: () => void;
}) {
  const baseId = useId();
  const getToken = useRef(getIdToken);
  getToken.current = getIdToken;
  const [workspace, setWorkspace] = useState<Workspace>();
  const [review, setReview] = useState<Review>();
  const initial =
    status?.accounts
      ?.filter((a) => a.connected && a.status === "connected")
      .map((a) => ({
        id: a.account_id,
        label: a.google_email || a.account_id,
        writable: a.access_level === "manage",
      })) ??
    (status?.connected
      ? [
          {
            id: "default",
            label: status.google_email
              ? "Primary · " + status.google_email
              : "Primary",
            writable: status.access_level === "manage",
          },
        ]
      : []);
  const [event, setEvent] = useState<Settings | undefined>(() =>
    status ? defaults(initial) : undefined,
  );
  const [edit, setEdit] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [saved, setSaved] = useState<Link>();
  const [done, setDone] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (status && !revision) return;
    let active = true;
    void getToken
      .current()
      .then((token) =>
        ownerRequest<Workspace | Review>(
          token,
          reviewId
            ? { action: "preview", id: reviewId }
            : { action: "workspace" },
        ),
      )
      .then((data) => {
        if (!active) return;
        if ("links" in data) {
          setWorkspace(data);
          setEvent((current) => current || defaults(data.accounts));
        } else {
          setReview(data);
          setEvent(data.event);
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [reviewId, revision, status]);
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setCopied("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Try again.");
    } finally {
      setBusy(false);
    }
  }
  async function copy(link: Link) {
    await navigator.clipboard.writeText(
      link.url?.startsWith("https://")
        ? link.url
        : bookingUrl(link.public_token),
    );
    setCopied(link.id);
    setTimeout(() => setCopied(""), 2500);
  }
  async function save(
    body: { id?: string; event?: Partial<Settings>; schedule?: Schedule },
    autoCopy = false,
  ) {
    const token = await getToken.current();
    const draft =
      review ||
      (await ownerRequest<Review>(token, { action: "review", ...body }));
    const singleUse = body.event?.max_uses === 1;
    if (singleUse && draft.event?.max_uses !== 1) {
      throw new Error("One use was not set. Review the link and try again.");
    }
    let result: Link;
    try {
      result = await ownerRequest<Link>(token, {
        action: "confirm",
        id: draft.id,
        ...(reviewId && event
          ? {
              destination_account_id: event.destination_account_id,
              conflict_account_ids: event.conflict_account_ids,
            }
          : {}),
      });
      if (singleUse) {
        // Edits may preserve a paused or spent link, but sharing requires a fresh one.
        const fresh = result.event?.is_active === true &&
          result.uses === 0 && result.public_token;
        if (result.event?.max_uses !== 1 || ((autoCopy || reviewId) && !fresh)) {
          throw new Error("Single-use link was not verified.");
        }
      }
    } catch (error) {
      if (!singleUse) throw error;
      if (!reviewId) setRevision((v) => v + 1);
      throw new Error(
        "We could not confirm this link allows one use. Check Booking Links before trying again.",
        { cause: error },
      );
    }
    if (reviewId) {
      setDone(true);
      if (result.public_token) setSaved(result);
    } else {
      setRevision((v) => v + 1);
      setEdit(undefined);
      setEvent(defaults(workspace?.accounts || []));
    }
    if (autoCopy) await copy(result);
  }
  const accounts = (workspace || review)?.accounts || initial;
  function patch(changes: Partial<Settings>) {
    if (event) setEvent({ ...event, ...changes });
  }
  function copyButton(link: Link) {
    return (
      <button className={button} onClick={() => run(() => copy(link))}>
        {copied === link.id ? "Copied!" : "Copy Link"}
      </button>
    );
  }
  const schedule = review?.schedule || review?.schedule_preview;
  return (
    <SurfaceCard className="mx-auto my-3 w-full min-w-0 max-w-[calc(var(--app-shell-agent)-2*var(--page-inline-gutter-standard))] space-y-3 p-4 text-sm [overflow-wrap:anywhere] [&_input]:min-w-0 [&_input]:max-w-full [&_select]:min-w-0 [&_button]:max-w-full">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-base font-semibold">
          {reviewId
            ? "Review Calendar settings"
            : "Booking Links & Availability"}
        </strong>
        {status && (
          <button
            className={button}
            disabled={busy}
            onClick={() => setRevision((v) => v + 1)}
          >
            {workspace ? "Refresh links" : "Links & requests"}
          </button>
        )}
        {close && (
          <button className={button} onClick={close}>
            Close
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {done ? (
        <div role="status">
          {saved ? (
            <>
              {saved.event.title} · {copyButton(saved)}
            </>
          ) : (
            "Hours saved."
          )}
        </div>
      ) : (
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          {event && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label>
                  Title
                  <input
                    className={control}
                    readOnly={!!reviewId}
                    value={event.title}
                    maxLength={120}
                    onChange={(e) => patch({ title: e.target.value })}
                  />
                </label>
                <label>
                  Duration in minutes
                  <input
                    className={control}
                    type="number"
                    min={10}
                    max={240}
                    readOnly={!!reviewId}
                    value={event.duration_minutes}
                    onChange={(e) =>
                      patch({ duration_minutes: +e.target.value })
                    }
                  />
                </label>
                <div>
                  <label htmlFor={`${baseId}-location`} className="block">
                    Location
                  </label>
                  <MorphyCombobox
                    id={`${baseId}-location`}
                    disabled={busy || !!reviewId}
                    className="mt-1 rounded-xl"
                    value={event.location_config.kind}
                    onValueChange={(nextKind) =>
                      patch({
                        location_config: { kind: nextKind, value: "" },
                      })
                    }
                    options={LOCATION_OPTIONS}
                  />
                </div>
                <div>
                  <label
                    htmlFor={`${baseId}-destination-account`}
                    className="block"
                  >
                    Destination Account
                  </label>
                  <MorphyCombobox
                    id={`${baseId}-destination-account`}
                    disabled={busy}
                    className="mt-1 rounded-xl"
                    placeholder="Select account..."
                    value={event.destination_account_id}
                    onValueChange={(nextAccountId) =>
                      patch({
                        destination_account_id: nextAccountId,
                        conflict_account_ids: Array.from(
                          new Set([
                            ...event.conflict_account_ids,
                            nextAccountId,
                          ]),
                        ),
                      })
                    }
                    options={accounts
                      .filter((a) => a.writable)
                      .map((a) => ({
                        value: a.id,
                        label: a.label,
                      }))}
                  />
                </div>
                {event.location_config.kind !== "google_meet" && (
                  <label>
                    Location details
                    <input
                      className={control}
                      readOnly={!!reviewId}
                      value={event.location_config.value}
                      onChange={(e) =>
                        patch({
                          location_config: {
                            ...event.location_config,
                            value: e.target.value,
                          },
                        })
                      }
                    />
                  </label>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                Check conflicts on{" "}
                {accounts.map((a) => (
                  <label key={a.id}>
                    <input
                      disabled={a.id === event.destination_account_id}
                      type="checkbox"
                      checked={event.conflict_account_ids.includes(a.id)}
                      onChange={(e) =>
                        patch({
                          conflict_account_ids: e.target.checked
                            ? [...event.conflict_account_ids, a.id]
                            : event.conflict_account_ids.filter(
                                (k) => k !== a.id,
                              ),
                        })
                      }
                    />{" "}
                    {a.label}
                  </label>
                ))}
              </div>
              {!event.destination_account_id && (
                <p>Connect a writable Google Calendar account.</p>
              )}
              {reviewId ? (
                <div className="space-y-1">
                  <p>{event.description}</p>
                  <p>
                    {event.is_active ? "Active" : "Paused"} ·{" "}
                    {event.requires_owner_confirmation
                      ? "Requires approval"
                      : "Instant booking"}{" "}
                    · {limitLabel(event.max_uses)} ·{" "}
                    {event.expires_at
                      ? new Date(event.expires_at).toLocaleString()
                      : "No expiry"}
                  </p>
                  <p>
                    {event.minimum_notice_minutes} min notice ·{" "}
                    {event.booking_window_days} days ahead ·{" "}
                    {event.before_buffer_minutes} / {event.after_buffer_minutes}{" "}
                    min buffers ·{" "}
                    {event.slot_interval_minutes || event.duration_minutes} min
                    steps · {event.daily_booking_limit || "Unlimited"} per day
                  </p>
                  {event.custom_questions.map((q) => (
                    <p key={q}>{q}</p>
                  ))}
                </div>
              ) : (
                <details
                  onToggle={(e) => {
                    if (e.currentTarget.open && !workspace)
                      setRevision((v) => v + 1);
                  }}
                >
                  <summary className="cursor-pointer font-medium">
                    Advanced Settings
                  </summary>
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {workspace && (
                      <div>
                        <label htmlFor={`${baseId}-schedule`} className="block">
                          Schedule
                        </label>
                        <MorphyCombobox
                          id={`${baseId}-schedule`}
                          disabled={busy}
                          className="mt-1 rounded-xl"
                          value={event.schedule_id || "default"}
                          onValueChange={(nextScheduleId) =>
                            patch({ schedule_id: nextScheduleId })
                          }
                          options={workspace.schedules.map((s) => ({
                            value: s.id,
                            label: s.name,
                          }))}
                        />
                      </div>
                    )}
                    {(
                      [
                        ["before_buffer_minutes", "Buffer before (min)"],
                        ["after_buffer_minutes", "Buffer after (min)"],
                        ["minimum_notice_minutes", "Minimum notice (min)"],
                        ["booking_window_days", "Booking window (days)"],
                        ["daily_booking_limit", "Daily limit"],
                        ["slot_interval_minutes", "Slot interval (min)"],
                      ] as const
                    ).map(([key, label]) => (
                      <label key={key}>
                        {label}
                        <input
                          type="number"
                          min={0}
                          className={control}
                          value={event[key] ?? ""}
                          onChange={(e) =>
                            patch({
                              [key]: e.target.value ? +e.target.value : null,
                            })
                          }
                        />
                      </label>
                    ))}
                    <label>
                      Description
                      <textarea
                        className={control}
                        maxLength={1000}
                        value={event.description || ""}
                        onChange={(e) => patch({ description: e.target.value })}
                      />
                    </label>
                    <label>
                      Custom questions, one per line
                      <textarea
                        className={control}
                        value={event.custom_questions.join("\n")}
                        onChange={(e) =>
                          patch({
                            custom_questions: e.target.value.split("\n"),
                          })
                        }
                      />
                    </label>
                    <label>
                      Expires on
                      <input
                        className={control}
                        type="date"
                        value={event.expires_at?.slice(0, 10) || ""}
                        onChange={(e) =>
                          patch({
                            expires_at: e.target.value
                              ? e.target.value + "T23:59:59Z"
                              : null,
                          })
                        }
                      />
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={event.max_uses === 1}
                        onChange={(e) =>
                          patch({ max_uses: e.target.checked ? 1 : null })
                        }
                      />{" "}
                      Single use
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={event.requires_owner_confirmation}
                        onChange={(e) =>
                          patch({
                            requires_owner_confirmation: e.target.checked,
                          })
                        }
                      />{" "}
                      Require my approval for each booking
                    </label>
                  </div>
                  {workspace?.schedules.map((s) => (
                    <ScheduleEditor
                      key={s.id + revision}
                      value={s}
                      onSave={(schedule) => run(() => save({ schedule }))}
                    />
                  ))}
                </details>
              )}
            </>
          )}
          {schedule && (
            <ScheduleEditor value={schedule} review onSave={() => {}} />
          )}
          {(event || review) && (
            <button
              className={primary}
              disabled={!!event && !event.destination_account_id}
              onClick={() =>
                run(() =>
                  save({
                    id: edit,
                    event: event && {
                      ...event,
                      custom_questions: event.custom_questions.filter((q) =>
                        q.trim(),
                      ),
                    },
                  }),
                )
              }
            >
              {reviewId
                ? "Confirm"
                : edit
                  ? "Confirm changes"
                  : event?.duration_minutes === 30 &&
                      event.location_config.kind === "google_meet"
                    ? "New 30-Min Meet Link"
                    : "Create booking link"}
            </button>
          )}
          {edit && (
            <button
              className={button}
              onClick={() => {
                setEdit(undefined);
                setEvent(defaults(accounts));
              }}
            >
              Discard edit
            </button>
          )}
          {workspace?.bookings
            .filter((b) => b.status === "pending")
            .map((b) => {
              const g = b.untrusted_external_content;
              return (
                <section
                  key={b.id}
                  className="space-y-2 border-t pt-3 [overflow-wrap:anywhere]"
                >
                  <strong>
                    {b.title} · {new Date(b.start_at).toLocaleString()}
                  </strong>
                  <p>
                    {g.guest_name} · {g.guest_email}
                  </p>
                  <p>{[g.guest_notes, ...g.custom_answers].join(" ")}</p>
                  {["Approve", "Decline"].map((action) => (
                    <button
                      key={action}
                      className={button}
                      onClick={() =>
                        run(async () => {
                          await ownerRequest(await getIdToken(), {
                            action: action.toLowerCase(),
                            id: b.id,
                          });
                          setRevision((v) => v + 1);
                        })
                      }
                    >
                      {action}
                    </button>
                  ))}
                </section>
              );
            })}
          {workspace?.links.map((l) => (
            <div
              key={l.id}
              className="flex flex-wrap items-center gap-2 border-t pt-3"
            >
              <strong className="mr-auto">
                {l.event.title}{" "}
                {l.event.max_uses ? (l.uses ? "· Used" : `· ${limitLabel(l.event.max_uses)}`) : ""}{" "}
                {l.event.is_active ? "" : "· Paused"}
              </strong>
              {l.event.is_active &&
                (!l.event.max_uses || !l.uses) &&
                copyButton(l)}
              <button
                className={button}
                onClick={() =>
                  run(() =>
                    save(
                      { event: { ...l.event, is_active: true, max_uses: 1 } },
                      true,
                    ),
                  )
                }
              >
                Copy Single-Use Link
              </button>
              <button
                className={button}
                onClick={() => {
                  setEdit(l.id);
                  setEvent(l.event);
                }}
              >
                Edit
              </button>
              <button
                className={button}
                onClick={() =>
                  run(() =>
                    save({
                      id: l.id,
                      event: { is_active: !l.event.is_active },
                    }),
                  )
                }
              >
                {l.event.is_active ? "Pause" : "Activate"}
              </button>
            </div>
          ))}
        </fieldset>
      )}
    </SurfaceCard>
  );
}
