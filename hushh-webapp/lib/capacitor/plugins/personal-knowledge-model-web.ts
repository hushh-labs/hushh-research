/**
 * Personal Knowledge Model web implementation.
 *
 * Web fallback for the supported PKM proxy surface.
 */

import type { LocationFinalizeWire } from "@/lib/one-location/pkm-finalize-authorization";
import type { KycReplyAuthorizationV1 } from "@/lib/personal-knowledge-model/mutation-plan";
import { WebPlugin } from "@capacitor/core";
import type { HushhPersonalKnowledgeModelPlugin } from "@/lib/capacitor/personal-knowledge-model";

export class HushhPersonalKnowledgeModelWeb
  extends WebPlugin
  implements HushhPersonalKnowledgeModelPlugin
{
  private async getAuthHeader(overrideToken?: string): Promise<string> {
    return overrideToken ? `Bearer ${overrideToken}` : "";
  }

  private async getJsonHeaders(
    overrideToken?: string
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const authHeader = await this.getAuthHeader(overrideToken);
    if (authHeader) {
      headers.Authorization = authHeader;
    }
    return headers;
  }

  private async readJsonResponse(
    response: Response,
    errorMessage: string
  ): Promise<Record<string, unknown>> {
    if (!response.ok) {
      throw new Error(`${errorMessage}: ${response.status}`);
    }
    return response.json();
  }

  async getIndex(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const response = await fetch(`/api/pkm/index/${options.userId}`, {
      headers: {
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
    });
    return this.readJsonResponse(response, "Failed to get PKM index");
  }

  async getAttributes(options: {
    userId: string;
    domain?: string;
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (options.domain) {
      params.set("domain", options.domain);
    }
    const response = await fetch(
      `/api/pkm/attributes/${options.userId}${params.toString() ? `?${params}` : ""}`,
      {
        headers: {
          Authorization: await this.getAuthHeader(options.vaultOwnerToken),
        },
      }
    );
    return this.readJsonResponse(response, "Failed to get PKM attributes");
  }

  async storeAttribute(options: {
    userId: string;
    domain?: string;
    attributeKey?: string;
    ciphertext?: string;
    iv?: string;
    tag?: string;
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const response = await fetch("/api/pkm/attributes", {
      method: "POST",
      headers: await this.getJsonHeaders(options.vaultOwnerToken),
      body: JSON.stringify({
        user_id: options.userId,
        domain: options.domain,
        attribute_key: options.attributeKey,
        ciphertext: options.ciphertext,
        iv: options.iv,
        tag: options.tag,
      }),
    });
    return this.readJsonResponse(response, "Failed to store PKM attribute");
  }

  async deleteAttribute(options: {
    userId: string;
    domain?: string;
    attributeKey?: string;
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    if (!options.domain || !options.attributeKey) {
      throw new Error("domain and attributeKey are required");
    }

    const response = await fetch(
      `/api/pkm/attributes/${options.userId}/${options.domain}/${options.attributeKey}`,
      {
        method: "DELETE",
        headers: {
          Authorization: await this.getAuthHeader(options.vaultOwnerToken),
        },
      }
    );
    return this.readJsonResponse(response, "Failed to delete PKM attribute");
  }

  async getMetadata(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<{
    userId: string;
    domains: Array<{
      key: string;
      displayName: string;
      icon: string;
      color: string;
      attributeCount: number;
      summary: Record<string, unknown>;
      availableScopes: string[];
      lastUpdated: string | null;
      readableSummary?: string | null;
      readableHighlights?: string[];
      readableUpdatedAt?: string | null;
      readableSourceLabel?: string | null;
      domainContractVersion?: number;
      readableSummaryVersion?: number;
      upgradedAt?: string | null;
    }>;
    totalAttributes: number;
    modelCompleteness: number;
    modelVersion?: number;
    targetModelVersion?: number;
    upgradeStatus?: string;
    upgradableDomains?: Array<{
      domain: string;
      currentDomainContractVersion?: number;
      targetDomainContractVersion?: number;
      currentReadableSummaryVersion?: number;
      targetReadableSummaryVersion?: number;
      upgradedAt?: string | null;
      needsUpgrade?: boolean;
    }>;
    lastUpgradedAt?: string | null;
    suggestedDomains: string[];
    lastUpdated: string | null;
  }> {
    const response = await fetch(`/api/pkm/metadata/${options.userId}`, {
      headers: {
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to get metadata: ${response.status}`);
    }

    const data = await response.json();

    return {
      userId: data.user_id,
      domains: (data.domains || []).map((d: Record<string, unknown>) => ({
        key: (d.domain_key || d.key) as string,
        displayName: (d.display_name || d.displayName) as string,
        icon: (d.icon_name || d.icon) as string,
        color: (d.color_hex || d.color) as string,
        attributeCount: (d.attribute_count || d.attributeCount) as number,
        summary: (d.summary || {}) as Record<string, unknown>,
        availableScopes: (d.available_scopes || []) as string[],
        lastUpdated: (d.last_updated || null) as string | null,
        readableSummary: (d.readable_summary || null) as string | null,
        readableHighlights: Array.isArray(d.readable_highlights)
          ? (d.readable_highlights as string[])
          : [],
        readableUpdatedAt: (d.readable_updated_at || null) as string | null,
        readableSourceLabel: (d.readable_source_label || null) as string | null,
        domainContractVersion: Number(d.domain_contract_version || 0) || undefined,
        readableSummaryVersion: Number(d.readable_summary_version || 0) || undefined,
        upgradedAt: (d.upgraded_at || null) as string | null,
      })),
      totalAttributes: data.total_attributes || 0,
      modelCompleteness: data.model_completeness || 0,
      modelVersion: Number(data.model_version || 0) || undefined,
      targetModelVersion: Number(data.target_model_version || 0) || undefined,
      upgradeStatus:
        typeof data.upgrade_status === "string" ? data.upgrade_status : undefined,
      upgradableDomains: Array.isArray(data.upgradable_domains)
        ? (data.upgradable_domains as Record<string, unknown>[]).map((domain) => ({
            domain: String(domain.domain || ""),
            currentDomainContractVersion:
              Number(domain.current_domain_contract_version || 0) || undefined,
            targetDomainContractVersion:
              Number(domain.target_domain_contract_version || 0) || undefined,
            currentReadableSummaryVersion:
              Number(domain.current_readable_summary_version || 0) || undefined,
            targetReadableSummaryVersion:
              Number(domain.target_readable_summary_version || 0) || undefined,
            upgradedAt:
              typeof domain.upgraded_at === "string" ? domain.upgraded_at : null,
            needsUpgrade: Boolean(domain.needs_upgrade),
          }))
        : [],
      lastUpgradedAt:
        typeof data.last_upgraded_at === "string" ? data.last_upgraded_at : null,
      suggestedDomains: data.suggested_domains || [],
      lastUpdated: data.last_updated,
    };
  }

  async getAvailableScopes(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<{
    userId: string;
    availableDomains: Array<{
      domain: string;
      displayName: string;
      scopes: string[];
    }>;
    allScopes: string[];
    wildcardScopes: string[];
    scopeEntries?: Array<Record<string, unknown>>;
  }> {
    const response = await fetch(`/api/pkm/scopes/${options.userId}`, {
      headers: {
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to get scopes: ${response.status}`);
    }

    const data = await response.json();
    const rawScopes: string[] = Array.isArray(data.scopes)
      ? data.scopes
      : Array.isArray(data.all_scopes)
        ? data.all_scopes
        : [];
    const groupedDomains = new Map<string, string[]>();
    for (const scope of rawScopes) {
      const match = /^attr\.([a-zA-Z0-9_]+)/.exec(scope);
      if (!match) continue;
      const domain = match[1] ?? "";
      if (!domain) continue;
      const existing = groupedDomains.get(domain) || [];
      existing.push(scope);
      groupedDomains.set(domain, existing);
    }

    return {
      userId: data.user_id,
      availableDomains:
        data.available_domains ||
        [...groupedDomains.entries()].map(([domain, scopes]) => ({
          domain,
          displayName: domain.replace(/_/g, " ").replace(/\b\w/g, (m) => m.toUpperCase()),
          scopes,
        })),
      allScopes: rawScopes,
      wildcardScopes:
        data.wildcard_scopes ||
        rawScopes.filter(
          (scope) => scope === "pkm.read" || scope.endsWith(".*")
        ),
      scopeEntries: Array.isArray(data.scope_entries) ? data.scope_entries : undefined,
    };
  }

  async getInitialChatState(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const response = await fetch(`/api/finance/chat/initial-state/${options.userId}`, {
      headers: {
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
    });
    return this.readJsonResponse(response, "Failed to get initial chat state");
  }

  async importPortfolio(options: {
    userId: string;
    fileData?: string;
    fileName?: string;
    fileBase64?: string;
    mimeType?: string;
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const fileBase64 = options.fileBase64 || options.fileData;
    if (!fileBase64) {
      throw new Error("fileBase64 or fileData is required");
    }

    const binaryString = atob(fileBase64);
    const bytes = new Uint8Array(binaryString.length);
    for (let index = 0; index < binaryString.length; index += 1) {
      bytes[index] = binaryString.charCodeAt(index);
    }

    const mimeType = options.mimeType || "text/csv";
    const fileName = options.fileName || "portfolio.csv";
    const blob = new Blob([bytes], { type: mimeType });
    const file = new File([blob], fileName, { type: mimeType });
    const formData = new FormData();
    formData.append("file", file);
    formData.append("user_id", options.userId);

    const response = await fetch("/api/finance/portfolio/import", {
      method: "POST",
      headers: {
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
      body: formData,
    });
    return this.readJsonResponse(response, "Failed to import portfolio");
  }

  async listDomains(options: {
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const response = await fetch("/api/pkm/domains", {
      headers: {
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
    });
    return this.readJsonResponse(response, "Failed to list PKM domains");
  }

  async getUserDomains(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const response = await fetch(`/api/pkm/domains/${options.userId}`, {
      headers: {
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
    });
    return this.readJsonResponse(response, "Failed to get user PKM domains");
  }

  async getPortfolio(options: {
    userId: string;
    portfolioName?: string;
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const params = new URLSearchParams({
      portfolio_name: options.portfolioName || "Main Portfolio",
    });
    const response = await fetch(
      `/api/pkm/portfolio/${options.userId}?${params.toString()}`,
      {
        headers: {
          Authorization: await this.getAuthHeader(options.vaultOwnerToken),
        },
      }
    );
    return this.readJsonResponse(response, "Failed to get PKM portfolio");
  }

  async listPortfolios(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const response = await fetch(`/api/pkm/portfolios/${options.userId}`, {
      headers: {
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
    });
    return this.readJsonResponse(response, "Failed to list PKM portfolios");
  }

  async getEncryptedData(options: {
    userId: string;
    vaultOwnerToken?: string;
  }): Promise<{
    ciphertext: string;
    iv: string;
    tag: string;
    algorithm?: string;
    data_version?: number;
    updated_at?: string;
  }> {
    const response = await fetch(`/api/pkm/data/${options.userId}`, {
      headers: {
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to get encrypted data: ${response.status}`);
    }

    return response.json();
  }

  async storeDomainData(options: {
    userId: string;
    domain: string;
    encryptedBlob: {
      ciphertext: string;
      iv: string;
      tag: string;
      algorithm?: string;
      segments?: Record<
        string,
        {
          ciphertext: string;
          iv: string;
          tag: string;
          algorithm?: string;
        }
      >;
    };
    summary: Record<string, unknown>;
    structureDecision?: Record<string, unknown>;
    manifest?: Record<string, unknown>;
    writeProjections?: Array<{
      projectionType: string;
      projectionVersion?: number;
      payload: Record<string, unknown>;
    }>;
    expectedDataVersion?: number;
    upgradeContext?: {
      schemaVersion: "pkm_upgrade_claim.v1";
      claimId: string;
      commitId: string;
      ownerUserId: string;
      runId: string;
      domain: string;
      sourceContentRevision: number;
      sourceManifestRevision: number;
      targetDomainContractVersion: number;
      targetReadableSummaryVersion: number;
      targetPkmContractVersion: string;
      targetReadableProjectionVersion: string;
      expiresAt: string;
      mode: "real";
    };
    preservationReceipt?: {
      schemaVersion: "pkm_preservation_receipt.v1";
      totalSourceOccurrences: number;
      preserved: number;
      moved: number;
      equalValueDeduplicated: number;
      quarantined: number;
      rejected: number;
      complete: boolean;
    };
    mutationPlan?: Record<string, unknown>;
    locationFinalizeAuthorization?: LocationFinalizeWire;
    kycReplyAuthorization?: KycReplyAuthorizationV1;
    vaultOwnerToken?: string;
  }): Promise<{
    success: boolean;
    idempotentReplay?: boolean;
    conflict?: boolean;
    message?: string;
    dataVersion?: number;
    updatedAt?: string;
    manifestRevision?: number;
    commitId?: string;
    locationRunRevision?: number;
    locationPlaceReceiptId?: string;
    archivedRevisionId?: string;
    preservationReceipt?: {
      schemaVersion: "pkm_preservation_receipt.v1";
      totalSourceOccurrences: number;
      preserved: number;
      moved: number;
      equalValueDeduplicated: number;
      quarantined: number;
      rejected: number;
      complete: boolean;
    };
  }> {
    const response = await fetch("/api/pkm/store-domain", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: await this.getAuthHeader(options.vaultOwnerToken),
      },
      body: JSON.stringify({
        user_id: options.userId,
        domain: options.domain,
        encrypted_blob: {
          ciphertext: options.encryptedBlob.ciphertext,
          iv: options.encryptedBlob.iv,
          tag: options.encryptedBlob.tag,
          algorithm: options.encryptedBlob.algorithm || "aes-256-gcm",
          segments: options.encryptedBlob.segments || {},
        },
        summary: options.summary,
        structure_decision: options.structureDecision,
        mutation_plan: options.mutationPlan,
        location_finalize_authorization: options.locationFinalizeAuthorization,
        kyc_reply_authorization: options.kycReplyAuthorization,
        manifest: options.manifest,
        write_projections: (options.writeProjections || []).map((projection) => ({
          projection_type: projection.projectionType,
          projection_version: projection.projectionVersion || 1,
          payload: projection.payload,
        })),
        expected_data_version:
          Number.isFinite(options.expectedDataVersion) && options.expectedDataVersion !== undefined
            ? Math.max(0, Number(options.expectedDataVersion))
            : undefined,
        upgrade_claim: options.upgradeContext
          ? {
              schema_version: options.upgradeContext.schemaVersion,
              claim_id: options.upgradeContext.claimId,
              commit_id: options.upgradeContext.commitId,
              owner_user_id: options.upgradeContext.ownerUserId,
              run_id: options.upgradeContext.runId,
              domain: options.upgradeContext.domain,
              source_content_revision: options.upgradeContext.sourceContentRevision,
              source_manifest_revision: options.upgradeContext.sourceManifestRevision,
              target_domain_contract_version:
                options.upgradeContext.targetDomainContractVersion,
              target_readable_summary_version:
                options.upgradeContext.targetReadableSummaryVersion,
              target_pkm_contract_version: options.upgradeContext.targetPkmContractVersion,
              target_readable_projection_version:
                options.upgradeContext.targetReadableProjectionVersion,
              expires_at: options.upgradeContext.expiresAt,
              mode: options.upgradeContext.mode,
            }
          : undefined,
        preservation_receipt: options.preservationReceipt
          ? {
              schema_version: options.preservationReceipt.schemaVersion,
              total_source_occurrences: options.preservationReceipt.totalSourceOccurrences,
              preserved: options.preservationReceipt.preserved,
              moved: options.preservationReceipt.moved,
              equal_value_deduplicated:
                options.preservationReceipt.equalValueDeduplicated,
              quarantined: options.preservationReceipt.quarantined,
              rejected: options.preservationReceipt.rejected,
              complete: options.preservationReceipt.complete,
            }
          : undefined,
      }),
    });

    if (!response.ok) {
      if (response.status === 409) {
        const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        const detail =
          payload.detail && typeof payload.detail === "object"
            ? (payload.detail as Record<string, unknown>)
            : {};
        return {
          success: false,
          conflict: true,
          message:
            typeof detail.message === "string" ? detail.message : "PKM version conflict.",
          dataVersion:
            typeof detail.current_data_version === "number"
              ? detail.current_data_version
              : undefined,
          updatedAt:
            typeof detail.updated_at === "string" ? detail.updated_at : undefined,
        };
      }
      throw new Error(`Failed to store domain data: ${response.status}`);
    }

    const data = (await response.json()) as Record<string, unknown>;
    return {
      success: data.success !== false,
      idempotentReplay: data.idempotent_replay === true,
      conflict: data.conflict === true,
      message: typeof data.message === "string" ? data.message : undefined,
      dataVersion: typeof data.data_version === "number" ? data.data_version : undefined,
      updatedAt: typeof data.updated_at === "string" ? data.updated_at : undefined,
      manifestRevision:
        typeof data.manifest_revision === "number" ? data.manifest_revision : undefined,
      commitId: typeof data.commit_id === "string" ? data.commit_id : undefined,
      locationRunRevision: typeof data.location_run_revision === "number" ? data.location_run_revision : undefined,
      locationPlaceReceiptId: typeof data.location_place_receipt_id === "string" ? data.location_place_receipt_id : undefined,
      archivedRevisionId:
        typeof data.archived_revision_id === "string" ? data.archived_revision_id : undefined,
      preservationReceipt:
        data.preservation_receipt && typeof data.preservation_receipt === "object"
          ? {
              schemaVersion: "pkm_preservation_receipt.v1",
              totalSourceOccurrences: Number(
                (data.preservation_receipt as Record<string, unknown>)
                  .total_source_occurrences || 0
              ),
              preserved: Number(
                (data.preservation_receipt as Record<string, unknown>).preserved || 0
              ),
              moved: Number((data.preservation_receipt as Record<string, unknown>).moved || 0),
              equalValueDeduplicated: Number(
                (data.preservation_receipt as Record<string, unknown>)
                  .equal_value_deduplicated || 0
              ),
              quarantined: Number(
                (data.preservation_receipt as Record<string, unknown>).quarantined || 0
              ),
              rejected: Number(
                (data.preservation_receipt as Record<string, unknown>).rejected || 0
              ),
              complete:
                (data.preservation_receipt as Record<string, unknown>).complete === true,
            }
          : undefined,
    };
  }

  async getDomainData(options: {
    userId: string;
    domain: string;
    segmentIds?: string[];
    vaultOwnerToken?: string;
  }): Promise<{
    encrypted_blob?: {
      ciphertext: string;
      iv: string;
      tag: string;
      algorithm?: string;
      segments?: Record<
        string,
        {
          ciphertext: string;
          iv: string;
          tag: string;
          algorithm?: string;
        }
      >;
    };
    storage_mode?: string;
    data_version?: number;
    updated_at?: string;
    manifest_revision?: number;
    segment_ids?: string[];
  }> {
    const params = new URLSearchParams();
    for (const segmentId of options.segmentIds || []) {
      if (segmentId) {
        params.append("segment_ids", segmentId);
      }
    }
    const response = await fetch(
      `/api/pkm/domain-data/${options.userId}/${options.domain}${
        params.toString() ? `?${params.toString()}` : ""
      }`,
      {
        headers: {
          Authorization: await this.getAuthHeader(options.vaultOwnerToken),
        },
      }
    );

    if (!response.ok) {
      throw new Error(`Failed to get domain data: ${response.status}`);
    }

    return response.json();
  }

  async getDomainSnapshot(options: {
    userId: string;
    domain: string;
    segmentIds?: string[];
    vaultOwnerToken?: string;
  }): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    for (const segmentId of options.segmentIds || []) {
      if (segmentId.trim()) params.append("segment_ids", segmentId.trim());
    }
    const query = params.size ? `?${params.toString()}` : "";
    const response = await fetch(
      `/api/pkm/domain-snapshot/${encodeURIComponent(options.userId)}/${encodeURIComponent(options.domain)}${query}`,
      {
        headers: {
          Authorization: await this.getAuthHeader(options.vaultOwnerToken),
        },
        cache: "no-store",
      }
    );
    if (!response.ok) {
      throw new Error(`HTTP Error ${response.status}: PKM domain snapshot request failed`);
    }
    return (await response.json()) as Record<string, unknown>;
  }

  async clearDomain(options: {
    userId: string;
    domain: string;
    vaultOwnerToken?: string;
  }): Promise<{ success: boolean }> {
    const response = await fetch(
      `/api/pkm/domain-data/${options.userId}/${options.domain}`,
      {
        method: "DELETE",
        headers: {
          Authorization: await this.getAuthHeader(options.vaultOwnerToken),
        },
      }
    );

    return { success: response.ok };
  }
}
