import { recordLiveActivity, snapshotLiveActivityOwner } from "@/lib/pkm/live-activity/live-activity-journal";
import { ApiService } from "@/lib/services/api-service";
import { CacheService, CACHE_TTL } from "@/lib/services/cache-service";
import type { KycScopedExportPackage } from "@/lib/services/one-kyc-client-zk-service";

export type PublicAdvisorDetails = {
  crd?: string | null;
  regulator?: string | null;
  firmName?: string | null;
  locality?: string | null;
  feeSummary?: string | null;
  servicesOffered?: string[];
  bio?: string | null;
  rating?: number | null;
  reviewCount?: number | null;
};

export type PublicPersonProfile = {
  personRef: string;
  displayName: string;
  photoUrl: string | null;
  verifiedRole: string | null;
  advisorDetails?: PublicAdvisorDetails | null;
};

export type PersonRelationship = {
  status: "none" | "pending_outgoing" | "pending_incoming" | "connected";
  connectionId: string | null;
  connectedAt: string | null;
  requestId: string | null;
};

export type RequestablePersonScope = {
  scopeRef: string;
  label: string | null;
  description: string | null;
  domain: string | null;
  iconName?: string | null;
  sensitivity: string | null;
  wildcard: boolean;
  pathSegments?: string[];
};

export type PersonGrant = {
  bundleId?: string | null;
  scopeRef: string | null;
  label: string;
  domain: string | null;
  iconName?: string | null;
  requestId: string | null;
  issuedAt: number | null;
  expiresAt: number | null;
  status: "granted";
  encryptedExportAvailable: boolean;
  /** Current encrypted export revision; never contains export contents. */
  exportRevision?: number | null;
};

export type ViewerPersonProfile = PublicPersonProfile & {
  relationship: PersonRelationship;
  /** Present only while a social connection is active; never on the public profile. */
  contactEmail: string | null;
  /** Verified number with country code, only for an active social connection. */
  contactPhoneNumber?: string | null;
  requestableScopes: RequestablePersonScope[];
  grants: PersonGrant[];
  requestHistory: PersonInformationRequestHistory[];
  scopeCatalog?: PersonScopeCatalog;
};

export type PersonScopeCatalog = {
  page: number;
  limit: number;
  totalCount: number;
  hasMore: boolean;
  nextPage: number | null;
  catalogRevision: string;
  paginationReset: boolean;
  domains: Array<{ domain: string; count: number }>;
};

export function mergePersonScopePage(
  current: ViewerPersonProfile,
  next: ViewerPersonProfile,
): ViewerPersonProfile {
  if (current.personRef !== next.personRef) throw new Error("The selected person could not be verified.");
  if (!current.scopeCatalog || !next.scopeCatalog || next.scopeCatalog.paginationReset
    || current.scopeCatalog.catalogRevision !== next.scopeCatalog.catalogRevision
    || next.scopeCatalog.page === 1) return next;
  if (next.scopeCatalog.page !== current.scopeCatalog.nextPage) {
    throw new Error("Available information changed. Please check again.");
  }
  const scopes = new Map(current.requestableScopes.map(item => [item.scopeRef, item]));
  next.requestableScopes.forEach(item => scopes.set(item.scopeRef, item));
  return { ...next, requestableScopes: [...scopes.values()] };
}

export type PersonInformationRequestHistory = {
  bundleId: string;
  requestId: string;
  scopeRef: string;
  label: string;
  sensitivity: string | null;
  purpose: string;
  durationSeconds: number;
  createdAt: string | null;
  expiresAt: number | null;
  status:
    | "pending"
    | "granted"
    | "denied"
    | "expired"
    | "revoked"
    | "cancelled";
};

export type PersonRequestHistoryPage = {
  bundles: Array<{
    bundleId: string;
    purpose: string;
    durationSeconds: number;
    createdAt: string;
    cancelled: boolean;
    itemCount: number;
    /** Human labels of the bundle's items, deduplicated, in request order. */
    itemLabels?: string[];
  }>;
  nextCursor: string | null;
};

