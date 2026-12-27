// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { execFileSync } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { flushLocationStops, queueLocationStop } from "@/lib/location/pending-stops";
import { OneLocationService } from "@/lib/one-location/service";

const host = window as Window & { __HUSHH_NETWORK_ONLINE__?: boolean };

afterEach(() => {
  delete host.__HUSHH_NETWORK_ONLINE__;
  vi.restoreAllMocks();
});

describe("one owner for the offline signal", () => {
  it("sends a queued location stop when only the browser's flag says offline", async () => {
    const revoke = vi.spyOn(OneLocationService, "revokeGrant").mockResolvedValue(undefined as never);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    queueLocationStop("synthetic-owner", "synthetic-grant");
    await expect(flushLocationStops("synthetic-owner", "synthetic-token")).resolves.toBe(false);
    expect(revoke).not.toHaveBeenCalled();

    // The phone's own connection check knows better than the web view.
    host.__HUSHH_NETWORK_ONLINE__ = true;
    await expect(flushLocationStops("synthetic-owner", "synthetic-token")).resolves.toBe(true);
    expect(revoke).toHaveBeenCalledWith({ vaultOwnerToken: "synthetic-token", grantId: "synthetic-grant" });
  });

  it("keeps screens off the browser's raw flag, which can stay wrong after a Wi-Fi change", () => {
    const files = execFileSync("grep", ["-rlE", "navigator\\.onLine", "app", "components", "hooks", "lib",
      "--include=*.ts", "--include=*.tsx", "--exclude=*.test.ts", "--exclude=*.test.tsx"], { encoding: "utf8" });
    expect(files.trim().split("\n").sort()).toEqual([
      // Each has open work by its owner. Move them to isNetworkOnline() with that work.
      "components/agent/location-chat-action/location-chat-safety.tsx",
      "components/calendar/calendar-followups.tsx",
      "lib/runtime/network-status.ts",
    ]);
  });
});
