import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressReview } from "@/lib/agent/address-review";

const VALID_ID = "a".repeat(32);

function makePayload(expiresSec: number, overrides: Record<string, unknown> = {}) {
  return {
    actionId: "connect.review_address",
    needsConfirmation: true,
    slots: {
      choices: [{ id: VALID_ID, hint: "n… (team.example)" }],
      expires: expiresSec,
    },
    ...overrides,
  };
}

describe("addressReview", () => {
  const fixedNowMs = Date.UTC(2027, 0, 1, 12, 0, 0);
  const fixedNowSec = Math.floor(fixedNowMs / 1000);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(fixedNowMs);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepts a normal server-issued 300s review card", () => {
    const result = addressReview(makePayload(fixedNowSec + 300));
    expect(result).toEqual({
      choices: [{ id: VALID_ID, hint: "n… (team.example)" }],
      expires: fixedNowSec + 300,
    });
  });

  it("tolerates bounded client-behind clock skew beyond the old 60s cliff without dropping valid cards", () => {
    // Client clock 5 minutes behind server UTC -> 300s server TTL looks like now + 600s.
    expect(addressReview(makePayload(fixedNowSec + 600))).not.toBeNull();
    // Client clock 10 minutes behind server UTC -> 300s server TTL looks like now + 900s.
    expect(addressReview(makePayload(fixedNowSec + 900))).not.toBeNull();
  });

  it("tolerates bounded client-ahead clock skew while still rejecting clearly expired cards", () => {
    // Client clock 2 minutes ahead of server UTC after TTL -> now - 120s stays admissible for server reveal().
    expect(addressReview(makePayload(fixedNowSec - 120))).not.toBeNull();
    // Clearly expired beyond bounded skew window (> 15 minutes ago) -> rejected.
    expect(addressReview(makePayload(fixedNowSec - 20 * 60))).toBeNull();
  });

  it("rejects implausibly far-future expiry timestamps beyond TTL plus bounded skew", () => {
    expect(addressReview(makePayload(fixedNowSec + 300 + 16 * 60))).toBeNull();
    expect(addressReview(makePayload(0))).toBeNull();
    expect(addressReview(makePayload(-10))).toBeNull();
  });

  it("rejects raw email addresses, invalid hex handles, missing confirmation, or oversized choice lists", () => {
    expect(
      addressReview({
        actionId: "connect.review_address",
        needsConfirmation: true,
        slots: {
          choices: [{ id: VALID_ID, hint: "neelesh@team.example" }],
          expires: fixedNowSec + 300,
        },
      }),
    ).toBeNull();

    expect(
      addressReview({
        actionId: "connect.review_address",
        needsConfirmation: true,
        slots: {
          choices: [{ id: "not-hex", hint: "n… (team.example)" }],
          expires: fixedNowSec + 300,
        },
      }),
    ).toBeNull();

    expect(addressReview(makePayload(fixedNowSec + 300, { needsConfirmation: false }))).toBeNull();
    expect(addressReview(makePayload(fixedNowSec + 300, { actionId: "connect.other" }))).toBeNull();

    expect(
      addressReview({
        actionId: "connect.review_address",
        needsConfirmation: true,
        slots: {
          choices: Array.from({ length: 6 }, (_, i) => ({
            id: `${i}`.padStart(32, "a"),
            hint: `user ${i}`,
          })),
          expires: fixedNowSec + 300,
        },
      }),
    ).toBeNull();
  });
});