export type InformationRequestPrice = {
  version: 1;
  personRef: string;
  durationSeconds: number;
  currency: "USD";
  coinsPerDollar: 100;
  items: Array<{ scopeRef: string; label: string; amountCoins: number }>;
  totalCoins: number;
  availableCoins: number;
  shortfallCoins: number;
  binding: string;
};

export type InformationRequestBundle = {
  personRef: string;
  bundleId: string;
  purpose: string;
  durationSeconds: number;
  cancelled: boolean;
  items: Array<{
    requestId: string;
    scopeRef: string;
    modelProcessingAllowed?: boolean;
    accessReady?: boolean;
    label: string;
    sensitivity: string | null;
    status:
      | "pending"
      | "granted"
      | "denied"
      | "expired"
      | "revoked"
      | "cancelled";
  }>;
  /**
   * Contract C1 request progress. Untrusted until parsed by
   * `parseRequestProgress`; absent on older servers.
   */
  progress?: unknown;
};

export type SharedWithMeEntry = {
  bundleId: string;
  requestId: string;
  person: string;
  personRef: string;
  profilePath: string | null;
  label: string;
  purpose: string | null;
  expiresAt: number | null;
  /** C7: the server's reading; absent on an older server, which reads as sensitive. */
  sensitivity?: string | null;
  /** C7 per field, names only; untrusted until parsed by `parseSharedFieldSensitivities`. */
  fields?: unknown;
  /** Current encrypted export revision for continuous shares; never contains export contents. */
  exportRevision?: number | null;
};

export type PersonScopeCatalogPage = {
  scopes: RequestablePersonScope[];
  page: number;
  hasMore: boolean;
  nextPage: number | null;
  totalCount: number | null;
};

function catalogText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : null;
}

function catalogPathSegments(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 12) return null;
  const parts = value.map((part) => catalogText(part, 80));
  return parts.every((part): part is string => part !== null) ? parts : null;
}

/** Accepts camelCase or snake_case; drops any entry without a ref and a human label. */
export function parseScopeCatalogPage(payload: Record<string, unknown>, requestedPage: number): PersonScopeCatalogPage {
  const rawList = [payload.scopes, payload.items, payload.requestableScopes, payload.requestable_scopes]
    .find(Array.isArray) as unknown[] | undefined;
  const seen = new Set<string>();
  const scopes = (rawList ?? []).slice(0, 100).flatMap<RequestablePersonScope>((raw) => {
    const entry = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
    const scopeRef = catalogText(entry?.scopeRef ?? entry?.scope_ref ?? entry?.scope, 180);
    const label = catalogText(entry?.label, 120);
    if (!entry || !scopeRef || !label || seen.has(scopeRef)) return [];
    seen.add(scopeRef);
    const pathSegments = catalogPathSegments(entry.pathSegments ?? entry.path_segments);
    const iconName = catalogText(entry.iconName ?? entry.icon_name, 64);
    return [{
      scopeRef, label,
      description: catalogText(entry.description, 280),
      domain: catalogText(entry.domain, 80),
      ...(iconName ? { iconName } : {}),
      sensitivity: catalogText(entry.sensitivity, 32),
      wildcard: entry.wildcard === true,
      // Kept so a search hit can nest under the broad item that covers it.
      ...(pathSegments ? { pathSegments } : {}),
    }];
  });
  const page = Number(payload.page);
  const hasMore = (payload.hasMore ?? payload.has_more) === true;
  const next = Number(payload.nextPage ?? payload.next_page);
  const total = Number(payload.totalCount ?? payload.total_count);
  const currentPage = Number.isInteger(page) && page > 0 ? page : requestedPage;
  return {
    scopes,
    page: currentPage,
    hasMore,
    nextPage: hasMore ? (Number.isInteger(next) && next > currentPage ? next : currentPage + 1) : null,
    totalCount: Number.isInteger(total) && total >= 0 ? total : null,
  };
}

