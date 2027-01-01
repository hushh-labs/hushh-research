import { createRoot } from "react-dom/client";
import { AppPageContentRegion, AppPageShell } from "../../components/app-ui/app-page-shell";
import { SettingsPresentationProvider } from "../../components/app-ui/settings-ui";
import { TopBarRouteExtensionHost } from "../../components/app-ui/top-bar-route-extension";
import { FeedDays, FeedNeedsYou } from "../../components/feed/feed-notification-sections";
import { FeedSections } from "../../components/feed/feed-sections";
import { FeedTopBarContent } from "../../components/feed/feed-top-bar-slot";
import { JoinRowIcon, LocationAgentIcon } from "../../components/icons/agents";
import { Input } from "../../components/ui/input";
import { groupRepeatedFeedItems } from "../../lib/feed/feed-repeat-grouping";
import { feedDayLabel } from "../../lib/feed/feed-timestamp";
import type { FeedActionable } from "../../lib/feed/use-feed-actionables";
import type { FeedItem } from "../../lib/services/feed-service";

const PHOTO = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36"><rect width="36" height="36" fill="#c98b5b"/><circle cx="18" cy="14" r="7" fill="#fbe3cf"/><path d="M4 36c2-10 26-10 28 0z" fill="#fbe3cf"/></svg>');
const at = (daysAgo: number, hour: number, minute: number) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, minute).toISOString();
};
let nextId = 100;
const row = (source_domain: FeedItem["source_domain"], event_type: string, created_at: string, metadata: Record<string, unknown>, read = true): FeedItem =>
  ({ id: String(nextId--), source_domain, event_type, actor_label: null, metadata, read, created_at });
const stopped = (hour: number, minute: number, read = true) => row("location", "location_share_revoked", at(1, hour, minute),
  { feed_audience: "recipient", counterpart_label: "Asha Verma", counterpart_photo_url: PHOTO, counterpart_person_ref: "person-asha", reason: "owner_revoke", grant_id: `g${hour}${minute}` }, read);

const items: FeedItem[] = [
  row("connections", "connection_accepted", at(0, 9, 12), { counterpart_label: "Rohan Mehta" }, false),
  row("consent", "consent_granted", at(0, 8, 8), { scope: "pkm.read" }, false),
  stopped(16, 56, false),
  stopped(14, 27),
  row("location", "location_share_created", at(1, 14, 25), { feed_audience: "recipient", counterpart_label: "Maximiliana Featherstonehaugh-Subramanian", grant_id: "long", duration_hours: 2 }),
  stopped(14, 23),
  stopped(12, 0),
  row("consent", "consent_revoked", at(37, 20, 11), { scope: "pkm.read" }),
  row("consent", "consent_requested", at(37, 19, 2), { requester_label: "Rohan Mehta", labels: ["Food preferences"], reason: "Dinner on Friday" }),
  row("kai", "kai_analysis_completed", at(400, 10, 5), { ticker: "AAPL" }),
];
const days: { label: string; items: FeedItem[] }[] = [];
for (const item of items) {
  const label = feedDayLabel(item.created_at);
  const last = days[days.length - 1];
  if (last?.label === label) last.items.push(item);
  else days.push({ label, items: [item] });
}
const action = (key: string, label: string, tone: string) => ({ key, label, tone, run: async () => undefined });
const needsYou = [
  { id: "location:1", title: "Asha asked to see your location for 2 hours", description: "", sourceLabel: "Location", scopeId: "location", icon: LocationAgentIcon, iconTone: "capability",
    person: { displayName: "Asha Verma", photoUrl: PHOTO, personRef: "person-asha" }, sortAt: 2, displayTimestamp: Date.parse(at(0, 9, 40)),
    actions: [action("deny", "Decline", "destructive"), action("allow", "Accept", "primary")] },
  { id: "connection:1", title: "Dev Kapoor wants to connect", description: "In your team circle", scopeId: "connections", icon: JoinRowIcon, iconTone: "capability",
    person: { displayName: "Dev Kapoor", photoUrl: null }, sortAt: 1, displayTimestamp: Date.parse(at(0, 7, 5)),
    actions: [action("deny", "Decline", "destructive"), action("allow", "Accept", "primary")] },
] as unknown as FeedActionable[];

const note = (key: string) => (item: FeedItem) => { document.body.dataset[key] = item.id; };

function Fixture() {
  return (
    <div data-app-inline-container data-app-inline-measure="bottom-chrome" className="flex h-dvh flex-col">
      <header className="mx-auto flex h-14 w-full max-w-[var(--app-shell-agent)] items-center gap-3 px-4">
        <span className="flex-1 text-lg font-semibold">Feed</span>
      </header>
      <div className="app-top-shell-frame mx-auto w-full shrink-0" style={{ maxWidth: "var(--app-workspace-frame-max-width, var(--app-shell-agent))" }}>
        <TopBarRouteExtensionHost />
      </div>
      <div data-app-scroll-root="true" className="relative min-h-0 flex-1 overflow-y-auto">
        <AppPageShell as="main" width="agent" data-profile-type-scale="page" data-feed-page="">
          <SettingsPresentationProvider density="compact">
            <AppPageContentRegion>
              <FeedSections tab="notifications" onTabChange={() => undefined} waiting={2} forYou={null} notifications={<>
                <FeedTopBarContent><Input aria-label="Search Feed" placeholder="Search Feed" /></FeedTopBarContent>
                <FeedNeedsYou items={needsYou} />
                <FeedDays
                  days={days.map((day) => ({ label: day.label, repeats: groupRepeatedFeedItems(day.items) }))}
                  isUnread={(item) => !item.read}
                  onOpen={note("opened")}
                  onRemove={note("removed")}
                  onKeep={note("kept")}
                  removingItemId={null}
                />
              </>} />
            </AppPageContentRegion>
          </SettingsPresentationProvider>
        </AppPageShell>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
