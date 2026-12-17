"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppPageShell } from "@/components/app-ui/app-page-shell";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ROUTES } from "@/lib/navigation/routes";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import {
  bookingUrl,
  BookingConfirmationPending,
  guestRequest,
  loadBookingReceipt,
  loadMonth,
  localZone,
  type Page,
  type Receipt,
  type Hold,
  type Slot,
} from "@/lib/services/calendar-booking-links";
import { safeMeetingUrl } from "@/lib/calendar/calendar-url";

declare global {
  interface Window {
    __oneCalendarBookCapability?: string;
  }
}
const pill =
  "inline-flex min-h-11 items-center rounded-full border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-40";
const primary =
  "inline-flex min-h-[50px] items-center rounded-full bg-primary text-primary-foreground px-5 py-3 font-semibold disabled:opacity-50";
const field = "block min-h-11 w-full rounded-[14px] border bg-background px-3 py-2 mt-1";
function calendarUrl(r: Receipt) {
  const stamp = (s: string) =>
    new Date(s).toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
  return (
    "https://calendar.google.com/calendar/render?" +
    new URLSearchParams({
      action: "TEMPLATE",
      text: r.title,
      dates: stamp(r.start_at) + "/" + stamp(r.end_at),
      location: r.meet || r.location?.value || "",
    })
  );
}
function monthKey(d: Date) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}
export function CalendarBooker() {
  const [token, setToken] = useState("");
  const [zone, setZone] = useState("");
  const [month, setMonth] = useState("");
  const [page, setPage] = useState<Page>();
  const [day, setDay] = useState("");
  const [hold, setHold] = useState<Hold>();
  const [confirmationPending, setConfirmationPending] = useState(false);
  const [slot, setSlot] = useState<Slot>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [meetRetry, setMeetRetry] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [changeZone, setChangeZone] = useState(false);
  const [copied, setCopied] = useState(false);
  const [moving, setMoving] = useState(false);
  const [reload, setReload] = useState(0);
  const consumed = useRef(false);
  useLayoutEffect(() => {
    if (consumed.current) return;
    consumed.current = true;
    const key =
      window.__oneCalendarBookCapability || window.location.hash.slice(1);
    delete window.__oneCalendarBookCapability;
    if (window.location.hash)
      window.history.replaceState(
        window.history.state,
        "",
        window.location.pathname,
      );
    if (!key) setError("Open the complete booking link from your host.");
    setZone(localZone());
    setToken(key);
  }, []);
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    loadMonth(token, zone, month, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setPage(data);
        setDay(data.first_available_date || "");
        if (data.booking && !moving) setReceipt(data.booking);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [token, month, zone, moving, reload]);
  useEffect(() => {
    if (!hold || confirmationPending || busy) return;
    const id = setTimeout(
      () => {
        setHold(undefined);
        setSlot(undefined);
        setError("Your hold expired. Choose a time again.");
        setReload((v) => v + 1);
      },
      Math.max(0, Date.parse(hold.expires_at) - Date.now()),
    );
    return () => clearTimeout(id);
  }, [hold, confirmationPending, busy]);
  const pendingMeetToken = receipt?.status === "confirmed"
    && receipt.location?.kind === "google_meet"
    && !receipt.meet ? receipt.manage_token : undefined;
  useEffect(() => {
    if (!pendingMeetToken) return;
    const manageToken = pendingMeetToken;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const updated = await loadBookingReceipt(manageToken, zone, controller.signal);
        if (controller.signal.aborted) return;
        if (updated.meet) {
          setReceipt(current => current?.manage_token === updated.manage_token
            && current.start_at === updated.start_at && current.end_at === updated.end_at
            ? { ...current, meet: updated.meet } : current);
          return;
        }
      } catch {
        if (controller.signal.aborted) return;
      }
    }
    timer = setTimeout(() => void refresh(), meetRetry ? 0 : 1200);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [pendingMeetToken, zone, meetRetry]);
  function change() {
    setError("");
    setPage(undefined);
    setSlot(undefined);
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Please retry.");
    } finally {
      setBusy(false);
    }
  }
  function reserve(s: Slot) {
    const previous = slot;
    setSlot(s);
    void run(async () => {
      try {
        setHold(
          await guestRequest<Hold>(token, {
            action: "hold",
            start_at: s.start_at,
            hold_id: hold?.hold_id,
          }),
        );
      } catch (e) {
        setSlot(previous);
        throw e;
      }
    });
  }
  const local = (value: string, full = false) =>
    new Date(value).toLocaleString(undefined, {
      timeZone: zone,
      ...(full
        ? { dateStyle: "full", timeStyle: "short" }
        : { hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
    });
  const first = new Date((page?.month || "2000-01") + "-01T12:00");
  const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const meet = receipt?.meet && safeMeetingUrl(receipt.meet);
  return (
    <AppPageShell width="agent" fitContent className="py-6">
      <SurfaceCard className="mx-auto w-full space-y-5 p-[18px]">
        {!token ? <Button asChild size="flow"><Link href={ROUTES.HOME}>Back to One</Link></Button> : null}
        {error && (
          <p role="alert" className="text-muted-foreground">
            {error}{" "}
            {token && !busy && !confirmationPending && (
              <button
                className="underline"
                onClick={() => {
                  setHold(undefined);
                  change();
                  setReload((v) => v + 1);
                }}
              >
                Refresh
              </button>
            )}
          </p>
        )}
        {receipt ? (
          <section className="space-y-4" aria-live="polite">
            <h1 className="ui-text-page-title">
              {receipt.status === "confirmed"
                ? "Meeting confirmed"
                : receipt.status === "pending"
                  ? "Waiting for your host’s approval"
                  : "Meeting cancelled"}
            </h1>
            {receipt.status !== "cancelled" && (
              <>
                <h2 className="font-semibold">{receipt.title}</h2>
                <p>
                  {local(receipt.start_at, true)} · {zone}
                </p>
                {receipt.location?.value && <p>{receipt.location.value}</p>}
                <div className="flex flex-wrap gap-2">
                  {meet && (
                    <a className={primary} rel="noreferrer" href={meet}>
                      Join Google Meet
                    </a>
                  )}
                  {pendingMeetToken && (
                    <button className={pill} onClick={() => setMeetRetry(value => value + 1)}>
                      Check for Google Meet link
                    </button>
                  )}
                  {receipt.status === "confirmed" && (
                    <a
                      className={pill}
                      href={calendarUrl(receipt)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Add to Google Calendar
                    </a>
                  )}
                </div>
                <p className="text-sm text-muted-foreground">
                  {receipt.receipt_only ? "Save your private booking receipt." : "Save your private link to manage this meeting later."}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    className={pill}
                    onClick={() =>
                      run(async () => {
                        await navigator.clipboard.writeText(
                          bookingUrl(receipt.manage_token),
                        );
                        setCopied(true);
                      })
                    }
                  >
                    {copied ? "Copied!" : receipt.receipt_only ? "Copy receipt link" : "Copy manage link"}
                  </button>
                  {receipt.status === "confirmed" && !receipt.receipt_only && !page?.cancel_only && (
                    <button
                      disabled={busy}
                      className={pill}
                      onClick={() => {
                        change();
                        setMoving(true);
                        setToken(receipt.manage_token);
                        setReceipt(undefined);
                      }}
                    >
                      Reschedule
                    </button>
                  )}
                  {!receipt.receipt_only && <button
                    disabled={busy}
                    className={pill}
                    onClick={() =>
                      run(async () =>
                        setReceipt(
                          await guestRequest<Receipt>(receipt.manage_token, {
                            action: "cancel",
                          }),
                        ),
                      )
                    }
                  >
                    Cancel meeting
                  </button>}
                </div>
              </>
            )}
          </section>
        ) : !page ? (
          !error && <p role="status">Checking availability…</p>
        ) : (
          <>
            <header className="space-y-1">
              <p className="text-sm text-muted-foreground">
                {page.event.duration_minutes} min ·{" "}
                {page.location_kind === "google_meet"
                  ? "Google Meet"
                  : page.location_kind.replace("_", " ")}
              </p>
              <h1 className="ui-text-page-title">{page.event.title}</h1>
              {page.event.description && <p>{page.event.description}</p>}
              {page.event.requires_owner_confirmation && (
                <p>Each request needs host approval.</p>
              )}
            </header>
            {changeZone ? (
              <label>
                Time zone
                <input
                  autoFocus
                  className={field}
                  list="zones"
                  defaultValue={zone}
                  onChange={(e) => {
                    if (
                      Intl.supportedValuesOf("timeZone").includes(
                        e.target.value,
                      ) ||
                      e.target.value === "UTC"
                    ) {
                      change();
                      setZone(e.target.value);
                      setChangeZone(false);
                    }
                  }}
                />
                <datalist id="zones">
                  {["UTC", ...Intl.supportedValuesOf("timeZone")].map((z) => (
                    <option key={z}>{z}</option>
                  ))}
                </datalist>
              </label>
            ) : (
              <button
                className={pill}
                disabled={busy || confirmationPending}
                onClick={() => setChangeZone(true)}
              >
                {zone} ▾
              </button>
            )}
            <div className="grid gap-5 sm:grid-cols-[1fr_11rem]">
              <section>
                <div className="flex items-center justify-between">
                  {[-1, 0, 1].map((n) =>
                    n ? (
                      <button
                        key={n}
                        className={pill}
                        aria-label={n < 0 ? "Previous month" : "Next month"}
                        disabled={busy || confirmationPending}
                        onClick={() => {
                          change();
                          setMonth(
                            monthKey(
                              new Date(
                                first.getFullYear(),
                                first.getMonth() + n,
                                1,
                              ),
                            ),
                          );
                        }}
                      >
                        {n < 0 ? "‹" : "›"}
                      </button>
                    ) : (
                      <strong key={n}>
                        {first.toLocaleString(undefined, {
                          month: "long",
                          year: "numeric",
                        })}
                      </strong>
                    ),
                  )}
                </div>
                <div className="mt-3 grid grid-cols-7 gap-1 text-center text-sm">
                  {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((d) => (
                    <span key={d} className="text-muted-foreground">
                      {d}
                    </span>
                  ))}
                  {Array.from({ length: days }, (_, i) => {
                    const date =
                      page.month + "-" + String(i + 1).padStart(2, "0");
                    return (
                      <button
                        key={date}
                        disabled={busy || confirmationPending || !page.day_counts[date]}
                        style={
                          i === 0
                            ? { gridColumnStart: first.getDay() + 1 }
                            : undefined
                        }
                        className="h-10 rounded-full font-medium enabled:bg-muted disabled:opacity-30 aria-pressed:enabled:bg-primary aria-pressed:text-primary-foreground"
                        aria-label={date}
                        aria-pressed={day === date}
                        onClick={() => {
                          setDay(date);
                          setSlot(undefined);
                        }}
                      >
                        {i + 1}
                      </button>
                    );
                  })}
                </div>
              </section>
              <div className="grid max-h-64 grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-1">
                {day ? (
                  page.slots
                    .filter((s) => s.date === day)
                    .map((s) => (
                      <button
                        className={
                          pill +
                          " aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                        }
                        disabled={busy || confirmationPending}
                        key={s.start_at}
                        aria-pressed={s.start_at === slot?.start_at}
                        onClick={() => reserve(s)}
                      >
                        {local(s.start_at)}
                      </button>
                    ))
                ) : (
                  <p className="col-span-full text-sm">
                    No openings this month. Try another month.
                  </p>
                )}
              </div>
            </div>
            {slot && (
              <form
                className="space-y-3 border-t pt-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!hold || busy) return;
                  const data = new FormData(e.currentTarget);
                  void run(async () => {
                    try {
                      const result = await guestRequest<Receipt>(token, {
                        action: "submit",
                        hold_id: hold.hold_id,
                        guest: page.booking
                          ? undefined
                          : {
                              guest_name: data.get("name"),
                              guest_email: data.get("email"),
                              guest_notes: data.get("notes") || "",
                              custom_answers: data.getAll("answer"),
                            },
                      });
                      setReceipt(result);
                      setHold(undefined);
                      setConfirmationPending(false);
                      setCopied(false);
                    } catch (failure) {
                      if (failure instanceof BookingConfirmationPending) setConfirmationPending(true);
                      throw failure;
                    }
                  });
                }}
              >
                <p aria-live="polite">
                  {local(slot.start_at, true)} ·{" "}
                  {confirmationPending ? "Checking confirmation" : hold ? "Held for 10 minutes" : "Reserving…"}
                </p>
                {!page.booking && (
                  <>
                    <label className="block">
                      Name
                      <input
                        className={field}
                        name="name"
                        readOnly={confirmationPending}
                        required
                        maxLength={120}
                        autoComplete="name"
                      />
                    </label>
                    <label className="block">
                      Email
                      <input
                        className={field}
                        name="email"
                        readOnly={confirmationPending}
                        type="email"
                        required
                        maxLength={254}
                        autoComplete="email"
                      />
                    </label>
                    {page.event.custom_questions.map((q) => (
                      <label key={q} className="block">
                        {q}
                        <input
                          className={field}
                          name="answer"
                          readOnly={confirmationPending}
                          maxLength={500}
                        />
                      </label>
                    ))}
                    <details>
                      <summary className="cursor-pointer">Add a note</summary>
                      <textarea
                        className={field}
                        name="notes"
                        readOnly={confirmationPending}
                        maxLength={1500}
                      />
                    </details>
                  </>
                )}
                <button className={primary} disabled={busy || !hold}>
                  {confirmationPending ? "Check booking" : page.event.requires_owner_confirmation
                    ? "Request meeting"
                    : page.booking
                      ? "Confirm new time"
                      : "Book Meeting"}
                </button>
              </form>
            )}
          </>
        )}
      </SurfaceCard>
    </AppPageShell>
  );
}
