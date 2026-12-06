// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import {
  AnswerRequestService,
  type FileGrantSummary,
  type OwnerLiveFileGrant,
} from "@/lib/services/answer-request-service";
import {
  encryptBytesWithFreshDek,
  sealSharedCipherRefForRecipient,
  sealVaultBlobForRecipient,
  toVaultBlobRef,
  type DecryptedVaultBlobDocument,
  type VerifiedStatementPdf,
} from "@/lib/vault/vault-blob-fulfillment";

export interface LiveFileGrantSyncOutcome {
  matchedGrants: number;
  published: FileGrantSummary[];
  conflicts: string[];
  skipped: string[];
}

/**
 * Push a monotonic `Rev N -> Rev N+1` revision to every active `live` file grant
 * bound to `sourceFileId` while the owner's vault is unlocked.
 *
 * Always encrypts the updated bytes under a fresh random `AES-256-GCM` DEK and
 * advances `dekEpoch` whenever any sibling peer was revoked (`needsDekRotation`)
 * to preserve strict forward secrecy across revisions.
 */
export async function syncLiveFileGrantsForUpdatedFile(params: {
  firebaseIdToken: string;
  sourceFileId: string;
  updatedDocument: VerifiedStatementPdf;
  ownerIdentity?: DecryptedVaultBlobDocument["ownerIdentity"];
  grants?: OwnerLiveFileGrant[];
}): Promise<LiveFileGrantSyncOutcome> {
  const { firebaseIdToken, sourceFileId, updatedDocument, ownerIdentity } = params;
  const cleanSourceId = sourceFileId.trim();
  if (!firebaseIdToken || !cleanSourceId) {
    return { matchedGrants: 0, published: [], conflicts: [], skipped: [] };
  }

  const grants =
    params.grants ??
    (await AnswerRequestService.listLiveFileGrants(firebaseIdToken, cleanSourceId));
  const eligible = grants.filter((g) => g.status === "active" && g.mode === "live");
  if (eligible.length === 0) {
    return { matchedGrants: 0, published: [], conflicts: [], skipped: [] };
  }

  const blobRef = toVaultBlobRef(updatedDocument);
  const caps = await AnswerRequestService.sharedCipherCapabilities(firebaseIdToken);

  let sharedObjectId: string | null = null;
  let freshDekBase64Url: string | null = null;
  let freshIvBase64Url: string | null = null;

  if (caps.sharedCipherEnabled) {
    const encrypted = await encryptBytesWithFreshDek(updatedDocument.blobBytes);
    const uploaded = await AnswerRequestService.uploadSharedCipherObject(firebaseIdToken, {
      ciphertext: encrypted.ciphertext,
      sha256: updatedDocument.sha256,
      plaintextBytes: updatedDocument.bytes,
      mimeType: updatedDocument.mimeType,
    });
    sharedObjectId = uploaded.objectId;
    freshDekBase64Url = encrypted.dekBase64Url;
    freshIvBase64Url = encrypted.blobIvBase64Url;
  }

  const published: FileGrantSummary[] = [];
  const conflicts: string[] = [];
  const skipped: string[] = [];

  for (const grant of eligible) {
    if (!grant.recipientKey?.keyId || !grant.recipientKey?.publicKeyJwk) {
      skipped.push(grant.grantId);
      continue;
    }
    const nextEpoch = grant.needsDekRotation
      ? grant.dekEpoch + 1
      : Math.max(1, grant.dekEpoch);
    try {
      const envelope =
        sharedObjectId && freshDekBase64Url && freshIvBase64Url
          ? await sealSharedCipherRefForRecipient({
              objectId: sharedObjectId,
              dekBase64Url: freshDekBase64Url,
              blobIvBase64Url: freshIvBase64Url,
              dekEpoch: nextEpoch,
              document: updatedDocument,
              recipientKey: grant.recipientKey,
              ownerIdentity,
            })
          : await sealVaultBlobForRecipient({
              pdf: updatedDocument,
              recipientKey: grant.recipientKey,
              ownerIdentity,
            });
      const updated = await AnswerRequestService.publishFileGrantRevision(
        firebaseIdToken,
        grant.grantId,
        {
          expectedRevision: grant.currentRevision,
          dekEpoch: nextEpoch,
          vaultBlobRef: blobRef,
          ...(sharedObjectId ? { sharedObjectId } : {}),
          envelope: envelope as unknown as Record<string, unknown>,
        },
      );
      published.push(updated);
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 409) {
        conflicts.push(grant.grantId);
      } else {
        skipped.push(grant.grantId);
      }
    }
  }

  return {
    matchedGrants: eligible.length,
    published,
    conflicts,
    skipped,
  };
}
