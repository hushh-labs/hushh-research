// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import pins from "../../../models/public-keys.json";
import signed from "../../../models/signed-test-list.json";
import {
  isHarnessEligibleForRecommendation,
  verifyModelManifestForInstalledFiles,
} from "../../../../lib/desktop/model-manifest";
import type {
  ModelFileV1,
  ModelManifestEntryV1,
  SignedModelManifestEnvelopeV1,
} from "../../../../lib/desktop/model-manifest";

/** The list this app was built with. */
export const bundledEnvelope = signed.envelope as SignedModelManifestEnvelopeV1;

/** What a model needs to answer. */
export const answerFiles = (entry: ModelManifestEntryV1): ModelFileV1[] => [
  entry,
  ...(entry.extraFiles ?? []),
];
export const visionFiles = ({ visionFile }: ModelManifestEntryV1) => (visionFile ? [visionFile] : []);
export const allFiles = (entry: ModelManifestEntryV1) => [...answerFiles(entry), ...visionFiles(entry)];

/** An old list can identify installed files. It never authorizes a new download. */
export function verifyCatalog(
  envelope = bundledEnvelope,
  keys: Readonly<Record<string, string>> = pins,
  now = Date.now(),
  minAcceptedVersion = bundledEnvelope.payload.manifestVersion,
) {
  if (!Object.hasOwn(keys, envelope.keyId)) throw new Error("Unknown model signing key.");
  const { models, expiresAtMs, manifestVersion } = verifyModelManifestForInstalledFiles(envelope, {
    pinnedPublicKeyPem: keys[envelope.keyId],
    // Verify even expired metadata, including its signature and all file limits.
    nowMs: now,
    minAcceptedVersion,
  });
  return {
    version: manifestVersion,
    expiresAtMs,
    catalog: models.filter((entry) =>
      entry.engine === "llama_server" &&
      (entry.harness.suiteVersion === "none" || isHarnessEligibleForRecommendation(entry)),
    ),
  };
}
