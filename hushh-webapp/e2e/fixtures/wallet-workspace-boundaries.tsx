import { bumpPkmInvalidationEpoch } from "../../lib/cache/pkm-invalidation-epoch";
import { publishValidatedAuthSessionOwner } from "../../lib/auth/session-owner";
// Inert boundaries for the Wallet layout fixture. Synthetic test cards only
// (network test numbers such as 4242 4242 4242 4242); nothing here is a real
// card, and nothing leaves the page. The scenario is read from
// `window.__walletScenario`, set by the spec before the fixture script runs.
import React from "react";
import type { WalletCardPayload } from "../../lib/services/wallet-card-service";
import { createEncryptedCardFile } from "../../lib/wallet/wallet-card-file";
import type { CardShareContext } from "../../lib/services/wallet-card-share-service";
import type { CardSharingHistory, CardSharingHistoryItem } from "../../lib/services/wallet-card-access-service";

type FixtureCard = {
  cardId: string;
  nickname: string;
  brand: string;
  last4: string;
  expiryMonth: number;
  expiryYear: number;
  issuingRegion: string;
  createdAt: string;
  pan: string;
  cvv: string;
  pin: string;
  cardholderName: string;
};

type Scenario = {
  profileShareEligible?: boolean;
  cards?: number;
  networkCards?: boolean;
  locked?: boolean;
  delayMs?: number;
  cardsPending?: boolean;
  sharingStatePending?: boolean;
  saveDelayMs?: number;
  deletePending?: boolean;
  error?: boolean;
  profile?: WalletCardPayload;
  artworkGallery?: boolean;
  sharingHistory?: boolean;
  revokeFailure?: boolean;
  cardRequest?: boolean;
  walletWideDetails?: boolean;
};

const SYNTHETIC: FixtureCard[] = [
  { cardId: "card_a", nickname: "Everyday", brand: "visa", last4: "4242", expiryMonth: 4, expiryYear: 2030, issuingRegion: "US", createdAt: "2026-09-01T00:00:01.000Z", pan: "4242424242424242", cvv: "123", pin: "1234", cardholderName: "Alex Rivera" },
  { cardId: "card_b", nickname: "Travel", brand: "amex", last4: "0005", expiryMonth: 11, expiryYear: 2029, issuingRegion: "US", createdAt: "2026-09-01T00:00:02.000Z", pan: "378282246310005", cvv: "1234", pin: "", cardholderName: "Alex Rivera" },
  { cardId: "card_c", nickname: "Groceries", brand: "mastercard", last4: "4444", expiryMonth: 8, expiryYear: 2028, issuingRegion: "GB", createdAt: "2026-09-01T00:00:03.000Z", pan: "5555555555554444", cvv: "321", pin: "", cardholderName: "Alex Rivera" },
  { cardId: "card_d", nickname: "", brand: "discover", last4: "1117", expiryMonth: 1, expiryYear: 2031, issuingRegion: "US", createdAt: "2026-09-01T00:00:04.000Z", pan: "6011111111111117", cvv: "456", pin: "", cardholderName: "Alex Rivera" },
];

declare global {
  interface Window {
    __walletScenario?: Scenario;
    __walletEvents?: string[];
    __walletRemount?: () => void;
  }
}

function scenario(): Scenario {
  return window.__walletScenario ?? {};
}

function record(event: string) {
  (window.__walletEvents ??= []).push(event);
}

let store: FixtureCard[] | null = null;
function cards(): FixtureCard[] {
  if (!store) {
    const count = scenario().cards ?? 3;
    store = Array.from({ length: count }, (_, index) => {
      const base = SYNTHETIC[index % SYNTHETIC.length]!;
      if (index < SYNTHETIC.length) return { ...base };
      return { ...base, cardId: `${base.cardId}_${index}`, nickname: `Card ${index + 1}` };
    });
  }
  if (scenario().networkCards && !store.some(card => card.cardId.startsWith("card_network_"))) store = ["visa", "mastercard", "amex", "discover", "diners", "jcb", "unionpay", "rupay", "mir", "elo", "verve", "other"].map(brand => ({ ...SYNTHETIC[0]!, cardId: `card_network_${brand}`, nickname: brand === "rupay" ? "RuPay" : brand, brand }));
  return store;
}

