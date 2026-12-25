// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parseArgs, validateReleaseTarget } from "./dispatch-android-playstore.mjs";

test("Android dispatcher defaults to stage_dark internal and blocks public uploads unless backend_target=production", () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.track, "internal");
  assert.equal(defaults.backendTarget, "stage_dark");
  assert.equal(defaults.releaseStatus, "completed");
  assert.equal(defaults.changesNotSentForReview, false);
  assert.equal(parseArgs(["--backend", "uat"]).backendTarget, "uat");
  assert.equal(parseArgs(["--backend", "production"]).backendTarget, "production");
  assert.equal(parseArgs(["--track", "internalsharing"]).track, "internalsharing");
  assert.equal(parseArgs(["--release-status", "draft"]).releaseStatus, "draft");
  assert.equal(parseArgs(["--changes-not-sent-for-review"]).changesNotSentForReview, true);

  assert.throws(
    () => validateReleaseTarget({ backendTarget: "stage_dark", track: "production", dryRun: false }),
    /backend_target=production/,
  );
  assert.throws(
    () => validateReleaseTarget({ backendTarget: "uat", track: "production", dryRun: false }),
    /backend_target=production/,
  );
  assert.doesNotThrow(() =>
    validateReleaseTarget({ backendTarget: "stage_dark", track: "production", dryRun: true }),
  );
  assert.doesNotThrow(() =>
    validateReleaseTarget({ backendTarget: "stage_dark", track: "internal", dryRun: false }),
  );
  assert.doesNotThrow(() =>
    validateReleaseTarget({ backendTarget: "stage_dark", track: "internalsharing", dryRun: false }),
  );
  assert.doesNotThrow(() =>
    validateReleaseTarget({ backendTarget: "uat", track: "internal", dryRun: false }),
  );
  assert.throws(
    () =>
      validateReleaseTarget({
        backendTarget: "production",
        track: "production",
        releaseStatus: "draft",
        dryRun: false,
      }),
    /draft release_status/,
  );
  assert.doesNotThrow(() =>
    validateReleaseTarget({
      backendTarget: "uat",
      track: "internal",
      releaseStatus: "draft",
      dryRun: false,
    }),
  );
  assert.doesNotThrow(() =>
    validateReleaseTarget({ backendTarget: "production", track: "production", dryRun: false }),
  );

  const workflow = readFileSync(
    new URL("../../.github/workflows/ship-android-playstore-v1.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /default: stage_dark/);
  assert.match(workflow, /default: internal/);
  assert.match(workflow, /- internalsharing/);
  assert.match(workflow, /release_status:/);
  assert.match(workflow, /status: \$\{\{ env\.RELEASE_STATUS \}\}/);
  assert.match(workflow, /changesNotSentForReview: \$\{\{ inputs\.changes_not_sent_for_review \}\}/);
  assert.match(workflow, /DRY_RUN: \$\{\{ inputs\.dry_run \}\}/);
  assert.match(
    workflow,
    /\[ "\$TARGET_TRACK" = "production" \] && \[ "\$\{DRY_RUN:-false\}" != "true" \] && \[ "\$BACKEND_TARGET" != "production" \]/,
  );
  assert.match(workflow, /Public Android upload is blocked unless backend_target=production/);
});
