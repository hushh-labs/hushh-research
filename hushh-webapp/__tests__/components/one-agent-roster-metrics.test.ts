import { afterEach, describe, expect, it } from "vitest";

import {
  hasActiveLocationActivity,
  resolveCachedAgentMetrics,
} from "@/components/dashboard/one-agent-roster";
import type { OneLocationState } from "@/lib/one-location/types";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";

function locationState(
  overrides: Partial<OneLocationState> = {},
): OneLocationState {
  return {
    ownerGrants: [],
    receivedGrants: [],
    recipients: [],
    requests: [],
    referrals: [],
    publicInvites: [],
    publicInviteSubmissions: [],
    capabilityScopes: [],
    ...overrides,
  } as OneLocationState;
}

describe("One agent roster live indicators", () => {
  afterEach(() => {
    CacheService.getInstance().clear();
  });

  it("only treats genuine active location sharing as live", () => {
    expect(hasActiveLocationActivity(locationState())).toBe(false);
    expect(
      hasActiveLocationActivity(
        locationState({ ownerGrants: [{ status: "expired" } as any] }),
      ),
    ).toBe(false);
    expect(
      hasActiveLocationActivity(
        locationState({ ownerGrants: [{ status: "active" } as any] }),
      ),
    ).toBe(true);
    expect(
      hasActiveLocationActivity(
        locationState({ receivedGrants: [{ status: "approved" } as any] }),
      ),
    ).toBe(false);
  });

  it("maps cached Mail attention counts under gmail without leaking consent requests", () => {
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.PENDING_CONSENTS("u-mail"), [{ id: "c1" }, { id: "c2" }], 60_000);
    cache.set("mail_attention_count_u-mail", 3, 60_000);

    const metrics = resolveCachedAgentMetrics("u-mail");
    expect(metrics.gmail).toEqual({ value: "3", label: "actions" });
    expect(metrics.consent).toEqual({ value: "2", label: "requests" });
    expect(metrics.email).toBeUndefined();
  });
});
