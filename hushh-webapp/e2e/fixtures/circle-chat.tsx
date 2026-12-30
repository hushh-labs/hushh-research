import { ConnectTypeScale } from "../../packages/morphy/src/ui/connect-type-scale";
import { MoonIcon } from "../../components/icons";
import { FeedRow } from "../../components/feed/feed-row";
import { presentFeedItem } from "../../lib/feed/feed-item-renderers";
import { appendFeedPage, createFeedPaginationState, reconcileFeedFirstPage } from "../../lib/feed/feed-pagination";
import type { FeedItem } from "../../lib/services/feed-service";
import { useRouter, useSearchParams } from "next/navigation";
import { ROUTES } from "../../lib/navigation/routes";
import { OneLocationService } from "@/lib/one-location/service";
import { createRoot } from "react-dom/client";
import { Fragment, useRef, useState } from "react";
import { AgentDockProvider, AgentDockVoiceBoundary, useAgentDockSurface } from "../../components/agent/agent-dock";
import { AgentBarSurface } from "../../components/agent/agent-bar-surface";
import peopleStyles from "../../components/direct-messages/direct-messages-page.module.css";
import { CircleMessagesPane } from "../../components/connect/circles/circle-messages-pane";
import { CircleChat } from "../../components/connect/circles/circle-chat";
import { CircleDetailFlow, CreateCircleFlow } from "../../components/one-location/redesign/circles/named-circle-flows";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../../components/ui/dialog";
import type { OneLocationCircleDetail } from "../../lib/one-location/types";
import { AppPageShell } from "../../components/app-ui/app-page-shell";
const session = { userId: "alice", circleId: "circle", vaultKey: "fixture", vaultOwnerToken: "fixture" };
const names = ["Neelesh Meena", "Kushal Trivedi", "John Smith", "Asha Meena", "Maya Rao", "Sam Patel"];
const initial: OneLocationCircleDetail = {
  id: "circle", name: "Business Circle", kind: "friends", role: "owner", memberCount: 6, memberLimit: 20,
  members: names.map((displayName, index) => ({ userId: index === 0 ? "alice" : index === 1 ? "bob" : `person-${index}`,
    displayName, role: index === 0 ? "owner" : "member", photoUrl: index < 3 ? `/fixture-person-${index}.webp` : null,
    connectionStatus: "connected", phoneVerified: true, secureLocationReady: true })),
};
function Workspace() {
  const router = useRouter();
  const params = useSearchParams();
  const creation = params.has("create");
  const circle = useRef(creation
    ? { ...initial, memberCount: 1, members: initial.members.slice(0, 1) }
    : params.has("inviteCode")
      ? { ...initial, activeInviteCode: {
          id: "invite-code", circleId: initial.id, code: "2345-6789-ABCD", expiresAt: "2099-01-01T00:00:00Z",
        } }
      : initial);
  const [creating, setCreating] = useState(creation);
  const [memberSetup, setMemberSetup] = useState(creation);
  if (params.get("lane") === "circles") return <AgentDockProvider><AgentDockVoiceBoundary><Lane /></AgentDockVoiceBoundary></AgentDockProvider>;
  if (creating) return <Dialog modal open>
    <DialogContent>
      <DialogHeader><DialogTitle>Create a Circle</DialogTitle></DialogHeader>
      <CreateCircleFlow busy={false} onSubmit={async (name, kind) => {
        circle.current = { ...circle.current, name, kind };
        return circle.current;
      }} onLoadPeople={async () => ({ eligibleConnections: [{ connectionId: "connection-bob", userId: "bob", displayName: names[1], isRia: false }], pendingInvites: [], remainingCapacity: 19, page: 1, hasMore: false, totalCount: 1 })}
      onAddPeople={async (_id, userIds) => {
        circle.current = { ...circle.current, memberCount: circle.current.memberCount + userIds.length,
          members: [...circle.current.members, ...initial.members.filter((member) => userIds.includes(member.userId))] };
        return userIds;
      }} onComplete={() => {
        setMemberSetup(false);
        setCreating(false);
      }} />
    </DialogContent>
  </Dialog>;
  return <AppPageShell width="agent" fitContent className="py-6 sm:py-10">
    <CircleDetailFlow circleId="circle" currentUserId="alice" busy={false} livingCircleExperience
      memberSetup={memberSetup} onMemberSetupComplete={() => setMemberSetup(false)}
      onBack={() => {}} onLoad={async () => circle.current}
      onRename={async (_id, name) => { circle.current = { ...circle.current, name }; return circle.current; }}
      onPhotoUpdate={async (_id, photoUrl) => { circle.current = { ...circle.current, photoUrl }; return circle.current; }}
      onGenerateCode={(circleId, rotate) => OneLocationService.createNamedCircleInviteCode({ circleId, rotate, vaultOwnerToken: session.vaultOwnerToken })}
      onCopyCode={async () => {}} onShareCode={async (target, code) => {
        window.dispatchEvent(new CustomEvent("fixture-share", { detail: { circleId: target.id, code } }));
      }}
      onShareWithMember={() => {}} onRemoveMember={async () => {}} onConnectMember={async () => {}}
      onLoadEligibleConnections={async () => ({ eligibleConnections: creation && circle.current.memberCount === 1
        ? [{ connectionId: "connection-bob", userId: "bob", displayName: names[1], photoUrl: "/fixture-person-1.webp" }] : [],
        pendingInvites: [], remainingCapacity: 20 - circle.current.memberCount })}
      onInviteConnections={async (_id, userIds) => {
        circle.current = { ...circle.current, memberCount: circle.current.memberCount + userIds.length,
          members: [...circle.current.members, ...initial.members.filter((member) => userIds.includes(member.userId))] };
        return userIds;
      }} onCancelMemberInvite={async () => {}} onLeave={async () => {}} onDelete={async () => {}}
      onStartChat={target => router.push(`${ROUTES.ONE_MESSAGES}?lane=circles&circleId=${encodeURIComponent(target.id)}`)}
    />
  </AppPageShell>;
}
function Lane() {
  const dock = useAgentDockSurface();
  const dark = document.documentElement.classList.contains("dark");
  const switching = new URLSearchParams(location.search).has("switch");
  return <><AppPageShell className={peopleStyles.shell}><div className={peopleStyles.page} data-direct-message-page style={{ display: "block" }} data-theme={dark ? "dark" : "light"}>
    <div className={`flex ${switching ? "h-full" : "h-dvh"} min-h-0 flex-col`}>
      <div className="min-h-0 flex-1"><CircleMessagesPane initialCircleId={new URLSearchParams(location.search).has("list") ? null : new URLSearchParams(location.search).get("circleId") ?? "circle"} theme={dark ? "dark" : "light"}
        headerActions={<button type="button" className={peopleStyles.refreshButton} aria-label="Switch theme"><MoonIcon className="size-5" aria-hidden="true" /></button>} /></div>
      {!switching && <div ref={dock?.setHost} className="shrink-0 rounded-full bg-background" />}
    </div>
  </div></AppPageShell>
    {/* Switching exercises the real shared dock outside the page's clipped
        transcript, matching the fixed bottom shell rather than an inline seat. */}
    {switching && <div className="fixed inset-x-0 bottom-4 z-50 px-4">
      <AgentBarSurface className="mx-auto"><span>Talk to One</span></AgentBarSurface>
    </div>}
  </>;
}
function GroupedFeed() {
  const [opened, setOpened] = useState("");
  const circle: FeedItem = { id: "123", source_domain: "location", event_type: "location_circle_message", actor_label: null,
    metadata: { circle_id: "11111111-1111-4111-8111-111111111111", circle_name: "Release Hunter", chat_thread_key: "circle:release", chat_unread_count: 7 }, read: false, created_at: "2026-10-10T05:06:00Z" };
  const direct: FeedItem = { ...circle, id: "122", source_domain: "connections", event_type: "direct_message_received",
    metadata: { counterpart_label: "Parth Mawai", direct_message_conversation_id: "22222222-2222-4222-8222-222222222222", chat_thread_key: "direct:parth", chat_unread_count: 3, message_preview: "See you at the meetup" } };
  const other: FeedItem = { ...direct, id: "121", event_type: "connection_rejected", metadata: { counterpart_label: "Asha Meena" } };
  let pagination = reconcileFeedFirstPage(createFeedPaginationState(), { items: [circle, direct, other], next_cursor: "121", unread_count: 3 });
  pagination = appendFeedPage(pagination, { items: [{ ...circle, id: "100" }], next_cursor: null, unread_count: 3 }, "121");
  return <AppPageShell width="content" className="py-6 sm:py-10">
    <h1 className="mb-5 text-2xl font-semibold">Feed</h1>
    <div className="rounded-2xl bg-background px-3">
      {[...pagination.previousFirstPageItems, ...pagination.additionalItems].map(item => <FeedRow key={item.id} item={item} onOpen={item => setOpened(presentFeedItem(item).href ?? "")} />)}
    </div>
    <output className="sr-only" data-testid="opened-chat">{opened}</output>
  </AppPageShell>;
}
const params = new URLSearchParams(location.search);
const Scope = params.has("v14") ? ConnectTypeScale : Fragment;
createRoot(document.getElementById("root")!).render(<Scope><div data-app-scroll-root="true" className="h-dvh overflow-y-auto overscroll-contain">
  {new URLSearchParams(location.search).has("lane") ? <AgentDockProvider><AgentDockVoiceBoundary><Lane /></AgentDockVoiceBoundary></AgentDockProvider> : new URLSearchParams(location.search).has("feed") ? <GroupedFeed /> : params.has("workspace") ? <Workspace /> : <main className="mx-auto max-w-2xl space-y-4 px-4 py-6">
  <h1 className="text-xl font-semibold">Weekend friends</h1>
  <CircleChat initialOpen circleName="Weekend friends" session={session} collapsible={!params.has("thread")} />
</main>}
</div></Scope>);
