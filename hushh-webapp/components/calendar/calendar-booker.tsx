"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppPageShell } from "@/components/app-ui/app-page-shell";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ROUTES } from "@/lib/navigation/routes";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import {
  bookingReceiptUrl,
  BookingConfirmationPending,
  BookingRevoked,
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
import styles from "./calendar-booker.module.css";

declare global {
  interface Window {
    __oneCalendarBookCapability?: string;
  }
}
// One scale on every guest page: 16px for the title, 14px for everything you read or press, 12px for hints.
const pill =
  "inline-flex min-h-11 items-center justify-center rounded-full border px-4 py-2 text-[14px] font-medium leading-5 hover:bg-muted disabled:opacity-40";
const primary =
  "inline-flex min-h-[50px] items-center justify-center rounded-full bg-primary text-primary-foreground px-5 py-3 text-[14px] font-semibold leading-5 disabled:opacity-50";
const join =
  "inline-flex min-h-11 items-center justify-center rounded-full bg-[color:var(--app-accent-deep)] [html[data-accent=gold]:not(.dark)_&]:bg-[color:color-mix(in_oklab,var(--app-accent-deep)_76%,black)] dark:bg-[color:color-mix(in_srgb,var(--app-accent-deep)_90%,black)] px-5 py-2 text-[14px] font-semibold leading-5 text-[color:var(--app-accent-fg)] hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--app-accent)]";
