import { readOnlyReviewerBridge } from "@/lib/testing/native-test";
import { Capacitor } from "@capacitor/core";
import { resolveAppEnvironment, resolveDiagnosticEnvironment } from "@/lib/app-env";
import { isPrivateHostingMode } from "@/lib/one/owner-cloud";
import { AuthService } from "./auth-service";
import { OwnerPodEnrollmentError } from "./owner-pod-crypto";
import type { ApiFetchOptions } from "./api-service";
import { hasAuthSessionIdentity, snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { isFirebaseSessionOwnerCurrent } from "@/lib/auth/firebase-session-owner";
import {
  forgetAgentAnswers as clearTransportAgentAnswers,
  markAgentAnswered,
  sendChatTurn,
} from "./pod-chat-turn-transport";
import {
  snapshotVaultSessionEpoch,
  isVaultSessionEpochCurrent,
} from "@/lib/vault/session-epoch";
import type {
  OwnerPodTransport,
  PinnedEndpoint,
  OwnerPodConnection,
} from "./owner-pod-endpoint";
import {
  beforeTurnIsSent,
  isAgentStillWaking,
} from "@/lib/agent/owner-pod-wake";
type AccessPorts = {
  transport: () => Promise<OwnerPodTransport>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  onChatAdmission?: (hushhId: string) => void;
  isCurrent?: () => boolean;
};

const PREWARM_GRANTS_TTL_MS = 45_000;
type PrewarmedGrantsEntry = {
  key: string;
  fetchedAt: number;
  grants: Record<string, string>;
};
let prewarmedChatGrants: PrewarmedGrantsEntry | null = null;
const prewarmInFlight = new Map<string, Promise<void>>();
const directGrantsInFlight = new Map<string, Promise<Record<string, string>>>();

export function resetCachedChatGrantsForTests(): void {
  prewarmedChatGrants = null;
  prewarmInFlight.clear();
  directGrantsInFlight.clear();
}

export function forgetAgentAnswers(): void {
  clearTransportAgentAnswers();
  prewarmedChatGrants = null;
  directGrantsInFlight.clear();
}

function prewarmGrantsCacheKey(uid: string, endpoint: PinnedEndpoint): string {
  return `${uid}:${endpoint.hushhId}:${endpoint.endpointVersion}:${snapshotVaultSessionEpoch()}`;
}

function capturePodOwner() {
  const principal = snapshotValidatedAuthSessionPrincipal();
  if (!principal || !isFirebaseSessionOwnerCurrent(principal))
    throw new Error("PRIVATE_AGENT_SIGN_IN_REQUIRED");
  return principal;
}

function podOwnerIsCurrent(principal: NonNullable<ReturnType<typeof snapshotValidatedAuthSessionPrincipal>>): boolean {
  return isFirebaseSessionOwnerCurrent(principal);
}
function refuseRetiredOwner(isCurrent?: () => boolean): void {
  if (isCurrent && !isCurrent()) throw new Error("POD_OWNER_CHANGED");
}
const OWNER_POD_ROUTES = new Set([
  "files/list",
  "files/entry",
  "files/create",
  "files/chunk",
  "files/complete",
  "files/chat-staging/create",
  "files/chat-staging/chunk",
  "files/chat-staging/complete",
  "files/chat-staging/content",
  "files/chat-staging/promote",
  "files/chat-staging/unpromote",
  "files/mutate",
  "files/recent",
  "files/search",
  "files/replace",
  "files/purge",
  "files/settings",
  "files/jobs",
  "files/usage",
  "files/repair-index",
  "files/wiki/overview",
  "files/wiki/page",
  "files/wiki/opt-in",
  "files/wiki/confirm",
  "files/wiki/projection/derive",
  "files/wiki/forget",
  "files/wiki/migrate",
  "files/wiki/rollback",
  "files/wiki/import",
  "files/wiki/optimize",
  "files/workspaces/status",
  "files/workspaces/execute",
  "files/workspaces/control",
  "files/workspaces/forget",
  "commands/transcriptions",
  "commands/assess",
  "live/readiness",
  "live/session",
  "memory/proposals",
  "memory/rewrite",
  "memory/document",
  "memory/document/capabilities",
  "answers/compose",
  "information-exchange/prepare",
  "memory/status",
  "memory/provider-consent",
  "status",
  "config",
  "chat-tasks",
  "agent-chat/search",
  "agent-chat/browser-activity",
  "circle-rules",
  "circle-rules/preview",
  "goals-plan",
  "feed/for-you",
  "feed/for-you/refresh",
  "turn/stream",
  "turn/cancel",
  "agent-chat/migration/import",
  "puppy/conversations",
  "puppy/models",
  "puppy/probe",
  "ai-selection",
  "ai-selection/activate",
  "ai-selection/deactivate",
  "actions/gmail/proposals",
  "actions/gmail/mailbox",
  "actions/gmail/draft",
  "actions/gmail/attachments",
  "actions/gmail/attachments/discard",
  "actions/calendar/proposals",
  "actions/calendar/invitation-response",
  "actions/calendar/invitation-batch",
  "actions/calendar/meeting-response",
  "actions/calendar/invitation-offer",
  "actions/calendar/holds",
  "actions/calendar/holds/release",
  "browser/capability",
  "browser/tasks",
  "browser/sessions/forget",
  "tasks",
  "tasks/control",
  "tasks/review",
  "tasks/continue",
  "calendar/events",
  "calendar/booking/owner-grant",
  "calendar/booking/owner-review",
  "calendar/schedule/today",
  "calendar/schedule/availability",
  "calendar/schedule/event",
  "calendar/schedule/brief",
  "calendar/insights",
  "calendar/meetings/library",
  "calendar/meetings/files",
  "calendar/meetings/file-link",
  "calendar/meetings/workspace",
  "calendar/sync",
  "calendar/invitations",
  "calendar/invitations/decision",
  "calendar/invitations/day-view",
  "calendar/invitations/draft",
  "gmail/draft",
  "gmail/reveal-ephemeral",
  "gmail/todos",
  "gmail/followups/account",
  "gmail/followups/recent",
  "gmail/followups/people",
  "gmail/followups/inbox",
  "gmail/followups/overview-search",
  "gmail/followups/thread",
  "gmail/followups/brief",
  "gmail/followups/search",
  "gmail/followups/open",
  "gmail/followups/track",
  "gmail/followups/check",
  "gmail/followups/draft",
  "gmail/followups/document",
  "gmail/followups/reconcile",
  "gmail/followups/images",
  "todos/suggestions",
  "todos/suggestions/status",
  "plaid/vault/link-token",
  "plaid/vault/exchange",
  "plaid/vault/snapshot",
  "plaid/vault/remove",
]);

const GOOGLE_CONNECTOR_PATH = "connectors/(?:gmail|calendar|drive|contacts)";
const GOOGLE_CONNECTOR_ROUTE = new RegExp(`^${GOOGLE_CONNECTOR_PATH}$`);
const GOOGLE_ACCOUNT_ROUTE = new RegExp(`^${GOOGLE_CONNECTOR_PATH}/accounts(?:/([a-f0-9]{32}))?$`);
const LOCAL_CREDENTIAL_QUERY = /^\?credential_id=[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/**
 * Parameterised agent routes, one exact pattern each, mirroring the pod's own
 * app-surface list (consent-protocol/api/middlewares/pod_ingress.py).
 */
const OWNER_POD_ROUTE_PATTERNS: readonly RegExp[] = [
  /^actions\/(gcal|gmod)_[A-Za-z0-9_-]{16,64}\/status$/,
  /^actions\/(gcal|gmod|gdrv)_[A-Za-z0-9_-]{16,64}\/confirm$/,
  /^actions\/gcal_[A-Za-z0-9_-]{16,64}\/cancel$/,
  /^browser\/tasks\/browser_[a-f0-9]{32}(\/(frame|tabs|events|control|release-control|input|review|session(\/export)?))?$/,
  /^browser\/tasks\/browser_[a-f0-9]{32}\/downloads\/[a-f0-9]{32}$/,
  /^browser\/tasks\/browser_[a-f0-9]{32}\/credentials\/(use|transient)$/,
  /^browser\/tasks\/browser_[a-f0-9]{32}\/captured-login\/(claim|dismiss)$/,
  GOOGLE_CONNECTOR_ROUTE,
  GOOGLE_ACCOUNT_ROUTE,
  /^connectors\/gmail\/accounts\/[a-f0-9]{32}\/receipts\/(scan|month|detail|notice|notice-source|resolve|sync-hint)$/,
  /^connectors\/gmail\/accounts\/[a-f0-9]{32}\/state\/(tracking|topics|receipt_prefs|receipt_answers)\/(read|write)$/,
  /^circle-rules\/rule_[a-z0-9][a-z0-9_-]{7,63}(\/toggle)?$/,
  new RegExp(`^puppy/conversations/${UUID}$`),
  /^agent-chat\/(history|conversations)\/[A-Za-z0-9_-]{1,256}$/,
  /^agent-chat\/conversations\/[A-Za-z0-9_-]{1,256}\/clear$/,
  /^agent-chat\/conversations\/[A-Za-z0-9_-]{1,256}\/messages\/[A-Za-z0-9_.:-]{1,256}$/,
  /^agent-chat\/conversations\/[A-Za-z0-9_-]{1,256}\/review-address$/,
  /^agent-chat\/conversations\/[A-Za-z0-9_-]{1,256}\/answered-cards\/[A-Za-z0-9_.:-]{1,256}$/,
  /^agent-chat\/history\/[A-Za-z0-9_-]{1,256}\/information-requests$/,
  new RegExp(`^agent-chat/information-requests/${UUID}/conversation$`),
  /^agent-chat\/connectors\/[A-Za-z0-9_-]{1,128}\/mcp\/review$/,
  // Settings' tool refresh and connector login, for owner-registered connectors only.
  /^agent-chat\/connectors\/custom_[0-9a-f]{32}\/mcp\/(catalog|verify|oauth\/(begin|complete|cancel))$/,
  // Messages typed while a reply runs, stop, and following it from another device.
  /^agent-chat\/runs\/[A-Za-z0-9_-]{1,256}\/(queue|stop|stream)$/,
  /^agent-chat\/runs\/[A-Za-z0-9_-]{1,256}\/queue\/[A-Za-z0-9_-]{8,64}$/,
  // Voice and typed command proposals checkpointed in the agent.
  new RegExp(`^agent-chat/proposals/${UUID}(/(settle|dispatch))?$`),
];
const PLAID_CHAT_RESULT = "agent-chat/plaid-context";
const RECEIPT_CHAT_RESULT = "agent-chat/receipt-context";
const OWNER_POD_AGENT_ROUTES = new Set([
  "agent-chat",
  "agent-chat/capabilities",
  "agent-chat/events",
  "agent-chat/portfolio-context",
  RECEIPT_CHAT_RESULT,
  "agent-chat/approvals",
  "agent-chat/feedback",
  "agent-chat/proposals",
  "agent-chat/proposals/typed",
]);

/** Rewrite only validated operations. The prefixed routes are never caller-selectable. */
const REVIEWER_GOOGLE_READS = new Set([
  "calendar/events", "calendar/schedule/today", "calendar/schedule/availability",
  "gmail/followups/account", "gmail/followups/inbox",
]);
const FIRST_TOOL_REPLAY = "first-tool-replay";

export function isOwnerPodRoute(route: string): boolean {
  if (route === FIRST_TOOL_REPLAY) {
    return typeof window !== "undefined" && window.location.origin === "https://uat.one.hussh.ai" &&
      process.env.NEXT_PUBLIC_APP_ENV === "uat" && resolveDiagnosticEnvironment() === "uat" &&
      !Capacitor.isNativePlatform();
  }
  if (route === PLAID_CHAT_RESULT) {
    const env = resolveAppEnvironment();
    return env === "development" || env === "uat";
  }
  if (OWNER_POD_ROUTES.has(route) || OWNER_POD_AGENT_ROUTES.has(route))
    return true;
  return OWNER_POD_ROUTE_PATTERNS.some((pattern) => pattern.test(route));
}

export function isStalePinnedEndpointAdmissionError(error: unknown): boolean {
  const code =
    typeof (error as { code?: unknown })?.code === "string"
      ? String((error as { code: string }).code)
      : error instanceof Error
        ? error.message
        : "";
  return (
    code === "BINDING_POD_KEY_MISMATCH" ||
    code === "BINDING_OWNER_OR_ENDPOINT_MISMATCH" ||
    code.startsWith("POD_CHALLENGE_REFUSED:") ||
    code.startsWith("POD_ADMISSION_REFUSED:")
  );
}

export async function ownerPodRequest(
  path: string,
  init: RequestInit,
  ports: AccessPorts,
  expectedHushhId?: string,
  expectedUserId?: string,
  expectedVaultEpoch?: number,
): Promise<Response> {
  refuseRetiredOwner(ports.isCurrent);
  const vaultEpoch = expectedVaultEpoch ?? snapshotVaultSessionEpoch();
  if (!isVaultSessionEpochCurrent(vaultEpoch))
    throw new Error("POD_VAULT_SESSION_CHANGED");
  const refuseCancelled = () => {
    if (init.signal?.aborted)
      throw (
        init.signal.reason ??
        new DOMException("Agent request cancelled", "AbortError")
      );
  };
  refuseCancelled();
  const route = path.split("?")[0] ?? "";
  if (!isOwnerPodRoute(route) || path.includes("#"))
    throw new Error("POD_APP_ROUTE_REFUSED");
  if (route === FIRST_TOOL_REPLAY && (path !== route || init.method !== "POST")) {
    throw new Error("POD_APP_ROUTE_REFUSED");
  }
  const admittedOwner = capturePodOwner();
  const uid = admittedOwner.ownerId;
  if (expectedUserId && expectedUserId !== uid)
    throw new Error("POD_OWNER_CHANGED");
  const bridge = readOnlyReviewerBridge();
  if (bridge && REVIEWER_GOOGLE_READS.has(route)) {
    if (path !== route || init.method !== "POST" || bridge.expectedUserId !== admittedOwner.firebaseUid ||
        typeof init.body !== "string") throw new Error("POD_APP_ROUTE_REFUSED");
    const { sendReviewerGoogleRead } = await import("./pod-reviewer-google-read");
    return sendReviewerGoogleRead(admittedOwner, bridge, route, init.body, init.signal, ports, expectedHushhId, () => {
      refuseCancelled();
      refuseRetiredOwner(ports.isCurrent);
      if (!podOwnerIsCurrent(admittedOwner) || !isVaultSessionEpochCurrent(vaultEpoch))
        throw new Error("POD_OWNER_CHANGED");
    });
  }
  const ownerPod = await import("./owner-pod-endpoint");
  const transport = await ports.transport();
  const chatTurn =
    route === "agent-chat" && init.method?.toUpperCase() === "POST";
  const liveSessionMint =
    route === "live/session" && init.method?.toUpperCase() === "POST";
  // Admission is shared, so a cancelled caller stops waiting without cancelling it.
  const connect = async () => {
    const pinned = await ownerPod.loadPinnedEndpoint(uid);
    if (route === FIRST_TOOL_REPLAY) {
      if (!pinned || pinned.environment !== "uat" || pinned.verificationVersion !== 1 ||
          !pinned.url.startsWith("https://"))
        throw new Error("POD_APP_ROUTE_REFUSED");
      const origin = new URL(pinned.url).origin;
      if (pinned.url !== origin && pinned.url !== `${origin}/u/${encodeURIComponent(pinned.hushhId)}`)
        throw new Error("POD_APP_ROUTE_REFUSED");
      const bound = await untilCancelled(ownerPod.currentPodConnection(uid, transport), init.signal);
      if (bound.endpoint.hushhId !== pinned.hushhId || bound.endpoint.url !== pinned.url ||
          bound.endpoint.endpointVersion !== pinned.endpointVersion || bound.endpoint.podKeyId !== pinned.podKeyId)
        throw new Error("POD_APP_ROUTE_REFUSED");
      return bound;
    }
    if (!pinned) {
      await untilCancelled(
        ownerPod.refreshEndpointFromHub(uid, transport, "if-missing"),
        init.signal,
      );
      return untilCancelled(
        ownerPod.currentPodConnection(uid, transport),
        init.signal,
      );
    }
    try {
      return await untilCancelled(
        ownerPod.currentPodConnection(uid, transport),
        init.signal,
      );
    } catch (error) {
      if (isAgentStillWaking(error)) throw error;
      if (!isStalePinnedEndpointAdmissionError(error)) throw error;
      prewarmedChatGrants = null;
      const refreshed = await untilCancelled(
        ownerPod.refreshEndpointFromHub(uid, transport),
        init.signal,
      );
      if (!refreshed || refreshed.endpointVersion < pinned.endpointVersion) {
        throw error;
      }
      if (refreshed.endpointVersion === pinned.endpointVersion) {
        const message = error instanceof Error ? error.message : "";
        const canReopenSameVersionSession =
          refreshed.hushhId === pinned.hushhId &&
          refreshed.podKeyId === pinned.podKeyId &&
          refreshed.url === pinned.url &&
          typeof ownerPod.openPodSession === "function" &&
          (message.startsWith("POD_CHALLENGE_REFUSED:") ||
            message.startsWith("POD_ADMISSION_REFUSED:"));
        if (!canReopenSameVersionSession) {
          throw error;
        }
        await untilCancelled(
          ownerPod.openPodSession(uid, transport, true),
          init.signal,
        );
      }
      return untilCancelled(
        ownerPod.currentPodConnection(uid, transport),
        init.signal,
      );
    }
  };
  // A chat turn's admission happens before the turn is handed over: a network
  // failure there (an agent still waking) proves nothing was sent.
  const connection = chatTurn
    ? await beforeTurnIsSent(connect)
    : await connect();
  // Admission is shared with other tabs. A cancelled caller must not dispatch
  // grants or private work when that independently owned admission finishes.
  refuseCancelled();
  let { endpoint, session, directVerifiedAt } = connection;
  if (expectedHushhId && endpoint.hushhId !== expectedHushhId)
    throw new Error("POD_DIRECT_OWNER_MISMATCH");
  if (!podOwnerIsCurrent(admittedOwner))
    throw new Error("POD_OWNER_CHANGED");
  if (route === FIRST_TOOL_REPLAY) {
    // No chat grants, session-refresh replay, redirects or caller-defined headers.
    const key = new Headers(init.headers).get("X-Hussh-Chat-Key");
    const replayBody = init.body;
    const { validReplayBody } = await import("./pod-first-tool-replay");
    refuseCancelled();
    refuseRetiredOwner(ports.isCurrent);
    if (!isOwnerPodRoute(route) || !podOwnerIsCurrent(admittedOwner) ||
        !isVaultSessionEpochCurrent(vaultEpoch) || endpoint.environment !== "uat" ||
        endpoint.verificationVersion !== 1 || !endpoint.url.startsWith("https://") ||
        session.role !== "app" || !session.session?.startsWith("pst1.") || !Array.isArray(session.scopes) ||
        !session.scopes.includes("pkm.read") || !session.scopes.includes("pod.status") ||
        !key || !/^hck1\.[a-f0-9]{64}$/.test(key) || !validReplayBody(replayBody)) {
      throw new Error("POD_APP_ROUTE_REFUSED");
    }
    const request: ApiFetchOptions = {
      timeoutMs: 100_000,
      method: "POST", body: replayBody, signal: init.signal, credentials: "omit",
      cache: "no-store", redirect: "error", authRefreshRetry: "never",
      headers: {
        Authorization: `Bearer ${session.session}`,
        "Content-Type": "application/json",
        "X-Hussh-Chat-Key": key,
      },
    };
    const response = await ports.fetch(`${endpoint.url}/api/one/pod/${FIRST_TOOL_REPLAY}`, request);
    refuseCancelled();
    refuseRetiredOwner(ports.isCurrent);
    if (!podOwnerIsCurrent(admittedOwner) || !isVaultSessionEpochCurrent(vaultEpoch))
      throw new Error("POD_OWNER_CHANGED");
    return response;
  }
  const originalBody = init.body;
  let body = originalBody;
  const headers = new Headers(init.headers);
  const admitLiveSession = async (candidate: PodConnection, targetHeaders: Headers) => {
    if (candidate.session.role !== "app" || !candidate.session.scopes.includes("pkm.read")) {
      throw new Error("POD_LIVE_SESSION_REFUSED");
    }
    const admitted = await liveGrantsFollowingEndpoint(
      uid,
      candidate,
      transport,
      init.signal,
    );
    refuseCancelled();
    refuseRetiredOwner(ports.isCurrent);
    if (!isVaultSessionEpochCurrent(vaultEpoch)) throw new Error("POD_VAULT_SESSION_CHANGED");
    ({ endpoint, session, directVerifiedAt } = admitted);
    if (!podOwnerIsCurrent(admittedOwner))
      throw new Error("POD_OWNER_CHANGED");
    if (session.role !== "app" || !session.scopes.includes("pkm.read")) {
      throw new Error("POD_LIVE_SESSION_REFUSED");
    }
    // Rebuild from caller input so an earlier mint cannot override refreshed grants.
    let payload: Record<string, unknown> = {};
    if (typeof originalBody === "string" && originalBody.trim().length > 0) {
      const parsed = JSON.parse(originalBody) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("POD_LIVE_SESSION_INVALID");
      }
      payload = { ...(parsed as Record<string, unknown>) };
    } else if (originalBody != null) {
      throw new Error("POD_LIVE_SESSION_INVALID");
    }
    const existingGrants =
      payload.data_door_grants &&
      typeof payload.data_door_grants === "object" &&
      !Array.isArray(payload.data_door_grants)
        ? (payload.data_door_grants as Record<string, unknown>)
        : {};
    payload.data_door_grants = {
      ...admitted.grants,
      ...existingGrants,
    };
    targetHeaders.set("X-Consent-Token", admitted.consentToken);
    return JSON.stringify(payload);
  };
  if (chatTurn) {
    if (typeof body !== "string") throw new Error("POD_CHAT_REQUEST_INVALID");
    const turn = JSON.parse(body) as Record<string, unknown>;
    const admitted = await chatGrantsFollowingEndpoint(
      uid,
      connection,
      transport,
      init.signal,
    );
    ({ endpoint, session, directVerifiedAt } = admitted);
    if (!podOwnerIsCurrent(admittedOwner))
      throw new Error("POD_OWNER_CHANGED");
    turn.forwardedProps = {
      ...(turn.forwardedProps && typeof turn.forwardedProps === "object"
        ? turn.forwardedProps
        : {}),
      dataDoorGrants: admitted.grants,
    };
    body = JSON.stringify(turn);
  } else if (liveSessionMint) {
    body = await admitLiveSession(connection, headers);
  }
  headers.set("Authorization", `Bearer ${session.session}`);
  const method = (init.method ?? "GET").toUpperCase();
  if (["calendar/booking/owner-grant", "calendar/booking/owner-review"].includes(route) &&
      (path !== route || method !== "POST" || session.role !== "app" ||
       !session.scopes.includes("pod.act"))) {
    throw new Error("POD_CALENDAR_BOOKING_APPROVAL_REFUSED");
  }
  if (route === "information-exchange/prepare" &&
      (path !== route || method !== "POST" || session.role !== "app" ||
       !session.scopes.includes("pkm.read"))) {
    throw new Error("POD_EXCHANGE_REQUEST_REFUSED");
  }
  if (route.startsWith("plaid/vault/")) {
    if (
      method !== "POST" ||
      session.role !== "app" ||
      !session.scopes.includes("pkm.read")
    ) {
      throw new Error("POD_PLAID_VAULT_REQUEST_REFUSED");
    }
  }
  if (/^connectors\/gmail\/accounts\/[a-f0-9]{32}\/receipts\//.test(route)) {
    const isSyncHint = route.endsWith("/receipts/sync-hint");
    if (
      session.role !== "app" ||
      !session.scopes.includes("pkm.read") ||
      method !== (isSyncHint ? "GET" : "POST") ||
      (isSyncHint && body != null)
    ) {
      throw new Error("POD_MAIL_RECEIPT_READ_REFUSED");
    }
  }
  if (/^connectors\/gmail\/accounts\/[a-f0-9]{32}\/state\//.test(route) &&
      (session.role !== "app" || !session.scopes.includes(route.endsWith("/write") ? "pod.act" : "pkm.read") || method !== "POST")) {
    throw new Error("POD_MAIL_STATE_REQUEST_REFUSED");
  }
  if (route.startsWith("gmail/followups/") || ["calendar/events", "calendar/schedule/today", "calendar/schedule/availability", "calendar/schedule/event", "calendar/schedule/brief", "calendar/insights", "calendar/meetings/library", "calendar/meetings/files", "calendar/meetings/file-link", "calendar/meetings/workspace", "calendar/sync", "calendar/invitations", "calendar/invitations/decision", "calendar/invitations/day-view", "calendar/invitations/draft", "gmail/draft", "gmail/reveal-ephemeral", "gmail/todos", "todos/suggestions", "todos/suggestions/status"].includes(route)) {
    const post = route.startsWith("gmail/followups/") || route.startsWith("calendar/") || route === "gmail/draft" || route === "gmail/reveal-ephemeral" || route === "todos/suggestions";
    if (session.role !== "app" || !session.scopes.includes("pkm.read") ||
      method !== (post ? "POST" : "GET") || (!post && body != null)) {
      throw new Error("POD_TASK_SOURCE_READ_REFUSED");
    }
  }
  const googleAccount = GOOGLE_ACCOUNT_ROUTE.exec(route);
  if (googleAccount) {
    const disconnect = Boolean(googleAccount[1]);
    if (
      session.role !== "app" ||
      body != null ||
      !session.scopes.includes(disconnect ? "pod.config" : "pod.status") ||
      (disconnect
        ? method !== "DELETE" || !LOCAL_CREDENTIAL_QUERY.test(path.slice(route.length))
        : method !== "GET" || path !== route)
    ) {
      throw new Error("POD_CONNECTOR_REQUEST_REFUSED");
    }
  }
  if (route === "tasks" || route === "tasks/control") {
    if (!(route === "tasks" && method === "GET") && method !== "POST")
      throw new Error("SCHEDULE_ROUTE_REFUSED");
    const scope = method === "GET" ? "pod.status" : "pod.act";
    if (
      session.role !== "app" ||
      !session.scopes.includes(scope) ||
      (route === "tasks" && method === "GET" && path.includes("?") && !session.scopes.includes("pkm.read")) ||
      (method !== "GET" && !session.scopes.includes("files.manage"))
    ) {
      throw new Error("SCHEDULE_GRANT_REFUSED");
    }
  }
  if (route === "tasks/review" || route === "tasks/continue") {
    if (method !== "POST" || session.role !== "app" ||
      !session.scopes.includes("pod.act") || !session.scopes.includes("pkm.read")) {
      throw new Error("SCHEDULE_GRANT_REFUSED");
    }
  }
  const validateBrowserSession = (session: OwnerPodConnection["session"]) => {
    // The existing Chat callback returns to the Pod that admitted this turn.
    // Recheck on credential refresh before any result leaves the browser.
    if (route === "chat-tasks" && (path !== route || method !== "POST" || session.role !== "app" ||
      !session.scopes.includes("pod.act") || !session.scopes.includes("pkm.read"))) {
      throw new Error("POD_CHAT_REQUEST_INVALID");
    }
    if (route === PLAID_CHAT_RESULT || route === RECEIPT_CHAT_RESULT) {
      if (!expectedHushhId || path !== route || method !== "POST" ||
          session.role !== "app" || !session.scopes.includes("pkm.read")) {
        throw new Error("POD_CHAT_REQUEST_INVALID");
      }
      if (!isVaultSessionEpochCurrent(vaultEpoch)) throw new Error("POD_VAULT_SESSION_CHANGED");
    }
    if (route === "agent-chat/approvals" && (path !== route || session.role !== "app" ||
        !session.scopes.includes("pkm.read") || (method !== "GET" &&
          (method !== "PUT" || !session.scopes.includes("pod.config"))))) {
      throw new Error("POD_CHAT_REQUEST_INVALID");
    }
    if (route.endsWith("/review-address") && (path !== route || method !== "POST" ||
        session.role !== "app" || !session.scopes.includes("pkm.read") ||
        !isVaultSessionEpochCurrent(vaultEpoch))) throw new Error("POD_CHAT_REQUEST_INVALID");
    if (route === "agent-chat/browser-activity" && (method !== "POST" || session.role !== "app" || !session.scopes.includes("pod.status") || !session.scopes.includes("pkm.read") || !session.scopes.includes("browser.observe"))) throw new Error("POD_CHAT_REQUEST_INVALID");
    if (route.startsWith("browser/")) {
      const read =
        route === "browser/capability" ||
        (route === "browser/tasks" && method === "GET") ||
        /^browser\/tasks\/browser_[a-f0-9]{32}(\/(frame|tabs|events))?$/.test(route);
      const isDownloadSave =
        /^browser\/tasks\/browser_[a-f0-9]{32}\/downloads\/[a-f0-9]{32}$/.test(
          route,
        );
      const scope = read
        ? "browser.observe"
        : route === "browser/tasks"
          ? "browser.invoke"
          : "browser.control";
      if (
        session.role !== "app" ||
        !session.scopes.includes(scope) ||
        (isDownloadSave &&
          (!session.scopes.includes("files.read") ||
            !session.scopes.includes("files.manage"))) ||
        method !== (read ? "GET" : "POST")
      ) {
        throw new Error("POD_BROWSER_REQUEST_REFUSED");
      }
    }

  };
  validateBrowserSession(session);
  if (
    route.startsWith("actions/") &&
    (session.role !== "app" ||
      !session.scopes.includes("pod.act") ||
      (route.endsWith("/status") ? method !== "GET" || body != null : method !== "POST"))
  ) {
    throw new Error("POD_ACTION_REQUEST_REFUSED");
  }
  if (route === "status") {
    if (
      method !== "GET" ||
      (body !== undefined && body !== null) ||
      session.role !== "app" ||
      !session.scopes.includes("pod.status")
    ) {
      throw new Error("POD_STATUS_REQUEST_REFUSED");
    }
  }
  if (route === "config") {
    if (
      method !== "POST" ||
      session.role !== "app" ||
      !session.scopes.includes("pod.config")
    ) {
      throw new Error("POD_CONFIG_REQUEST_REFUSED");
    }
  }
  if (
    route === "circle-rules" ||
    route === "circle-rules/preview" ||
    /^circle-rules\/rule_[a-z0-9][a-z0-9_-]{7,63}(\/toggle)?$/.test(route)
  ) {
    const isRead =
      (route === "circle-rules" && method === "GET") ||
      (route === "circle-rules/preview" && method === "POST");
    const isWrite =
      (route === "circle-rules" && method === "PUT") ||
      (/^circle-rules\/rule_[a-z0-9][a-z0-9_-]{7,63}$/.test(route) &&
        method === "DELETE") ||
      (/^circle-rules\/rule_[a-z0-9][a-z0-9_-]{7,63}\/toggle$/.test(route) &&
        method === "POST");
    const requiredScope = isRead ? "pod.status" : "pod.config";
    if (
      (!isRead && !isWrite) ||
      session.role !== "app" ||
      !session.scopes.includes(requiredScope)
    ) {
      throw new Error("POD_CIRCLE_RULES_REQUEST_REFUSED");
    }
  }
  if (route === "goals-plan") {
    const isRead = method === "GET";
    const isWrite = method === "PUT" || method === "DELETE";
    const requiredScope = isRead ? "pkm.read" : "pod.config";
    if (
      (!isRead && !isWrite) ||
      session.role !== "app" ||
      !session.scopes.includes(requiredScope)
    ) {
      throw new Error("POD_GOALS_PLAN_REQUEST_REFUSED");
    }
  }
  if (
    (route === "feed/for-you" || route === "feed/for-you/refresh") &&
    (method !== (route === "feed/for-you" ? "GET" : "POST") || session.role !== "app" ||
      !session.scopes.includes("pkm.read"))
  ) {
    throw new Error("POD_FEED_FOR_YOU_REQUEST_REFUSED");
  }
  if (
    route === "memory/document" &&
    (method !== "PUT" || session.role !== "app" || !session.scopes.includes("pod.config") ||
      (path !== route && (!/^\?pending_facts=[01]$/.test(path.slice(route.length)) || !session.scopes.includes("pkm.read"))))
  ) {
    throw new Error("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  }
  if (
    route === "memory/document/capabilities" &&
    (method !== "GET" || path !== route || (body !== undefined && body !== null) ||
      session.role !== "app" || !session.scopes.includes("pod.config"))
  ) {
    throw new Error("POD_MEMORY_DOCUMENT_REQUEST_REFUSED");
  }
  if (GOOGLE_CONNECTOR_ROUTE.test(route)) {
    if (
      !["GET", "PUT", "DELETE"].includes(method) ||
      (method !== "PUT" && body !== undefined && body !== null) ||
      session.role !== "app" ||
      !session.scopes.includes(method === "GET" ? "pod.status" : "pod.config")
    ) {
      throw new Error("POD_CONNECTOR_REQUEST_REFUSED");
    }
    if (method === "PUT") {
      if (typeof body !== "string")
        throw new Error("POD_CONNECTOR_REQUEST_REFUSED");
      const { sealConnectorCredentialRequestBody } =
        await import("@/lib/one/connector-credential-seal");
      body = await sealConnectorCredentialRequestBody(
        body,
        route.slice("connectors/".length),
        { userId: uid, endpoint, session, transport },
      );
      if (!podOwnerIsCurrent(admittedOwner))
        throw new Error("POD_OWNER_CHANGED");
    }
  }
  if (
    route === "ai-selection" &&
    ((method !== "GET" && method !== "DELETE" && method !== "PATCH") ||
      (body !== undefined && body !== null))
  ) {
    // The plaintext selection is sealed HERE, to the hub-signed key of exactly
    // the pod this request is addressed to. Any body on this route must be a
    // sealed PUT, so a plaintext key can never leave the device unsealed.
    if (method !== "PUT" || typeof body !== "string")
      throw new Error("POD_AI_SELECTION_INVALID");
    const { sealAiSelectionRequestBody } =
      await import("@/lib/one/ai-selection-recipient");
    body = await sealAiSelectionRequestBody(body, {
      userId: uid,
      endpoint,
      session,
      transport,
    });
    if (!podOwnerIsCurrent(admittedOwner))
      throw new Error("POD_OWNER_CHANGED");
  }
  if (route === "ai-selection/deactivate") {
    if (
      method !== "POST" ||
      (body !== undefined && body !== null) ||
      session.role !== "app" ||
      !Array.isArray(session.scopes) ||
      !session.scopes.includes("pod.config")
    ) {
      throw new Error("POD_AI_SELECTION_INVALID");
    }
  }
  if (route === "ai-selection/activate") {
    if (
      method !== "POST" ||
      typeof body !== "string" ||
      session.role !== "app" ||
      !Array.isArray(session.scopes) ||
      !session.scopes.includes("pod.config")
    ) {
      throw new Error("POD_AI_SELECTION_INVALID");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error("POD_AI_SELECTION_INVALID");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("POD_AI_SELECTION_INVALID");
    }
    const record = parsed as Record<string, unknown>;
    const allowedKeys = new Set(["provider", "configId"]);
    const forbiddenKeys = ["apiKey", "api_key", "credential", "secret", "token", "azureEndpoint"];
    if (
      forbiddenKeys.some((key) => key in record) ||
      Object.keys(record).some((key) => !allowedKeys.has(key)) ||
      (record.provider !== "gemini" && record.provider !== "openai") ||
      ("configId" in record && typeof record.configId !== "string")
    ) {
      throw new Error("POD_AI_SELECTION_INVALID");
    }
  }
  refuseCancelled();
  refuseRetiredOwner(ports.isCurrent);
  const request: RequestInit = {
    ...init,
    credentials: "omit",
    body,
    headers,
    cache: "no-store",
  };
  if (
    GOOGLE_CONNECTOR_ROUTE.test(route) &&
    method === "PUT" &&
    !isVaultSessionEpochCurrent(vaultEpoch)
  ) {
    throw new Error("POD_VAULT_SESSION_CHANGED");
  }
  let response = chatTurn
    ? await sendChatTurn(endpoint.url, request, ports.fetch, directVerifiedAt, session, () => {
        refuseCancelled();
        refuseRetiredOwner(ports.isCurrent);
        if (!podOwnerIsCurrent(admittedOwner) || !isVaultSessionEpochCurrent(vaultEpoch))
          throw new Error("POD_OWNER_CHANGED");
      })
    : await ports.fetch(`${endpoint.url}/api/one/pod/${path}`, request);
  if (!chatTurn && method === "GET" && isAgentStillWaking(response) && !gatewaySaidAsleep(response)) {
    await untilCancelled(
      new Promise<void>((resolve) => setTimeout(resolve, 1_200)),
      init.signal,
    );
    refuseCancelled();
    refuseRetiredOwner(ports.isCurrent);
    if (!podOwnerIsCurrent(admittedOwner)) throw new Error("POD_OWNER_CHANGED");
    if (!isVaultSessionEpochCurrent(vaultEpoch)) throw new Error("POD_VAULT_SESSION_CHANGED");
    response = await ports.fetch(`${endpoint.url}/api/one/pod/${path}`, request);
  }
  const staleForgetEpoch =
    route === "browser/sessions/forget" && response.status === 403;
  const isOptionalCapabilityProbe =
    /^connectors\/gmail\/accounts\/[a-f0-9]{32}\/receipts\/sync-hint$/.test(route);
  if (
    response.status === 401 ||
    staleForgetEpoch ||
    (!chatTurn && method === "GET" && response.status === 404 && !isOptionalCapabilityProbe)
  ) {
    const refreshed =
      typeof ownerPod.refreshEndpointFromHub === "function"
        ? await untilCancelled(
            ownerPod.refreshEndpointFromHub(uid, transport),
            init.signal,
          ).catch((error: unknown) => {
            // Reopening after a refused refresh would submit the same enrollment again.
            if (error instanceof OwnerPodEnrollmentError) throw error;
            return null;
          })
        : null;
    const versionAdvanced = Boolean(
      refreshed &&
        refreshed.hushhId === endpoint.hushhId &&
        refreshed.endpointVersion > (endpoint.endpointVersion ?? 0),
    );
    const sameOrNewerEndpoint =
      !refreshed ||
      (refreshed.hushhId === endpoint.hushhId &&
        refreshed.endpointVersion >= (endpoint.endpointVersion ?? 0));
    if (
      podOwnerIsCurrent(admittedOwner) &&
      isVaultSessionEpochCurrent(vaultEpoch) &&
      (versionAdvanced ||
        ((response.status === 401 || staleForgetEpoch) &&
          sameOrNewerEndpoint &&
          typeof ownerPod.openPodSession === "function"))
    ) {
      prewarmedChatGrants = null;
      if (
        (response.status === 401 || staleForgetEpoch) &&
        typeof ownerPod.openPodSession === "function"
      ) {
        await untilCancelled(
          ownerPod.openPodSession(uid, transport, true),
          init.signal,
        );
      }
      const next = await untilCancelled(
        ownerPod.currentPodConnection(uid, transport),
        init.signal,
      );
      refuseCancelled();
      refuseRetiredOwner(ports.isCurrent);
      if (!podOwnerIsCurrent(admittedOwner)) throw new Error("POD_OWNER_CHANGED");
      if (!isVaultSessionEpochCurrent(vaultEpoch)) throw new Error("POD_VAULT_SESSION_CHANGED");
      if (next.endpoint.hushhId !== endpoint.hushhId ||
          (expectedHushhId && next.endpoint.hushhId !== expectedHushhId))
        throw new Error("POD_DIRECT_OWNER_MISMATCH");
      validateBrowserSession(next.session);
      ({ endpoint, session, directVerifiedAt } = next);
      const retryHeaders = new Headers(headers);
      const retryBody = liveSessionMint
        ? await admitLiveSession(next, retryHeaders)
        : request.body;
      retryHeaders.set("Authorization", `Bearer ${session.session}`);
      const retryRequest: RequestInit = {
        ...request,
        headers: retryHeaders,
        body: retryBody,
      };
      response = chatTurn
        ? await sendChatTurn(endpoint.url, retryRequest, ports.fetch, directVerifiedAt, session, () => {
            refuseCancelled();
            refuseRetiredOwner(ports.isCurrent);
            if (!podOwnerIsCurrent(admittedOwner) || !isVaultSessionEpochCurrent(vaultEpoch))
              throw new Error("POD_OWNER_CHANGED");
          })
        : await ports.fetch(`${endpoint.url}/api/one/pod/${path}`, retryRequest);
    }
  }
  if (!isAgentStillWaking(response))
    markAgentAnswered(endpoint.url);
  if (!podOwnerIsCurrent(admittedOwner))
    throw new Error("POD_OWNER_CHANGED");
  if (response.ok && route === "agent-chat")
    ports.onChatAdmission?.(endpoint.hushhId);
  return response;
}

/**
 * A background read never wakes an agent, so the gateway answers a sleeping one with a long
 * `Retry-After` (a starting agent has none, a busy one a short one). Asking again in 1.2 s cannot
 * change that answer; the caller decides when to ask again.
 */
function gatewaySaidAsleep(response: Response): boolean {
  const seconds = Number(response.headers?.get?.("retry-after"));
  return Number.isFinite(seconds) && seconds >= 5;
}

/** Stop waiting when the caller cancels; the shared work itself keeps running. */
function untilCancelled<T>(
  work: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  if (!signal) return work;
  const reason = () =>
    signal.reason ?? new DOMException("Agent request cancelled", "AbortError");
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(reason());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(reason());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * The hub refused chat grants. Its 409s say different things (not ready yet,
 * migrating, moved), so the hub's code travels with the error. Only the
 * migrating refusal carries a hub-written sentence, and the copy layer
 * re-checks it before showing it.
 */
async function chatAuthorityRefusal(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => null)) as {
    detail?: unknown;
  } | null;
  const detail =
    body?.detail && typeof body.detail === "object"
      ? (body.detail as Record<string, unknown>)
      : {};
  const hubCode =
    typeof detail.code === "string" && /^[A-Z][A-Z_]{0,63}$/.test(detail.code)
      ? detail.code
      : "";
  const code = `POD_CHAT_AUTHORITY_UNAVAILABLE:${response.status}${hubCode ? `:${hubCode}` : ""}`;
  const sentence =
    hubCode === "AGENT_MIGRATING" && typeof detail.message === "string"
      ? detail.message
      : "";
  return Object.assign(new Error(sentence || code), { code });
}

/**
 * The hub signed a newer version of the same agent's endpoint than this device
 * pinned (it moved, or its record was re-versioned). Not a refusal: the device
 * re-reads and re-admits the endpoint through the pinning rules, which still
 * refuse a rollback, a different owner, or a change without a version bump.
 */
class EndpointAdvancedError extends Error {
  constructor(readonly endpointVersion: number) {
    super("POD_ENDPOINT_ADVANCED");
    this.name = "EndpointAdvancedError";
  }
}

type PodConnection = OwnerPodConnection;

/**
 * Chat grants for the pinned endpoint, following the hub once when it has
 * published a newer version of the same agent. Live 2026-10-06: the hub moved
 * the owner's Azure agent from version 1 to 2 at the same address, and every
 * chat turn from a browser pinned at version 1 failed after its grants, before
 * the turn was sent, until the pin was cleared by hand.
 */
async function chatGrantsFollowingEndpoint(
  uid: string,
  connection: PodConnection,
  transport: OwnerPodTransport,
  signal?: AbortSignal | null,
): Promise<PodConnection & { grants: Record<string, string> }> {
  try {
    const cacheKey = prewarmGrantsCacheKey(uid, connection.endpoint);
    const cached = prewarmedChatGrants;
    if (
      cached &&
      cached.key === cacheKey &&
      Date.now() - cached.fetchedAt <= PREWARM_GRANTS_TTL_MS
    ) {
      // Consume the pre-warmed grant entry once so explicit turn retries still
      // verify live endpoint pinning against the hub.
      prewarmedChatGrants = null;
      return {
        ...connection,
        grants: cached.grants,
      };
    }
    const grants = await directChatGrantsDeduped(cacheKey, connection.endpoint, transport, signal);
    return {
      ...connection,
      grants,
    };
  } catch (error) {
    prewarmedChatGrants = null;
    if (!(error instanceof EndpointAdvancedError)) throw error;
    const ownerPod = await import("./owner-pod-endpoint");
    const next = await beforeTurnIsSent(async () => {
      await untilCancelled(
        ownerPod.refreshEndpointFromHub(uid, transport),
        signal,
      );
      return untilCancelled(
        ownerPod.currentPodConnection(uid, transport),
        signal,
      );
    });
    if (
      next.endpoint.hushhId !== connection.endpoint.hushhId ||
      next.endpoint.endpointVersion !== error.endpointVersion
    ) {
      throw new Error("POD_ASSIGNMENT_CHANGED");
    }
    return {
      ...next,
      grants: await directChatGrants(next.endpoint, transport, signal),
    };
  }
}

async function directChatGrantsDeduped(
  cacheKey: string,
  endpoint: PinnedEndpoint,
  transport: OwnerPodTransport,
  signal?: AbortSignal | null,
): Promise<Record<string, string>> {
  const existing = directGrantsInFlight.get(cacheKey);
  if (existing) {
    return untilCancelled(existing, signal);
  }
  const work = directChatGrants(endpoint, transport, signal);
  directGrantsInFlight.set(cacheKey, work);
  try {
    return await untilCancelled(work, signal);
  } finally {
    if (directGrantsInFlight.get(cacheKey) === work) {
      directGrantsInFlight.delete(cacheKey);
    }
  }
}

async function directChatGrants(
  endpoint: PinnedEndpoint,
  transport: OwnerPodTransport,
  signal?: AbortSignal | null,
): Promise<Record<string, string>> {
  let response: Response;
  try {
    response = await transport.hub(
      `/api/one/u/${encodeURIComponent(endpoint.hushhId)}/chat-grants`,
      { method: "POST", cache: "no-store", signal },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    // Existing direct authorization still permits private chat during hub loss.
    // Specialists that need a current hub grant remain explicitly unavailable.
    return {};
  }
  if (response.status >= 500) return {};
  if (!response.ok) throw await chatAuthorityRefusal(response);
  const value = (await response.json()) as {
    endpoint?: Record<string, unknown>;
    dataDoorGrants?: Record<string, unknown>;
  };
  const candidate = value.endpoint;
  if (!candidate) throw new Error("POD_CHAT_GRANTS_INVALID");
  const { signature, ...signed } = candidate;
  const { verifyHubSignature } = await import("./owner-pod-crypto");
  await verifyHubSignature(signed, String(signature ?? ""), transport);
  const version = candidate.endpointVersion;
  if (
    candidate.hushhId === endpoint.hushhId &&
    candidate.environment === endpoint.environment &&
    Number.isInteger(version) &&
    Number(version) > endpoint.endpointVersion
  ) {
    throw new EndpointAdvancedError(Number(version));
  }
  for (const key of [
    "hushhId",
    "url",
    "podKeyId",
    "environment",
    "endpointVersion",
  ] as const) {
    if (candidate[key] !== endpoint[key])
      throw new Error("POD_ASSIGNMENT_CHANGED");
  }
  const grants = value.dataDoorGrants;
  if (
    !grants ||
    typeof grants !== "object" ||
    Array.isArray(grants) ||
    Object.keys(grants).length > 16 ||
    Object.values(grants).some(
      (value) => typeof value !== "string" || value.length > 12000,
    )
  ) {
    throw new Error("POD_CHAT_GRANTS_INVALID");
  }
  return grants as Record<string, string>;
}

type DirectLiveGrantsPayload = {
  consentToken: string;
  grants: Record<string, string>;
};

async function liveGrantsFollowingEndpoint(
  uid: string,
  connection: PodConnection,
  transport: OwnerPodTransport,
  signal?: AbortSignal | null,
): Promise<PodConnection & DirectLiveGrantsPayload> {
  try {
    const live = await directLiveGrants(connection.endpoint, transport, signal);
    return {
      ...connection,
      ...live,
    };
  } catch (error) {
    if (!(error instanceof EndpointAdvancedError)) throw error;
    const ownerPod = await import("./owner-pod-endpoint");
    const next = await beforeTurnIsSent(async () => {
      await untilCancelled(
        ownerPod.refreshEndpointFromHub(uid, transport),
        signal,
      );
      return untilCancelled(
        ownerPod.currentPodConnection(uid, transport),
        signal,
      );
    });
    if (
      next.endpoint.hushhId !== connection.endpoint.hushhId ||
      next.endpoint.endpointVersion !== error.endpointVersion
    ) {
      throw new Error("POD_ASSIGNMENT_CHANGED");
    }
    const live = await directLiveGrants(next.endpoint, transport, signal);
    return {
      ...next,
      ...live,
    };
  }
}

async function directLiveGrants(
  endpoint: PinnedEndpoint,
  transport: OwnerPodTransport,
  signal?: AbortSignal | null,
): Promise<DirectLiveGrantsPayload> {
  let response: Response;
  try {
    response = await transport.hub(
      `/api/one/u/${encodeURIComponent(endpoint.hushhId)}/live-grants`,
      { method: "POST", cache: "no-store", signal },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("POD_LIVE_GRANTS_UNAVAILABLE");
  }
  if (response.status >= 500) {
    throw new Error("POD_LIVE_GRANTS_UNAVAILABLE");
  }
  if (!response.ok) throw await chatAuthorityRefusal(response);
  const value = (await response.json()) as {
    endpoint?: Record<string, unknown>;
    consentToken?: unknown;
    dataDoorGrants?: Record<string, unknown>;
  };
  const candidate = value.endpoint;
  if (!candidate) throw new Error("POD_LIVE_GRANTS_INVALID");
  const { signature, ...signed } = candidate;
  const { verifyHubSignature } = await import("./owner-pod-crypto");
  await verifyHubSignature(signed, String(signature ?? ""), transport);
  const version = candidate.endpointVersion;
  if (
    candidate.hushhId === endpoint.hushhId &&
    candidate.environment === endpoint.environment &&
    Number.isInteger(version) &&
    Number(version) > endpoint.endpointVersion
  ) {
    throw new EndpointAdvancedError(Number(version));
  }
  for (const key of [
    "hushhId",
    "url",
    "podKeyId",
    "environment",
    "endpointVersion",
  ] as const) {
    if (candidate[key] !== endpoint[key])
      throw new Error("POD_ASSIGNMENT_CHANGED");
  }
  const consentToken =
    typeof value.consentToken === "string" ? value.consentToken.trim() : "";
  if (!consentToken || consentToken.length > 4096) {
    throw new Error("POD_LIVE_GRANTS_INVALID");
  }
  const grants = value.dataDoorGrants;
  if (
    !grants ||
    typeof grants !== "object" ||
    Array.isArray(grants) ||
    Object.keys(grants).length > 16 ||
    Object.values(grants).some(
      (entry) => typeof entry !== "string" || entry.length > 12000,
    )
  ) {
    throw new Error("POD_LIVE_GRANTS_INVALID");
  }
  return {
    consentToken,
    grants: grants as Record<string, string>,
  };
}

export async function reconnectOwnerPod(
  ports: AccessPorts & {
    hosting: () => Promise<{
      hostingMode?: string;
      state?: string | null;
      hushhId?: string | null;
    }>;
  },
): Promise<void> {
  const admittedOwner = capturePodOwner();
  const uid = admittedOwner.ownerId;
  prewarmedChatGrants = null;
  const status = await ports.hosting();
  if (!podOwnerIsCurrent(admittedOwner)) throw new Error("POD_OWNER_CHANGED");
  if (!isPrivateHostingMode(status.hostingMode) || status.state !== "active") {
    throw new Error("POD_DIRECT_PRIVATE_REQUIRED");
  }
  const ownerPod = await import("./owner-pod-endpoint");
  const endpoint = await ownerPod.refreshEndpointFromHub(
    uid,
    await ports.transport(),
  );
  if (endpoint.hushhId !== status.hushhId)
    throw new Error("POD_DIRECT_OWNER_MISMATCH");
  const session = await ownerPod.openPodSession(
    uid,
    await ports.transport(),
    true,
  );
  if (!podOwnerIsCurrent(admittedOwner)) throw new Error("POD_OWNER_CHANGED");
  const probe = await ports.fetch(`${endpoint.url}/api/one/pod/status`, {
    method: "GET",
    credentials: "omit",
    headers: { Authorization: `Bearer ${session.session}` },
    cache: "no-store",
  });
  if (!probe.ok) throw new Error(`POD_DIRECT_UNAVAILABLE:${probe.status}`);
}

/**
 * Non-blockingly warms the signed pod binding, standing capability grants, and
 * private agent container on authenticated app load so Send starts at 0ms setup.
 */
export async function prewarmOwnerPodChatAccess(ports: {
  hosting: () => Promise<{ hostingMode?: string }>;
  transport: () => Promise<OwnerPodTransport>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<void> {
  let admittedOwner: ReturnType<typeof capturePodOwner>;
  try {
    admittedOwner = capturePodOwner();
  } catch {
    return;
  }
  const uid = admittedOwner.ownerId;
  const vaultEpoch = snapshotVaultSessionEpoch();
  const dedupeKey = `${uid}:${vaultEpoch}`;
  const existing = prewarmInFlight.get(dedupeKey);
  if (existing) return existing;

  let task!: Promise<void>;
  task = (async () => {
    try {
      const usePod = await usesOwnerPod(ports.hosting).catch(() => false);
      if (!usePod || !podOwnerIsCurrent(admittedOwner) || !isVaultSessionEpochCurrent(vaultEpoch)) {
        return;
      }
      const ownerPod = await import("./owner-pod-endpoint");
      const transport = await ports.transport();
      const pinned = await ownerPod.loadPinnedEndpoint(uid);
      if (!pinned) {
        await ownerPod.refreshEndpointFromHub(uid, transport, "if-missing");
      }
      let connection: PodConnection;
      try {
        connection = await ownerPod.currentPodConnection(uid, transport);
      } catch (error) {
        if (!pinned || !isStalePinnedEndpointAdmissionError(error)) throw error;
        const refreshed = await ownerPod.refreshEndpointFromHub(uid, transport);
        if (!refreshed || refreshed.endpointVersion <= pinned.endpointVersion) {
          throw error;
        }
        connection = await ownerPod.currentPodConnection(uid, transport);
      }
      if (!podOwnerIsCurrent(admittedOwner) || !isVaultSessionEpochCurrent(vaultEpoch)) {
        return;
      }
      const cacheKey = prewarmGrantsCacheKey(uid, connection.endpoint);
      const alreadyFresh =
        prewarmedChatGrants &&
        prewarmedChatGrants.key === cacheKey &&
        Date.now() - prewarmedChatGrants.fetchedAt <= PREWARM_GRANTS_TTL_MS;

      await Promise.allSettled([
        alreadyFresh
          ? Promise.resolve()
          : directChatGrantsDeduped(cacheKey, connection.endpoint, transport)
              .then((grants) => {
                if (
                  Object.keys(grants).length > 0 &&
                  podOwnerIsCurrent(admittedOwner) &&
                  isVaultSessionEpochCurrent(vaultEpoch)
                ) {
                  prewarmedChatGrants = {
                    key: prewarmGrantsCacheKey(uid, connection.endpoint),
                    fetchedAt: Date.now(),
                    grants,
                  };
                }
              })
              .catch(async (error: unknown) => {
                if (error instanceof EndpointAdvancedError && podOwnerIsCurrent(admittedOwner)) {
                  await ownerPod.refreshEndpointFromHub(uid, transport).catch(() => undefined);
                }
              }),
        ports
          .fetch(`${connection.endpoint.url}/health`, {
            method: "GET",
            credentials: "omit",
            cache: "no-store",
          })
          .then((res) => {
            if (!isAgentStillWaking(res)) markAgentAnswered(connection.endpoint.url);
            return res.body?.cancel().catch(() => undefined);
          })
          .catch(() => undefined),
      ]);
    } catch {
      // Pre-warming is strictly best-effort and must never surface an error.
    } finally {
      if (prewarmInFlight.get(dedupeKey) === task) {
        prewarmInFlight.delete(dedupeKey);
      }
    }
  })();

  prewarmInFlight.set(dedupeKey, task);
  return task;
}

/** Select hosting once per request. A verified pin permits hub-outage continuity. */
export async function agentChatRequest(
  path: string,
  init: RequestInit,
  ports: {
    hosting: () => Promise<{ hostingMode?: string }>;
    fetch: AccessPorts["fetch"];
    direct: AccessPorts["fetch"];
    isCurrent?: () => boolean;
  },
): Promise<Response> {
  refuseRetiredOwner(ports.isCurrent);
  if (!/^\/api\/one\/agent-chat(?:$|[/?])/.test(path) || path.includes("#")) {
    throw new Error("AGENT_CHAT_ROUTE_REFUSED");
  }
  const usePod = await usesOwnerPod(ports.hosting);
  refuseRetiredOwner(ports.isCurrent);
  return usePod
    ? ports.direct(path.slice("/api/one/".length), init)
    : ports.fetch(path, init);
}

/**
 * Pre-unlock words may reach the hub's public tier only when no private agent owns them:
 * an anonymous visitor, or confirmed Shared. A pinned agent, own-cloud,
 * setup in progress or an unreadable status keeps them on this device.
 */
export async function introMayReachHub(
  _hosting: () => Promise<{ hostingMode?: string }>,
  confirmedNativeGuest = false,
): Promise<boolean> {
  const admittedOwner = snapshotValidatedAuthSessionPrincipal();
  if (!admittedOwner) {
    return !hasAuthSessionIdentity() && !AuthService.getCurrentUser()
      && (!Capacitor.isNativePlatform() || confirmedNativeGuest);
  }
  return false;
}

/** Shared by chat and review; every authenticated owner runs on a Private Pod and never falls back to the hub. */
export async function usesOwnerPod(
  hosting: () => Promise<{ hostingMode?: string }>,
): Promise<boolean> {
  const admittedOwner = capturePodOwner();
  const uid = admittedOwner.ownerId;
  const ownerPod = await import("./owner-pod-endpoint");
  let usePod = Boolean(await ownerPod.loadPinnedEndpoint(uid));
  if (!podOwnerIsCurrent(admittedOwner)) throw new Error("POD_OWNER_CHANGED");
  if (!usePod) {
    const status = await hosting();
    if (isPrivateHostingMode(status.hostingMode)) usePod = true;
    else {
      // The placement travels with the refusal so the copy can name the next step.
      const mode = /^[a-z_]{1,32}$/.test(String(status.hostingMode ?? ""))
        ? status.hostingMode
        : "unknown";
      throw Object.assign(new Error("AGENT_PRIVATE_RUNTIME_REQUIRED"), {
        code: `AGENT_PRIVATE_RUNTIME_REQUIRED:${mode}`,
        hostingMode: mode,
      });
    }
  }
  if (!podOwnerIsCurrent(admittedOwner))
    throw new Error("POD_OWNER_CHANGED");
  return usePod;
}
