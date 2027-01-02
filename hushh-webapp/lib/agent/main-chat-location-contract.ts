import { locationApprovalTier } from "@/lib/agent/approval-policy";
import { isSharedDevIosSimulator } from "@/lib/app-env";
import { splitSpokenNames } from "@/lib/one-location/resolve-spoken-names";

export const MAIN_CHAT_LOCATION_ENABLED = process.env.NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED === "true" || isSharedDevIosSimulator();

export const locationRecoveryActions = ["setup_location", "enable_location", "enable_device_location", "resume_updates", "pause_updates"] as const;
export const locationSafetyActions = ["sos_review", "sos_stop", "sos_test", "sms_contacts", "emergency_share"] as const;
export const locationWorkspaceActions = ["withdraw_request", "manage_circles", "manage_places", "manage_ratings", "manage_contacts", "manage_settings", "enable_auto_approve", "disable_auto_approve", "manage_links", "check_in", "nearby_check_in", "checkout_nearby", "view_self", "sharing_history", "forget_location_history", "set_geofence", "manage_geofences", "block_location_peer", "refer_location_share", "stop_viewing", "invite_to_one"] as const;
export type LocationRecoveryAction = typeof locationRecoveryActions[number];
export type LocationSafetyAction = typeof locationSafetyActions[number];
export type LocationWorkspaceAction = typeof locationWorkspaceActions[number];

const actions = [
  "share_options", "share_private", "share_public",
  "share_live", "share_pin", "ask", "view", "list_shares", "list_requests", "stop", "set_duration",
  "extend", "ask_extension", "approve", "decline",
  ...locationRecoveryActions, ...locationSafetyActions, ...locationWorkspaceActions,
] as const;
export type MainLocationAction = typeof actions[number];
export type MainLocationProposal = {
  showShortcuts?: true;
  id: string;
  conversation?: true;
  autoExecute?: true;
  attemptId?: string;
  action: MainLocationAction;
  people?: string[];
  circles?: string[];
  durationHours?: number;
  durationMode?: "timed" | "until_stopped";
  direction?: "incoming" | "outgoing" | "all";
  shareMode?: "live" | "static_pin" | "task_bound";
  precision?: "precise" | "approximate" | "city";
  startsAt?: string;
  endsAt?: string;
  taskLabel?: string;
  intendedAudience?: string;
  includeEta?: boolean;
  destination?: string;
  geofenceTrigger?: "share_on_arrival" | "stop_on_arrival" | "check_in_on_arrival" | "check_in_on_departure";
  geofencePlace?: string;
  geofencePlaceKind?: "public_place" | "saved_home";
  stopAll?: boolean;
  historyDays?: number;
  circleMemberOp?: "add" | "remove" | "create" | "rename" | "delete";
  newCircleName?: string;
  smsContactOp?: "add" | "remove" | "priority";
  sharingState?: "off";
  placeOp?: "review" | "save" | "delete";
  placeLabel?: string;
  placeLatitude?: number;
  placeLongitude?: number;
  neverShareHistory?: boolean;
  checkInPlace?: string;
  checkInMessage?: string;
  sourceOwner?: string;
  autoStopOnArrival?: boolean;
  explicitPublicLinkRequested?: true;
  affordances?: {
    allow_public_link?: boolean;
    requires_explicit_tap?: boolean;
    rendered_actions?: string[];
  };
};
export type MainLocationContinuation = {
  step: "visibility" | "audience" | "duration" | "review" | "receipt";
  action: MainLocationAction;
  people: string[];
  circles: string[];
  durationHours?: number;
  durationMode?: "timed" | "until_stopped";
  shareMode?: "live" | "static_pin" | "task_bound";
  precision?: "precise" | "approximate" | "city";
  startsAt?: string;
  endsAt?: string;
  taskLabel?: string;
  intendedAudience?: string;
  includeEta?: boolean;
  destination?: string;
  autoStopOnArrival?: boolean;
  explicitPublicLinkRequested?: true;
};

