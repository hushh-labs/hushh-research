/** @vitest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { overviewPost } from "../mail-overview-client";
import { useMailboxPortrait } from "../use-mailbox-portrait";

vi.mock("../mail-overview-client", async importOriginal => ({
  ...await importOriginal<typeof import("../mail-overview-client")>(),
  overviewPost: vi.fn(),
}));

const mailbox = {
  userId: "fixture-owner",
  account: "mailbox",
  address: "receiver@example.test",
  revision: "original-grant",
  vaultOwnerToken: "fixture-vault-capability",
  ready: true,
};
const photoUrl = "https://lh3.googleusercontent.com/a-/fixture";
const response = { account: mailbox.account, address: mailbox.address, name: "Receiver", photo_url: photoUrl };

describe("Shared Mail receiver portrait", () => {
  beforeEach(() => vi.mocked(overviewPost).mockReset());

  it("waits for board readiness and discards a previous portrait when the same mailbox reconnects", async () => {
    vi.mocked(overviewPost).mockResolvedValueOnce(response).mockResolvedValueOnce(null);
    const { result, rerender } = renderHook(useMailboxPortrait, { initialProps: { ...mailbox, ready: false } });
    expect(overviewPost).not.toHaveBeenCalled();

    rerender(mailbox);
    await waitFor(() => expect(result.current?.photoUrl).toBe(photoUrl));
    rerender({ ...mailbox, revision: "replacement-grant" });
    expect(result.current).toBeNull();
    await waitFor(() => expect(overviewPost).toHaveBeenCalledTimes(2));
    expect(result.current).toBeNull();
  });

  it("clears a portrait when readiness is lost and the new response has the wrong mailbox", async () => {
    vi.mocked(overviewPost).mockResolvedValueOnce(response).mockResolvedValueOnce({ ...response, address: "other@example.test" });
    const { result, rerender } = renderHook(useMailboxPortrait, { initialProps: mailbox });
    await waitFor(() => expect(result.current?.photoUrl).toBe(photoUrl));

    rerender({ ...mailbox, ready: false });
    expect(result.current).toBeNull();
    rerender(mailbox);
    expect(result.current).toBeNull();
    await waitFor(() => expect(overviewPost).toHaveBeenCalledTimes(2));
    expect(result.current).toBeNull();
  });
});
