import { ApiError, apiJson } from "@/lib/services/api-client";
import { observeSpecialistChatTurn } from "@/lib/observability/product-activity-client";
import { oneChatKeyHeaders } from "@/lib/vault/one-chat-key";
import { ownerContentIsPrivate, privateAgentSpecialistTurn } from "@/lib/services/private-agent-specialist-chat";
import { type PkmSectionPreviewPresentation } from "@/lib/profile/pkm-section-preview";
import type { KycScopedExportPackage } from "@/lib/services/one-kyc-client-zk-service";
import {
  type EncryptedRecipientPrivateKey,
  type MarketplaceEncryptedEnvelope,
  type MarketplaceKeyBackup,
} from "@/lib/one-marketplace/encryption";

/** A durable Information Marketplace access request (migration 075). */
export interface MarketplaceRequest {
  id: string;
  ownerUserId?: string;
  buyerUserId?: string | null;
  buyerLabel?: string | null;
  domain?: string;
  scopeHandle?: string | null;
  sliceName: string;
  priceCents?: number;
  currency?: string;
  durationDays?: number;
  message?: string | null;
  status: "pending" | "approved" | "denied" | "expired";
  createdAt?: string;
  resolvedAt?: string | null;
  /** Set once a sealed slice envelope has been delivered (migration 079). */
  latestEnvelopeId?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * A buyer's published recipient "lock" (ECDH P-256 public key). The private half
 * never leaves the buyer's device; the seller fetches this at approve time to
 * seal a slice envelope for the buyer.
 */
export interface MarketplaceRecipient {
  userId: string;
  keyId: string;
  publicKeyJwk: JsonWebKey;
  algorithm: string;
  createdAt?: string | null;
}

/** One publishable slice suggested in a publish card. */
export interface PublishableSlice {
  label: string;
  domain: string;
  domainTitle?: string;
  scopeHandle?: string | null;
  suggestedPriceCents?: number;
  currency?: string;
}

/**
 * One listing in the cross-user Buyer directory. The owner's raw user id is never
 * sent — only a stable opaque `ownerRef`, the owner's public display name
 * (`ownerName`, so a buyer sees who published the slice), and an opaque
 * `listingId` the server maps back to the real owner when a request is filed.
 */
export interface AvailableListing {
  listingId: string;
  ownerRef: string;
  /** Public display name of the seller (falls back to `ownerRef` if unavailable). */
  ownerName?: string;
  domain: string;
  domainTitle: string;
  label: string;
  topLevelScopePath: string;
  attributeCount: number;
  /** The owner's published safe-summary preview — same detail shown on the owner side. */
  preview: PkmSectionPreviewPresentation | null;
  suggestedPriceCents: number;
  currency: string;
}

/** Inline "publish for offers?" card the agent can surface in chat. */
export interface PublishSlicesAction {
  type: "publish_slices";
  topic?: string | null;
  slices: PublishableSlice[];
}

/** Response shape of POST /api/one/information/chat (see InformationChatService). */
export interface InformationChatResponse {
  conversationId: string;
  response: string;
  isComplete: boolean;
  stateChanged: boolean;
  clientAction?: PublishSlicesAction;
}

function authHeaders(vaultOwnerToken: string): Record<string, string> {
  return { Authorization: `Bearer ${vaultOwnerToken}` };
}

function jsonAuthHeaders(vaultOwnerToken: string): Record<string, string> {
  return { ...authHeaders(vaultOwnerToken), "Content-Type": "application/json" };
}

/** One PKM detail referenced by a packet. Never a value. */
export interface PacketDetail {
  domain: string;
  scopeHandle: string;
  label: string;
}

/** An owner's named, priced bundle of PKM details (migration 264). */
export interface PkmPacket {
  id: string;
  kind: string;
  title: string;
  description?: string | null;
  contents: PacketDetail[];
  priceCents: number | null;
  creditCost: number | null;
  currency: string;
  forSale: boolean;
}

export interface PacketCatalogEntry {
  kind: string;
  title: string;
  description: string;
}

/** Owner payout readiness and earnings (hussh pays owners via Stripe Connect). */
export interface OwnerPayouts {
  account: { detailsSubmitted: boolean; payoutsEnabled: boolean } | null;
  earningsCents: { awaitingDelivery: number; due: number; paidOut: number };
  currency: string;
}

export type PacketWrite = Partial<
  Pick<PkmPacket, "kind" | "title" | "description" | "contents" | "priceCents" | "creditCost" | "forSale">
>;

/**
 * Client for the Information Marketplace: the conversational agent plus the
 * durable access-request inbox. Requests are real server-side records — approve/
 * deny happen server-side (from here, or via Agent One over A2A), and the chat's
 * `stateChanged` tells the page to refetch the inbox.
 */
export class OneMarketplaceService {
  /**
   * Publish this device's marketplace recipient public key so sellers can seal
   * delivered slices for this buyer. Idempotent: the server upserts on
   * (user_id, key_id). The private half is sent only sealed with the vault key.
   */
  static async registerRecipientKey(params: {
    vaultOwnerToken: string;
    keyId: string;
    publicKeyJwk: JsonWebKey;
    algorithm: string;
    encryptedPrivateKey?: EncryptedRecipientPrivateKey;
  }): Promise<MarketplaceRecipient> {
    const res = await apiJson<{ recipientKey: MarketplaceRecipient }>(
      "/api/one/marketplace/recipient-keys",
      {
        method: "POST",
        headers: jsonAuthHeaders(params.vaultOwnerToken),
        body: JSON.stringify({
          keyId: params.keyId,
          publicKeyJwk: params.publicKeyJwk,
          algorithm: params.algorithm,
          encryptedPrivateKey: params.encryptedPrivateKey,
        }),
      },
    );
    return res.recipientKey;
  }