// Earlier private-pod images can still return the authored route action.
// These navigation actions declare no slots. The review resolves any missing
// audience from the owner's current Location information.
const legacyLocationNavigation = new Map<string, Omit<MainLocationProposal, "id">>([
  ["location.open_share", { action: "share_options" }],
  ["location.open_ask", { action: "ask" }],
  ["location.open_sos", { action: "sos_review" }],
  ["location.open_sms_contacts", { action: "sms_contacts" }],
  ["location.open_settings", { action: "manage_settings" }],
  ["location.review_notifications", { action: "manage_settings" }],
  ["location.open_ratings", { action: "manage_ratings" }],
  ["location.open_invite", { action: "manage_contacts" }],
  ["location.add_connections", { action: "manage_contacts" }],
  ["location.open_circles", { action: "manage_circles" }],
  ["location.open_create_circle", { action: "manage_circles" }],
  ["location.open_join_circle", { action: "manage_circles" }],
  ["location.open_temporary_link", { action: "share_public", explicitPublicLinkRequested: true }],
  ["location.open_links", { action: "manage_links" }],
  ["location.open_check_in", { action: "check_in" }],
  ["location.open_shared_with_me", { action: "list_shares", direction: "incoming" }],
  ["location.open_active_shares", { action: "list_shares", direction: "outgoing" }],
  ["location.open_needs_review", { action: "list_requests", direction: "incoming" }],
  ["location.open_map", { action: "list_shares", direction: "incoming" }],
  ["location.setup.start", { action: "setup_location" }],
]);

const legacyLocationLocalReview = new Map<string, MainLocationAction>([
  ["location.select_share_recipient", "share_private"],
  ["location.select_ask_recipient", "ask"],
  ["location.share_selected", "share_live"],
  ["location.send_request", "ask"],
  ["location.create_public_link", "share_public"],
  ["location.stop_share", "stop"],
  ["location.change_share_duration", "set_duration"],
  ["location.approve_request", "approve"],
  ["location.decline_request", "decline"],
  ["location.refresh", "list_shares"],
  ["location.pause_updates", "manage_settings"],
  ["location.resume_updates", "resume_updates"],
  ["location.set_auto_share", "manage_settings"],
  ["location.set_ghost_mode", "manage_settings"],
  ["location.create_circle", "manage_circles"],
  ["location.add_to_circle", "manage_circles"],
  ["location.remove_from_circle", "manage_circles"],
  ["location.rename_circle", "manage_circles"],
  ["location.leave_circle", "manage_circles"],
  ["location.delete_circle", "manage_circles"],
  ["location.accept_circle_invite", "manage_circles"],
  ["location.decline_circle_invite", "manage_circles"],
  ["location.save_current_location", "manage_places"],
  ["location.delete_saved_location", "manage_places"],
  ["location.send_check_in", "check_in"],
  ["location.nearby_check_in", "nearby_check_in"],
  ["location.confirm_nearby_check_in", "nearby_check_in"],
  ["location.checkout_nearby", "checkout_nearby"],
  ["location.share_public_link", "manage_links"],
  ["location.revoke_public_link", "manage_links"],
  ["location.trigger_sos", "sos_review"],
  ["location.sos_default", "sos_review"],
  ["location.stop_sos", "sos_stop"],
  ["location.add_emergency_contact", "sms_contacts"],
  ["location.remove_emergency_contact", "sms_contacts"],
]);

const legacyPersonHints = new Set<MainLocationAction>([
  "ask", "share_private", "share_live", "stop", "set_duration", "approve", "decline", "manage_circles",
]);

function locationNameHint(value: unknown) {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name && name.length <= 120 && !UUID.test(name) && !/[\p{Cc}\p{Cs}]/u.test(name) ? name : undefined;
}

