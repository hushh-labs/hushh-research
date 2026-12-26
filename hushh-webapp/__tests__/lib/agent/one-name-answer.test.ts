import { expect, it } from "vitest";
import { normalizeOneName, oneNameFromIdentity } from "@/lib/agent/one-name-preference";

it.each(["", "  ", "234", "A\nB", "A\u202eB", "<script>", "abcdefghijklmnoPQ"])("rejects %s", (name) => {
  expect(normalizeOneName(name)).toBeNull();
});
it.each(["O’Neil", "Ana María", "abcdefghijklmnop", "नमस्ते"])("preserves %s", (name) => {
  expect(normalizeOneName(name)).toBe(name);
  expect(oneNameFromIdentity({ _private_agent_preferences: { display_name: name } })).toBe(name);
});