async function jsonOrThrow<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => ({}))) as T & {
    detail?: string | { code?: unknown; message?: unknown };
  };

  if (!response.ok) {
    if (
      response.status === 409 &&
      typeof payload.detail === "object" &&
      payload.detail?.code === "INFORMATION_REQUEST_ALREADY_PENDING"
    ) {
      throw new InformationRequestAlreadyPendingError();
    }
    throw new Error(
      typeof payload.detail === "string" && payload.detail
        ? payload.detail
        : "Person profile is unavailable.",
    );
  }
  return payload;
}

export class PersonProfileNotFoundError extends Error {}

export class InformationRequestAlreadyPendingError extends Error {
  readonly code = "INFORMATION_REQUEST_ALREADY_PENDING";
  constructor() {
    super("This request is already waiting for a response.");
    this.name = "InformationRequestAlreadyPendingError";
  }
}

export class PersonProfileService {
  private static readonly publicReads = new Map<string, object>();

  private static requirePerson(personRef: string, response: Response): Response {
    if (response.status === 404 || response.status === 410) {
      const key = `person_public_${personRef}`;
      this.publicReads.delete(key);
      CacheService.getInstance().invalidate(key);
      throw new PersonProfileNotFoundError("This profile is unavailable.");
    }
    return response;
  }

  static invalidatePublicProfiles(): void {
    this.publicReads.clear();
    CacheService.getInstance().invalidatePattern("person_public_");
  }

  static peekPublic(personRef: string): PublicPersonProfile | null {
    return CacheService.getInstance().peek<PublicPersonProfile>(`person_public_${personRef}`)?.data ?? null;
  }

