import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "../../components/ui/sonner";
import { AgentCalendarProposalCard } from "../../components/agent/agent-calendar-proposal-card";
import { CalendarConnectedWorkspace } from "../../components/calendar/calendar-connected-workspace";
import { authorizeSyntheticVault, lockSyntheticVault } from "./calendar-connected-boundaries";
import { setFixtureIdentity } from "./calendar-connected-identity";
import { publishValidatedAuthSessionPrincipal } from "../../lib/auth/session-owner";

/** Synthetic records are supplied by the browser test's Calendar API interceptor. */
function Fixture() {
  const [action, setAction] = useState("");
  const [proposal, setProposal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mounted, setMounted] = useState(true);
  const [owner, setOwner] = useState({ id: "synthetic-calendar-owner", email: "qa-owner@example.com", token: "synthetic-firebase-owner-token" });
  useEffect(() => {
    setFixtureIdentity(owner);
    publishValidatedAuthSessionPrincipal({ firebaseUid: owner.id, ownerId: owner.id, accountGeneration: 0 });
  }, [owner]);
  const params = new URLSearchParams(location.search);
  const board = params.has("board");
  const coverage = params.get("coverage");
  const boardAccounts = ["qa-owner@example.com", "qa-work@example.com", "qa-projects@example.com"]
    .map((google_email, index) => ({ account_id: index === 0 ? "default" : index === 1 ? "work" : "projects", google_email, google_email_verified: index < 2, status: "connected" as const, connected: true, access_level: "manage" as const, calendar_list_access: true }));
  if (coverage === "fourth") boardAccounts.push({ ...boardAccounts[2]!, account_id: "fourth", google_email: "qa-fourth@example.com" });
  const boardStatus = {
    accounts: boardAccounts, account_limit: 3,
    ...(coverage === "over-limit" ? { over_limit: true } : {}),
    ...(coverage === "unsupported" ? { unsupported_account_count: 1 } : {}),
    ...(coverage === "unavailable" ? { account_list: "unavailable" as const } : {}),
  };
  return <div data-app-shell-root="true" className="contents">
    <Toaster />
    <div data-app-top-bar className={`fixed inset-x-0 top-0 z-50 flex h-12 items-center justify-center text-xs text-muted-foreground ${board ? "" : "bg-background"}`}>{location.search.includes("providerReplay=1") ? "Explorer-backed local replay · sanitized dates · not live UAT" : "Synthetic Calendar QA fixture"}</div>
    <div data-testid="calendar-scroll-root" className="h-dvh overflow-y-auto pt-16 pb-[var(--app-bottom-content-clearance)]">
      {proposal ? <div className="mx-auto max-w-[820px] px-4">
        <p className="mb-4">Who should join?</p>
        <AgentCalendarProposalCard accountId="default" action="create" title="Meeting with QA attendee" startAt="2030-01-17T08:30:00Z" endAt="2030-01-17T09:00:00Z" timeZone="Asia/Kolkata" attendees={["long-calendar-attendee-for-responsive-verification@example.test"]} location={null} sendUpdates googleMeet conflicts={[]} confirmLabel="Schedule meeting" busy={busy} timeOptions={["2030-01-17T08:30:00Z", "2030-01-17T08:45:00Z"]} onChangeTime={start => setAction(`change-time:${start}`)} onConfirm={() => { setBusy(true); setAction("confirmed-once"); }} onCancel={() => setAction("cancelled-without-event")} />
      </div> : !mounted ? null : <CalendarConnectedWorkspace userId={owner.id}
        status={{ configured: true, connected: true, status: "connected", google_email: owner.email, access_level: "manage", scope_csv: "calendar.events calendar.freebusy", calendar_list_access: true, ...(board ? boardStatus : {}) }}
        busy={false} getIdToken={async () => owner.token} onConnect={access => setAction(`connect:${access}`)}
        onAddAccount={board ? () => setAction("add-account") : undefined}
        onReconnectAccount={board ? accountId => setAction(`reconnect:${accountId}`) : undefined}
        onFollowupMailConnect={board ? async () => true : undefined}
        onAllowMeetingFiles={(accountId, context) => setAction(`meeting-consent:${accountId}:${context.day}:${context.filter}`)}
        onDisconnectAccount={board ? accountId => setAction(`disconnect:${accountId}`) : undefined}
        onChat={(prompt, slot, _invitation, attendance) => { if (attendance) { void attendance.outcome.then(outcome => setAction("result" in outcome ? `calendar-email:${outcome.result.email}` : `calendar-error:${outcome.error}`)); return; } setAction(slot ? `calendar-slot:${JSON.stringify(slot)}` : prompt ? `calendar-chat:${prompt}` : "calendar-chat"); }} onDisconnect={() => setAction("disconnect-calendar")} />}
    </div>
    <button data-testid="calendar-fixture-toggle-mounted" className="sr-only" onClick={() => setMounted(value => !value)}>Synthetic QA leave and return to Calendar</button>
    <button data-testid="calendar-fixture-proposal" className="sr-only" onClick={() => setProposal(true)}>Synthetic proposal preview</button>
    <output data-testid="calendar-action" className="sr-only">{action}</output>
    <button data-testid="calendar-fixture-authorize" className="sr-only" onClick={authorizeSyntheticVault}>Synthetic QA shared One authority publication</button>
    <button data-testid="calendar-fixture-lock" className="sr-only" onClick={lockSyntheticVault}>Synthetic QA lock boundary</button>
    <button data-testid="calendar-fixture-switch-owner" className="sr-only" onClick={() => setOwner({ id: "synthetic-calendar-other-owner", email: "other-owner@example.com", token: "synthetic-firebase-other-owner-token" })}>Synthetic QA owner replacement</button>
    <aside data-testid="reserved-bottom-chrome" aria-label="Existing shell clearance fixture" className="fixed inset-x-4 bottom-4 z-40 mx-auto flex max-w-[820px] flex-col gap-2">
      <div className="flex h-12 items-center rounded-full bg-white px-5 text-sm text-foreground">Talk to One</div>
      <div className="flex h-16 items-center justify-around rounded-full bg-white text-xs text-muted-foreground"><span>Chat</span><span className="text-[color:var(--app-accent)]">One</span><span>Connect</span><span>Feed</span><span>Search</span></div>
    </aside>
  </div>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