export function locationReviewForLegacyAction(actionId: string, path: string, slots: Record<string, unknown> = {}) {
  if (path === "route") {
    const draft = legacyLocationNavigation.get(actionId);
    return draft ? { draft, selectionOnly: false } : null;
  }
  if (path !== "local_handler") return null;
  let action = legacyLocationLocalReview.get(actionId);
  if (!action) return null;
  if (actionId === "location.set_auto_share") {
    if (slots.enabled === "on") action = "enable_auto_approve";
    if (slots.enabled === "off") action = "disable_auto_approve";
  }
  const draft: Omit<MainLocationProposal, "id"> = {
    action,
    ...(action === "share_public" ? { explicitPublicLinkRequested: true as const } : {}),
  };
  if (actionId === "location.delete_saved_location") {
    draft.placeOp = "delete";
    const placeLabel = locationNameHint(slots.label ?? slots.place ?? slots.name);
    if (placeLabel) draft.placeLabel = placeLabel;
  } else if (actionId === "location.save_current_location") {
    draft.placeOp = "save";
    const placeLabel = locationNameHint(slots.label ?? slots.place ?? slots.name);
    if (placeLabel) draft.placeLabel = placeLabel;
  }
  if (legacyPersonHints.has(action) && typeof slots.person === "string") {
    const names = (action === "set_duration" ? [slots.person] : splitSpokenNames(slots.person)).map(locationNameHint);
    if (names.length <= 20 && names.every((name) => name !== undefined)) draft.people = names;
  }
  if (action === "share_private" || action === "share_live" || action === "ask" || action === "manage_circles" || action === "enable_auto_approve") {
    const circle = locationNameHint(actionId === "location.create_circle" ? slots.name : slots.circle);
    if (circle) draft.circles = [circle];
  }
  if (action === "enable_auto_approve" && slots.duration_hours != null) return null;
  if (action === "share_live" || action === "share_public" || action === "ask" || action === "set_duration") {
    const raw = slots.duration_hours;
    const hours = typeof raw === "number" || (typeof raw === "string" && /^\d+(\.\d+)?$/.test(raw.trim())) ? Number(raw) : 0;
    if (hours >= 0.25 && hours <= (action === "share_public" ? 2 : 24)) draft.durationHours = hours;
    if (raw === "until_stopped" && (action === "share_live" || action === "set_duration")) draft.durationMode = raw;
  }
  return { draft, selectionOnly: actionId === "location.select_share_recipient" || actionId === "location.select_ask_recipient" };
}