  static async getRelationship(personRef: string, idToken: string): Promise<PersonRelationship> {
    const response = await ApiService.apiFetch(`/api/one/people/${encodeURIComponent(personRef)}/relationship`, {
      method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${idToken}` },
    });
    const result = await jsonOrThrow<{ personRef: string; relationship: PersonRelationship }>(this.requirePerson(personRef, response));
    return result.relationship;
  }
  static async getRequestHistory(input: {
    personRef: string;
    idToken: string;
    cursor?: string;
    limit?: number;
  }): Promise<PersonRequestHistoryPage> {
    const query = new URLSearchParams({ limit: String(input.limit ?? 8) });
    if (input.cursor) query.set("cursor", input.cursor);
    return jsonOrThrow<PersonRequestHistoryPage>(
      await ApiService.apiFetch(
        `/api/one/people/${encodeURIComponent(input.personRef)}/request-history?${query}`,
        { cache: "no-store", headers: { Authorization: `Bearer ${input.idToken}` } },
      ),
    );
  }

  static async getInformationRequestExports(input: {
    bundleId: string;
    vaultOwnerToken: string;
  }): Promise<Array<{ requestId: string; scopeRef: string; encryptedExport: KycScopedExportPackage }>> {
    const payload = await jsonOrThrow<{
      exports: Array<{ requestId: string; scopeRef: string; encryptedExport: KycScopedExportPackage }>;
    }>(
      await ApiService.apiFetch(
        `/api/one/information-requests/${encodeURIComponent(input.bundleId)}/exports`,
        { headers: { Authorization: `Bearer ${input.vaultOwnerToken}` } },
      ),
    );
    return payload.exports || [];
  }

  /** Current approvals other people gave this person: names and labels only. */
  static async listSharedWithMe(input: { vaultOwnerToken: string }): Promise<SharedWithMeEntry[]> {
    const payload = await jsonOrThrow<{ shares?: SharedWithMeEntry[] }>(
      await ApiService.apiFetch("/api/one/information-requests/shared-with-me", {
        cache: "no-store",
        headers: { Authorization: `Bearer ${input.vaultOwnerToken}` },
      }),
    );
    return Array.isArray(payload.shares) ? payload.shares : [];
  }

  static async getInformationRequest(input: {
    bundleId: string;
    vaultOwnerToken: string;
  }): Promise<InformationRequestBundle> {
    return jsonOrThrow<InformationRequestBundle>(
      await ApiService.apiFetch(
        `/api/one/information-requests/${encodeURIComponent(input.bundleId)}`,
        { headers: { Authorization: `Bearer ${input.vaultOwnerToken}` } },
      ),
    );
  }

  static async cancelInformationRequest(input: {
    bundleId: string;
    vaultOwnerToken: string;
  }): Promise<InformationRequestBundle> {
    return jsonOrThrow<InformationRequestBundle>(
      await ApiService.apiFetch(
        `/api/one/information-requests/${encodeURIComponent(input.bundleId)}/cancel`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${input.vaultOwnerToken}` },
        },
      ),
    );
  }

  static async getPublic(personRef: string): Promise<PublicPersonProfile> {
    const cache = CacheService.getInstance();
    const key = `person_public_${personRef}`;
    const read = {};
    this.publicReads.set(key, read);
    try {
      const response = await ApiService.apiFetch(`/api/public/people/${encodeURIComponent(personRef)}`, {
        cache: "no-store",
      });
      const profile = await jsonOrThrow<PublicPersonProfile>(this.requirePerson(personRef, response));
      if (this.publicReads.get(key) === read) cache.set(key, profile, CACHE_TTL.MEDIUM);
      return profile;
    } finally {
      if (this.publicReads.get(key) === read) this.publicReads.delete(key);
    }
  }

  static async getViewer(
    personRef: string,
    idToken: string,
    catalog?: { page?: number; revision?: string; query?: string; domain?: string },
  ): Promise<ViewerPersonProfile> {
    const query = new URLSearchParams();
    if (catalog?.page) query.set("catalog_page", String(catalog.page));
    if (catalog?.revision) query.set("catalog_revision", catalog.revision);
    if (catalog?.query) query.set("catalog_query", catalog.query);
    if (catalog?.domain) query.set("catalog_domain", catalog.domain);
    const response = await ApiService.apiFetch(`/api/one/people/${encodeURIComponent(personRef)}${query.size ? `?${query}` : ""}`, {
        cache: "no-store",
        headers: { Authorization: `Bearer ${idToken}` },
      });
    const result = await jsonOrThrow<ViewerPersonProfile>(this.requirePerson(personRef, response));
    if (result.personRef !== personRef) throw new Error("The selected person could not be verified.");
    return result;
  }

  /**
   * Server-side search over a person's requestable information by human label
   * and synonym ("restaurant" finds Food). Contract C4's picker behind Change.
   * Labels only; never values.
   */
  static async searchScopeCatalog(input: {
    personRef: string;
    idToken: string;
    query?: string;
    page?: number;
    signal?: AbortSignal;
  }): Promise<PersonScopeCatalogPage> {
    const query = new URLSearchParams({ query: (input.query ?? "").trim().slice(0, 120), page: String(input.page ?? 1) });
    const payload = await jsonOrThrow<Record<string, unknown>>(
      await ApiService.apiFetch(
        `/api/one/people/${encodeURIComponent(input.personRef)}/scope-catalog?${query}`,
        { cache: "no-store", signal: input.signal, headers: { Authorization: `Bearer ${input.idToken}` } },
      ),
    );
    return parseScopeCatalogPage(payload, input.page ?? 1);
  }

  static async informationRequestPrice(input: {
    personRef: string; scopeRefs: string[]; durationSeconds: number;
    vaultOwnerToken: string; signal?: AbortSignal;
  }): Promise<InformationRequestPrice> {
    const price = await jsonOrThrow<InformationRequestPrice>(await ApiService.apiFetch(
      "/api/one/information-requests/price-preview", {
        method: "POST", signal: input.signal,
        headers: { Authorization: `Bearer ${input.vaultOwnerToken}` },
        body: JSON.stringify({ person_ref: input.personRef, scope_refs: input.scopeRefs, duration_seconds: input.durationSeconds }),
      },
    ));
    const coins = (value: number) => Number.isSafeInteger(value) && value >= 0;
    const refs = new Set(input.scopeRefs);
    if (price.version !== 1 || price.personRef !== input.personRef || price.durationSeconds !== input.durationSeconds
      || price.currency !== "USD" || price.coinsPerDollar !== 100 || !/^[a-f0-9]{64}$/.test(price.binding)
      || !Array.isArray(price.items) || price.items.length !== refs.size
      || new Set(price.items.map(item => item.scopeRef)).size !== refs.size
      || price.items.some(item => !refs.has(item.scopeRef) || !coins(item.amountCoins))
      || !coins(price.totalCoins) || !coins(price.availableCoins) || !coins(price.shortfallCoins)
      || price.totalCoins !== price.items.reduce((sum, item) => sum + item.amountCoins, 0)
      || price.shortfallCoins !== Math.max(0, price.totalCoins - price.availableCoins)) {
      throw new Error("The price could not be verified. Check again.");
    }
    return price;
  }

  static async createInformationRequest(input: {
    personRef: string;
    scopeRefs: string[];
    purpose: string;
    durationSeconds: number;
    connectorKeyId: string;
    idempotencyKey: string;
    vaultOwnerToken: string;
    priceBinding?: string;
    mirrorToPeople?: boolean;
    preventPendingDuplicate?: boolean;
    signal?: AbortSignal;
  }): Promise<InformationRequestBundle> {
    const result = await jsonOrThrow<InformationRequestBundle>(
      await ApiService.apiFetch("/api/one/information-requests", {
        method: "POST",
        signal: input.signal,
        headers: { Authorization: `Bearer ${input.vaultOwnerToken}` },
        body: JSON.stringify({
          person_ref: input.personRef,
          scope_refs: input.scopeRefs,
          purpose: input.purpose,
          duration_seconds: input.durationSeconds,
          connector_key_id: input.connectorKeyId,
          idempotency_key: input.idempotencyKey,
          ...(input.priceBinding ? { price_binding: input.priceBinding } : {}),
          ...(input.mirrorToPeople ? { mirror_to_people: true } : {}),
          ...(input.preventPendingDuplicate === true ? { prevent_pending_duplicate: true } : {}),
        }),
      }),
    );
    if (result.personRef !== input.personRef) throw new Error("The selected person could not be verified.");
    return result;
  }

  static async connect(personRef: string, idToken: string): Promise<PersonRelationship> {
    const activityOwner = snapshotLiveActivityOwner();
    const payload = await jsonOrThrow<{ relationship: PersonRelationship }>(
      await ApiService.apiFetch(`/api/one/people/${encodeURIComponent(personRef)}/connection`, {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({}),
      }),
    );
    recordLiveActivity({ kind: "connection_request_sent" }, activityOwner);
    return payload.relationship;
  }

  static async cancelConnectionRequest(
    personRef: string,
    idToken: string,
  ): Promise<PersonRelationship> {
    const payload = await jsonOrThrow<{ relationship: PersonRelationship }>(
      await ApiService.apiFetch(
        `/api/one/people/${encodeURIComponent(personRef)}/connection/cancel`,
        { method: "POST", headers: { Authorization: `Bearer ${idToken}` } },
      ),
    );
    return payload.relationship;
  }

  static async removeConnection(
    personRef: string,
    idToken: string,
  ): Promise<PersonRelationship> {
    const activityOwner = snapshotLiveActivityOwner();
    const payload = await jsonOrThrow<{ relationship: PersonRelationship }>(
      await ApiService.apiFetch(`/api/one/people/${encodeURIComponent(personRef)}/connection`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${idToken}` },
      }),
    );
    recordLiveActivity({ kind: "connection_removed" }, activityOwner);
    return payload.relationship;
  }
}
