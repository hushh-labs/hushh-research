import { firebaseUidForOwner, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { connectPersonName } from "@/lib/connections/person-label";
import { recordLiveActivity, snapshotLiveActivityOwner } from "@/lib/pkm/live-activity/live-activity-journal";
import { ApiService } from "@/lib/services/api-service";

export type ConnectionRelationship =
  "none" | "pending_outgoing" | "pending_incoming" | "connected";

export type MutualConnectionPreview = { displayName: string | null; photoUrl: string | null; publicPersonRef?: string | null };
export type MutualConnectionMetadata = {
  mutualConnectionCount?: number;
  mutualConnectionPreview?: MutualConnectionPreview | null;
  mutualConnectionPreviews?: MutualConnectionPreview[];
};

/**
 * Which part of the directory a search is asking about.
 *
 * `"all"` includes regular people and verified RIAs, and is used by Connect
 * People and spoken-name resolution. `"ria"` narrows the same directory to
 * verified advisers; `"people"` remains for legacy non-RIA callers.
 */
export type DirectoryAudience = "all" | "people" | "ria";

/** Why a person reported a connection request. Mirrors the backend enum. */
export type ConnectionReportReason =
  | "spam"
  | "harassment"
  | "inappropriate"
  | "impersonation"
  | "other";

export interface DirectoryPerson extends MutualConnectionMetadata {
  /** Local presentation only. Never use this hint to address a request. */
  profileHint?: string;
  userId: string;
  publicPersonRef?: string | null;
  displayName: string | null;
  photoUrl: string | null;
  email: string | null;
  maskedEmail?: string | null;
  maskedPhone?: string | null;
  relationship: ConnectionRelationship;
  /**
   * Whether this person holds an RIA profile verified far enough to carry a
   * capability. Server-annotated on the row rather than inferred from which tab
   * asked, so a search across everyone can still label what it found.
   */
  isRia?: boolean;
}

export interface DirectoryPage {
  items: DirectoryPerson[];
  page: number;
  hasMore: boolean;
  totalCount: number;
  audience?: DirectoryAudience;
}

export interface MutualConnectionsPage {
  person: { publicPersonRef: string; displayName: string | null };
  items: NetworkPerson[];
  page: number;
  hasMore: boolean;
  totalCount: number;
}

export type NetworkDegree = 1 | 2 | 3;
export type NetworkPerson = MutualConnectionMetadata & { publicPersonRef: string; displayName: string | null; photoUrl: string | null; networkDegree?: NetworkDegree | null; relationship?: ConnectionRelationship; suggestionReason?: "verified_advisor" | "name_match" | "public_profile" };
export type NetworkPage = { person: { publicPersonRef: string; displayName: string | null } | null; items: NetworkPerson[]; suggestions?: NetworkPerson[]; page: number; hasMore: boolean; totalCount?: number };
export type NetworkSummary = {
  person: { publicPersonRef: string; displayName: string | null };
  networkDegree: NetworkDegree | null;
  mutualConnectionCount: number;
  mutualConnectionPreview: NetworkPerson | null;
  /** Up to two, in a stable order; absent from an older server. */
  mutualConnectionPreviews?: NetworkPerson[];
  canBrowseConnections: boolean;
  visibleConnectionCount?: number | null;
};

export type ConnectionPersonContext = {
  person: DirectoryPerson;
  request: { id: string; direction: "incoming" | "outgoing"; status: string } | null;
};

export interface ConnectionSummaryEntry {
  connectionId: string;
  userId: string;
  publicPersonRef?: string | null;
  displayName: string | null;
  photoUrl: string | null;
  email?: string | null;
  /** Verified by the counterpart's HUSSH identity; absent is unverified. */
  emailVerified?: boolean;
  createdAt: string | null;
  /** Server-verified RIA flag shared with DirectoryPerson. Older cached rows
   * omit it, which hides them from the RIA tab instead of claiming verification. */
  isRia?: boolean;
  /** Viewer-relative provenance; absent on pre-upgrade cached rows. */
  connectedFromContacts?: boolean;
}

export interface ConnectionVoicePreference {
  shareScopesFromLastRequest: boolean;
  updatedAt?: string | null;
}

export type ConnectionAudience = "all" | "ria";

export interface ConnectionPage {
  items: ConnectionSummaryEntry[];
  page: number;
  hasMore: boolean;
  totalCount: number;
  audience: ConnectionAudience;
}

export type ContactSyncMatchOutcome =
  "auto_connected" | "already_connected" | "request_required" | "suppressed";

export interface ContactSyncLookup {
  /** Opaque, invocation-local correlation id. Never derived from phone data. */
  lookupId: string;
  hash: string;
  last4: string;
}

export interface ContactSyncMatch {
  lookupId: string;
  userId: string;
  displayName: string | null;
  photoUrl: string | null;
  outcome: ContactSyncMatchOutcome;
}

export interface ContactSyncBatchResult {
  matches: ContactSyncMatch[];
  /**
   * Opaque lookups whose final match/mutation outcome could not be proven.
   * These must never be treated as unmatched invitation candidates.
   */
  indeterminateLookupIds: string[];
  autoConnectedCount?: number;
  alreadyConnectedCount?: number;
  requestRequiredCount?: number;
  suppressedCount?: number;
}

export class ConnectionsServiceRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ConnectionsServiceRequestError";
    this.status = status;
  }
}

