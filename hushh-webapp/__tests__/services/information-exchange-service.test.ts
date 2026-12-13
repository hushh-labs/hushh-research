import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  InformationExchangeService,
  buildEnvelopeShareUrl,
  buildSecretShareUrl,
  createFragmentSecretSharePayload,
  extractFragmentKeyFromHash,
  openFragmentSecretSharePayload,
  sealExchangeEnvelopePayload,
  openSealedExchangeEnvelope,
} from "@/lib/services/information-exchange-service";
import { ApiService } from "@/lib/services/api-service";
import { bytesToBase64 } from "@/lib/vault/base64";

async function generateX25519Keypair(): Promise<{
  publicKeyB64: string;
  privateKeyB64: string;
}> {
  const pair = (await crypto.subtle.generateKey(
    { name: "X25519" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  // Web Crypto X25519 SPKI is 44 bytes (12-byte ASN.1 header + 32-byte raw key);
  // PKCS8 is 48 bytes (16-byte ASN.1 header + 32-byte raw key).
  return {
    publicKeyB64: bytesToBase64(spki.slice(-32)),
    privateKeyB64: bytesToBase64(pkcs8),
  };
}

describe("InformationExchangeService & zero-knowledge client sealing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("prepares only over the direct owner session with the typed query", async () => {
    const hub = vi.spyOn(ApiService, "apiFetch");
    const pod = vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValue(Response.json({
      request_id: "test_request", execution_mode: "pod_direct", status: "session_locked",
      assessment: null, hosting_mode: "hussh_pods", message: "Locked", scanned_count: 0,
    }));
    const input = { request_id: "test_request", query: "statements", requested_periods: ["2025-01"] };
    const response = await InformationExchangeService.prepare(input);
    expect(response.status).toBe("session_locked");
    expect(pod).toHaveBeenCalledWith("information-exchange/prepare", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
    expect(hub).not.toHaveBeenCalled();
  });

  it("seals and opens X25519 + AES-256-GCM envelopes end-to-end", async () => {
    const recipient = await generateX25519Keypair();
    const secretPayload = JSON.stringify({
      answer: "June 2026 cashflow totaled $48,200 across 2 verified statements.",
    });

    const sealed = await sealExchangeEnvelopePayload({
      plaintext: secretPayload,
      requestId: "req_cashflow_01",
      exchangeKind: "connected_answer",
      recipientKeyId: "rk_chris_1",
      recipientPublicKey: recipient.publicKeyB64,
    });

    expect(sealed.ciphertext_b64).not.toContain("48,200");
    expect(sealed.ciphertext_sha256).toMatch(/^[0-9a-f]{64}$/);

    const { wrapped_key_b64, ...encrypted } = sealed;
    const input: Parameters<typeof InformationExchangeService.allowEnvelope>[0] = {
      request_id: "req_cashflow_01", recipient_user_id: "recipient",
      exchange_kind: "connected_answer", recipient_key_id: "rk_chris_1",
      recipient_key_fingerprint: "c".repeat(64), amount_cents: 0,
      scope: "documents.statement", wrapped_key_b64,
      artifacts: [{
        ...encrypted, artifact_id: "answer_1", name: "private-bank-name.json",
        mime_type: "application/json", source_sha256: "b".repeat(64),
        plaintext_bytes: new TextEncoder().encode(secretPayload).length,
      }],
    };
    const api = vi.spyOn(ApiService, "apiFetch").mockResolvedValueOnce(
      Response.json({ envelope_id: "env_1", status: "escrowed" }),
    );
    const invalid = structuredClone(input);
    invalid.artifacts.push(input.artifacts[0]);
    await expect(InformationExchangeService.allowEnvelope(invalid, "owner"))
      .rejects.toMatchObject({ status: 422 });
    expect(api).not.toHaveBeenCalled();
    const receipt = await InformationExchangeService.allowEnvelope(input, "owner");
    const submitted = String(api.mock.calls[0]?.[1]?.body);
    expect(submitted).not.toContain("private-bank-name");
    expect(submitted).not.toContain("48,200");
    api.mockResolvedValueOnce(Response.json({
      ...JSON.parse(submitted), ...receipt, status: "released",
    }));
    const opened = await InformationExchangeService.openEnvelope(receipt.envelope_id, "recipient");
    const openedBytes = await openSealedExchangeEnvelope({
      envelope: { ...opened.artifacts[0], wrapped_key_b64: opened.wrapped_key_b64 },
      recipientKeyId: "rk_chris_1",
      recipientPrivateKey: recipient.privateKeyB64,
    });
    expect(new TextDecoder().decode(openedBytes)).toBe(secretPayload);
  });

  it("creates server-blind #k= fragment secret shares and decrypts locally", async () => {
    const sampleSecretValue = "example-fixture-secret-value-999";
    const created = await createFragmentSecretSharePayload({
      secretId: "sec_item_00000001",
      plaintext: sampleSecretValue,
      labelHint: "Production API Key",
      maxViews: 1,
      expiresInHours: 12,
    });

    // Server upload MUST NOT contain plaintext or the #k= fragment key.
    const serializedUpload = JSON.stringify(created.upload);
    expect(serializedUpload).not.toContain(sampleSecretValue);
    expect(serializedUpload).not.toContain(created.fragmentKey);
    expect("wrapped_key_b64" in created.upload).toBe(false);

    const decrypted = await openFragmentSecretSharePayload({
      ...created.upload,
      fragmentKey: created.fragmentKey,
    });
    expect(decrypted).toBe(sampleSecretValue);
  });

  it("calls Single-Allow escrow route and forwards Bearer token", async () => {
    const fetchSpy = vi.spyOn(ApiService, "apiFetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          envelope_id: "env_123",
          request_id: "req_1",
          owner_user_id: "manish",
          recipient_user_id: "chris",
          exchange_kind: "document_copy",
          status: "escrowed",
          amount_cents: 500,
          currency: "usd",
          funding_id: "fund_123",
          recipient_key_id: "rk_1",
          recipient_key_fingerprint: "fp_1",
          ciphertext_sha256: "a".repeat(64),
          view_only: true,
          coverage: "matched",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const record = await InformationExchangeService.allowEnvelope(
      {
        request_id: "req_1",
        recipient_user_id: "chris",
        exchange_kind: "document_copy",
        amount_cents: 500,
        funding_id: "fund_123",
        recipient_key_id: "rk_1",
        recipient_key_fingerprint: "c".repeat(64),
        scope: "documents.statement",
        wrapped_key_b64: bytesToBase64(new Uint8Array(32)),
        artifacts: [{
          artifact_id: "document_1", name: "statement.pdf", mime_type: "application/pdf",
          ciphertext_b64: "Y2lwaGVydGV4dC1kYXRh", iv_b64: "MTIzNDU2Nzg5MDEy",
          aad_b64: "YWFk", ciphertext_sha256: "a".repeat(64),
          source_sha256: "b".repeat(64), plaintext_bytes: 123,
        }],
        view_only: true,
      },
      "vault_token_xyz",
    );

    expect(record.status).toBe("escrowed");
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(body.scope).toEqual("documents.statement");
    expect(body.artifacts[0].artifact_id).toEqual("document_1");
    expect(body).not.toHaveProperty("ciphertext_b64");
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/one/information-exchange/envelopes/allow",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer vault_token_xyz" }),
      }),
    );
  });

  it("builds and parses server-blind #k= secret share URLs and envelope URLs", () => {
    const shareId = `secsh_${"a".repeat(24)}`;
    const envelopeId = `ie_${"b".repeat(24)}`;
    const url = buildSecretShareUrl(
      shareId,
      "ephemeralKeyFragment12345678",
      "https://one.hussh.si",
    );
    expect(url).toBe(
      `https://one.hussh.si/one/documents/open?secret=${shareId}#k=ephemeralKeyFragment12345678`,
    );
    expect(extractFragmentKeyFromHash("#k=ephemeralKeyFragment12345678")).toBe(
      "ephemeralKeyFragment12345678",
    );
    expect(extractFragmentKeyFromHash("#other=1")).toBeNull();
    expect(
      buildEnvelopeShareUrl(envelopeId, "https://one.hussh.si"),
    ).toBe(`https://one.hussh.si/one/documents/open?exchange=${envelopeId}`);
  });

  it("omits Authorization on unauthenticated fragment share access and decodes structured error codes", async () => {
    const shareId = `secsh_${"c".repeat(24)}`;
    const fetchSpy = vi.spyOn(ApiService, "apiFetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          detail: { code: "secret_share_revoked", message: "secret_share_revoked" },
        }),
        { status: 410, headers: { "Content-Type": "application/json" } },
      ),
    );

    await expect(
      InformationExchangeService.accessSecretShare(shareId, "revealed", null, "link_accessed"),
    ).rejects.toMatchObject({ code: "secret_share_revoked", status: 410 });

    const [, init] = fetchSpy.mock.calls[0]!;
    expect((init?.headers as Record<string, string>)?.Authorization).toBeUndefined();
    expect(init?.body).toBe(JSON.stringify({ action: "revealed", reason: "link_accessed" }));
  });
});
