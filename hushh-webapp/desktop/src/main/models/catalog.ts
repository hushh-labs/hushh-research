// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import signed from "../../../models/signed-test-list.json";
import {
  isHarnessEligibleForRecommendation,
  verifySignedModelManifest,
} from "../../../../lib/desktop/model-manifest";
import type {
  ModelManifestEntryV1,
  SignedModelManifestEnvelopeV1,
} from "../../../../lib/desktop/model-manifest";

/** Nobody ran One's tests on it yet. People may choose it, but One never recommends it. */
const isUntested = ({ harness }: ModelManifestEntryV1) => harness.suiteVersion === "none";

/** The models One may offer, best first: from a signed list, without those that failed One's tests. */
export function readCatalog(
  envelope = signed.envelope as SignedModelManifestEnvelopeV1,
  pinnedPublicKeyPem = signed.trustedKeyPem,
) {
  const { models } = verifySignedModelManifest(envelope, {
    pinnedPublicKeyPem,
    nowMs: Date.now(),
    minAcceptedVersion: 1,
  });
  return models.filter((entry) => isUntested(entry) || isHarnessEligibleForRecommendation(entry));
}
