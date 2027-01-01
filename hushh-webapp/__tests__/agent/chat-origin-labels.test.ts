import { describe, expect, it } from "vitest";

import {
  filterVisibleUnifiedConversations,
  getChatOriginMeta,
  resolveChatOrigin,
  tagConversationsWithOrigin,
} from "@/lib/agent/chat-origin-labels";

describe("chat origin labels", () => {
  it("returns concise non-truncated execution and storage labels", () => {
    expect(getChatOriginMeta("cloud")).toEqual({
      origin: "cloud",
      executionLabel: "Cloud",
      storageLabel: "Saved in cloud",
      localOnly: false,
    });
    expect(getChatOriginMeta("puppy")).toEqual({
      origin: "puppy",
      executionLabel: "Paired computer",
      storageLabel: "Saved in cloud",
      localOnly: false,
    });
    expect(getChatOriginMeta("local")).toEqual({
      origin: "local",
      executionLabel: "This computer",
      storageLabel: "Saved on this computer",
      localOnly: true,
    });

    for (const origin of ["cloud", "puppy", "local"] as const) {
      const meta = getChatOriginMeta(origin);
      expect(meta.executionLabel).not.toContain("...");
      expect(meta.storageLabel).not.toContain("...");
    }
  });

  it("resolves fallback origin from active surface without mutating inputs", () => {
    const raw = [{ id: "a", title: "Cloud chat" }];
    const tagged = tagConversationsWithOrigin(raw, "local");
    expect(raw[0]).not.toHaveProperty("chat_origin");
    expect(tagged[0].chat_origin).toBe("local");

    expect(resolveChatOrigin({}, "one")).toBe("cloud");
    expect(resolveChatOrigin({}, "puppy")).toBe("puppy");
    expect(resolveChatOrigin({ chat_origin: "local" }, "one")).toBe("local");
  });

  it("hides local chats off desktop while keeping cloud and Puppy chats visible", () => {
    const rows = [
      { id: "c1", chat_origin: "cloud" as const },
      { id: "p1", chat_origin: "puppy" as const },
      { id: "l1", chat_origin: "local" as const },
    ];

    expect(
      filterVisibleUnifiedConversations(rows, { isDesktop: false }).map((r) => r.id),
    ).toEqual(["c1", "p1"]);
    expect(
      filterVisibleUnifiedConversations(rows, { isDesktop: true }).map((r) => r.id),
    ).toEqual(["c1", "p1", "l1"]);
  });
});
