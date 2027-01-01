// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import pins from "../../../models/public-keys.json";
import signed from "../../../models/signed-test-list.json";
import {
  isHarnessEligibleForRecommendation,
  verifyModelManifestForInstalledFiles,
} from "../../../../lib/desktop/model-manifest";
import type { SignedModelManifestEnvelopeV1 } from "../../../../lib/desktop/model-manifest";

/** An old list can identify installed files. It never authorizes a new download. */
export function verifyCatalog(
  envelope = signed.envelope as SignedModelManifestEnvelopeV1,
  keys: Readonly<Record<string, string>> = pins,
  now = Date.now(),
) {
  if (!Object.hasOwn(keys, envelope.keyId)) throw new Error("Unknown model signing key.");
  const { models, expiresAtMs } = verifyModelManifestForInstalledFiles(envelope, {
    pinnedPublicKeyPem: keys[envelope.keyId],
    // Verify even expired metadata, including its signature and all file limits.
    nowMs: now,
    minAcceptedVersion: signed.envelope.payload.manifestVersion,
  });
  return {
    expiresAtMs,
    catalog: models.filter((entry) =>
      entry.engine === "llama_server" &&
      (entry.harness.suiteVersion === "none" || isHarnessEligibleForRecommendation(entry)),
    ),
  };
}