const wait = async () => {
  if (scenario().cardsPending) await new Promise<void>(resolve => window.addEventListener("wallet-fixture:cards-ready", () => resolve(), { once: true }));
  await new Promise(resolve => window.setTimeout(resolve, scenario().delayMs ?? 0));
};

function summaryOf(card: FixtureCard) {
  const { pan: _pan, cvv: _cvv, pin: _pin, cardholderName: _name, ...summary } = card;
  return summary;
}

export class WalletService {
  static async resolveCardArtwork() { return { match: "unknown", catalogVersion: "empty-1", network: "visa", variants: [] }; }
  static async supportedCardNetworks() { return ["visa", "mastercard", "amex", "discover", "rupay", "other"]; }
  static async resolveCardNetwork(_context: unknown, input: { selectedNetwork?: string }) { return { network: input.selectedNetwork || "visa", source: input.selectedNetwork ? "owner_selected" : "prefix", candidates: [] }; }

  static async listCardShareReceipts() { return []; }
  static isEnabled() {
    return true;
  }
  static async listCardSummaries() {
    await wait();
    if (scenario().error) throw new Error("Your cards could not be loaded.");
    return cards().map(summaryOf);
  }
  static async listCardPresentations() {
    await wait();
    if (scenario().error) throw new Error("Your cards could not be loaded.");
    return cards().map((card) => ({ summary: summaryOf(card), cardholderName: card.cardholderName }));
  }
  static async getCard({ cardId }: { cardId: string }) {
    record(`reveal:${cardId}`);
    const card = cards().find((entry) => entry.cardId === cardId);
    if (!card) return null;
    return {
      summary: summaryOf(card),
      secrets: { pan: card.pan, cvv: card.cvv, pin: card.pin, cardholderName: card.cardholderName },
    };
  }
  static async deleteCard({ cardId }: { cardId: string }) {
    record(`delete:${cardId}`);
    if (scenario().deletePending) await new Promise<void>(resolve => window.addEventListener("wallet-fixture:delete-ready", () => resolve(), { once: true }));
    store = cards().filter((card) => card.cardId !== cardId);
    bumpPkmInvalidationEpoch("fixture-owner", "wallet");
    record(`deleted:${cardId}`);
  }
  static async addCard({ card }: { card: {
    nickname: string; brand?: string; pan: string; cardholderName: string;
    cvv: string; pin?: string; expiryMonth: number; expiryYear: number; issuingRegion?: string;
  } }) {
    await new Promise(resolve => window.setTimeout(resolve, scenario().saveDelayMs ?? scenario().delayMs ?? 0));
    record("add");
    const saved: FixtureCard = {
      ...card,
      cardId: `card_saved_${cards().length + 1}`,
      brand: card.brand || "visa",
      last4: card.pan.slice(-4),
      issuingRegion: card.issuingRegion || "",
      pin: card.pin || "",
      createdAt: "2026-10-09T00:00:00.000Z",
    };
    cards().push(saved);
    bumpPkmInvalidationEpoch("fixture-owner", "wallet");
    return { cardId: saved.cardId, summary: summaryOf(saved), cardholderName: saved.cardholderName };
  }
  static matchesQuery(card: { nickname: string; brand: string; last4: string; issuingRegion: string }, query: string) {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [card.nickname, card.brand, card.last4, card.issuingRegion].some((value) =>
      String(value || "").toLowerCase().includes(q),
    );
  }
}

export class OneLocationService {
  static async listRecipientsPage() { return { items: [{ userId: "synthetic-recipient", publicPersonRef: "person-recipient", displayName: "Test Recipient", keyId: "recipient-key", publicKeyJwk: { kty: "EC" } }], hasMore: false, page: 1 }; }
}

