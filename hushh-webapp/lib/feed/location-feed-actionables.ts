import { LocationAgentIcon } from "@/components/icons/agents";
import { buildOneLocationWorkflowHref } from "@/lib/one-location/notifications";
import type { OneLocationAccessRequest, OneLocationState } from "@/lib/one-location/types";
import { isIncomingLocationRequestActionable } from "./feed-task-projections";
import { locationRequestFeedLine, locationSharingFeedSummary } from "./location-feed-presentation";
import type { FeedActionable } from "./use-feed-actionables";

type Ports = {
  userId: string;
  requests: readonly OneLocationAccessRequest[] | undefined;
  summary: OneLocationState["feedSummary"];
  allPending: boolean;
  navigate: (href: string) => void;
  firstSeenAt: (key: string) => number;
};
const source = { sourceLabel: "Location", scopeId: "location", icon: LocationAgentIcon, iconTone: "capability" } as const;
const timestamp = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0;

function requestItem(request: OneLocationAccessRequest, ports: Ports): FeedActionable {
  const label = request.requesterDisplayName?.trim() || "Someone";
  const href = buildOneLocationWorkflowHref({ requestId: request.id });
  const review = { key: "review", label: "Review", tone: "primary" as const, run: () => ports.navigate(href) };
  return {
    ...source, id: `location:${request.id}`, operationKey: `location-request:${request.id}`,
    operationKeys: [`location-pending-requests:${ports.userId}`],
    todo: { source: "location", title: `Review ${label}'s location request`, href },
    person: label !== "Someone" ? { displayName: label, userId: request.requesterUserId, photoUrl: request.requesterPhotoUrl ?? null } : null,
    title: locationRequestFeedLine(label, request.requestedDurationHours, request.requestedDurationMode, Boolean(request.extendsGrantId || request.isExtension)),
    description: "", onSelect: () => ports.navigate(href),
    phoneActions: [review], actions: [review],
    sortAt: timestamp(request.requestedAt) || ports.firstSeenAt(`location:${request.id}`),
    displayTimestamp: timestamp(request.requestedAt) || null,
  };
}

function sharingItem(summary: NonNullable<Ports["summary"]>, navigate: Ports["navigate"]): FeedActionable | null {
  const copy = locationSharingFeedSummary(summary);
  if (!copy) return null;
  const linksHref = copy.linksHref;
  return {
    ...source, id: "location:sharing-summary", operationKey: "location-current-sharing",
    liveState: true, title: copy.title, description: copy.description,
    onSelect: () => navigate(copy.href), sortAt: 0,
    actions: linksHref ? [{ key: "links", label: "Links", tone: "ghost", run: () => navigate(linksHref) }] : [],
  };
}

/** Feed only presents state. Each decision still opens its authoritative review. */
export function locationFeedActionables(ports: Ports): FeedActionable[] {
  const { userId, requests, summary, allPending, navigate } = ports;
  const pending = (requests ?? []).filter(request => isIncomingLocationRequestActionable(request, userId));
  const live = !allPending && summary ? sharingItem(summary, navigate) : null;
  const items = live ? [live] : [];
  const count = summary?.pendingRequestCount ?? pending.length;
  if (count <= 0) return items;
  if (allPending || count <= 1) return [...items, ...pending.map(request => requestItem(request, ports))];
  const href = buildOneLocationWorkflowHref({ section: "approvals" });
  const requestedAt = pending.reduce((latest, request) => Math.max(latest, timestamp(request.requestedAt)), 0);
  return [...items, {
    ...source, id: "location:request-queue", operationKey: `location-pending-requests:${userId}`,
    operationKeys: pending.map(request => `location-request:${request.id}`),
    title: summary ? `${count} location requests` : "Location requests", description: "",
    onSelect: () => navigate(href),
    actions: [{ key: "review", label: "Review", tone: "primary", run: () => navigate(href) }],
    sortAt: requestedAt, displayTimestamp: requestedAt || null,
  }];
}
