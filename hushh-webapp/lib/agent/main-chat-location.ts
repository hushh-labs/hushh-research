import { apiJson } from "@/lib/services/api-client";
import { OneLocationService } from "@/lib/one-location/service";
import { isShareableLocationCircle } from "@/lib/one-location/system-circles";
import { formatLocationClockTime } from "./main-chat-location-conversation";
import { settleMainLocationBatch } from "./main-chat-location-batch";
import type {
  OneLocationAccessRequest, OneLocationCircleInvite, OneLocationCircleSummary, OneLocationEncryptedEnvelope, OneLocationGrant, OneLocationPublicInvite, OneLocationState,
} from "@/lib/one-location/types";

import type { LocationRecoveryAction, LocationSafetyAction, LocationWorkspaceAction, MainLocationAction, MainLocationProposal } from "./main-chat-location-contract";

export type { MainLocationAction, MainLocationContinuation, MainLocationProposal } from "./main-chat-location-contract";

const PATH = "/api/one/location/chat-plans";
export type MainLocationTarget = {
  label: string;
  detail?: string;
  photoUrl?: string | null;
  personUserId?: string;
  grantId?: string;
  requestId?: string;
  circleId?: string;
  isTrustedCircle?: boolean;
  memberCount?: number;
  publicInviteId?: string;
  circleInviteId?: string;
  nearbyCheckInId?: string;
  grant?: OneLocationGrant;
  request?: OneLocationAccessRequest;
};
export type MainLocationChoice = {
  label: string;
  targets: MainLocationTarget[];
  requiresSelection?: boolean;
  /** True only when a complete directory search found exactly one matching full label. */
  exactMatch?: boolean;
  unavailableReason?: string;
  promptQuestion?: string;
  emptyCircle?: { id: string; name: string };
};
export type MainLocationPlan = {
  planId: string;
  attemptId?: string | null;
  action: Exclude<MainLocationAction, LocationRecoveryAction | LocationSafetyAction | LocationWorkspaceAction | "list_shares" | "list_requests" | "share_options" | "share_private" | "share_public">;
  personUserId?: string | null;
  personDisplayLabel?: string | null;
  grantId?: string | null;
  requestId?: string | null;
  circleId?: string | null;
  currentExpiresAt?: string | null;
  nextExpiresAt?: string | null;
  durationHours?: number | null;
  durationMode?: "timed" | "until_stopped" | null;
  shareMode?: "live" | "static_pin" | "task_bound" | null;
  precision?: "precise" | "approximate" | "city" | null;
  startsAt?: string | null;
  taskLabel?: string | null;
  calendarEventId?: string | null;
  includeEta?: boolean | null;
  destination?: string | null;
  expiresAt?: string | null;
  recipientKey?: { keyId: string; publicKeyJwk: JsonWebKey } | null;
  status: "pending" | "executed";
  receipt?: { grantId?: string | null; requestId?: string | null; envelopeId?: string | null; status?: string | null };
};

export function mainLocationIntentPayload(proposal: MainLocationProposal) {
  return { ...proposal, type: "location.chat_action", status: "proposal_ready" };
}

