import { describe, expect, it } from "vitest";

import { parseAgentToolResultExperience } from "@/lib/agent/agui-structured-experiences";
import { parseVaultLoginShare, parseVaultLoginToolResult } from "@/lib/agent/vault-login-experiences";

const offerId = "0123456789abcdef0123456789abcdef";

describe("vault login chat cards", () => {
  it("parses the save card from the tool result", () => {
    const result = { status: "card_offered", structured: { type: "one.vault_login_save.v1", offerId, website: "netflix.com" } };
    expect(parseVaultLoginToolResult("show_save_login_card", result)).toEqual({ type: "one.vault_login_save.v1", offerId, website: "netflix.com" });
    expect(parseAgentToolResultExperience("show_save_login_card", JSON.stringify(result)))
      .toMatchObject({ type: "one.vault_login_save.v1", offerId });
  });

  it("drops anything that looks like a secret or an address", () => {
    const card = parseVaultLoginShare({
      type: "one.vault_login_share.v1", offerId, person: "chris@example.com", website: "https://x.com/?p=secret", minutes: 7,
    });
    expect(card).toEqual({ type: "one.vault_login_share.v1", offerId, person: "", website: "", minutes: 10 });
  });

  it("ignores other tools and other statuses", () => {
    expect(parseVaultLoginToolResult("show_market_gainers", { status: "card_offered", structured: {} })).toBeNull();
    expect(parseVaultLoginToolResult("show_save_login_card", { status: "error" })).toBeNull();
  });
});