const field = "block min-h-11 w-full rounded-[14px] border bg-background px-3 py-2 mt-1 text-[16px] leading-6";
const title = "text-[16px] font-semibold leading-6";
/** Saturday, 19 December 2026 · 7:30–8:15 PM, in the guest's own zone. */
function whenLine(start: string, end: string, zone: string) {
  const first = new Date(start), last = new Date(end);
  const day = new Intl.DateTimeFormat(undefined, { timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric" }).formatToParts(first);
  const dayPart = (type: string) => day.find((part) => part.type === type)?.value ?? "";
  const clock = new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit", hour12: true });
  const parts = (value: Date) => {
    const found = clock.formatToParts(value);
    const get = (type: string) => found.find((part) => part.type === type)?.value ?? "";
    return { time: `${get("hour")}:${get("minute")}`, period: get("dayPeriod").toUpperCase() };
  };
  const from = parts(first), to = parts(last);
  const range = from.period === to.period ? `${from.time}–${to.time} ${to.period}` : `${from.time} ${from.period}–${to.time} ${to.period}`;
  return `${dayPart("weekday")}, ${dayPart("day")} ${dayPart("month")} ${dayPart("year")} · ${range}`;
}
/** The guest's zone in words ("India Standard Time"), so a time is never read in the host's zone. */
function zoneName(zone: string) {
  return new Intl.DateTimeFormat(undefined, { timeZone: zone, timeZoneName: "longGeneric" })
    .formatToParts(new Date()).find((part) => part.type === "timeZoneName")?.value ?? zone.replaceAll("_", " ");
}
/** Short timezone badge ("IST") for prominent display. */
function shortZone(zone: string) {
  return new Intl.DateTimeFormat(undefined, { timeZone: zone, timeZoneName: "short" })
    .formatToParts(new Date()).find((part) => part.type === "timeZoneName")?.value ?? zone;
}
function slotRange(start: string, end: string, zone: string) {
  const clock = new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: "numeric", minute: "2-digit", hour12: true });
  const parts = (iso: string) => {
    const found = clock.formatToParts(new Date(iso));
    const get = (type: string) => found.find((part) => part.type === type)?.value ?? "";
    return { time: `${get("hour")}:${get("minute")}`, period: get("dayPeriod").toUpperCase() };
  };
  const from = parts(start), to = parts(end);
  return from.period === to.period ? `${from.time}–${to.time} ${to.period}` : `${from.time} ${from.period}–${to.time} ${to.period}`;
}
function hostInitials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map(w => w[0] ?? "").join("").toUpperCase() || "H";
}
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
  const [revoked, setRevoked] = useState(false);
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
        if (e instanceof BookingRevoked) { setRevoked(true); return; }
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
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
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
      if (e instanceof BookingRevoked) setRevoked(true);
      else setError(e instanceof Error ? e.message : "Please retry.");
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
  if (revoked)
    return (
      <AppPageShell width="agent" fitContent className="py-6">
        <div className={`${styles.scale} mx-auto w-full max-w-[460px] space-y-2 rounded-[22px] border border-[#E6EAF0] bg-white p-6 dark:border-white/10 dark:bg-card`} role="status">
          <h1 className={title}>This booking link has been revoked.</h1>
          <p className="text-[14px] leading-5 text-muted-foreground">Ask your host for a new link.</p>
        </div>
      </AppPageShell>
    );
  const receiptUrl = receipt ? bookingReceiptUrl(receipt) : "";
  return (
    <AppPageShell width="agent" fitContent className="py-6">
      <div className={receipt ? `${styles.scale} mx-auto w-full max-w-[460px] space-y-4 rounded-[22px] border border-[#E6EAF0] bg-white p-6 text-[14px] leading-5 dark:border-white/10 dark:bg-card` : styles.scale}>
      <SurfaceCard className={receipt ? "space-y-4 border-0 bg-transparent p-0 shadow-none" : "mx-auto w-full space-y-5 p-[18px] text-[14px] leading-5"}>
        {!token ? <Button asChild size="flow"><Link href={ROUTES.HOME}>Back to One</Link></Button> : null}
        {error && (
          <p role="alert" className="text-[14px] leading-5 text-muted-foreground">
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
            <div className="space-y-1">
              <h1 className={title}>
                {receipt.status === "confirmed"
                  ? "Meeting confirmed"
                  : receipt.status === "pending"
                    ? "Waiting for your host’s approval"
                    : "Meeting cancelled"}
              </h1>
              {receipt.status !== "cancelled" && (
                <>
                  <h2 className="text-[14px] font-semibold leading-5">{receipt.title}</h2>
                  <p className="text-[14px] leading-5 text-muted-foreground">{whenLine(receipt.start_at, receipt.end_at, zone)}</p>
                  {receipt.location?.value && <p className="text-[14px] leading-5 text-muted-foreground">{receipt.location.value}</p>}
                </>
              )}
            </div>
            {receipt.status !== "cancelled" && (
              <>
                <div className="flex flex-wrap gap-2">
                  {meet && (
                    <a className={join} rel="noreferrer" href={meet}>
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
                <div className="border-t border-[#E6EAF0] pt-4 dark:border-white/10">
                  <p className="text-[12px] font-medium leading-4 text-muted-foreground">Private booking receipt</p>
                  <div className="mt-2 flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate rounded-full bg-[#F1F5F9] px-3 py-2.5 text-[12px] leading-4 text-muted-foreground dark:bg-white/10" data-receipt-address>
                      {receiptUrl.replace(/^https?:\/\//, "")}
                    </span>
                    <button
                      className={pill + " shrink-0"}
                      onClick={() =>
                        run(async () => {
                          await navigator.clipboard.writeText(receiptUrl);
                          setCopied(true);
                        })
                      }
                    >
                      {copied ? "Copied ✓" : "Copy receipt link"}
                    </button>
                  </div>
                  <p className="mt-2 text-[12px] leading-4 text-muted-foreground">
                    {receipt.receipt_only ? "Save your private booking receipt." : "Save this private link to manage this meeting later."}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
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
          !error && <p role="status" className="text-[14px] leading-5">Checking availability…</p>
        ) : (
          <>
            <header className="space-y-2">
              {page.host?.name ? (
                <div className="flex items-center gap-2.5">
                  <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[color:var(--app-accent-surface)] text-[13px] font-semibold text-[color:var(--app-accent-deep)]">
                    {page.host.photo_url ? <img src={page.host.photo_url} alt={page.host.name} className="h-full w-full object-cover" /> : hostInitials(page.host.name)}
                  </span>
                  <span className="text-[14px] font-semibold text-foreground">Book with {page.host.name}</span>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-[12px] leading-4 text-muted-foreground">
                  {page.event.duration_minutes} min ·{" "}
                  {page.location_kind === "google_meet"
                    ? "Google Meet"
                    : page.location_kind.replace("_", " ")}
                </p>
                <span data-booking-zone={zone} className="inline-flex items-center rounded-full border border-[color:var(--app-separator)] bg-muted px-2.5 py-0.5 text-[11px] font-semibold text-foreground" title={`Times shown in ${zoneName(zone)}`}>
                  {shortZone(zone)} · {zoneName(zone)}
                </span>
              </div>
              <h1 className={title + " [overflow-wrap:anywhere]"}>{page.event.title}</h1>
              {page.event.description && <p className="text-[14px] leading-5">{page.event.description}</p>}
              {page.event.requires_owner_confirmation && (
                <p className="text-[14px] leading-5">Each request needs host approval.</p>
              )}
            </header>
            <div className="grid gap-5 sm:grid-cols-[1fr_14rem]">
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
                      <strong key={n} aria-live="polite" className="text-[14px] font-semibold leading-5">
                        {first.toLocaleString(undefined, {
                          month: "long",
                          year: "numeric",
                        })}
                      </strong>
                    ),
                  )}
                </div>
                <div className="mt-3 grid grid-cols-7 gap-1 text-center text-[14px] leading-5">
                  {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((d) => (
                    <span key={d} className="text-[12px] leading-4 text-muted-foreground">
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
                        className="h-10 rounded-full text-[14px] font-medium leading-5 enabled:bg-muted disabled:opacity-30 aria-pressed:enabled:bg-primary aria-pressed:text-primary-foreground"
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
                className="-m-1 grid max-h-72 grid-cols-1 content-start gap-2 overflow-y-auto p-1"
                aria-busy={!ready}
              >
                {day ? (
                  <div className="sticky top-0 z-10 flex items-center justify-between rounded-lg bg-background/95 py-1.5 backdrop-blur">
                    <strong className="text-[13px] font-semibold text-foreground">
                      {new Intl.DateTimeFormat(undefined, { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${day}T12:00:00Z`))}
                    </strong>
                    <span className="text-[11px] font-medium text-muted-foreground">{shortZone(zone)}</span>
                  </div>
                ) : null}
                {!ready ? (
                  [0, 1, 2, 3].map((n) => (
                    <span
                      key={n}
                      aria-hidden="true"
                      className="h-11 animate-pulse rounded-full bg-muted motion-reduce:animate-none"
                    />
                  ))
                ) : clash ? (
                  <div role="status" className="col-span-full space-y-2 rounded-[14px] bg-muted p-3 text-[14px] leading-5">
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
                          " whitespace-nowrap aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                        }
                        disabled={busy || confirmationPending}
                        key={s.start_at}
                        aria-pressed={s.start_at === slot?.start_at}
                        onClick={() => reserve(s)}
                      >
                        {slotRange(s.start_at, s.end_at, zone)}
                      </button>
                    ))
                ) : (
                  <p className="col-span-full text-[14px] leading-5">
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
                <p aria-live="polite" className="text-[14px] leading-5">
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
      </div>
    </AppPageShell>
  );
}