function sanitizeContactSyncMatches(value: unknown): ContactSyncMatch[] {
  if (!Array.isArray(value)) return [];
  const outcomes = new Set<ContactSyncMatchOutcome>([
    "auto_connected",
    "already_connected",
    "request_required",
    "suppressed",
  ]);
  return value.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const source = row as Record<string, unknown>;
    const lookupId = String(source.lookupId || "").trim();
    const userId = String(source.userId || "").trim();
    const outcome = String(source.outcome || "") as ContactSyncMatchOutcome;
    if (!lookupId || !userId || !outcomes.has(outcome)) return [];
    return [
      {
        lookupId,
        userId,
        displayName:
          typeof source.displayName === "string" ? source.displayName : null,
        photoUrl: typeof source.photoUrl === "string" ? source.photoUrl : null,
        outcome,
      },
    ];
  });
}

export interface ConnectionRequest {
  id: string;
  requesterUserId: string;
  addresseeUserId: string;
  status: string;
  message: string | null;
  counterpartUserId: string;
  counterpartDisplayName: string | null;
  counterpartPhotoUrl?: string | null;
  scopes?: ConnectionScopeProposal[];
}

export interface ConnectionScopeCatalogEntry {
  handle: string;
  label: string;
  description: string;
}

export interface ConnectionScopeCatalog {
  counterpartUserId: string;
  items: ConnectionScopeCatalogEntry[];
  offerableItems: ConnectionScopeCatalogEntry[];
}

export interface ConnectionScopeProposal {
  scopeHandle: string;
  direction: "requested" | "offered";
  label: string;
  description: string;
  status: "pending" | "active" | "declined" | "revoked" | "expired";
  createdAt: string | null;
  resolvedAt: string | null;
}

export interface ConnectionScopeProposalHistory extends ConnectionScopeProposal {
  history: Array<{
    type: string;
    reason: string | null;
    createdAt: string | null;
  }>;
}

export interface ConnectionInformationScope {
  scope: string;
  label: string | null;
  domain: string | null;
  path: string | null;
  wildcard: boolean;
  match_reason:
    "listed" | "exact_domain_match" | "substring_match" | "fuzzy_match";
}

export interface ConnectionInformationScopeCatalog {
  counterpartUserId: string;
  items: ConnectionInformationScope[];
  page?: number;
  limit?: number;
  hasMore?: boolean;
  totalCount?: number;
  catalogTruncated?: boolean;
  catalogRevision?: string;
  paginationReset?: boolean;
  nextPage?: number | null;
  domains?: Array<{ domain: string; count: number }>;
}

export interface ConnectionCircleSummary {
  id: string;
  name: string;
}