  /** The caller's own shared key. `supported` is false on a server that cannot keep one yet. */
  static async getRecipientKeyBackup(vaultOwnerToken: string): Promise<{
    supported: boolean;
    backup: (MarketplaceRecipient & MarketplaceKeyBackup) | null;
  }> {
    try {
      const res = await apiJson<{ recipientKey: (MarketplaceRecipient & MarketplaceKeyBackup) | null }>(
        "/api/one/marketplace/recipient-keys",
        { headers: jsonAuthHeaders(vaultOwnerToken) },
      );
      return { supported: true, backup: res.recipientKey };
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
        return { supported: false, backup: null };
      }
      throw error;
    }
  }

  static async chat(params: {
    vaultOwnerToken: string;
    /** Unlocked vault key; only its derived chat key is sent (history is sealed with it). */
    vaultKey: string | null | undefined;
    message: string;
    conversationId?: string | null;
  }): Promise<InformationChatResponse> {
    // A private agent answers its own owner; the question never reaches the hub.
    if (await ownerContentIsPrivate()) {
      return privateAgentSpecialistTurn({ focus: "information", ...params });
    }
    const chatKeyHeaders = await oneChatKeyHeaders(params.vaultKey);
    return observeSpecialistChatTurn("chat:agent_personal_information", async () =>
      apiJson<InformationChatResponse>("/api/one/information/chat", {
        method: "POST",
        headers: {
          ...jsonAuthHeaders(params.vaultOwnerToken),
          ...chatKeyHeaders,
        },
        body: JSON.stringify({
          message: params.message,
          conversationId: params.conversationId ?? null,
        }),
      }),
    );
  }

  static async listRequests(params: {
    vaultOwnerToken: string;
    status?: string;
    /** `owner` (default) is the seller's inbox; `buyer` is the caller's own requests. */
    role?: "owner" | "buyer";
  }): Promise<MarketplaceRequest[]> {
    const query = new URLSearchParams();
    if (params.status) query.set("status", params.status);
    if (params.role) query.set("role", params.role);
    const qs = query.toString() ? `?${query.toString()}` : "";
    const res = await apiJson<{ requests: MarketplaceRequest[] }>(
      `/api/one/marketplace/requests${qs}`,
      { headers: jsonAuthHeaders(params.vaultOwnerToken) },
    );
    return res.requests ?? [];
  }

