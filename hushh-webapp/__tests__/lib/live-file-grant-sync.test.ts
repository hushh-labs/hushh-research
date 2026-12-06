// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  AnswerRequestService,
  type OwnerLiveFileGrant,
} from "@/lib/services/answer-request-service";
import { syncLiveFileGrantsForUpdatedFile } from "@/lib/vault/live-file-grant-sync";
import { readAndVerifyVaultBlob } from "@/lib/vault/vault-blob-fulfillment";

async function makeRecipientPublicKey() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveKey"],
  );
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    keyId: "key-live-peer",
    publicKeyJwk,
    algorithm: "ECDH-P256-AES256-GCM",
  };
}

describe("syncLiveFileGrantsForUpdatedFile", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("uploads one deduplicated ciphertext object, bumps dekEpoch on rotation, and handles 409 conflicts", async () => {
    const pubKey = await makeRecipientPublicKey();
    const doc = await readAndVerifyVaultBlob(new TextEncoder().encode("# Q4 Brief Rev 3"), {
      fileName: "Q4-Brief.md",
      mimeType: "text/markdown",
      institution: "Your records",
    });

    const gRotate: OwnerLiveFileGrant = {
      grantId: "11111111-1111-4111-8111-111111111111",
      requestId: "22222222-2222-4222-8222-222222222222",
      ownerUserId: "owner-1",
      recipientUserId: "peer-1",
      sourceFileId: "pf-brief-1",
      mode: "live",
      currentRevision: 2,
      dekEpoch: 1,
      needsDekRotation: true,
      status: "active",
      recipientKey: pubKey,
    };
    const gConflict: OwnerLiveFileGrant = {
      ...gRotate,
      grantId: "33333333-3333-4333-8333-333333333333",
      requestId: "44444444-4444-4444-8444-444444444444",
      recipientUserId: "peer-2",
      currentRevision: 1,
      needsDekRotation: false,
    };

    vi.spyOn(AnswerRequestService, "sharedCipherCapabilities").mockResolvedValue({
      sharedCipherEnabled: true,
      liveFileGrantsEnabled: true,
      maxFileBytes: 25 * 1024 * 1024,
      ownerQuotaBytes: 250 * 1024 * 1024,
      maxRecipientsPerObject: 50,
    });
    const uploadSpy = vi.spyOn(AnswerRequestService, "uploadSharedCipherObject").mockResolvedValue({
      objectId: "55555555-5555-4555-8555-555555555555",
      sha256: doc.sha256,
      plaintextBytes: doc.bytes,
      ciphertextBytes: doc.bytes + 16,
      mimeType: "text/markdown",
      state: "staging",
      stagingExpiresAt: "2026-12-06T06:00:00Z",
      expiresAt: "2027-01-05T05:00:00Z",
      quotaUsedBytes: doc.bytes + 16,
      quotaLimitBytes: 250 * 1024 * 1024,
    });
    const publishSpy = vi
      .spyOn(AnswerRequestService, "publishFileGrantRevision")
      .mockImplementation(async (_tok, grantId, body) => {
        if (grantId === gConflict.grantId) {
          const err = new Error("Revision conflict") as Error & { status?: number };
          err.status = 409;
          throw err;
        }
        return {
          ...gRotate,
          currentRevision: body.expectedRevision + 1,
          dekEpoch: body.dekEpoch,
          needsDekRotation: false,
        };
      });

    const outcome = await syncLiveFileGrantsForUpdatedFile({
      firebaseIdToken: "tok",
      sourceFileId: "pf-brief-1",
      updatedDocument: doc,
      grants: [gRotate, gConflict],
    });

    // Only ONE binary object uploaded across both peers!
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(publishSpy.mock.calls[0]?.[2].expectedRevision).toBe(2);
    expect(publishSpy.mock.calls[0]?.[2].dekEpoch).toBe(2); // Rotated because needsDekRotation=true!
    expect(publishSpy.mock.calls[1]?.[2].dekEpoch).toBe(1);
    expect(outcome.published).toHaveLength(1);
    expect(outcome.conflicts).toEqual([gConflict.grantId]);
  });
});