export const findCardShareRecipients = () => OneLocationService.listRecipientsPage();
export const shareSavedCard = async () => { throw new Error("No delivery from the layout fixture."); };
export class CardRecipientKeyUnavailableError extends Error {
  constructor() { super("Ask each recipient to unlock their vault once before sharing card details."); }
}
// Keep the production share-service exports available without staging a delivery.
export const prepareTemporaryCardShares = async (
  _context: CardShareContext,
  _cardId: string,
  _personRefs: string[],
): Promise<Record<string, string>> => {
  if (scenario().cardRequest) { record("prepare-request-response"); return { "11111111-1111-4111-8111-111111111111": "synthetic-encrypted-response" }; }
  throw new Error("No delivery from the layout fixture.");
};
export const prepareSavedCardFile = async (context: CardShareContext, cardId: string, password: string) => {
  const saved = await WalletService.getCard({ cardId });
  if (!saved || !context.isCurrent()) throw new Error("Fixture card unavailable.");
  return createEncryptedCardFile({ ...saved.summary, pan: saved.secrets.pan, cardholderName: saved.secrets.cardholderName } as Parameters<typeof createEncryptedCardFile>[0], password);
};

// Secrets vault: the fixture never stages a Secrets card offer, so nothing is
// decrypted or filed. Inert, like the Wallet service, so the layout bundle
// never pulls in the PKM, cache and API stack behind the real service.
export class SecretsVaultService {
  static async revealSecret(): Promise<string | null> {
    record("secret-reveal");
    return null;
  }
  static async markFiled(): Promise<boolean> {
    record("secret-filed");
    return false;
  }
}

// next/navigation: search and page live in memory for the fixture.
const params = new URLSearchParams(scenario().cardRequest ? "card_request=33333333-3333-4333-8333-333333333333" : "");
let queryRevision = 0;
const queryListeners = new Set<() => void>();
const router = {
  replace: (href: string) => {
    record(`navigate:${href}`);
    const query = href.split("?")[1] ?? "";
    for (const key of [...params.keys()]) params.delete(key);
    new URLSearchParams(query).forEach((value, key) => params.set(key, value));
    queryRevision += 1; queryListeners.forEach(listener => listener());
  },
  push: () => undefined,
  prefetch: () => undefined,
};
export const useRouter = () => router;
export const usePathname = () => "/one/wallet";
export const useSearchParams = () => { React.useSyncExternalStore(callback => { queryListeners.add(callback); return () => { queryListeners.delete(callback); }; }, () => queryRevision); return params; };

// Auth and vault.
const user = { uid: "fixture-owner", displayName: "Alex Rivera", metadata: { creationTime: "2026-01-01T00:00:00Z" }, getIdToken: async () => "fixture-token" };
export const useEffectiveAvatarUrl = () => null;
export const useReferralStream = () => ({ connected: true });
export const useAuth = () => { publishValidatedAuthSessionOwner(user.uid); return { user, userId: user.uid, loading: false }; };
// Layout proof must never start real provider authentication.
export const AuthService = { reauthenticateIdentity: async () => { throw new Error("Identity verification is outside the layout fixture."); } };
export const useVault = () => ({
  vaultKey: scenario().locked ? null : "fixture-vault-key",
  isVaultUnlocked: !scenario().locked,
  vaultOwnerToken: scenario().locked ? null : "fixture-owner-token",
  getVaultOwnerToken: () => (scenario().locked ? null : "fixture-owner-token"),
});

// Unlock dialog: a visible stand-in that records the request.
export function VaultUnlockDialog({ open, title }: { open: boolean; title?: string }) {
  if (open) record("unlock-dialog");
  return open ? <div data-testid="fixture-vault-unlock" role="dialog" aria-label={title} /> : null;
}

