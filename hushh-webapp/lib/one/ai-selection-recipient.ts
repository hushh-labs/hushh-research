/**
 * Resolve the agent's sealing key from the hub-signed pod binding, then seal.
 *
 * The binding (`pod_binding_v1`) is the record the app already trusts for
 * owner-direct admission: Ed25519-signed by the hub and verified here with the
 * same `verifyHubSignature` admission uses. It must name exactly the pod this
 * request is addressed to (owner, HusshID, pod key id, url, environment and
 * this app's subject), so a re-pointed or re-keyed pod is refused rather than
 * handed the person's provider key. When the cached GET binding is missing,
 * expired, or stale against the pinned endpoint, refresh it once via POST
 * before evaluating cryptographic identity and pod custody.
 */
import { readJson, verifyHubSignature } from "@/lib/services/owner-pod-crypto";
import { isOwnerCloudTarget, isPrivatePodBinding } from "./owner-cloud";
import type { OwnerPodTransport, PinnedEndpoint, PodSessionRecord } from "@/lib/services/owner-pod-endpoint";
import { normalizeAiSelection, sealAiSelection, type AiSelectionRecipient } from "./ai-selection-seal";

export type AiSelectionSealContext = {
  userId: string;
  endpoint: PinnedEndpoint;
  session: PodSessionRecord;
  transport: OwnerPodTransport;
};

export type PodCustodyMode =
  | "owner_cloud_only"
  | "private_pod_or_sandbox"
  | "uat_ace_sandbox_only";

export type PodBindingAuthority = {
  requiredScope: string;
  custody: PodCustodyMode;
  connectorId?: string;
};

function bindingMatchesPinnedEndpoint(
  binding: Record<string, unknown>,
  userId: string,
  endpoint: PinnedEndpoint,
  session: PodSessionRecord,
  now: number,
): boolean {
  return (
    binding.kind === "pod_binding_v1" &&
    binding.user_id === userId &&
    binding.hushh_id === endpoint.hushhId &&
    binding.pod_key_id === endpoint.podKeyId &&
    binding.url === endpoint.url &&
    binding.environment === endpoint.environment &&
    binding.subject_id === session.subjectId &&
    typeof binding.pod_public_key === "string" &&
    Boolean(binding.pod_public_key) &&
    Number.isInteger(binding.expires_at_ms) &&
    Number(binding.expires_at_ms) > now
  );
}

function bindingNeedsRefresh(
  binding: Record<string, unknown> | undefined,
  endpoint: PinnedEndpoint,
  now: number,
): boolean {
  if (!binding || typeof binding !== "object") return true;
  return (
    binding.pod_key_id !== endpoint.podKeyId ||
    binding.url !== endpoint.url ||
    !Number.isInteger(binding.expires_at_ms) ||
    Number(binding.expires_at_ms) <= now
  );
}

function bindingSatisfiesCustody(
  binding: Record<string, unknown>,
  custody: PodCustodyMode,
): boolean {
  switch (custody) {
    case "private_pod_or_sandbox":
      return (
        (binding.deployment_target === "ace" || isOwnerCloudTarget(binding.deployment_target)) &&
        isPrivatePodBinding(binding)
      );
    case "uat_ace_sandbox_only":
      return (
        binding.environment === "uat" &&
        binding.deployment_target === "ace" &&
        isPrivatePodBinding(binding)
      );
    case "owner_cloud_only":
      return isOwnerCloudTarget(binding.deployment_target);
  }
}

export async function agentRecipientFromBinding(
  { userId, endpoint, session, transport }: AiSelectionSealContext,
  authority?: PodBindingAuthority,
): Promise<AiSelectionRecipient> {
  const path = `/api/account/trusted-devices/${encodeURIComponent(session.subjectId)}/pod-binding`;
  const now = (transport.now ?? Date.now)();
  let response = await transport.hub(path, { method: "GET", cache: "no-store" });
  let body = response.ok ? await readJson(response) : {};
  let binding = body.binding as Record<string, unknown> | undefined;

  if (response.status === 404 || (response.ok && bindingNeedsRefresh(binding, endpoint, now))) {
    const refreshed = await transport.hub(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ puppyInference: false }),
    });
    if (refreshed.ok) {
      response = refreshed;
      body = await readJson(refreshed);
      binding = body.binding as Record<string, unknown> | undefined;
    } else if (!response.ok) {
      response = refreshed;
    }
  }

  if (!response.ok) throw new Error("AGENT_KEY_UNAVAILABLE");
  const signature = String(body.signature ?? "");
  if (!binding || typeof binding !== "object" || !signature) {
    throw new Error("AGENT_KEY_UNAVAILABLE");
  }
  await verifyHubSignature(binding, signature, transport);
  const verifiedNow = (transport.now ?? Date.now)();
  if (!bindingMatchesPinnedEndpoint(binding, userId, endpoint, session, verifiedNow)) {
    throw new Error("AGENT_KEY_MISMATCH");
  }
  if (authority) {
    const hasAppAuthority =
      binding.role === "app" &&
      binding.subject_kind === "app" &&
      Array.isArray(binding.scopes) &&
      binding.scopes.includes(authority.requiredScope);
    if (!hasAppAuthority) {
      throw new Error("OWNER_SESSION_REQUIRED");
    }
    if (!bindingSatisfiesCustody(binding, authority.custody)) {
      throw new Error(
        authority.connectorId === "contacts"
          ? "CONTACTS_OWNER_CLOUD_ONLY"
          : "CONNECTOR_CUSTODY_UNSUPPORTED",
      );
    }
  }
  return {
    hushhId: endpoint.hushhId,
    podKeyId: endpoint.podKeyId,
    publicKey: String(binding.pod_public_key),
  };
}

/** Replace a plaintext selection body with its sealed envelope for this pod. */
export async function sealAiSelectionRequestBody(body: string, context: AiSelectionSealContext): Promise<string> {
  const selection = normalizeAiSelection(JSON.parse(body) as unknown);
  const recipient = await agentRecipientFromBinding(context);
  return JSON.stringify(await sealAiSelection(selection, recipient, (context.transport.now ?? Date.now)()));
}
