"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppPageShell } from "@/components/app-ui/app-page-shell";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ROUTES } from "@/lib/navigation/routes";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import {
  bookingUrl,
  BookingConfirmationPending,
  BookingSlotTaken,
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
function shiftMonth(month: string, by: number) {
  const [year, number] = month.split("-").map(Number);
  return monthKey(new Date(year!, number! - 1 + by, 1));
}
const NEARBY_OPENINGS = 3;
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
  const [clash, setClash] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [moving, setMoving] = useState(false);
  const [reload, setReload] = useState(0);
  const consumed = useRef(false);
  // Every month this guest has seen, or that was fetched a moment ahead. Flipping months is a lookup, never a wait.
  const cache = useRef(new Map<string, Page>());
  const inflight = useRef(new Map<string, Promise<Page>>());
  const lifetime = useRef<AbortController>(undefined);
  const pageRef = useRef<Page>(undefined);
  pageRef.current = page;
  useEffect(() => {
    lifetime.current = new AbortController();
    return () => lifetime.current?.abort();
  }, []);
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
  const fetchMonth = useCallback((target: string) => {
    const key = token + "|" + zone + "|" + target;
    const known = cache.current.get(key);
    if (known) return Promise.resolve(known);
    const pending = inflight.current.get(key);
    if (pending) return pending;
    const request = loadMonth(token, zone, target, lifetime.current!.signal)
      .then((data) => {
        cache.current.set(key, data);
        // The first read asks for no month; the answer names the month it chose.
        if (!target) cache.current.set(token + "|" + zone + "|" + data.month, data);
        return data;
      })
      .finally(() => inflight.current.delete(key));
    inflight.current.set(key, request);
    return request;
  }, [token, zone]);
  function warm(by: number) {
    if (page && token) void fetchMonth(shiftMonth(shown, by)).catch(() => undefined);
  }
  function refresh() {
    cache.current.clear();
    setReload((v) => v + 1);
  }
  useEffect(() => {
    if (!token || !zone) return;
    let live = true;
    let idle: number | undefined;
    fetchMonth(month)
      .then((data) => {
        if (!live) return;
        setPage(data);
        // A re-read of the same month keeps the day the guest is on while it still has openings.
        setDay((current) => (data.day_counts[current] ? current : data.first_available_date || ""));
        if (data.booking && !moving) setReceipt(data.booking);
        // When the browser is idle, fetch the following month so the next tap is already answered. A hover,
        // focus or touch on the month buttons does the same where idle callbacks do not exist.
        if (!data.cancel_only && typeof window.requestIdleCallback === "function") {
          idle = window.requestIdleCallback(() => void fetchMonth(shiftMonth(data.month, 1)).catch(() => undefined), { timeout: 3000 });
        }
      })
      .catch((e) => {
        if (!live) return;
        setError(e.message);
        // A month that would not load leaves the guest on the month they can see.
        if (pageRef.current) setMonth(pageRef.current.month);
      });
    return () => {
      live = false;
      if (idle !== undefined && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idle);
    };
  }, [token, month, zone, moving, reload, fetchMonth]);
  useEffect(() => {
    if (!hold || confirmationPending || busy) return;
    const id = setTimeout(
      () => {
        setHold(undefined);
        setSlot(undefined);
        setError("Your hold expired. Choose a time again.");
        refresh();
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
    setClash(undefined);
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
        setClash(undefined);
      } catch (e) {
        setSlot(previous);
        if (e instanceof BookingSlotTaken) {
          // Calm, in place: say the time went, offer the nearest openings, and re-read the month behind it.
          setClash(s.start_at);
          setHold(undefined);
          refresh();
          return;
        }
        throw e;
      }
    });
  }
  const local = (value: string, full = false) =>
    new Date(value).toLocaleString(undefined, {
      timeZone: zone,
      hour12: true,
      ...(full
        ? { dateStyle: "full", timeStyle: "short" }
        : { hour: "numeric", minute: "2-digit" }),
    });
  // The month on screen is the one asked for; its grid stays mounted while its openings arrive.
  const shown = month || page?.month || "2000-01";
  const ready = Boolean(page && page.month === shown);
  const first = new Date(shown + "-01T12:00");
  const earliest = monthKey(new Date());
  const nearby = clash && page
    ? page.slots
        .filter((s) => s.start_at !== clash)
        .sort((a, b) => Math.abs(Date.parse(a.start_at) - Date.parse(clash)) - Math.abs(Date.parse(b.start_at) - Date.parse(clash)))
        .slice(0, NEARBY_OPENINGS)
        .sort((a, b) => Date.parse(a.start_at) - Date.parse(b.start_at))
    : [];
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
                  refresh();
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
                  {local(receipt.start_at, true)}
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
                        setPage(undefined);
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
            <div className="grid gap-5 sm:grid-cols-[1fr_11rem]">
              <section>
                <div className="flex items-center justify-between">
                  {[-1, 0, 1].map((n) =>
                    n ? (
                      <button
                        key={n}
                        className={pill}
                        aria-label={n < 0 ? "Previous month" : "Next month"}
                        disabled={busy || confirmationPending || (n < 0 && shown <= earliest)}
                        onPointerEnter={() => warm(n)}
                        onFocus={() => warm(n)}
                        onTouchStart={() => warm(n)}
                        onClick={() => {
                          change();
                          setMonth(shiftMonth(shown, n));
                        }}
                      >
                        {n < 0 ? "‹" : "›"}
                      </button>
                    ) : (
                      <strong key={n} aria-live="polite">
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
                    const date = shown + "-" + String(i + 1).padStart(2, "0");
                    return (
                      <button
                        key={date}
                        disabled={busy || confirmationPending || !ready || !page.day_counts[date]}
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
                          setClash(undefined);
                        }}
                      >
                        {i + 1}
                      </button>
                    );
                  })}
                </div>
              </section>
              <div
                className="grid max-h-64 grid-cols-2 content-start gap-2 overflow-y-auto sm:grid-cols-1"
                aria-busy={!ready}
              >
                {!ready ? (
                  [0, 1, 2, 3].map((n) => (
                    <span
                      key={n}
                      aria-hidden="true"
                      className="h-11 animate-pulse rounded-full bg-muted motion-reduce:animate-none"
                    />
                  ))
                ) : clash ? (
                  <div role="status" className="col-span-full space-y-2 rounded-[14px] bg-muted p-3 text-sm">
                    <p className="font-medium">That time was just taken.</p>
                    {nearby.length ? (
                      <>
                        <p className="text-muted-foreground">Pick another opening:</p>
                        <div className="grid gap-2">
                          {nearby.map((s) => (
                            <button
                              key={s.start_at}
                              className={pill + " bg-background"}
                              disabled={busy || confirmationPending}
                              onClick={() => {
                                setClash(undefined);
                                setDay(s.date);
                                reserve(s);
                              }}
                            >
                              {s.date === day ? local(s.start_at) : `${new Date(s.start_at).toLocaleDateString(undefined, { timeZone: zone, month: "short", day: "numeric" })}, ${local(s.start_at)}`}
                            </button>
                          ))}
                        </div>
                      </>
                    ) : (
                      <p className="text-muted-foreground">No other openings right now. Try another day.</p>
                    )}
                  </div>
                ) : day ? (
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
                      if (failure instanceof BookingSlotTaken) {
                        setClash(slot.start_at);
                        setHold(undefined);
                        setSlot(undefined);
                        refresh();
                        return;
                      }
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
