// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import signed from "../../../models/signed-test-list.json";
import {
  isHarnessEligibleForRecommendation,
  verifySignedModelManifest,
} from "../../../../lib/desktop/model-manifest";
import type { SignedModelManifestEnvelopeV1 } from "../../../../lib/desktop/model-manifest";

/** The models One may offer: from a signed list, and only those that passed One's tests. */
export function readCatalog(
  envelope = signed.envelope as SignedModelManifestEnvelopeV1,
  pinnedPublicKeyPem = signed.trustedKeyPem,
) {
  const { models } = verifySignedModelManifest(envelope, {
    pinnedPublicKeyPem,
    nowMs: Date.now(),
    minAcceptedVersion: 1,
  });
  return models.filter(isHarnessEligibleForRecommendation);
}
