import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageSafetyDialog } from "@/components/direct-messages/message-safety-dialog";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { MessageSafetyService } from "@/lib/services/message-safety-service";

vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: { success: vi.fn() } }));
const target = { kind: "direct", ownerId: "alice", threadId: "chat", messageId: "message" } as const;
beforeEach(() => { publishValidatedAuthSessionOwner(target.ownerId); });
afterEach(() => { vi.restoreAllMocks(); publishValidatedAuthSessionOwner(null); });

it("keeps a failed report retryable and sends only IDs, token and selected reason once per attempt", async () => {
  const submit = vi.spyOn(MessageSafetyService, "submit").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const close = vi.fn();
  render(<MessageSafetyDialog {...target} action="report" getToken={async () => "token"} onClose={close} />);
  fireEvent.click(screen.getByLabelText("Harassment"));
  const send = screen.getByRole("button", { name: "Submit report" });
  fireEvent.click(send);
  fireEvent.click(send);
  expect(await screen.findByRole("alert")).toHaveTextContent("Please wait before retrying");
  expect(submit).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(send);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenLastCalledWith({
    kind: "direct", threadId: "chat", messageId: "message", action: "report", token: "token", reason: "harassment",
  });
});

it.each(["token", "submit"])("retires a block during %s when the same owner signs back in", async stage => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const submit = vi.spyOn(MessageSafetyService, "submit").mockReturnValue(pending);
  const blocked = vi.fn();
  render(<MessageSafetyDialog {...target} action="block" onBlocked={blocked} onClose={vi.fn()}
    getToken={async () => { if (stage === "token") await pending; return "token"; }} />);
  fireEvent.click(screen.getByRole("button", { name: "Block" }));
  if (stage === "submit") await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  await act(async () => {
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner(target.ownerId);
    finish();
    await pending;
  });
  expect(submit).toHaveBeenCalledTimes(stage === "token" ? 0 : 1);
  expect(blocked).not.toHaveBeenCalled();
});