export function locationReviewActionForLegacyDirective(event: {
  delegateAgentId: string;
  directive: { kind: string; payload: { type?: unknown } };
}): "sos_review" | "enable_device_location" | null {
  if (event.delegateAgentId !== "agent_location" || event.directive.kind !== "action") return null;
  switch (event.directive.payload.type) {
    case "sos_panic": return "sos_review";
    case "request_device_location_permission": return "enable_device_location";
    default: return null;
  }
}

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function parseMainLocationProposal(value: unknown): MainLocationProposal | null {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== "object") return null;
  const envelope = value as Record<string, unknown>;
  // ADK can wrap the function's JSON object in a result field.
  const input = envelope.result && typeof envelope.result === "object"
    ? envelope.result as Record<string, unknown> : envelope;
  if (input.proposal && typeof input.proposal === "object") return parseMainLocationProposal(input.proposal);
  if (input.type !== "location.chat_action" || typeof input.id !== "string" ||
      !UUID.test(input.id) || !actions.some((action) => action === input.action)) return null;
  const names = (items: unknown, limit: number) => {
    if (items === undefined || items === null) return undefined;
    if (!Array.isArray(items) || items.length > limit ||
        items.some((name) => typeof name !== "string" || !name.trim() || name.length > 160)) return null;
    return [...new Set((items as string[]).map((name) => name.trim()))];
  };
  const people = names(input.people, 20);
  const circles = names(input.circles, 5);
  if (people === null || circles === null) return null;
  const action = input.action as MainLocationAction;
  // A capability answer is navigation only. Never carry targets or execution flags into a choice.
  if (input.showShortcuts === true) {
    if (action !== "share_options" || people?.length || circles?.length || input.autoExecute === true) return null;
    return { id: input.id, action, showShortcuts: true, ...(input.conversation === true ? { conversation: true } : {}) };
  }
  if (action === "stop" && input.direction != null &&
      (input.direction !== "all" || people?.length || circles?.length)) return null;
  if (action === "enable_auto_approve" && (people?.length ||
      (input.durationHours != null && (typeof input.durationHours !== "number" || !Number.isFinite(input.durationHours) ||
        input.durationHours < 0.25 || input.durationHours > 24)) ||
      input.durationMode != null || input.direction != null)) return null;
  const dedicatedReview = [
    "setup_location", "enable_location", "enable_device_location", "resume_updates",
    "sos_review", "sos_stop", "sos_test",
    "manage_places", "manage_ratings", "manage_contacts", "manage_settings",
    "disable_auto_approve", "manage_links", "checkout_nearby", "view_self", "manage_geofences",
  ].some((entry) => entry === action);
  if (dedicatedReview && (people?.length || circles?.length || input.durationHours != null ||
      input.durationMode != null || input.direction != null)) return null;
  if (action === "nearby_check_in" && (people?.length || circles?.length || input.durationMode != null ||
      input.direction != null ||
      (input.durationHours != null && (typeof input.durationHours !== "number" || !Number.isFinite(input.durationHours) ||
        input.durationHours < 0.25 || input.durationHours > 2)))) return null;
  if (action === "emergency_share" && (people?.length || circles?.length || input.durationMode != null || input.direction != null ||
      (input.durationHours != null && (typeof input.durationHours !== "number" || !Number.isFinite(input.durationHours) || input.durationHours > 2)))) return null;
  if (action === "sms_contacts" && (input.durationHours != null || input.durationMode != null || input.direction != null)) return null;
  const shareMode = input.shareMode === "live" || input.shareMode === "static_pin" || input.shareMode === "task_bound"
    ? input.shareMode : undefined;
  const precision = input.precision === "precise" || input.precision === "approximate" || input.precision === "city"
    ? input.precision : undefined;
  const startsAt = typeof input.startsAt === "string" && input.startsAt.trim() ? input.startsAt.trim().slice(0, 64) : undefined;
  const endsAt = typeof input.endsAt === "string" && input.endsAt.trim() ? input.endsAt.trim().slice(0, 64) : undefined;
  const taskLabel = typeof input.taskLabel === "string" && input.taskLabel.trim() ? input.taskLabel.trim().slice(0, 120) : undefined;
  const intendedAudience = typeof input.intendedAudience === "string" && input.intendedAudience.trim() ? input.intendedAudience.trim().slice(0, 120) : undefined;
  const destination = typeof input.destination === "string" && input.destination.trim() ? input.destination.trim().slice(0, 160) : undefined;
  const geofenceTrigger =
    input.geofenceTrigger === "share_on_arrival" ||
    input.geofenceTrigger === "stop_on_arrival" ||
    input.geofenceTrigger === "check_in_on_arrival" ||
    input.geofenceTrigger === "check_in_on_departure"
      ? input.geofenceTrigger : undefined;
  const geofencePlace = typeof input.geofencePlace === "string" && input.geofencePlace.trim() ? input.geofencePlace.trim().slice(0, 140) : undefined;
  const geofencePlaceKind = input.geofencePlaceKind === "public_place" || input.geofencePlaceKind === "saved_home"
    ? input.geofencePlaceKind : undefined;
  const historyDays = typeof input.historyDays === "number" && Number.isInteger(input.historyDays) && input.historyDays >= 1 && input.historyDays <= 30
    ? input.historyDays : undefined;
  const circleMemberOp =
    input.circleMemberOp === "add" ||
    input.circleMemberOp === "remove" ||
    input.circleMemberOp === "create" ||
    input.circleMemberOp === "rename" ||
    input.circleMemberOp === "delete"
      ? input.circleMemberOp : undefined;
  const newCircleName = typeof input.newCircleName === "string" && input.newCircleName.trim()
    ? input.newCircleName.trim().slice(0, 120) : undefined;
  const smsContactOp =
    input.smsContactOp === "add" ||
    input.smsContactOp === "remove" ||
    input.smsContactOp === "priority"
      ? input.smsContactOp : undefined;
  const sharingState = input.sharingState === "off" ? "off" as const : undefined;
  const placeOp =
    input.placeOp === "review" || input.placeOp === "save" || input.placeOp === "delete"
      ? input.placeOp
      : undefined;
  const placeLabel = typeof input.placeLabel === "string" && input.placeLabel.trim()
    ? input.placeLabel.trim().slice(0, 120) : undefined;
  const rawPlaceLat = typeof input.placeLatitude === "number" && Number.isFinite(input.placeLatitude) &&
    input.placeLatitude >= -90 && input.placeLatitude <= 90 ? input.placeLatitude : undefined;
  const rawPlaceLng = typeof input.placeLongitude === "number" && Number.isFinite(input.placeLongitude) &&
    input.placeLongitude >= -180 && input.placeLongitude <= 180 ? input.placeLongitude : undefined;
  const hasPlaceCoords = rawPlaceLat !== undefined && rawPlaceLng !== undefined;
  const checkInPlace = typeof input.checkInPlace === "string" && input.checkInPlace.trim()
    ? input.checkInPlace.trim().slice(0, 140) : undefined;
  const checkInMessage = typeof input.checkInMessage === "string" && input.checkInMessage.trim()
    ? input.checkInMessage.trim().slice(0, 160) : undefined;
  const sourceOwner = typeof input.sourceOwner === "string" && input.sourceOwner.trim()
    ? input.sourceOwner.trim().slice(0, 120) : undefined;
  const proposal: MainLocationProposal = {
    id: input.id, action, people, circles,
    ...(input.conversation === true ? { conversation: true as const } : {}),
    ...(typeof input.durationHours === "number" && Number.isFinite(input.durationHours) && input.durationHours > 0
      ? { durationHours: input.durationHours } : {}),
    ...(input.durationMode === "timed" || input.durationMode === "until_stopped" ? { durationMode: input.durationMode } : {}),
    ...(input.direction === "incoming" || input.direction === "outgoing" || input.direction === "all" ? { direction: input.direction } : {}),
    ...(shareMode ? { shareMode } : {}),
    ...(precision ? { precision } : {}),
    ...(startsAt ? { startsAt } : {}),
    ...(endsAt ? { endsAt } : {}),
    ...(taskLabel ? { taskLabel } : {}),
    ...(intendedAudience ? { intendedAudience } : {}),
    ...(input.includeEta === true ? { includeEta: true } : {}),
    ...(destination ? { destination } : {}),
    ...(geofenceTrigger ? { geofenceTrigger } : {}),
    ...(geofencePlace ? { geofencePlace } : {}),
    ...(geofencePlaceKind ? { geofencePlaceKind } : {}),
    ...(input.stopAll === true ? { stopAll: true } : {}),
    ...(historyDays ? { historyDays } : {}),
    ...(circleMemberOp ? { circleMemberOp } : {}),
    ...(newCircleName ? { newCircleName } : {}),
    ...(smsContactOp ? { smsContactOp } : {}),
    ...(sharingState ? { sharingState } : {}),
    ...(placeOp ? { placeOp } : {}),
    ...(placeLabel ? { placeLabel } : {}),
    ...(hasPlaceCoords ? { placeLatitude: rawPlaceLat, placeLongitude: rawPlaceLng } : {}),
    ...(input.neverShareHistory === true ? { neverShareHistory: true } : {}),
    ...(checkInPlace ? { checkInPlace } : {}),
    ...(checkInMessage ? { checkInMessage } : {}),
    ...(sourceOwner ? { sourceOwner } : {}),
    ...(input.autoStopOnArrival === true ? { autoStopOnArrival: true } : {}),
    ...(input.explicitPublicLinkRequested === true || input.explicit_public_link_requested === true
      ? { explicitPublicLinkRequested: true as const }
      : {}),
    ...(input.affordances && typeof input.affordances === "object"
      ? {
          affordances: {
            ...(typeof (input.affordances as Record<string, unknown>).allow_public_link === "boolean"
              ? { allow_public_link: (input.affordances as Record<string, unknown>).allow_public_link as boolean }
              : {}),
            ...(typeof (input.affordances as Record<string, unknown>).requires_explicit_tap === "boolean"
              ? { requires_explicit_tap: (input.affordances as Record<string, unknown>).requires_explicit_tap as boolean }
              : {}),
            ...(Array.isArray((input.affordances as Record<string, unknown>).rendered_actions)
              ? {
                  rendered_actions: ((input.affordances as Record<string, unknown>).rendered_actions as unknown[]).filter(
                    (entry): entry is string => typeof entry === "string",
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
  // Skipping the question is only ever for changes that end or reduce access. A new end time
  // is judged again by the card, which knows when each share ends now.
  if (input.autoExecute === true &&
      // "Always allow" for a request is checked by the card, against this person's own choice.
      (action === "set_duration" || action === "ask" || locationApprovalTier(proposal) === "auto_execute")) proposal.autoExecute = true;
  return proposal;
}