function request<T>(token: string, path: string, body?: object) {
  return apiJson<T>(path, {
    method: body ? "POST" : "GET",
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

export async function restoreMainLocationPlans(token: string, originId: string): Promise<MainLocationPlan[]> {
  const plans: MainLocationPlan[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const path = `${PATH}/origin/${encodeURIComponent(originId)}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`;
    const result = await request<{ plans: MainLocationPlan[]; nextCursor?: string | null }>(token, path);
    plans.push(...result.plans ?? []);
    cursor = result.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error("The Location review could not be fully restored. Try again.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return [...new Map(plans.map((plan) => [plan.planId, plan])).values()];
}

export function prepareMainLocationPlan(token: string, proposal: MainLocationProposal, target: MainLocationTarget) {
  return request<MainLocationPlan>(token, `${PATH}/prepare`, {
    originId: proposal.id,
    attemptId: proposal.attemptId,
    action: proposal.action,
    personUserId: target.personUserId,
    grantId: target.grantId,
    requestId: target.requestId,
    circleId: target.circleId,
    durationHours: proposal.action === "share_pin" || proposal.shareMode === "static_pin" ? undefined : proposal.durationHours,
    durationMode: proposal.action === "share_pin" || proposal.shareMode === "static_pin" ? undefined : proposal.durationMode,
    ...(proposal.shareMode ? { shareMode: proposal.shareMode } : {}),
    ...(proposal.precision ? { precision: proposal.precision } : {}),
    ...(proposal.startsAt ? { startsAt: proposal.startsAt } : {}),
    ...(proposal.endsAt ? { endsAt: proposal.endsAt } : {}),
    ...(proposal.taskLabel ? { taskLabel: proposal.taskLabel } : {}),
    ...(proposal.includeEta ? { includeEta: true } : {}),
    ...(proposal.destination ? { destination: proposal.destination } : {}),
  });
}

export function executeMainLocationPlan(token: string, planId: string, envelope?: OneLocationEncryptedEnvelope) {
  return request<MainLocationPlan>(token, `${PATH}/${encodeURIComponent(planId)}/execute`, { envelope });
}

export function inspectMainLocationPlan(token: string, planId: string) {
  return request<MainLocationPlan>(token, `${PATH}/${encodeURIComponent(planId)}`);
}

const normalize = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ");

function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  if (Math.abs(m - n) > 2) return 3;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    Array<number>(n + 1).fill(0),
  );
  for (let i = 0; i <= m; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= n; j += 1) dp[0]![j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        best = Math.min(best, dp[i - 2]![j - 2]! + cost);
      }
      dp[i]![j] = best;
    }
  }
  return dp[m]![n]!;
}

function isFuzzyTokenMatch(queryToken: string, candidateToken: string): boolean {
  if (!queryToken || !candidateToken) return false;
  if (queryToken === candidateToken) return true;
  if (queryToken.length >= 3 && candidateToken.startsWith(queryToken)) return true;
  const maxDist = queryToken.length >= 6 || candidateToken.length >= 6 ? 2 : queryToken.length >= 3 ? 1 : 0;
  if (maxDist === 0) return false;
  return damerauLevenshtein(queryToken, candidateToken) <= maxDist;
}

export function fuzzyMatching<T extends { label: string }>(targets: T[], query: string): T[] {
  const term = normalize(query);
  if (!term || term.length < 3) return [];
  const queryTokens = term.split(" ").filter(Boolean);
  const scored: Array<{ target: T; score: number }> = [];
  for (const target of targets) {
    const label = normalize(target.label);
    if (!label) continue;
    const labelTokens = label.split(" ").filter(Boolean);
    const fullDist = damerauLevenshtein(term, label);
    const maxFullDist = term.length >= 6 || label.length >= 6 ? 2 : 1;
    if (fullDist <= maxFullDist) {
      scored.push({ target, score: fullDist });
      continue;
    }
    if (queryTokens.length === 1) {
      const q = queryTokens[0]!;
      let bestTokenScore = Number.POSITIVE_INFINITY;
      for (const tok of labelTokens) {
        if (isFuzzyTokenMatch(q, tok)) {
          bestTokenScore = Math.min(bestTokenScore, damerauLevenshtein(q, tok));
        }
      }
      if (Number.isFinite(bestTokenScore)) {
        scored.push({ target, score: bestTokenScore + 0.5 });
      }
    } else if (
      queryTokens.every((qt) => labelTokens.some((lt) => isFuzzyTokenMatch(qt, lt)))
    ) {
      scored.push({ target, score: 1.5 });
    }
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.map((item) => item.target);
}

function matching<T extends { label: string }>(targets: T[], query: string): T[] {
  const term = normalize(query);
  const exact = targets.filter((target) => normalize(target.label) === term);
  return exact.length ? exact : targets.filter((target) =>
    normalize(target.label).split(" ").some((word) => word === term) ||
    normalize(target.label).startsWith(`${term} `));
}

function audienceChoice(
  name: string,
  targets: MainLocationTarget[],
  complete: boolean,
): MainLocationChoice {
  const exactMatches = [
    ...matching(targets.filter((target) => target.personUserId), name),
    ...matching(targets.filter((target) => target.circleId), name),
  ];
  if (!exactMatches.length) {
    const fuzzyMatches = [
      ...fuzzyMatching(targets.filter((target) => target.personUserId), name),
      ...fuzzyMatching(targets.filter((target) => target.circleId), name),
    ];
    if (fuzzyMatches.length) {
      // Typo/fuzzy matches ALWAYS require explicit 1-tap owner confirmation.
      return {
        label: name,
        targets: fuzzyMatches,
        requiresSelection: true,
        exactMatch: false,
      };
    }
  }
  const matches = exactMatches;
  const only = matches.length === 1 ? matches[0] : undefined;
  // A single given name is enough to offer the full connection name for final
  // confirmation. A surname, partial Circle name or incomplete page stays a choice.
  const label = only && normalize(only.label);
  const term = normalize(name);
  const identified = label === term || (!!only?.personUserId && label?.split(" ")[0] === term);
  const requiresSelection = !complete || !identified;
  const exactMatch = complete && label === term;
  // A masked phone tail disambiguates duplicate names. A unique recipient needs only their name.
  if (only?.personUserId && !requiresSelection) {
    return { label: name, targets: [{ ...only, detail: "Connection" }], requiresSelection, exactMatch };
  }
  return { label: name, targets: matches, requiresSelection, exactMatch };
}

async function distinguishDuplicateCircles(choices: MainLocationChoice[], circles: OneLocationCircleSummary[], token: string, ownerId: string) {
  const summaries = new Map(circles.map(circle => [circle.id, circle]));
  const duplicates = new Map<string, OneLocationCircleSummary>();
  for (const { targets } of choices) {
    const seen = new Map<string, OneLocationCircleSummary>();
    for (const target of targets) {
      const circle = target.circleId && summaries.get(target.circleId);
      if (!circle) continue;
      const name = normalize(circle.name);
      const prior = seen.get(name);
      if (prior && prior.id !== circle.id) { duplicates.set(prior.id, prior); duplicates.set(circle.id, circle); }
      else seen.set(name, circle);
    }
  }
  if (!duplicates.size) return choices;
  const descriptions = new Map<string, string>();
  for (const circle of duplicates.values()) {
    const count = Number.isInteger(circle.memberCount) ? `${circle.memberCount} member${circle.memberCount === 1 ? "" : "s"}` : "";
    descriptions.set(circle.id, ["Circle", circle.role === "owner" ? "you own it" : "", count, circle.customTypeLabel].filter(Boolean).join(" · "));
  }
  const identical = [...duplicates.values()].filter(circle => [...duplicates.values()].some(other =>
    other.id !== circle.id && normalize(other.name) === normalize(circle.name) && descriptions.get(other.id) === descriptions.get(circle.id)));
  // Read only a small named group; large or indistinguishable lists must be
  // renamed by the owner before a numbered reply can identify an audience.
  if (identical.length <= 10) await settleMainLocationBatch(identical, async circle => {
    const page = await OneLocationService.listCircleMembersPage({ vaultOwnerToken: token, circleId: circle.id, page: 1, limit: 5 });
    const names = page.items.filter(member => member.userId !== ownerId && member.displayName.trim())
      .map(member => member.displayName.trim()).sort().slice(0, 3);
    if (names.length) descriptions.set(circle.id, `${descriptions.get(circle.id)} · includes ${names.join(", ")}`);
  });
  return choices.map(choice => {
    const known = new Set<string>();
    const targets = choice.targets.map(target => target.circleId && descriptions.has(target.circleId)
      ? { ...target, detail: descriptions.get(target.circleId) } : target);
    for (const item of targets) {
      if (!item.circleId) continue;
      const display = JSON.stringify([normalize(item.label), normalize(item.detail ?? "")]);
      if (known.has(display)) return { ...choice, targets: [], requiresSelection: true, exactMatch: false,
        unavailableReason: `I found several Circles named ${item.label} with the same visible details. Which connection or differently named Circle did you mean?` };
      known.add(display);
    }
    return { ...choice, targets };
  });
}

function active(grant: OneLocationGrant) {
  return grant.status === "active" && (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now());
}

function isPending(request: OneLocationAccessRequest) {
  return request.status === "pending" && (!request.expiresAt || Date.parse(request.expiresAt) > Date.now());
}

function grantPrecisionNote(grant: OneLocationGrant): string | null {
  if (grant.shareKind === "sos") return "Exact spot";
  if (grant.precision === "approximate") return "Nearby area (~1 km)";
  if (grant.precision === "city") return "City area";
  if (grant.precision === "precise") return "Exact spot";
  return null;
}

function grantTargets(grants: OneLocationGrant[], incoming: boolean, ownerId?: string): MainLocationTarget[] {
  return grants
    .filter((grant) => {
      if (!active(grant)) return false;
      const counterpart = incoming ? grant.ownerUserId : grant.recipientUserId;
      if (ownerId && counterpart && counterpart === ownerId) return false;
      if (grant.ownerUserId && grant.recipientUserId && grant.ownerUserId === grant.recipientUserId) return false;
      return true;
    })
    .map((grant) => {
      const windowDetail = grant.expiresAt
        ? `Until ${formatLocationClockTime(grant.expiresAt)}`
        : "Until stopped";
      const precision = incoming ? null : grantPrecisionNote(grant);
      const base =
        grant.shareKind === "check_in"
          ? `Check-in · ${windowDetail}`
          : grant.shareKind === "sos"
            ? `Save My Soul alert · ${windowDetail}`
            : windowDetail;
      const detail = precision ? `${base} · ${precision}` : base;
      return {
        label: (incoming ? grant.ownerDisplayName : grant.recipientDisplayName) || "Location share",
        detail,
        photoUrl: (incoming ? grant.ownerPhotoUrl : grant.recipientPhotoUrl) ?? null,
        grantId: grant.id,
        grant,
        personUserId: incoming ? grant.ownerUserId : grant.recipientUserId,
        circleId: grant.sourceCircleId ?? undefined,
      };
    });
}

function publicLinkTargets(invites: OneLocationPublicInvite[], ownerId: string): MainLocationTarget[] {
  const nowMs = Date.now();
  return invites
    .filter(
      (invite) =>
        invite.ownerUserId === ownerId &&
        invite.status === "active" &&
        (!invite.expiresAt || Date.parse(invite.expiresAt) > nowMs),
    )
    .map((invite) => ({
      label: "Temporary public link",
      detail: invite.expiresAt
        ? `Anyone with the link can see your live location · Expires ${formatLocationClockTime(invite.expiresAt)}`
        : "Anyone with the link can see your live location · Active",
      publicInviteId: invite.id,
    }));
}

function circleInviteTargets(invites: OneLocationCircleInvite[], ownerId: string): MainLocationTarget[] {
  const nowMs = Date.now();
  return invites
    .filter(
      (invite) =>
        (!invite.ownerUserId || invite.ownerUserId === ownerId) &&
        invite.status === "active" &&
        (!invite.expiresAt || Date.parse(invite.expiresAt) > nowMs),
    )
    .map((invite) => ({
      label: "Connection invite link",
      detail: invite.expiresAt
        ? `No location shared · Expires ${formatLocationClockTime(invite.expiresAt)}`
        : "No location shared · Active",
      circleInviteId: invite.id,
    }));
}

export function formatRequestStatusLabel(status: string): string {
  switch (status.trim().toLowerCase()) {
    case "pending":
      return "Pending";
    case "approved":
      return "Approved";
    case "denied":
      return "Declined";
    case "cancelled":
    case "withdrawn":
      return "Withdrawn";
    case "expired":
      return "Expired";
    default:
      return status.trim()
        ? `${status.trim()[0]!.toUpperCase()}${status.trim().slice(1)}`
        : "Pending";
  }
}

function requestTargets(requests: OneLocationAccessRequest[], ownerId: string, filterPending: boolean) {
  const sorted = [...requests]
    .filter((row) => !filterPending || isPending(row))
    .sort((a, b) => {
      const aPending = isPending(a) ? 0 : 1;
      const bPending = isPending(b) ? 0 : 1;
      if (aPending !== bPending) return aPending - bPending;
      const aTime = a.requestedAt ? Date.parse(a.requestedAt) : 0;
      const bTime = b.requestedAt ? Date.parse(b.requestedAt) : 0;
      return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
    });
  return sorted.map((row) => {
    const incoming = row.ownerUserId === ownerId;
    const directionLabel = incoming ? "Incoming" : "Outgoing";
    const baseDetail = row.isExtension ? "Extra time requested" : "Location requested";
    const sentStamp =
      row.requestedAt && Number.isFinite(Date.parse(row.requestedAt))
        ? `Sent ${formatLocationClockTime(row.requestedAt)}`
        : null;
    const expiryStamp =
      isPending(row) && row.expiresAt && Number.isFinite(Date.parse(row.expiresAt))
        ? `Expires ${formatLocationClockTime(row.expiresAt)}`
        : null;
    const detail = filterPending
      ? [directionLabel, baseDetail, sentStamp, expiryStamp].filter(Boolean).join(" · ")
      : [formatRequestStatusLabel(row.status), directionLabel, baseDetail, sentStamp, expiryStamp]
          .filter(Boolean)
          .join(" · ");
    return {
      label: (incoming ? row.requesterDisplayName : row.ownerDisplayName) || "Location request",
      personUserId: incoming ? row.requesterUserId : row.ownerUserId,
      detail,
      requestId: row.id, request: row,
    } satisfies MainLocationTarget;
  });
}

export async function resolveMainLocationChoices(params: {
  token: string; ownerId: string; proposal: MainLocationProposal; loadState: () => Promise<OneLocationState>;
}): Promise<MainLocationChoice[]> {
  const { proposal, loadState, token, ownerId } = params;
  const names = proposal.people ?? [];
  const circles = proposal.circles ?? [];
  if (["share_live", "share_pin", "ask"].includes(proposal.action)) {
    const queries = names.length || circles.length ? names : [undefined];
    const [allCircles, pages] = await Promise.all([
      OneLocationService.listCircles(token),
      Promise.all(queries.map((query) =>
        OneLocationService.listRecipientsPage({ vaultOwnerToken: token, page: 1, limit: 50, query }))),
    ]);
    const allShareableCircles = allCircles.filter((circle) => isShareableLocationCircle(circle));
    const circleTargets: MainLocationTarget[] = allShareableCircles
      .filter((circle) => !(typeof circle.memberCount === "number" && circle.memberCount <= 1))
      .map((circle) => ({
        label: circle.name,
        circleId: circle.id,
        ...(circle.systemKind === "trusted" ? { isTrustedCircle: true } : {}),
        ...(typeof circle.memberCount === "number" ? { memberCount: circle.memberCount } : {}),
        detail: "Circle",
      }));
    const emptyCircleMatch = (rawName: string) => {
      const stripped = normalize(rawName.replace(/\s+circle$/i, ""));
      const namedMatch = allShareableCircles.find(
        (circle) =>
          typeof circle.memberCount === "number" &&
          circle.memberCount <= 1 &&
          (normalize(circle.name) === normalize(rawName) ||
            normalize(circle.name.replace(/\s+circle$/i, "")) === stripped),
      );
      if (namedMatch) return namedMatch;
      if (stripped === "family") {
        const familyCircles = allShareableCircles.filter((circle) => circle.kind === "family");
        const nonEmptyFamily = familyCircles.filter(
          (circle) => !(typeof circle.memberCount === "number" && circle.memberCount <= 1),
        );
        if (!nonEmptyFamily.length && familyCircles.length === 1) {
          return familyCircles[0];
        }
      }
      return undefined;
    };
    const familyKindCircleTargets = (rawName: string): MainLocationTarget[] => {
      const stripped = normalize(rawName.replace(/\s+circle$/i, ""));
      if (stripped !== "family") return [];
      return allShareableCircles
        .filter(
          (circle) =>
            circle.kind === "family" &&
            !(typeof circle.memberCount === "number" && circle.memberCount <= 1),
        )
        .map((circle) => ({
          label: circle.name,
          circleId: circle.id,
          ...(circle.systemKind === "trusted" ? { isTrustedCircle: true } : {}),
          ...(typeof circle.memberCount === "number" ? { memberCount: circle.memberCount } : {}),
          detail: "Circle",
        }));
    };
    let fallbackAllPeoplePromise: Promise<MainLocationTarget[]> | null = null;
    const loadFallbackAllPeople = () => {
      if (!fallbackAllPeoplePromise) {
        fallbackAllPeoplePromise = OneLocationService.listRecipientsPage({
          vaultOwnerToken: token,
          page: 1,
          limit: 50,
        })
          .then((fallbackPage) =>
            fallbackPage.items
              .filter((item) => item.userId !== ownerId)
              .map((item) => ({
                label: item.displayName,
                ...(item.photoUrl ? { photoUrl: item.photoUrl } : {}),
                personUserId: item.userId,
                detail: item.maskedPhone ? `Connection · ${item.maskedPhone}` : "Connection",
              })),
          )
          .catch(() => []);
      }
      return fallbackAllPeoplePromise;
    };
    const choices = await Promise.all(
      pages.map(async (page, index) => {
        const query = queries[index];
        const people = page.items.filter((item) => item.userId !== ownerId).map((item) => ({
          label: item.displayName,
          ...(item.photoUrl ? { photoUrl: item.photoUrl } : {}),
          personUserId: item.userId,
          detail: item.maskedPhone ? `Connection · ${item.maskedPhone}` : "Connection",
        }));
        const targets = [...people, ...circleTargets];
        if (!query) return { label: "Who would you like to choose?", targets, requiresSelection: true };
        const emptyHit = emptyCircleMatch(query);
        if (emptyHit && !people.length && !matching(circleTargets, query).length) {
          return {
            label: emptyHit.name,
            targets: [],
            requiresSelection: true,
            exactMatch: false,
            emptyCircle: { id: emptyHit.id, name: emptyHit.name },
            unavailableReason: `${emptyHit.name} doesn’t have any other members yet. Add members to ${emptyHit.name} in Circles, or pick from your connections below.`,
          };
        }
        // Bare names from Chat can name either a connection or a Circle.
        const choice = audienceChoice(query, targets, !page.hasMore);
        if (!choice.targets.length && !people.length) {
          const familyTargets = familyKindCircleTargets(query);
          if (familyTargets.length) {
            return {
              label: query,
              targets: familyTargets,
              requiresSelection: true,
              exactMatch: false,
            };
          }
        }
        if (!choice.targets.length && !choice.unavailableReason && /\bcircle$/i.test(query.trim())) {
          const cleanCircle = query.trim().replace(/\s+circle$/i, "");
          return {
            label: cleanCircle,
            targets: [],
            requiresSelection: true,
            exactMatch: false,
            unavailableReason: `You don’t have a Circle named ${cleanCircle}. Nothing was sent. Pick one of your existing Circles or someone from your Connections instead.`,
          };
        }
        if (!choice.targets.length && !people.length) {
          // Backend SQL ILIKE rejects typos (e.g. "Nelsh" for "Neelesh"): fall back
          // to bounded fuzzy matching across top connections with explicit confirmation.
          const allPeople = await loadFallbackAllPeople();
          const fuzzyPeople = fuzzyMatching(allPeople, query);
          if (fuzzyPeople.length) {
            return {
              label: query,
              targets: fuzzyPeople,
              requiresSelection: true,
              exactMatch: false,
            };
          }
        }
        if (!choice.targets.length) choice.targets = people;
        return choice;
      }),
    );
    for (const name of circles) {
      const qualified = name.replace(/\s+circle$/i, "").trim();
      const emptyHit = emptyCircleMatch(name);
      if (emptyHit) {
        choices.push({
          label: emptyHit.name,
          targets: [],
          requiresSelection: true,
          exactMatch: false,
          emptyCircle: { id: emptyHit.id, name: emptyHit.name },
          unavailableReason: `${emptyHit.name} doesn’t have any other members yet. Add members to ${emptyHit.name} in Circles, or pick from your connections below.`,
        });
        continue;
      }
      const exact = circleTargets.filter(target => normalize(target.label) === normalize(name) || normalize(target.label) === normalize(qualified));
      if (exact.length > 1) choices.push({ label: name, targets: exact, requiresSelection: true, exactMatch: false });
      else {
        const resolved = audienceChoice(exact[0]?.label || qualified, circleTargets, true);
        if (!resolved.targets.length && !resolved.unavailableReason) {
          const familyTargets = familyKindCircleTargets(name);
          if (familyTargets.length) {
            choices.push({
              label: name,
              targets: familyTargets,
              requiresSelection: true,
              exactMatch: false,
            });
            continue;
          }
          choices.push({
            ...resolved,
            label: qualified || name,
            unavailableReason: `You don’t have a Circle named ${qualified || name}. Nothing was sent. Pick one of your existing Circles or someone from your Connections instead.`,
          });
        } else {
          choices.push({ ...resolved, label: name });
        }
      }
    }
    return distinguishDuplicateCircles(choices, allCircles, token, ownerId);
  }
  const state = await loadState();
  const incoming = grantTargets(state.receivedGrants ?? [], true, ownerId);
  const outgoing = grantTargets(state.ownerGrants ?? [], false, ownerId);
  const requestRows = state.requests ?? [];
  let targets: MainLocationTarget[];
  switch (proposal.action) {
    case "view":
      targets = incoming;
      break;
    case "ask_extension":
      targets = incoming.filter((item) => item.grant?.shareKind !== "pin" && Boolean(item.grant?.expiresAt));
      break;
    case "set_duration":
    case "extend":
      targets = outgoing.filter((item) => item.grant?.shareKind !== "pin" &&
        (proposal.action !== "extend" || Boolean(item.grant?.expiresAt)));
      break;
    case "list_shares": {
      const publicLinks = proposal.direction === "incoming" ? [] : publicLinkTargets(state.publicInvites ?? [], ownerId);
      const connectionInvites = proposal.direction === "incoming" ? [] : circleInviteTargets(state.circleInvites ?? [], ownerId);
      let checkIns: MainLocationTarget[] = [];
      if (proposal.direction !== "incoming" && typeof OneLocationService.getNearbyPresence === "function") {
        const nearby = await Promise.resolve(
          OneLocationService.getNearbyPresence({ vaultOwnerToken: token }),
        ).catch(() => null);
        const presence = nearby?.presence;
        if (
          presence &&
          presence.status === "active" &&
          (!presence.expiresAt || Date.parse(presence.expiresAt) > Date.now())
        ) {
          const place = presence.placeLabel?.trim();
          checkIns = [
            {
              label: place ? `Nearby check-in (${place})` : "Nearby check-in",
              detail: presence.expiresAt
                ? `Visible nearby · Until ${formatLocationClockTime(presence.expiresAt)}`
                : "Visible nearby · Active",
              nearbyCheckInId: presence.id || `nearby:${presence.checkedInAt}`,
            },
          ];
        }
      }
      targets = proposal.direction === "incoming"
        ? incoming
        : proposal.direction === "outgoing"
          ? [...outgoing, ...publicLinks, ...connectionInvites, ...checkIns]
          : [...outgoing, ...publicLinks, ...connectionInvites, ...checkIns, ...incoming];
      break;
    }
    case "approve":
    case "decline":
      targets = requestTargets(requestRows.filter((row) => row.ownerUserId === ownerId), ownerId, true);
      break;
    case "list_requests":
      targets = requestTargets(requestRows.filter((row) => proposal.direction === "incoming" ? row.ownerUserId === ownerId
        : proposal.direction === "outgoing" ? row.requesterUserId === ownerId : true), ownerId, false);
      break;
    default:
      targets = outgoing;
  }
  if (proposal.action === "list_shares" || proposal.action === "list_requests") {
    return [{
      label: "Location",
      targets: names.length
        ? targets.filter((target) =>
            names.some(
              (name) =>
                matching([target], name).length || fuzzyMatching([target], name).length,
            ),
          )
        : targets,
    }];
  }
  if (!names.length && !circles.length) {
    const emptyReasonByAction: Partial<Record<MainLocationAction, string>> = {
      stop: "You’re not actively sharing your location with anyone right now.",
      extend: "You don’t have any active timed location shares right now.",
      set_duration: "You don’t have any active timed location shares right now.",
      view: "No one is currently sharing their location with you.",
      ask_extension: "No one is currently sharing a timed live location with you.",
      approve: "You have no pending incoming location requests right now.",
      decline: "You have no pending incoming location requests right now.",
    };
    const promptByAction: Partial<Record<MainLocationAction, string>> = {
      stop: "Which location share would you like to stop? Reply with the number.",
      extend: "Which location share would you like to extend? Reply with the number.",
      set_duration: "Which location share would you like to update? Reply with the number.",
      view: "Whose shared location would you like to view? Reply with the number.",
      ask_extension: "Which incoming location share would you like to extend? Reply with the number.",
      approve: "Which location request would you like to approve? Reply with the number.",
      decline: "Which location request would you like to decline? Reply with the number.",
    };
    const fallbackLabel =
      proposal.action === "approve" || proposal.action === "decline"
        ? "location request"
        : proposal.action === "view" || proposal.action === "ask_extension"
          ? "shared location"
          : "location share";
    if (!targets.length) {
      return [{
        label: fallbackLabel,
        targets: [],
        unavailableReason: emptyReasonByAction[proposal.action] ?? "No matching active location activity found right now.",
      }];
    }
    if (targets.length === 1) {
      return [{ label: targets[0]!.label, targets, requiresSelection: false }];
    }
    return [{
      label: fallbackLabel,
      targets,
      requiresSelection: true,
      promptQuestion: promptByAction[proposal.action],
    }];
  }
  const activeNamesNote = (activeTargets: MainLocationTarget[]): string => {
    const labels = [...new Set(activeTargets.map((item) => item.label.trim()).filter(Boolean))];
    if (!labels.length) return "You have no active location shares right now.";
    return labels.length === 1
      ? `Your active share is with ${labels[0]}.`
      : `Your active shares are with ${labels.slice(0, 3).join(", ")}.`;
  };
  const missingActivityReason = (
    action: MainLocationAction,
    targetLabel: string,
    activeTargets: MainLocationTarget[],
  ): string | undefined => {
    switch (action) {
      case "stop":
        return `You’re not currently sharing your location with ${targetLabel}. ${activeNamesNote(activeTargets)}`;
      case "extend":
      case "set_duration":
        return `You don’t have an active timed location share with ${targetLabel} right now.`;
      case "ask_extension":
        return `${targetLabel} isn’t currently sharing a timed live location with you.`;
      case "approve":
      case "decline":
        return `There’s no pending location request from ${targetLabel} right now.`;
      default:
        return undefined;
    }
  };
  const namedCircle = circles[0];
  if (namedCircle) {
    const circleList = (state.circles ?? []).map((circle) => ({ label: circle.name, circleId: circle.id }));
    const circleMatches = matching(circleList, namedCircle);
    const resolvedCircles = circleMatches.length ? circleMatches : fuzzyMatching(circleList, namedCircle);
    const circle = resolvedCircles.length === 1 ? resolvedCircles[0] : undefined;
    if (circle) {
      const circleTargets = targets.filter((target) => target.circleId === circle.circleId);
      if (!circleTargets.length) {
        const reason = missingActivityReason(proposal.action, `the ${circle.label} circle`, targets);
        return [{
          label: circle.label,
          targets: [],
          ...(reason ? { unavailableReason: reason } : {}),
        }];
      }
      return [{
        label: circle.label,
        targets: circleTargets,
        ...(circleMatches.length ? {} : { requiresSelection: true, exactMatch: false }),
      }];
    }
    if (!names.length) {
      const reason = missingActivityReason(proposal.action, namedCircle, targets);
      return [{ label: namedCircle, targets: [], ...(reason ? { unavailableReason: reason } : {}) }];
    }
  }
  const recipientTargets: MainLocationTarget[] = (state.recipients ?? []).map((recipient) => ({
    label: recipient.displayName,
    personUserId: recipient.userId,
  }));
  const resolveRecipientDisplay = async (rawName: string): Promise<string> => {
    const direct = matching(recipientTargets, rawName);
    if (direct.length === 1) return direct[0]!.label;
    const fuzzy = fuzzyMatching(recipientTargets, rawName);
    if (fuzzy.length === 1) return fuzzy[0]!.label;
    if (!recipientTargets.length && typeof OneLocationService.listRecipientsPage === "function") {
      const page = await OneLocationService.listRecipientsPage({
        vaultOwnerToken: token,
        page: 1,
        limit: 20,
        query: rawName,
      }).catch(() => null);
      const pagedTargets: MainLocationTarget[] = (page?.items ?? []).map((item) => ({
        label: item.displayName,
        personUserId: item.userId,
      }));
      const pagedDirect = matching(pagedTargets, rawName);
      if (pagedDirect.length === 1) return pagedDirect[0]!.label;
      const pagedFuzzy = fuzzyMatching(pagedTargets, rawName);
      if (pagedFuzzy.length === 1) return pagedFuzzy[0]!.label;
    }
    return rawName;
  };
  return Promise.all(
    names.map(async (name): Promise<MainLocationChoice> => {
      const exact = matching(targets, name);
      if (exact.length) return { label: name, targets: exact };
      const fuzzy = fuzzyMatching(targets, name);
      if (fuzzy.length) {
        return { label: name, targets: fuzzy, requiresSelection: true, exactMatch: false };
      }
      const resolvedLabel = await resolveRecipientDisplay(name);
      const reason = missingActivityReason(proposal.action, resolvedLabel, targets);
      return {
        label: resolvedLabel,
        targets: [],
        ...(reason ? { unavailableReason: reason } : {}),
      };
    }),
  );
}

export async function expandMainLocationTarget(token: string, ownerId: string, target: MainLocationTarget) {
  if (!target.circleId || target.personUserId || target.grantId) return [target];
  const result: MainLocationTarget[] = [];
  for (let page = 1; page <= 3; page += 1) {
    const members = await OneLocationService.listCircleMembersPage({ vaultOwnerToken: token, circleId: target.circleId, page, limit: 50 });
    result.push(...members.items.filter((item) => item.userId !== ownerId).map((item) => ({
      label: item.displayName,
      personUserId: item.userId,
      // Trusted circle members authorize via their direct active connection so backend
      // preserves `system_kind IS DISTINCT FROM 'trusted'` Circle isolation.
      ...(target.isTrustedCircle ? {} : { circleId: target.circleId }),
    })));
    if (!members.hasMore) return result;
  }
  throw new Error("This Circle is too large to review in one action.");
}
