// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";

import {
  cardMemory,
  forgetVaultLoginCards,
  MAX_VAULT_LOGIN_CARDS_PER_USER,
} from "@/lib/secrets/login-card-memory";

describe("login-card-memory bounded storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("caps stored entries to 50 most recent offers inside one per-user key", () => {
    expect(MAX_VAULT_LOGIN_CARDS_PER_USER).toBe(50);
    for (let i = 1; i <= 60; i += 1) {
      cardMemory("uid-1", `offer-${i}`).write({ state: "saved", secretId: `sec_${i}`, revision: i });
    }

    const keys = Object.keys(window.localStorage);
    expect(keys).toHaveLength(1);
    expect(cardMemory("uid-1", "offer-1").read()).toBeNull();
    expect(cardMemory("uid-1", "offer-10").read()).toBeNull();
    expect(cardMemory("uid-1", "offer-11").read()).toEqual({ state: "saved", secretId: "sec_11", revision: 11 });
    expect(cardMemory("uid-1", "offer-60").read()).toEqual({ state: "saved", secretId: "sec_60", revision: 60 });
  });

  it("clears both the bounded store key and legacy per-offer keys for one user only", () => {
    cardMemory("uid-1", "offer-a").write({ state: "saved", secretId: "sec_1", revision: 1 });
    cardMemory("uid-2", "offer-a").write({ state: "saved", secretId: "sec_2", revision: 1 });
    window.localStorage.setItem("hussh:vault-login-card:uid-1:legacy-1", JSON.stringify({ state: "saved" }));
    window.localStorage.setItem("hussh:vault-login-card:uid-2:legacy-1", JSON.stringify({ state: "saved" }));

    forgetVaultLoginCards("uid-1");

    expect(cardMemory("uid-1", "offer-a").read()).toBeNull();
    expect(window.localStorage.getItem("hussh:vault-login-card:uid-1:legacy-1")).toBeNull();
    expect(cardMemory("uid-2", "offer-a").read()).toEqual({ state: "saved", secretId: "sec_2", revision: 1 });
    expect(window.localStorage.getItem("hussh:vault-login-card:uid-2:legacy-1")).not.toBeNull();
  });
});
