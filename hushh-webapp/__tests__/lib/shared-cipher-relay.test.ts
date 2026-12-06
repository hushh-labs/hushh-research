// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { describe, expect, it, vi } from "vitest";

import {
  assertVaultBlobSizeWithinLimit,
  decryptAndVerifySharedCipherObject,
  decryptBytesWithDek,
  encodeBytesToBase64,
  encryptBytesWithFreshDek,
  MAX_UNIFIED_VAULT_BLOB_BYTES,
  MAX_VAULT_BLOB_BYTES,
  parseSharedCipherRefPayload,
  readAndVerifyVaultBlob,
  sha256Hex,
  verifyDecryptedVaultBlobPayload,
} from "@/lib/vault/vault-blob-fulfillment";

describe("shared-cipher-relay binary crypto and pre-flight limits", () => {
  it("encrypts and decrypts raw binary AES-256-GCM payloads without base64 inflation", async () => {
    const plain = new TextEncoder().encode("%PDF-1.7 Chase Monthly Statement 2026-11");
    const encrypted = await encryptBytesWithFreshDek(plain);
    // AES-256-GCM adds exactly 16-byte authentication tag (zero base64 JSON bloat).
    expect(encrypted.ciphertext.byteLength).toBe(plain.byteLength + 16);

    const decrypted = await decryptBytesWithDek({
      ciphertext: encrypted.ciphertext,
      dekBase64Url: encrypted.dekBase64Url,
      blobIvBase64Url: encrypted.blobIvBase64Url,
    });
    expect(new TextDecoder().decode(decrypted)).toBe(new TextDecoder().decode(plain));

    // Flip one ciphertext byte -> GCM authentication tag must reject.
    const tampered = new Uint8Array(encrypted.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    await expect(
      decryptBytesWithDek({
        ciphertext: tampered,
        dekBase64Url: encrypted.dekBase64Url,
        blobIvBase64Url: encrypted.blobIvBase64Url,
      }),
    ).rejects.toThrow();
  });

  it("parses and verifies a v2 shared_cipher_ref payload end-to-end with SHA-256", async () => {
    const plain = new TextEncoder().encode("%PDF-1.7 verified statement bytes");
    const sha = await sha256Hex(plain);
    const enc = await encryptBytesWithFreshDek(plain);

    const ref = parseSharedCipherRefPayload({
      version: 2,
      answerMode: "shared_cipher_ref",
      objectId: "11111111-2222-4333-8444-555555555555",
      dekBase64Url: enc.dekBase64Url,
      blobIvBase64Url: enc.blobIvBase64Url,
      dekEpoch: 1,
      fileId: `vault_${sha.slice(0, 12)}`,
      fileName: "Chase-Nov-2026.pdf",
      mimeType: "application/pdf",
      bytes: plain.byteLength,
      sha256: sha,
      institution: "Chase",
      scopeLabel: "Statements - Chase",
      note: "Here is November.",
    });
    expect(ref).not.toBeNull();
    const doc = await decryptAndVerifySharedCipherObject(ref!, enc.ciphertext);
    expect(doc.sha256).toBe(sha);
    expect(doc.fileName).toBe("Chase-Nov-2026.pdf");
    expect(doc.bytes).toBe(plain.byteLength);

    // Mismatched SHA-256 fails closed.
    await expect(
      decryptAndVerifySharedCipherObject({ ...ref!, sha256: "0".repeat(64) }, enc.ciphertext),
    ).rejects.toThrow(/SHA-256/);
  });

  it("rejects oversized files pre-flight BEFORE invoking File.arrayBuffer()", async () => {
    const arrayBufferSpy = vi.fn().mockRejectedValue(new Error("SHOULD_NOT_READ"));
    const hugeFile = {
      name: "huge.pdf",
      type: "application/pdf",
      size: MAX_UNIFIED_VAULT_BLOB_BYTES + 1,
      arrayBuffer: arrayBufferSpy,
    } as unknown as File;

    await expect(
      readAndVerifyVaultBlob(hugeFile, {
        fileName: "huge.pdf",
        maxBytes: MAX_UNIFIED_VAULT_BLOB_BYTES,
      }),
    ).rejects.toThrow(/25 MB/);
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    expect(() => assertVaultBlobSizeWithinLimit(0, MAX_VAULT_BLOB_BYTES)).toThrow(/empty/i);
    expect(() =>
      assertVaultBlobSizeWithinLimit(MAX_VAULT_BLOB_BYTES + 1, MAX_VAULT_BLOB_BYTES),
    ).toThrow(/12 MB/);
  });

  it("preserves legacy inline pdfBase64 read compatibility", async () => {
    const plain = new TextEncoder().encode("%PDF-1.4 legacy statement");
    const sha = await sha256Hex(plain);
    const verified = await verifyDecryptedVaultBlobPayload({
      version: 1,
      answerMode: "vault_blob",
      fileName: "legacy.pdf",
      mimeType: "application/pdf",
      sha256: sha,
      pdfBase64: encodeBytesToBase64(plain),
    });
    expect(verified.sha256).toBe(sha);
    expect(verified.bytes).toBe(plain.byteLength);
  });
});