export interface ConnectionRemovalResult {
  removed: number;
  stillConnected?: boolean;
  connectionKind?: string;
  circles?: ConnectionCircleSummary[];
  circleIds?: string[];
  circleNames?: string[];
  canRemoveDirect?: boolean;
}

function authHeaders(idToken: string): HeadersInit {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${idToken}`,
  };
}

async function jsonOrThrow<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => ({}))) as T & {
    error?: unknown;
    detail?: unknown;
  };
  if (!response.ok) {
    const errorMessage =
      typeof payload.error === "string" && payload.error.trim()
        ? payload.error.trim()
        : null;
    const detailMessage =
      typeof payload.detail === "string" && payload.detail.trim()
        ? payload.detail.trim()
        : payload.detail &&
            typeof payload.detail === "object" &&
            typeof (payload.detail as { message?: unknown }).message ===
              "string" &&
            (payload.detail as { message: string }).message.trim()
          ? (payload.detail as { message: string }).message.trim()
          : null;
    throw new ConnectionsServiceRequestError(
      response.status,
      errorMessage || detailMessage || `Request failed (${response.status})`,
    );
  }
  return payload as T;
}

function viewerIds(): Set<string> {
  const owner = snapshotValidatedAuthSessionOwner()?.userId;
  return new Set(owner ? [owner, firebaseUidForOwner(owner)] : []);
}

function directoryRows(rows: DirectoryPerson[]): DirectoryPerson[] {
  const seen = viewerIds();
  const items: DirectoryPerson[] = [];
  const names = new Map<string, DirectoryPerson[]>();
  for (const row of rows) {
    const userId = row?.userId;
    if (typeof userId !== "string" || !userId || userId !== userId.trim() || seen.has(userId)) continue;
    seen.add(userId);
    const person = { ...row };
    delete person.profileHint;
    items.push(person);
    const name = connectPersonName(person).normalize("NFKC").toLowerCase().replace(/[\s._'/-]/gu, "");
    const group = names.get(name) ?? [];
    group.push(person);
    names.set(name, group);
  }
  for (const group of names.values()) {
    if (group.length < 2) continue;
    // Only a public profile URL may supply the hint. Never expose an account
    // ID or contact, or claim a verified identity from a matching name.
    const codes = group.map(({ publicPersonRef: ref }) =>
      ref && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(ref) ? ref.slice(-6).toUpperCase() : null,
    );
    group.forEach((person, index) => {
      const code = codes[index];
      person.profileHint = code && codes.indexOf(code) === codes.lastIndexOf(code)
        ? `Profile · ${code}`
        : `Match ${index + 1} of ${group.length}`;
    });
  }
  return items;
}

export class ConnectionsService {
  static async getNetworkSummary(opts: { idToken: string; personRef: string; signal?: AbortSignal }): Promise<NetworkSummary> {
    const params = new URLSearchParams({ person_ref: opts.personRef });
    return jsonOrThrow<NetworkSummary>(await ApiService.apiFetch(`/api/one/connections/network/summary?${params}`, {
      method: "GET", headers: authHeaders(opts.idToken), cache: "no-store", signal: opts.signal,
    }));
  }

  static async listNetwork(opts: { idToken: string; personRef?: string; degree?: NetworkDegree; query?: string; page: number; includeSuggestions?: boolean; signal?: AbortSignal }): Promise<NetworkPage> {
    const params = new URLSearchParams({ page: String(opts.page), limit: "20" });
    if (opts.personRef) params.set("person_ref", opts.personRef);
    if (opts.degree) params.set("degree", String(opts.degree));
    if (opts.query?.trim()) params.set("query", opts.query.trim());
    if (opts.includeSuggestions) params.set("include_suggestions", "true");
    return jsonOrThrow<NetworkPage>(await ApiService.apiFetch(`/api/one/connections/network?${params}`, {
      method: "GET", headers: authHeaders(opts.idToken), cache: "no-store", signal: opts.signal,
    }));
  }

  static async listMutualConnections(opts: { idToken: string; personRef: string; page: number; signal?: AbortSignal }): Promise<MutualConnectionsPage> {
    const params = new URLSearchParams({ person_ref: opts.personRef, page: String(opts.page), limit: "20" });
    const response = await ApiService.apiFetch(`/api/one/connections/mutuals?${params}`, {
      method: "GET", headers: authHeaders(opts.idToken), cache: "no-store", signal: opts.signal,
    });
    return jsonOrThrow<MutualConnectionsPage>(response);
  }
  static async getPersonContext(opts: { idToken: string; counterpartUserId: string }): Promise<ConnectionPersonContext> {
    const response = await ApiService.apiFetch(`/api/one/connections/${encodeURIComponent(opts.counterpartUserId)}/context`,
      { method: "GET", cache: "no-store", headers: authHeaders(opts.idToken) });
    const result = await jsonOrThrow<ConnectionPersonContext>(response);
    if (!result || result.person?.userId !== opts.counterpartUserId || !["none","connected","pending_incoming","pending_outgoing"].includes(result.person.relationship)
      || (result.request && (typeof result.request.id !== "string" || !result.request.id || !["incoming","outgoing"].includes(result.request.direction) || !["pending","accepted","rejected","cancelled","expired"].includes(result.request.status)))
      || (result.person.relationship.startsWith("pending_") && (result.request?.status !== "pending" || result.person.relationship !== `pending_${result.request.direction}`)))
      throw new Error("The connection state could not be verified.");
    return result;
  }
  static async syncContacts(opts: {
    idToken: string;
    lookups: ContactSyncLookup[];
    signal?: AbortSignal;
    context?: "signup";
  }): Promise<ContactSyncBatchResult> {
    if (opts.lookups.length > 1000) {
      throw new Error("Contact sync accepts at most 1000 lookups per batch.");
    }

    const response = await ApiService.apiFetch(
      "/api/one/connections/contact-sync",
      {
        method: "POST",
        headers: authHeaders(opts.idToken),
        signal: opts.signal,
        body: JSON.stringify({
          ...(opts.context ? { context: opts.context } : {}),
          lookups: opts.lookups.map((lookup) => ({
            lookup_id: lookup.lookupId,
            hash: lookup.hash,
            last4: lookup.last4,
          })),
        }),
      },
    );
    const payload = await jsonOrThrow<{
      matches?: ContactSyncMatch[];
      items?: ContactSyncMatch[];
      autoConnectedCount?: number;
      alreadyConnectedCount?: number;
      requestRequiredCount?: number;
      suppressedCount?: number;
      checkedLookupCount?: number;
      indeterminateLookupIds?: unknown;
    }>(response);
    const rawMatches = payload.matches ?? payload.items;
    const matches = sanitizeContactSyncMatches(rawMatches);
    const rawIndeterminateLookupIds = payload.indeterminateLookupIds;
    const indeterminateLookupIds = Array.isArray(rawIndeterminateLookupIds)
      ? rawIndeterminateLookupIds.flatMap((value) => {
          if (typeof value !== "string") return [];
          const lookupId = value.trim();
          return lookupId ? [lookupId] : [];
        })
      : [];
    const expectedLookupIds = new Set(
      opts.lookups.map((lookup) => lookup.lookupId),
    );
    const matchedLookupIds = new Set(matches.map((match) => match.lookupId));
    const uniqueIndeterminateLookupIds = new Set(indeterminateLookupIds);
    if (
      !Array.isArray(rawMatches) ||
      !Array.isArray(rawIndeterminateLookupIds) ||
      payload.checkedLookupCount !== opts.lookups.length ||
      matches.length !== rawMatches.length ||
      indeterminateLookupIds.length !== rawIndeterminateLookupIds.length ||
      uniqueIndeterminateLookupIds.size !== indeterminateLookupIds.length ||
      matches.some((match) => !expectedLookupIds.has(match.lookupId)) ||
      indeterminateLookupIds.some(
        (lookupId) =>
          !expectedLookupIds.has(lookupId) || matchedLookupIds.has(lookupId),
      )
    ) {
      // A malformed 2xx cannot prove that this mutating batch completed. A
      // plain Error is intentionally retryable by the bounded orchestrator;
      // if the replay also fails, the batch becomes outcome-unknown rather
      // than falsely classifying every contact as unmatched/inviteable.
      throw new Error("Contact sync returned an incomplete response.");
    }
    return {
      // Exact allow-list projection. Even a rolling-back server cannot leak a
      // hash/last-four field into route state through an unexpected extra key.
      matches,
      indeterminateLookupIds,
      autoConnectedCount: payload.autoConnectedCount,
      alreadyConnectedCount: payload.alreadyConnectedCount,
      requestRequiredCount: payload.requestRequiredCount,
      suppressedCount: payload.suppressedCount,
    };
  }

  static async searchDirectory(opts: {
    idToken: string;
    query?: string;
    page?: number;
    limit?: number;
    audience?: DirectoryAudience;
    nameOnly?: boolean;
    mailOnly?: boolean;
    typedSearch?: boolean;
    excludeConnected?: boolean;
  }): Promise<DirectoryPage> {
    const params = new URLSearchParams();
    if (opts.query) params.set("query", opts.query);
    if (opts.nameOnly) params.set("name_only", "true");
    if (opts.mailOnly) params.set("mail_only", "true");
    if (opts.typedSearch) params.set("typed_search", "true");
    if (opts.excludeConnected) params.set("exclude_connected", "true");
    params.set("page", String(opts.page ?? 1));
    if (typeof opts.limit === "number") params.set("limit", String(opts.limit));
    // Omitted rather than sent as "all", so the request a pre-split caller
    // makes stays byte-identical to the one it made before.
    if (opts.audience && opts.audience !== "all") {
      params.set("audience", opts.audience);
    }
    const response = await ApiService.apiFetch(
      `/api/one/connections/directory?${params.toString()}`,
      {
        method: "GET",
        headers: authHeaders(opts.idToken),
      },
    );
    const payload = await jsonOrThrow<Partial<DirectoryPage>>(response);
    const items = directoryRows(Array.isArray(payload.items) ? payload.items : []);
    const page = Math.max(1, Number(payload.page) || opts.page || 1);
    const limit = Math.max(1, Number(opts.limit) || items.length || 1);
    const visibleUpperBound = (page - 1) * limit + items.length;
    return {
      items,
      page,
      hasMore: Boolean(payload.hasMore),
      totalCount: Math.max(
        0,
        visibleUpperBound,
        Number(payload.totalCount) || 0,
      ),
      audience:
        payload.audience === "people" || payload.audience === "ria"
          ? payload.audience
          : opts.audience,
    };
  }

  static async listConnections(opts: {
    idToken: string;
  }): Promise<ConnectionSummaryEntry[]> {
    const response = await ApiService.apiFetch("/api/one/connections", {
      method: "GET",
      headers: authHeaders(opts.idToken),
    });
    const payload = await jsonOrThrow<{ items: ConnectionSummaryEntry[] }>(
      response,
    );
    return payload.items ?? [];
  }

  static async listConnectionsPage(opts: {
    idToken: string;
    page?: number;
    limit?: number;
    query?: string;
    audience?: ConnectionAudience;
    accountCheck?: "observe" | "reconcile";
    /** A complete owner-memory scan must reject malformed 2xx pages, never normalize them to empty. */
    sourceRead?: boolean;
  }): Promise<ConnectionPage> {
    const params = new URLSearchParams({
      page: String(opts.page ?? 1),
      limit: String(opts.limit ?? 50),
      audience: opts.audience ?? "all",
    });
    if (opts.query?.trim()) params.set("query", opts.query.trim());
    if (opts.accountCheck) params.set("account_check", opts.accountCheck);
    const response = await ApiService.apiFetch(
      `/api/one/connections?${params.toString()}`,
      { method: "GET", headers: authHeaders(opts.idToken) },
    );
    const payload = await jsonOrThrow<Partial<ConnectionPage>>(response);
    if (opts.sourceRead && (
      !Array.isArray(payload.items) ||
      !Number.isSafeInteger(payload.page) || Number(payload.page) < 1 ||
      typeof payload.hasMore !== "boolean" ||
      !Number.isSafeInteger(payload.totalCount) || Number(payload.totalCount) < 0 ||
      payload.audience !== (opts.audience ?? "all")
    )) throw new Error("Connection source page could not be verified");
    return {
      items: Array.isArray(payload.items) ? payload.items : [],
      page: Math.max(1, Number(payload.page) || opts.page || 1),
      hasMore: Boolean(payload.hasMore),
      totalCount: Math.max(0, Number(payload.totalCount) || 0),
      audience: payload.audience === "ria" ? "ria" : "all",
    };
  }

  static async pendingCard(opts: {
    idToken: string; personRef: string; conversationId: string; signal: AbortSignal;
  }): Promise<{ id: string; incoming: boolean; scopes: boolean }> {
    const response = await ApiService.apiFetch("/api/one/connections/requests/pending-card", {
      method: "GET", cache: "no-store", signal: opts.signal,
      headers: {
        ...authHeaders(opts.idToken),
        "X-Connection-Person-Ref": opts.personRef,
        "X-Agent-Conversation-Id": opts.conversationId,
      },
    });
    return jsonOrThrow(response);
  }

  static async listRequests(opts: {
    idToken: string;
    direction: "incoming" | "outgoing";
    signal?: AbortSignal;
    chat?: string;
  }): Promise<ConnectionRequest[]> {
    const signal = opts.signal ?? AbortSignal.timeout(8000);
    const items: ConnectionRequest[] = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const url = "/api/one/connections/requests?direction=" + opts.direction +
        (offset ? "&offset=" + offset : "") + (opts.chat ? "&chat=" + opts.chat : "");
      const response = await ApiService.apiFetch(url, {
        method: "GET", headers: authHeaders(opts.idToken), signal,
      });
      const page = await jsonOrThrow<{ items: ConnectionRequest[]; hasMore?: boolean }>(response);
      items.push(...page.items);
      if (!page.hasMore) return items;
    }
    throw new Error("Too many requests. Narrow the search.");
  }

  static async listIncomingRequests(opts: { idToken: string }): Promise<ConnectionRequest[]> {
    return this.listRequests({ ...opts, direction: "incoming" });
  }

  static async getScopeCatalog(opts: {
    idToken: string;
    counterpartUserId: string;
  }): Promise<ConnectionScopeCatalog> {
    const response = await ApiService.apiFetch(
      `/api/one/connections/${encodeURIComponent(opts.counterpartUserId)}/scope-catalog`,
      { method: "GET", headers: authHeaders(opts.idToken) },
    );
    const payload = await jsonOrThrow<ConnectionScopeCatalog>(response);
    return {
      counterpartUserId: payload.counterpartUserId,
      items: payload.items ?? [],
      offerableItems: payload.offerableItems ?? [],
    };
  }

  static async searchInformationScopes(opts: {
    idToken: string;
    counterpartUserId: string;
    query?: string;
    domain?: string;
    page?: number;
    limit?: number;
    catalogRevision?: string;
  }): Promise<ConnectionInformationScopeCatalog> {
    const params = new URLSearchParams();
    if (opts.query) params.set("query", opts.query);
    if (opts.domain) params.set("domain", opts.domain);
    if (opts.page) params.set("page", String(opts.page));
    if (opts.limit) params.set("limit", String(opts.limit));
    if (opts.catalogRevision) params.set("catalog_revision", opts.catalogRevision);
    const response = await ApiService.apiFetch(
      `/api/one/connections/${encodeURIComponent(opts.counterpartUserId)}/information-scopes?${params.toString()}`,
      { method: "GET", headers: authHeaders(opts.idToken) },
    );
    const payload =
      await jsonOrThrow<ConnectionInformationScopeCatalog>(response);
    return {
      counterpartUserId: payload.counterpartUserId,
      items: payload.items ?? [],
      page: payload.page,
      limit: payload.limit,
      hasMore: payload.hasMore,
      totalCount: payload.totalCount,
      catalogTruncated: payload.catalogTruncated,
      catalogRevision: payload.catalogRevision,
      paginationReset: payload.paginationReset,
      nextPage: payload.nextPage,
      domains: payload.domains,
    };
  }

  static async sendRequest(opts: {
    idToken: string;
    message?: string;
    requestedScopeHandles?: string[];
    offeredScopeHandles?: string[];
    signal?: AbortSignal;
  } & (
    | { addresseeUserId: string }
    /** A chat card's sealed person, good for this owner, chat and a few minutes. */
    | { personRef: string; conversationId: string }
  )): Promise<ConnectionRequest> {
    if ("addresseeUserId" in opts && viewerIds().has(opts.addresseeUserId.trim())) {
      throw new ConnectionsServiceRequestError(422, "You cannot connect with yourself.");
    }
    const activityOwner = snapshotLiveActivityOwner();
    const response = await ApiService.apiFetch(
      "/api/one/connections/requests",
      {
        method: "POST",
        signal: opts.signal ?? AbortSignal.timeout(8000),
        headers: authHeaders(opts.idToken),
        body: JSON.stringify({
          ...("personRef" in opts
            ? { person_ref: opts.personRef, conversation_id: opts.conversationId }
            : { addressee_user_id: opts.addresseeUserId }),
          message: opts.message,
          requested_scope_handles: opts.requestedScopeHandles ?? [],
          offered_scope_handles: opts.offeredScopeHandles ?? [],
        }),
      },
    );
    const payload = await jsonOrThrow<{ request: ConnectionRequest }>(response);
    recordLiveActivity({ kind: "connection_request_sent" }, activityOwner);
    return payload.request;
  }

  static async getVoicePreferences(opts: {
    idToken: string;
  }): Promise<ConnectionVoicePreference> {
    const response = await ApiService.apiFetch(
      "/api/one/connect/voice-preferences",
      {
        method: "GET",
        headers: authHeaders(opts.idToken),
      },
    );
    const payload = await jsonOrThrow<{
      preferences: ConnectionVoicePreference;
    }>(response);
    return payload.preferences;
  }

  static async updateVoicePreferences(opts: {
    idToken: string;
    shareScopesFromLastRequest: boolean;
  }): Promise<ConnectionVoicePreference> {
    const response = await ApiService.apiFetch(
      "/api/one/connect/voice-preferences",
      {
        method: "PATCH",
        headers: authHeaders(opts.idToken),
        body: JSON.stringify({
          share_scopes_from_last_request: opts.shareScopesFromLastRequest,
        }),
      },
    );
    const payload = await jsonOrThrow<{
      preferences: ConnectionVoicePreference;
    }>(response);
    return payload.preferences;
  }

  static async getScopeProposalHistory(opts: {
    idToken: string;
    requestId: string;
  }): Promise<ConnectionScopeProposalHistory[]> {
    const response = await ApiService.apiFetch(
      `/api/one/connections/requests/${encodeURIComponent(opts.requestId)}/scopes`,
      { method: "GET", headers: authHeaders(opts.idToken) },
    );
    const payload = await jsonOrThrow<{
      items: ConnectionScopeProposalHistory[];
    }>(response);
    return payload.items ?? [];
  }

  static async accept(opts: {
    idToken: string;
    requestId: string;
    chat?: string;
    signal?: AbortSignal;
    selectedRequestedScopeHandles?: string[];
    selectedOfferedScopeHandles?: string[];
  }): Promise<void> {
    const activityOwner = snapshotLiveActivityOwner();
    const hasScopeSelection =
      opts.selectedRequestedScopeHandles !== undefined ||
      opts.selectedOfferedScopeHandles !== undefined;
    const response = await ApiService.apiFetch(
      `/api/one/connections/requests/${encodeURIComponent(opts.requestId)}/accept` + (opts.chat ? "?chat=" + opts.chat : ""),
      {
        method: "POST", signal: opts.signal ?? AbortSignal.timeout(8000),
        headers: authHeaders(opts.idToken),
        // Omit the body for legacy no-scope accepts. Proposal-bearing requests
        // fail closed on the server until the review UI supplies both selections.
        body: hasScopeSelection
          ? JSON.stringify({
              selected_requested_scope_handles: opts.selectedRequestedScopeHandles ?? [],
              selected_offered_scope_handles: opts.selectedOfferedScopeHandles ?? [],
            })
          : undefined,
      },
    );
    await jsonOrThrow<unknown>(response);
    recordLiveActivity({ kind: "connection_accepted" }, activityOwner);
  }

  static async reject(opts: {
    idToken: string;
    requestId: string;
    chat?: string;
    signal?: AbortSignal;
    /** Also stop this person from sending another request. */
    block?: boolean;
  }): Promise<void> {
    const response = await ApiService.apiFetch(
      `/api/one/connections/requests/${encodeURIComponent(opts.requestId)}/reject` + (opts.chat ? "?chat=" + opts.chat : ""),
      opts.block
        ? {
            method: "POST", signal: opts.signal ?? AbortSignal.timeout(8000),
            headers: { ...authHeaders(opts.idToken), "Content-Type": "application/json" },
            body: JSON.stringify({ block: true }),
          }
        : { method: "POST", signal: opts.signal ?? AbortSignal.timeout(8000), headers: authHeaders(opts.idToken) },
    );
    await jsonOrThrow<unknown>(response);
  }

  /**
   * Report a connection request and its message to the Hussh team (Google
   * Play user-generated content policy). The report also declines the
   * request and blocks the sender.
   */
  static async report(opts: {
    idToken: string;
    requestId: string;
    reason: ConnectionReportReason;
  }): Promise<void> {
    // Rides on the existing reject route: a report always declines and blocks.
    const response = await ApiService.apiFetch(
      `/api/one/connections/requests/${encodeURIComponent(opts.requestId)}/reject`,
      {
        method: "POST",
        headers: { ...authHeaders(opts.idToken), "Content-Type": "application/json" },
        body: JSON.stringify({ block: true, report_reason: opts.reason }),
      },
    );
    await jsonOrThrow<unknown>(response);
  }

  static async cancel(opts: {
    idToken: string;
    requestId: string;
    chat?: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const response = await ApiService.apiFetch(
      `/api/one/connections/requests/${encodeURIComponent(opts.requestId)}/cancel` + (opts.chat ? "?chat=" + opts.chat : ""),
      { method: "POST", signal: opts.signal ?? AbortSignal.timeout(8000), headers: authHeaders(opts.idToken) },
    );
    await jsonOrThrow<unknown>(response);
  }

  static async removeConnection(opts: {
    idToken: string;
    connectionId: string;
  }): Promise<ConnectionRemovalResult> {
    const activityOwner = snapshotLiveActivityOwner();
    const response = await ApiService.apiFetch(
      `/api/one/connections/${encodeURIComponent(opts.connectionId)}`,
      { method: "DELETE", headers: authHeaders(opts.idToken) },
    );
    const payload = await jsonOrThrow<{ result?: ConnectionRemovalResult }>(response);
    const result = payload.result ?? { removed: 0 };
    if (result.removed > 0) recordLiveActivity({ kind: "connection_removed" }, activityOwner);
    // Prefer canonical Circle objects; synthesize them from the legacy
    // parallel arrays for old servers that predate `circles`, then derive
    // both arrays back from the canonical list so callers see one truth.
    const circles =
      result.circles ??
      result.circleIds?.map((id, index) => ({
        id,
        name: result.circleNames?.[index] ?? id,
      }));
    if (!circles) return result;
    return {
      ...result,
      circles,
      circleIds: circles.map((circle) => circle.id),
      circleNames: circles.map((circle) => circle.name),
    };
  }

  static async linkCircleInvite(opts: {
    idToken: string;
    peerUserId: string;
  }): Promise<void> {
    const response = await ApiService.apiFetch(
      "/api/one/connections/link-circle-invite",
      {
        method: "POST",
        headers: authHeaders(opts.idToken),
        body: JSON.stringify({ peer_user_id: opts.peerUserId }),
      },
    );
    await jsonOrThrow<unknown>(response);
  }
}
