import { readOnlyReviewerBridge } from "@/lib/testing/native-test";
import type { AccountPrincipalBinding } from "@/lib/auth/session-owner";
import { reviewerReadConnection, type OwnerPodTransport } from "./owner-pod-endpoint";

type Bridge = NonNullable<Window["__HUSHH_NATIVE_TEST__"]>;
type Proof = { digest: string; valid: () => boolean };
const pending = new WeakMap<Bridge, Set<Proof>>();

// Only the app can bind the bearer to its authenticated Hub pin. Give the
// selected Playwright frame a one-use equality check, never the bearer itself.
export async function sendReviewerGoogleRead(
  { ownerId, firebaseUid }: AccountPrincipalBinding, bridge: Bridge, route: string, body: string, signal: AbortSignal | null | undefined,
  ports: { transport(): Promise<OwnerPodTransport>; fetch(url: string, init: RequestInit): Promise<Response> },
  expectedHushhId: string | undefined, assertCurrent: () => void,
): Promise<Response> {
  const current = () => {
    assertCurrent();
    if (readOnlyReviewerBridge() !== bridge || bridge.expectedUserId !== firebaseUid ||
        bridge.bootstrapState !== "vault_unlocked" || bridge.bootstrapUserId !== firebaseUid)
      throw new Error("POD_REVIEWER_READ_UNAVAILABLE");
  };
  current();
  const transport = await ports.transport();
  current();
  const { endpoint, session } = await reviewerReadConnection(ownerId, transport);
  current();
  if (expectedHushhId && endpoint.hushhId !== expectedHushhId)
    throw new Error("POD_DIRECT_OWNER_MISMATCH");
  const url = `${endpoint.url}/api/one/pod/read-only/${route}`;
  const authorization = `Bearer ${session.session}`;
  const bytes = new TextEncoder().encode(JSON.stringify([firebaseUid, url, authorization, body]));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  current();
  const proof = {
    digest: Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join(""),
    valid: () => {
      current();
      return session.expiresAt > (transport.now ?? Date.now)();
    },
  };
  const reads = pending.get(bridge) ?? new Set<Proof>();
  if (!pending.has(bridge)) {
    pending.set(bridge, reads);
    bridge.consumeReviewerGoogleRead = digest => {
      for (const candidate of reads) {
        if (candidate.digest !== digest) continue;
        reads.delete(candidate);
        return candidate.valid();
      }
      return false;
    };
  }
  reads.add(proof);
  try {
    const response = await ports.fetch(url, {
      method: "POST", body, signal, cache: "no-store", credentials: "omit", redirect: "error",
      headers: new Headers({ Authorization: authorization, "Content-Type": "application/json" }),
    });
    current();
    return response;
  } finally {
    reads.delete(proof);
    if (!reads.size) {
      pending.delete(bridge);
      delete bridge.consumeReviewerGoogleRead;
    }
  }
}