  /**
   * Owner-scoped: fetch the buyer's active recipient "lock" for one of the
   * owner's pending requests, so the seller can seal a slice envelope for them
   * at approve time. `recipientKey` is null when the buyer has not published one.
   */
  static async getRequestRecipientKey(params: {
    vaultOwnerToken: string;
    requestId: string;
  }): Promise<{ request: MarketplaceRequest; recipientKey: MarketplaceRecipient | null }> {
    return apiJson<{ request: MarketplaceRequest; recipientKey: MarketplaceRecipient | null }>(
      `/api/one/marketplace/requests/${encodeURIComponent(params.requestId)}/recipient-key`,
      { headers: jsonAuthHeaders(params.vaultOwnerToken) },
    );
  }

  /**
   * Buyer-scoped: fetch the latest sealed envelope delivered for one of the
   * caller's own requests. Ciphertext only — decrypt on-device with the
   * IndexedDB private key. `envelope` is null when nothing has been delivered.
   */
  static async getDelivery(params: {
    vaultOwnerToken: string;
    requestId: string;
  }): Promise<{ request: MarketplaceRequest; envelope: MarketplaceEncryptedEnvelope | null; encryptedExport?: KycScopedExportPackage | null }> {
    return apiJson<{ request: MarketplaceRequest; envelope: MarketplaceEncryptedEnvelope | null; encryptedExport?: KycScopedExportPackage | null }>(
      `/api/one/marketplace/requests/${encodeURIComponent(params.requestId)}/delivery`,
      { headers: jsonAuthHeaders(params.vaultOwnerToken) },
    );
  }

  /** Anonymized directory of other users' published slices (Buyer tab). */
  static async listAvailable(params: {
    vaultOwnerToken: string;
  }): Promise<AvailableListing[]> {
    const res = await apiJson<{ listings: AvailableListing[] }>(
      "/api/one/marketplace/available",
      { headers: jsonAuthHeaders(params.vaultOwnerToken) },
    );
    return res.listings ?? [];
  }

  /** File a real cross-account access request against a listing's true owner. */
  static async requestListing(params: {
    vaultOwnerToken: string;
    listingId: string;
    durationSeconds?: number;
    purpose?: string;
    connectorKeyId?: string;
    idempotencyKey?: string;
  }): Promise<MarketplaceRequest> {
    const res = await apiJson<{ request: MarketplaceRequest }>(
      `/api/one/marketplace/available/${encodeURIComponent(params.listingId)}/request`,
      { method: "POST", headers: jsonAuthHeaders(params.vaultOwnerToken),
        body: params.durationSeconds === undefined ? undefined : JSON.stringify({ duration_seconds: params.durationSeconds, purpose: params.purpose,
          connector_key_id: params.connectorKeyId, idempotency_key: params.idempotencyKey }),
      },
    );
    return res.request;
  }

  static async createRequest(params: {
    vaultOwnerToken: string;
    sliceName: string;
    domain: string;
    scopeHandle?: string | null;
    buyerLabel?: string;
    priceCents?: number;
    currency?: string;
    durationDays?: number;
    message?: string;
  }): Promise<MarketplaceRequest> {
    const res = await apiJson<{ request: MarketplaceRequest }>(
      "/api/one/marketplace/requests",
      {
        method: "POST",
        headers: jsonAuthHeaders(params.vaultOwnerToken),
        body: JSON.stringify({
          sliceName: params.sliceName,
          domain: params.domain,
          scopeHandle: params.scopeHandle ?? null,
          buyerLabel: params.buyerLabel ?? null,
          priceCents: params.priceCents ?? 0,
          currency: params.currency ?? "USD",
          durationDays: params.durationDays ?? 30,
          message: params.message ?? null,
        }),
      },
    );
    return res.request;
  }

