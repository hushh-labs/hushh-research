import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppPageContentRegion, AppPageShell } from "../../components/app-ui/app-page-shell";
import { SettingsGroup, SettingsPresentationProvider, SettingsRow } from "../../components/app-ui/settings-ui";
import { TopBarRouteExtensionHost } from "../../components/app-ui/top-bar-route-extension";
import { FeedForYouView, type FeedForYouViewProps } from "../../components/feed/feed-for-you-view";
import { FeedSections } from "../../components/feed/feed-sections";
import { FeedTopBarContent } from "../../components/feed/feed-top-bar-slot";
import { Input } from "../../components/ui/input";
import type { FeedTab, ForYouCard } from "../../lib/feed/for-you";

const now = new Date(2026, 11, 27, 10, 0).getTime();
const minutes = (value: number) => now + value * 60_000;
const cards: ForYouCard[] = [
  { id: "calendar:1", kind: "today", source: "From Calendar", title: "Design review for the new onboarding flow with the whole product team",
    when: "10:05 am – 10:45 am · Google Meet", startsAt: minutes(5), endsAt: minutes(45), conferenceUrl: "https://meet.google.com/abc-defg-hij" },
  { id: "calendar:2", kind: "today", source: "From Calendar", title: "1:1 with Ankit", when: "2:00 pm – 2:30 pm", startsAt: minutes(240), endsAt: minutes(270) },
  { id: "calendar:3", kind: "today", source: "From Calendar", title: "Gym", when: "6:30 pm – 7:30 pm", startsAt: minutes(510), endsAt: minutes(570) },
];

const params = new URLSearchParams(window.location.search);
const state = params.get("state") ?? "cards";
const props: Record<string, Partial<FeedForYouViewProps>> = {
  cards: { memory: "has-memory", cards, calendar: "connected" },
  "picks-failed": {
    memory: "has-memory",
    cards: cards.slice(0, 1),
    calendar: "connected",
    inbox: {
      count: 2,
      lines: [
        { id: "m1", from: "Priya", subject: "Re: Contract draft" },
        { id: "m2", from: "Sam", subject: "Quarterly plan" },
      ],
    },
    suggestions: [
      {
        id: "n1",
        kind: "news",
        title: "Yesterday's market recap",
        summary: "Short recap of key updates.",
        why: "Because you follow startups",
        topic: "Startups",
        url: "https://news.example/recap",
        source: "news.example",
      },
    ],
    picks: {
      preparing: false,
      status: "failed",
      generatedAt: new Date(now - 20 * 3_600_000).toISOString(),
    },
  },
  empty: { memory: "empty", cards: [], calendar: "connected" },
  "caught-up": { memory: "has-memory", cards: [], calendar: "not-connected" },
  loading: { memory: "unknown", cards: [], calendar: "unknown", loading: true },
};

function SyntheticNotifications() {
  return (
    <div className="space-y-4" data-testid="synthetic-notifications">
      {/* Like the real Feed search, it asks for the top bar too. */}
      <FeedTopBarContent><Input aria-label="Search Feed" placeholder="Search Feed" /></FeedTopBarContent>
      <SettingsGroup title="Needs you" separatorInset>
        <SettingsRow title="Ankit Singh wants to connect" description="In your team circle · 4 mutual" chevron onClick={() => {}} />
        <SettingsRow title="Juma asked to see your location until 8 pm" description="Family circle" chevron onClick={() => {}} />
      </SettingsGroup>
      <SettingsGroup title="Today" separatorInset>
        <SettingsRow title="Sharukhan accepted your connection request" description="Connections · 9:12 am" onClick={() => {}} />
      </SettingsGroup>
    </div>
  );
}

function Fixture() {
  const [tab, setTab] = useState<FeedTab>((params.get("tab") as FeedTab | null) ?? "for-you");
  const [hidden, setHidden] = useState<string[]>([]);
  const view: FeedForYouViewProps = {
    memory: "has-memory", loading: false, cards: [], calendar: "connected", now,
    onAsk: (prompt) => document.body.setAttribute("data-last-ask", prompt),
    onHide: (id) => setHidden((current) => [...current, id]),
    onOpenCalendar: () => document.body.setAttribute("data-last-push", "/one/calendar"),
    onConnectCalendar: () => document.body.setAttribute("data-last-push", "/one/setup/calendar"),
    onOpenMail: () => document.body.setAttribute("data-last-push", "/one/gmail"),
    onRetryPicks: () => document.body.setAttribute("data-last-retry", "1"),
    ...props[state],
  };
  return (
    <div data-app-inline-measure="bottom-chrome" className="flex h-dvh flex-col">
      <header data-testid="fixture-top-bar" className="mx-auto flex h-14 w-full max-w-[var(--app-shell-agent)] items-center gap-3 px-4">
        <span className="flex-1 text-lg font-semibold">Feed</span>
        <span aria-hidden className="size-10 rounded-full bg-[color:var(--app-neutral-fill)]" />
      </header>
      <div className="app-top-shell-frame mx-auto w-full shrink-0" style={{ maxWidth: "var(--app-workspace-frame-max-width, var(--app-shell-agent))" }}>
        <TopBarRouteExtensionHost />
      </div>
      <div data-app-scroll-root="true" className="relative min-h-0 flex-1 overflow-y-auto">
        <AppPageShell as="main" width="agent" data-feed-page="">
          <SettingsPresentationProvider density="compact">
            <AppPageContentRegion>
              <FeedSections tab={tab} onTabChange={setTab} waiting={2}
                forYou={<FeedForYouView {...view} cards={view.cards.filter((card) => !hidden.includes(card.id))} />} notifications={<SyntheticNotifications />} />
            </AppPageContentRegion>
          </SettingsPresentationProvider>
        </AppPageShell>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
