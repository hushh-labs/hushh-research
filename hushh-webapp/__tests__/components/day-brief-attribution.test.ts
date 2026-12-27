import { expect, it } from "vitest";
import { agentActivityIconForTool, canonicalAdkToolBadge, connectorBrandForTool } from "@/components/agent/agent-turn-stream-panel";

it("keeps the day brief visible without attributing a cross-source read to Calendar", () => {
  expect(connectorBrandForTool("read_my_day", "calendar")).toBeNull();
  expect(canonicalAdkToolBadge("read_my_day")).toBe("read_my_day");
  expect(agentActivityIconForTool("read_my_day")).toBe("action");
  expect(connectorBrandForTool("calendar_events")).toBe("calendar");
});
