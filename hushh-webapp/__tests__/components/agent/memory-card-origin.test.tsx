import { act, renderHook } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { useMemoryCardCurrent } from "@/components/agent/memory-card-origin";
import { advanceVaultSessionEpoch, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

const row = { ownerId: "owner", conversationId: "chat", turnId: "turn", timestampMs: 1700000000000 };
const origin = () => ({ ...row, id: "receipt", unlockGeneration: snapshotVaultUnlockGeneration() });

describe("memory card origin", () => {
  it("keeps plaintext out of server markup even with a matching turn", () => {
    function ServerProbe() {
      const current = useMemoryCardCurrent(origin(), row);
      return current() ? <p>Private fact</p> : null;
    }
    expect(renderToString(<ServerProbe />)).toBe("");
  });

  it("invalidates even a previously captured tap predicate on lock", () => {
    const binding = origin();
    const { result } = renderHook(() => useMemoryCardCurrent(binding, row));
    const tap = result.current;
    act(() => advanceVaultSessionEpoch({ renewal: true }));
    expect(tap()).toBe(true);
    act(() => advanceVaultSessionEpoch());
    expect(tap()).toBe(false);
    expect(result.current()).toBe(false);
  });

  it.each([NaN, Infinity, -1, 8_640_000_000_000_001])("rejects invalid date %s", (timestampMs) => {
    const binding = { ...origin(), timestampMs };
    const { result } = renderHook(() => useMemoryCardCurrent(binding, binding));
    expect(result.current()).toBe(false);
  });
});