  /**
   * Approve a request. When `envelope` is supplied the seller has already sealed
   * the slice against the buyer's recipient key on-device, so only ciphertext is
   * posted (blind relay) and the server stores it for buyer pickup.
   */
  static async approveRequest(params: {
    vaultOwnerToken: string;
    requestId: string;
    envelope?: MarketplaceEncryptedEnvelope | null;
  }): Promise<void> {
    await apiJson(
      `/api/one/marketplace/requests/${encodeURIComponent(params.requestId)}/approve`,
      {
        method: "POST",
        headers: jsonAuthHeaders(params.vaultOwnerToken),
        body: JSON.stringify({ envelope: params.envelope ?? null }),
      },
    );
  }

  /**
   * Deliver a sealed slice for an ALREADY-approved request (agent-approval
   * fulfilment). The seller's device seals on-device, then posts ciphertext here;
   * the server attaches it without changing status. Used by the delivery sweep to
   * complete approvals an agent (A2A / chat) made with no browser to seal.
   */
  static async deliverRequest(params: {
    vaultOwnerToken: string;
    requestId: string;
    envelope: MarketplaceEncryptedEnvelope;
  }): Promise<void> {
    await apiJson(
      `/api/one/marketplace/requests/${encodeURIComponent(params.requestId)}/deliver`,
      {
        method: "POST",
        headers: jsonAuthHeaders(params.vaultOwnerToken),
        body: JSON.stringify({ envelope: params.envelope }),
      },
    );
  }

  static async denyRequest(params: {
    vaultOwnerToken: string;
    requestId: string;
  }): Promise<void> {
    await apiJson(
      `/api/one/marketplace/requests/${encodeURIComponent(params.requestId)}/deny`,
      { method: "POST", headers: jsonAuthHeaders(params.vaultOwnerToken) },
    );
  }

  /**
   * Revoke a previously approved request (owner-scoped): withdraws the buyer's
   * access and deletes any delivered ciphertext server-side.
   */
  static async revokeRequest(params: {
    vaultOwnerToken: string;
    requestId: string;
  }): Promise<void> {
    await apiJson(
      `/api/one/marketplace/requests/${encodeURIComponent(params.requestId)}/revoke`,
      { method: "POST", headers: jsonAuthHeaders(params.vaultOwnerToken) },
    );
  }

  /** The owner's packets plus the standard catalogue. */
  static async listPackets(params: {
    vaultOwnerToken: string;
  }): Promise<{ packets: PkmPacket[]; catalog: PacketCatalogEntry[] }> {
    return apiJson("/api/one/packets", { headers: jsonAuthHeaders(params.vaultOwnerToken) });
  }

  static async createPacket(params: {
    vaultOwnerToken: string;
    packet: PacketWrite;
  }): Promise<{ packet: PkmPacket }> {
    return apiJson("/api/one/packets", {
      method: "POST",
      headers: jsonAuthHeaders(params.vaultOwnerToken),
      body: JSON.stringify(params.packet),
    });
  }

  static async updatePacket(params: {
    vaultOwnerToken: string;
    packetId: string;
    patch: PacketWrite;
  }): Promise<{ packet: PkmPacket }> {
    return apiJson(`/api/one/packets/${encodeURIComponent(params.packetId)}`, {
      method: "PATCH",
      headers: jsonAuthHeaders(params.vaultOwnerToken),
      body: JSON.stringify(params.patch),
    });
  }

  static async deletePacket(params: { vaultOwnerToken: string; packetId: string }): Promise<void> {
    await apiJson(`/api/one/packets/${encodeURIComponent(params.packetId)}`, {
      method: "DELETE",
      headers: authHeaders(params.vaultOwnerToken),
    });
  }

  static async getPayouts(params: { vaultOwnerToken: string }): Promise<OwnerPayouts> {
    return apiJson("/api/one/payouts", { headers: authHeaders(params.vaultOwnerToken) });
  }

  /** Stripe-hosted Express onboarding URL for the owner's payout account. */
  static async startPayoutOnboarding(params: { vaultOwnerToken: string }): Promise<{ url: string }> {
    return apiJson("/api/one/payouts/onboard", {
      method: "POST",
      headers: authHeaders(params.vaultOwnerToken),
    });
  }
}
