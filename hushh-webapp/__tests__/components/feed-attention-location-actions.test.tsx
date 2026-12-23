import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AttentionCase } from "@/lib/services/feed-attention-service";

const calls = vi.hoisted(() => ({ stop: vi.fn(), extend: vi.fn(), stopAll: vi.fn(), token: "vault-owner" }));
vi.mock("@/lib/one-location/service", () => ({ OneLocationService: {
  revokeGrant: calls.stop, setGrantDuration: calls.extend, revokeAllOwnerGrants: calls.stopAll } }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultOwnerToken: calls.token, getVaultOwnerToken: () => calls.token }) }));
vi.mock("@/lib/vault/session-epoch", () => ({ snapshotVaultSessionEpoch: () => "epoch",
  isVaultSessionEpochCurrent: () => true }));
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { FeedAttentionLocationActions } from "@/components/feed/feed-attention-location-actions";

const now = Date.parse("2026-12-23T10:00:00Z");
const expiry = new Date(now + 3600000).toISOString();
const detail = { id: "intent", intent: "location_share", children: ["one", "two", "foreign"].map(id => ({
  source_id: id, location_grant: { id, owned: id !== "foreign", active: true, kind: "share", expires_at: expiry },
})) } as AttentionCase;
beforeEach(() => { calls.stop.mockReset(); calls.extend.mockReset(); calls.stopAll.mockReset(); calls.token = "vault-owner";
  vi.spyOn(Date, "now").mockReturnValue(now); });
afterEach(() => { vi.restoreAllMocks(); });

it("confirms only this intent's owned grants and never invokes the account-wide revoke", async () => {
  calls.stop.mockImplementation(async ({ grantId }) => ({ id: grantId, ownerUserId: "owner", status: "revoked" }));
  const changed = vi.fn().mockResolvedValue(undefined);
  const view = render(<FeedAttentionLocationActions detail={detail} owner="owner" isCurrent={() => true} onChanged={changed} />);
  fireEvent.click(screen.getByRole("button", { name: "Stop sharing with this group" }));
  expect(calls.stop).not.toHaveBeenCalled();
  const confirm = screen.getByRole("button", { name: "Confirm stop" });
  fireEvent.click(confirm); fireEvent.click(confirm);
  expect(await screen.findByRole("status")).toHaveTextContent("2 stopped");
  expect(calls.stop.mock.calls.map(([args]) => args.grantId)).toEqual(["one", "two"]);
  expect(calls.stopAll).not.toHaveBeenCalled(); expect(changed).toHaveBeenCalledTimes(1);
  view.unmount();
});

it("retries only an unconfirmed extension with its identical operation id and payload", async () => {
  calls.extend.mockImplementationOnce(async ({ grantId }) => ({ id: grantId, ownerUserId: "owner", status: "active", expiresAt: new Date(now + 7200000).toISOString() }))
    .mockRejectedValueOnce(new Error("Unconfirmed response"))
    .mockImplementation(async ({ grantId }) => ({ id: grantId, ownerUserId: "owner", status: "active", expiresAt: new Date(now + 7200000).toISOString() }));
  const view = render(<FeedAttentionLocationActions detail={detail} owner="owner" isCurrent={() => true} onChanged={async () => undefined} />);
  fireEvent.click(screen.getByRole("button", { name: "Extend" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm extension" }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1 confirmed; 1 could not be confirmed"));
  const failed = calls.extend.mock.calls[1]![0];
  vi.mocked(Date.now).mockReturnValue(now + 5000);
  await waitFor(() => expect(screen.getByRole("button", { name: "Confirm extension" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Confirm extension" }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("2 extended"));
  expect(calls.extend).toHaveBeenCalledTimes(3);
  expect(calls.extend.mock.calls[2]![0]).toEqual(failed);
  view.unmount();
});

it("does not continue a batch after its owner/vault scope retires", async () => {
  let finish!: (value: object) => void;
  let current = true;
  calls.stop.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const changed = vi.fn();
  const view = render(<FeedAttentionLocationActions detail={detail} owner="owner" isCurrent={() => current} onChanged={changed} />);
  fireEvent.click(screen.getByRole("button", { name: "Stop sharing with this group" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm stop" }));
  await waitFor(() => expect(calls.stop).toHaveBeenCalledTimes(1));
  current = false; calls.token = "retired"; view.unmount();
  await act(async () => finish({ id: "one", ownerUserId: "owner", status: "revoked" }));
  expect(calls.stop).toHaveBeenCalledTimes(1); expect(changed).not.toHaveBeenCalled();
});


it("unwinds the inline confirmation before the Feed detail and retains a group's last active grant", async () => {
  const partial = { ...detail, children: detail.children.map((child, index) => index === 1 ? { ...child, location_grant: { ...child.location_grant!, active: false } } : child) };
  const view = render(<FeedAttentionLocationActions detail={partial} owner="owner" isCurrent={() => true} onChanged={async () => undefined} />);
  fireEvent.click(screen.getByRole("button", { name: "Stop sharing with this group" }));
  expect(screen.getByText(/these 1 person/)).toBeInTheDocument();
  act(() => { expect(unwindBackLayer("/one/feed")).toBe(true); });
  expect(screen.queryByRole("button", { name: "Confirm stop" })).not.toBeInTheDocument();
  expect(calls.stop).not.toHaveBeenCalled();
  view.unmount();
});
