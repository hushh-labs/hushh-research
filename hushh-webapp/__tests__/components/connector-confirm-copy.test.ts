import { describe, expect, it } from "vitest";
import { connectorConfirmCopy } from "@/components/agent/connector-confirm";

describe("connector confirmation copy", () => {
  it.each([
    ["mail", "Disconnect Gmail?"],
    ["drive", "Disconnect Google Drive?"],
    ["calendar", "Disconnect Google Calendar?"],
  ])("names %s the way its provider does", (target, title) => {
    expect(connectorConfirmCopy(target).title).toBe(title);
  });

  // The dialog opens without knowing what else is connected, so it may not claim
  // that a named sibling, or anything at all, is still connected.
  it.each(["mail", "drive", "calendar", "calendar:second"])(
    "does not say another service is connected when disconnecting %s",
    (target) => {
      const { description } = connectorConfirmCopy(target);
      expect(description).not.toMatch(/(?:Gmail|Mail|Drive|Calendar|connections) stays? (?:connected|active)/i);
    },
  );
});
