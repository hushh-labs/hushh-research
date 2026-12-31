import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { LocalOneChat } from "@/components/local-one/local-one-chat";
import type { LocalVaultState } from "@/lib/desktop/vault";

vi.mock("@/components/local-one/local-chat", () => ({ LocalChat: () => <p>The chat</p> }));
vi.mock("@/lib/utils/clipboard", () => ({ copyToClipboard: async () => true }));

function open(state: LocalVaultState) {
  let tell: (next: LocalVaultState) => void = () => {};
  const vault = {
    status: async () => state,
    needsRecoveryKey: vi.fn(async () => true),
    renewRecoveryKey: vi.fn(async (password: string) => (password === "right" ? { recoveryKey: "HRK-NEW" } : null)),
    confirmRecoveryKey: vi.fn(async () => {}),
    unlock: vi.fn(async () => (tell("unlocked"), true)),
    onState: (listener: typeof tell) => ((tell = listener), () => {}),
  };
  window.__HUSHH_DESKTOP__ = { vault, agent: {} } as never;
  render(<LocalOneChat onChangeModel={() => {}} />);
  return vault;
}

it("shows a new recovery key after unlocking when the first was never saved", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const vault = open("locked");
  const field = await screen.findByLabelText("Password");
  const unlock = (password: string) => {
    fireEvent.change(field, { target: { value: password } });
    fireEvent.submit(field.closest("form")!);
  };
  unlock("wrong");
  await screen.findByText("That password doesn't open this vault.");
  expect(vault.unlock).not.toHaveBeenCalled();
  unlock("right");
  await screen.findByText("HRK-NEW");
  expect(screen.queryByRole("button", { name: "Close" })).toBeNull();

  const done = screen.getByRole("button", { name: "I've Saved My Recovery Key" }) as HTMLButtonElement;
  expect(done.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Copy Key" }));
  await waitFor(() => expect(done.disabled).toBe(false));
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(done.disabled).toBe(false);
  fireEvent.click(done);
  await screen.findByText("The chat");
  expect(vault.confirmRecoveryKey).toHaveBeenCalled();
  vi.useRealTimers();
});

it("says so when a newer One made the vault", async () => {
  open("newer");
  expect(await screen.findByRole("heading", { name: "Update One" })).toBeTruthy();
});
