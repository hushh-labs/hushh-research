import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { CalendarInsightsActivity } from "../../components/calendar/calendar-insights-activity";
import palette from "../../components/calendar/calendar-insights-palette.module.css";
import { authorizeSyntheticVault } from "./calendar-connected-boundaries";
import { setFixtureIdentity } from "./calendar-connected-identity";
import { publishValidatedAuthSessionPrincipal } from "../../lib/auth/session-owner";
import type { FollowupTask } from "../../lib/calendar/use-schedule-tasks";

const owner = { id: "synthetic-calendar-owner", email: "qa-owner@example.com", token: "synthetic-firebase-owner-token" };
const accounts = ["qa-owner@example.com", "qa-work@example.com", "qa-projects@example.com"].map((google_email, index) => ({
  account_id: index === 0 ? "default" : index === 1 ? "work" : "projects", google_email, google_email_verified: true, status: "connected" as const,
  connected: true, access_level: "manage" as const, grant_generation: 1, provider_subject_sha256: String(index).repeat(64),
}));
const series = "default\u001fprimary\u001fweekly";
const followup = (id: string, title: string, due: string, done = false, completedAt: string | null = null) => ({
  id, title, done, series, item: { date: due, completedAt, meetingFollowup: { series, occurrenceRef: "", date: "2026-10-13" } },
}) as unknown as FollowupTask;
const followups = [
  followup("task-1", "Send Manish the final test results", "2026-10-14"),
  followup("task-2", "Share the launch checklist with Chris", "2026-10-16"),
  followup("task-3", "Book the launch review room", "2026-10-13", true, "2026-10-14T01:00:00Z"),
];

/** Insights on its own, with follow-ups the owner already kept, so the populated page can be measured. */
function Fixture() {
  const [action, setAction] = useState("");
  // The signed-in owner and unlocked vault exist before Calendar mounts in the app, so mount Insights only after them here too.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setFixtureIdentity(owner);
    publishValidatedAuthSessionPrincipal({ firebaseUid: owner.id, ownerId: owner.id, accountGeneration: 0 });
    authorizeSyntheticVault();
    setReady(true);
  }, []);
  return <div data-app-shell-root="true" className="contents">
    <div data-app-top-bar className="fixed inset-x-0 top-0 z-50 flex h-12 items-center justify-center text-xs text-muted-foreground">Synthetic Insights QA fixture</div>
    <h1 className="sr-only">Calendar</h1>
    <div data-testid="calendar-scroll-root" className="h-dvh overflow-y-auto pt-16 pb-28">
      <div className={`${palette.palette} mx-auto w-full max-w-[880px] px-4`} style={{ background: "var(--ins-canvas)" }} data-testid="insights-shell">
        {ready ? <CalendarInsightsActivity userId={owner.id} accounts={accounts} scope="all" today="2026-10-14" zone="Asia/Kolkata" now={Date.parse("2026-10-14T04:05:00Z")}
          getIdToken={async () => owner.token} getVaultOwnerToken={() => "synthetic-vault-owner-token"} followups={followups} followupsSettled followupsAvailable
          taskActions={{ completeFollowup: async input => { setAction(`done:${input.id}`); }, trackFollowup: async input => { setAction(`track:${input.id}`); }, recordFocusBlock: async () => undefined }}
          onChat={prompt => setAction(`chat:${prompt ?? ""}`)} /> : null}
      </div>
    </div>
    <output data-testid="calendar-action" className="sr-only">{action}</output>
  </div>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
