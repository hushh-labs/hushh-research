import { expect, it, vi } from "vitest";
import { MessageSafetyService } from "@/lib/services/message-safety-service";

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch } }));
const target = { threadId: "thread", messageId: "received", token: "fixture" };

it("routes a Circle report with no sender override and requires a report receipt", async () => {
  apiFetch.mockResolvedValueOnce(Response.json({ blocked: true }));
  await expect(MessageSafetyService.submit({ ...target, kind: "circle", action: "report", reason: "spam" }))
    .rejects.toThrow("unconfirmed");
  expect(apiFetch).toHaveBeenLastCalledWith("/api/one/circles/thread/chat/safety", expect.objectContaining({
    method: "POST", body: JSON.stringify({ messageId: "received", action: "report", reason: "spam" }),
  }));
});

it("requires a confirmed DM block and never converts a failed request to success", async () => {
  const input = { ...target, kind: "direct", action: "block" } as const;
  apiFetch.mockResolvedValueOnce(Response.json({ blocked: true }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ blocked: true }));
  await expect(MessageSafetyService.submit(input)).rejects.toThrow("confirm the block");
  await expect(MessageSafetyService.submit(input)).resolves.toBeUndefined();
  expect(apiFetch).toHaveBeenLastCalledWith("/api/one/messages/conversations/thread/safety",
    expect.objectContaining({ body: JSON.stringify({ messageId: "received", action: "block" }) }));
});
