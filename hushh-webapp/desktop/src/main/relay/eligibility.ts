// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { evaluateKeyringBackend, type KeyringPolicyVerdict } from "../../../../lib/desktop/keyring-policy";
import type { LocalModelsStatus } from "../../../../lib/desktop/models";
import type { RelayEligibility, RelayIneligibilityReason } from "../../../../lib/desktop/relay";

function keyringReason(verdict: KeyringPolicyVerdict): RelayIneligibilityReason {
  if (verdict.code === "KEYRING_PLAINTEXT_REFUSED") return "keyring_plaintext_refused";
  if (verdict.code === "KEYRING_LOCKED") return "keyring_locked";
  return "keyring_unavailable";
}

/**
 * Decides whether this computer may be offered for remote phone answers.
 * Slow models (CPU-only or < 15 tok/s) are refused because they cannot reliably
 * meet the pod's 95 s first-output and 120 s total inference limits.
 */
export function evaluateRelayEligibility(
  modelsStatus: LocalModelsStatus | null,
  rawKeyringBackend: string | null | undefined,
): RelayEligibility {
  const keyring = evaluateKeyringBackend(rawKeyringBackend);
  if (!keyring.allowed) {
    return {
      eligible: false,
      reason: keyringReason(keyring),
      modelId: modelsStatus?.selectedId ?? null,
      speed: null,
    };
  }
  if (!modelsStatus || !modelsStatus.selectedId) {
    return { eligible: false, reason: "no_model", modelId: null, speed: null };
  }
  const selected = modelsStatus.models.find((model) => model.id === modelsStatus.selectedId);
  if (!selected || selected.state !== "ready") {
    return { eligible: false, reason: "no_model", modelId: modelsStatus.selectedId, speed: null };
  }
  if (
    selected.fit === "slow" ||
    selected.fit === "too_large" ||
    selected.fit === "no_disk_space" ||
    selected.speed === "slow"
  ) {
    return {
      eligible: false,
      reason: "model_too_slow",
      modelId: selected.id,
      speed: selected.speed,
    };
  }
  return {
    eligible: true,
    reason: null,
    modelId: selected.id,
    speed: selected.speed,
  };
}
