import { expect, it } from "vitest";
import { pickDailyTip } from "@/lib/agent/chat-onboarding/chat-onboarding-progress";
import { isFirstChat } from "@/lib/agent/chat-onboarding/use-chat-onboarding";
import type { PreVaultUserState } from "@/lib/services/pre-vault-user-state-service";

const marker = { version: 1, firstChat: true, status: "in_progress", skipped: ["focus", "tone"], answered: [] };
it.each([null, undefined, { ...marker, firstChat: false }, { ...marker, status: "completed" }, { ...marker, skipped: ["focus"] },
  { ...marker, skipped: ["tone"] }, { ...marker, answered: ["name"] }, { ...marker, skipped: ["focus", "tone", "name"] },
])("excludes legacy and settled records", (oneChatOnboarding) => {
  expect(isFirstChat({ setupCompleted: true, oneChatOnboarding } as PreVaultUserState)).toBe(false);
});
it("requires independent root completion", () => {
  for (const setupCompleted of [null, false, true]) {
    expect(isFirstChat({ setupCompleted, oneChatOnboarding: marker } as PreVaultUserState)).toBe(setupCompleted === true);
  }
});
it("retains the bounded daily tips", () => {
  const state = { version: 1 as const, status: "completed" as const, answered: [], skipped: [], completedOn: "2026-12-01", tipDismissedOn: null };
  expect(pickDailyTip(state, "2026-12-01")).toBeNull();
  expect(pickDailyTip(state, "2026-12-02")).toBeTruthy();
  expect(pickDailyTip({ ...state, tipDismissedOn: "2026-12-02" }, "2026-12-02")).toBeNull();
  expect(pickDailyTip(state, "2026-12-05")).toBeNull();
});