export const trackEvent = () => undefined;
// The wallet fixture aliases the observability boundary so layout tests never
// initialize analytics adapters. Keep the API-service surface complete while
// recording no external events.
export const toDurationBucket = (durationMs: number) => {
  if (durationMs < 100) return "lt_100ms";
  if (durationMs < 300) return "100ms_300ms";
  if (durationMs < 1000) return "300ms_1s";
  if (durationMs < 3000) return "1s_3s";
  if (durationMs < 10000) return "3s_10s";
  return "gte_10s";
};
export const trackApiRequestCompleted = () => undefined;
export const NativeTestBeacon = () => null;

const sharedCardHistory: CardSharingHistoryItem = {
  id: "fixture-history-grant", cardId: "card_a", cardType: "payment",
  displayLabel: "Everyday •••• 4242", last4: "4242",
  senderName: "Alex Rivera", recipientName: "Sample recipient",
  createdAt: "2026-10-12T10:00:00Z", expiresAt: "2026-10-12T10:15:00Z",
  durationMinutes: 15, status: "active", trustedCircle: false,
  method: "standard_connection", verificationMethod: "identity_reauthentication",
  verifiedAt: null, revokedAt: null, lastAccessedAt: null, permittedFields: [],
  activity: [{ event: "SHARE_CREATED", at: "2026-10-12T10:00:00Z", actor: "owner", outcome: "recorded" }],
};
let sharedCardRevoked = false;
let profileQrRotated = false;
let referralQrRotated = false;

