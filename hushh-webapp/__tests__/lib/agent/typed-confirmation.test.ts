// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it } from "vitest";
import {
  REPEAT_YES_WINDOW_MS,
  appActionNeedsTap,
  calendarProposalNeedsTap,
  repeatedConfirmation,
  typedYesDecision,
} from "@/lib/agent/typed-confirmation";

describe("typed yes", () => {
  it("confirms only a single card that a typed answer may confirm", () => {
    expect(typedYesDecision([])).toEqual({ kind: "none" });
    expect(typedYesDecision(["typed_ok"])).toEqual({ kind: "confirm", index: 0 });
    expect(typedYesDecision(["tap_only"])).toEqual({ kind: "tap_only" });
    // Two or more waiting cards: One asks which, whatever their kinds.
    expect(typedYesDecision(["typed_ok", "typed_ok"])).toEqual({ kind: "ask_which" });
    expect(typedYesDecision(["typed_ok", "tap_only"])).toEqual({ kind: "ask_which" });
  });

  it.each([
    "consent.request", "consent.revoke", "auth.sign_in_google", "wallet.reveal", "wallet.add",
    "credentials.share_confirm", "phone_mandate.submit_code", "profile.payouts.redeem",
    "earnings.update_request_pricing", "profile.delete_account", "profile.reset_account",
    "location.trigger_sos", "location.stop_sos", "setup.connect_gmail", "profile.gmail.connect",
    "answer.request.pay", "document.hosted.share_link", "plaid.link", "",
  ])("keeps %s tap only", (actionId) => {
    expect(appActionNeedsTap(actionId, false)).toBe(true);
  });

  it.each([
    "chat.switch_conversation", "chat.start_new", "core_files.apply_edit", "tasks.create",
    "location.rename_circle", "connect.send_request", "finance.commit_portfolio_artifact",
  ])("lets a typed yes confirm %s", (actionId) => {
    expect(appActionNeedsTap(actionId, false)).toBe(false);
  });

  it("keeps every trusted activation tap only", () => {
    expect(appActionNeedsTap("chat.start_new", true)).toBe(true);
  });

  it("keeps Calendar proposals that also send mail tap only", () => {
    const proposal = { type: "calendar.execute_proposal", title: "Focus" };
    expect(calendarProposalNeedsTap(proposal)).toBe(false);
    expect(calendarProposalNeedsTap({ ...proposal, attendees: ["a@example.com"] })).toBe(false);
    expect(calendarProposalNeedsTap({ ...proposal, gmailReply: { to: ["a@example.com"] } })).toBe(true);
    expect(calendarProposalNeedsTap({ ...proposal, attendees: ["a@example.com"], sendUpdates: true })).toBe(true);
    expect(calendarProposalNeedsTap({ type: "calendar.connect" })).toBe(true);
  });

  it("answers a repeated yes with the first result, only in the same chat and window", async () => {
    const result = Promise.resolve("Opened Profile.");
    const last = { conversationId: "c1", settledAtMs: 1_000, result };
    await expect(repeatedConfirmation(last, "c1", 2_000)).resolves.toBe("Opened Profile.");
    expect(repeatedConfirmation(last, "c2", 2_000)).toBeNull();
    expect(repeatedConfirmation(last, "c1", 1_000 + REPEAT_YES_WINDOW_MS + 1)).toBeNull();
    expect(repeatedConfirmation(null, "c1", 2_000)).toBeNull();
    // Still running: the second yes waits for the same result.
    expect(repeatedConfirmation({ ...last, settledAtMs: null }, "c1", 10_000_000)).toBe(result);
  });
});