// The production Wallet Card service imports ApiService through the shared
// client. Keep that transport inert in this fixture so a layout test never
// initializes Firebase or performs a network request just to load an empty
// card state.
export const ApiService = {
  getDirectBackendUrl: () => "",
  apiFetch: async (requestPath: string, options?: { method?: string; body?: string }) => {
    if (requestPath.startsWith("/api/one/wallet/card-access/cards/") && (!options?.method || options.method === "GET") && scenario().sharingStatePending) {
      await new Promise<void>(resolve => window.addEventListener("wallet-fixture:sharing-ready", () => resolve(), { once: true }));
    }
    if (scenario().cardRequest && requestPath.startsWith("/api/one/wallet/card-access/requests/")) {
      return new Response(JSON.stringify({ id: "33333333-3333-4333-8333-333333333333", status: "pending", role: "owner", requesterPersonRef: "11111111-1111-4111-8111-111111111111", requesterName: "Test Recipient", ownerName: "Alex Rivera", createdAt: "2026-10-16T00:00:00Z", expiresAt: "2026-10-23T00:00:00Z" }), { headers: { "content-type": "application/json" } });
    }
    if (scenario().cardRequest && options?.method === "POST" && requestPath.endsWith("/grants")) record(`request-response:${options.body}`);
    if (options?.method === "POST" && (requestPath === "/api/one/wallet-card/rotate" || requestPath === "/api/one/referrals/rotate")) {
      record(`qr-revoke:${requestPath.includes("referrals") ? "referral" : "profile"}`);
      if (scenario().revokeFailure) return new Response(JSON.stringify({ detail: { code: "FIXTURE_REVOKE_FAILED" } }), { status: 500, headers: { "content-type": "application/json" } });
      if (requestPath.includes("referrals")) referralQrRotated = true;
      else profileQrRotated = true;
    }
    if (scenario().sharingHistory && requestPath === "/api/one/wallet/card-access/grants/fixture-history-grant" && options?.method === "DELETE") {
      record("sharing-revoke:fixture-history-grant");
      sharedCardRevoked = true;
      return new Response(JSON.stringify({ revoked: true }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    // Production profile/referral views keep their rendering; only network
    // responses are synthetic. No live profile, visitor, or payment is touched.
    const hasSharingHistory = scenario().sharingHistory;
    const received = requestPath.includes("direction=received");
    if (requestPath.startsWith("/api/one/wallet/card-access/history")) {
      // A delayed transport proves preloading and tab retention, not a fast mock.
      await new Promise(resolve => setTimeout(resolve, 300));
      record(`history-loaded:${received ? "received" : "outgoing"}`);
    }
    const history: CardSharingHistory = {
      items: hasSharingHistory ? [{ ...sharedCardHistory, id: received ? "fixture-received-grant" : sharedCardHistory.id, displayLabel: received ? "VISA •••• 4242" : sharedCardHistory.displayLabel, senderName: received ? "Example Sender" : sharedCardHistory.senderName, status: !received && sharedCardRevoked ? "revoked" : "active", revokedAt: !received && sharedCardRevoked ? "2026-10-12T10:02:00Z" : null }] : [],
      recipientCount: hasSharingHistory ? 1 : 0,
      hasMore: false, nextCursor: null, serverNow: "2026-10-12T10:02:00Z",
    };
    const payload = requestPath.startsWith("/api/one/wallet/card-access/history") ? history
      : requestPath.startsWith("/api/one/wallet/card-access/profile")
        ? { eligible: Boolean(scenario().profileShareEligible), cardId: scenario().profileShareEligible ? "profile_fixture" : null }
      : requestPath.startsWith("/api/one/wallet/card-access/connections") ? {
      items: [
        { personRef: "11111111-1111-4111-8111-111111111111", displayName: "Test Recipient", photoUrl: null, trusted: false },
        { personRef: "22222222-2222-4222-8222-222222222222", displayName: "Trusted Recipient", photoUrl: null, trusted: true },
      ], hasMore: false,
    } : requestPath.startsWith("/api/one/wallet/card-access/cards/") ? { eligible: true, grants: [] }
      : (requestPath.startsWith("/api/one/referrals/summary") || requestPath === "/api/one/referrals/rotate") ? {
      slug: referralQrRotated ? "fixture-referral-new" : "fixture-referral", link: `https://example.test/r/fixture-referral${referralQrRotated ? "-new" : ""}`,
      link_open_count: referralQrRotated ? 0 : 7, last_opened_at: referralQrRotated ? null : "2026-09-01T10:00:00Z",
      joined_count: 3, qualified_count: 2, in_progress_count: 1, under_review_count: 0,
      required_active_minutes: 15, new_users_only: true, referrals: [],
    } : requestPath.startsWith("/api/one/wallet-card/preview") ? {
      status: "active", card: { full_name: "Alex Rivera", email: "alex@example.com", phone: "+12025550123", summary: "A shared visitor profile." },
    } : requestPath.startsWith("/api/one/wallet-card") ? {
      card: {
        pass_serial: "fixture-wallet-0001", status: "active", share_token_version: profileQrRotated ? 2 : 1,
        card_payload: { full_name: "Alex Rivera", username: "alex.rivera", ...scenario().profile },
        display_name: "Alex Rivera", created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-09-01T10:00:00Z", scan_count: profileQrRotated ? 0 : 3,
        last_scanned_at: profileQrRotated ? null : "2026-09-01T09:00:00Z",
      },
      share_token: profileQrRotated ? "fixture-wallet-share-token-000002" : "fixture-wallet-share-token-000001", share_url: `https://example.test/c/fixture-wallet-share-token-00000${profileQrRotated ? "2" : "1"}`,
    } : {};
    return new Response(JSON.stringify(payload), {
      status: 200, headers: { "content-type": "application/json" },
    });
  },
};

export class ConsentCenterService {
  static async listEntries({ surface, page }: { surface: string; page: number }) {
    return { user_id: "fixture-owner", page, has_more: false, items: [{
      kind: surface === "pending" ? "incoming_request" : "active_grant", status: surface === "pending" ? "pending" : "active", action: "request", counterpart_type: "person",
      id: `fixture-${surface}`, request_id: `fixture-${surface}`,
      scope: surface === "pending" || scenario().walletWideDetails ? "attr.wallet.secrets.*" : "attr.wallet.summary.*",
      counterpart_label: surface === "pending" ? "Sample requester" : "Sample recipient",
      expires_at: "2030-01-01T00:00:00Z",
    }] };
  }
}

export const useConsentActions = () => ({ handleApprove: async () => record("approve"), handleDeny: async () => record("deny"), handleRevoke: async () => record("revoke") });

export class CacheSyncService { static onFeedChanged(userId: string) { record(`feed-changed:${userId}`); } }
