import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActiveDelegationsPanel } from "@/components/vault-delegation/ActiveDelegationsPanel";
import { DelegationApprovalCard } from "@/components/vault-delegation/DelegationApprovalCard";
import type { ActiveLease, DelegationRequest } from "@/lib/vault-delegation/contracts";

const id = () => crypto.randomUUID();
const ownerId = id();
const other = id();
const request: DelegationRequest = {
  ownerId, requesterId: id(), requestId: id(), credentialId: id(), connectionId: id(),
  verifiedHandle: "@alex", credentialName: "Travel account", origin: "https://airline.example",
  purpose: "sign_in", maxUses: 2,
};
const first: ActiveLease = {
  ...request, leaseId: id(), expiresAt: 2000000900, usedCount: 1,
};
const second: ActiveLease = {
  ...first, requestId: id(), requesterId: id(), connectionId: id(),
  leaseId: id(), verifiedHandle: "@kim", usedCount: 0,
};
const onApprove = vi.fn();
const onDecline = vi.fn();
const onRevoke = vi.fn();
const onRevokeAll = vi.fn();
const approval = (item = request, owner = ownerId) => (
  <DelegationApprovalCard ownerId={owner} request={item} onApprove={onApprove} onDecline={onDecline} />
);
const panel = (leases: readonly ActiveLease[] = [first, second], owner = ownerId) => (
  <ActiveDelegationsPanel ownerId={owner} leases={leases} onRevoke={onRevoke} onRevokeAll={onRevokeAll} />
);
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
  vi.stubEnv("NEXT_PUBLIC_VAULT_DELEGATION_ENABLED", "true");
  vi.useFakeTimers();
  vi.setSystemTime(2000000000000);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("never mounts a disabled or foreign approval", () => {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
  const { container, rerender } = render(<>{approval()}{panel([])}</>);
  expect(container).toBeEmptyDOMElement();
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
  const extra = { ...request, value: "private-marker" };
  rerender(<>
    {approval(request, other)}
    {approval(extra)}
    {panel([first], "")}
  </>);
  expect(container).toBeEmptyDOMElement();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ["disabled", () => { vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat"); return [first, second]; }],
  ["foreign", () => [first, { ...second, ownerId: other }]],
  ["duplicate lease", () => [first, { ...second, leaseId: first.leaseId }]],
  ["duplicate request", () => [first, { ...second, requestId: first.requestId }]],
  ["unexpected field", () => [{ ...first, value: "private-marker" }]],
  ["unsupported name", () => [first, { ...second, credentialName: "<img src=x onerror=alert(1)>" }]],
  ["missing list", () => null as unknown as ActiveLease[]],
])("hides untrusted details but keeps emergency stop: %s", async (_, rows) => {
  const { container } = render(panel(rows()));
  expect(container.querySelector("img")).toBeNull();
  expect(container).not.toHaveTextContent(/private-marker|onerror|@alex|@kim|Travel account|airline/);
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  expect(screen.queryByText("No one has active access.")).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  click("Revoke all access");
  expect(onRevokeAll).not.toHaveBeenCalled();
  await act(async () => { click("Confirm revoke all"); });
  // Always the signed-in owner, never an identity taken from a row.
  expect(onRevokeAll).toHaveBeenCalledExactlyOnceWith(ownerId);
  // New access could appear in a list we cannot read, so the owner can stop again.
  click("Revoke all access");
  await act(async () => { click("Confirm revoke all"); });
  expect(onRevokeAll).toHaveBeenCalledTimes(2);
});

it("reviews an owner-bound snapshot, resets duration and requires an explicit decision", async () => {
  const changed = { ...request, ownerId: other, requestId: id() };
  const { rerender } = render(approval());
  click("1 hour");
  rerender(approval(changed, other));
  expect(button("15 min")).toHaveAttribute("aria-pressed", "true");
  expect(onApprove).not.toHaveBeenCalled();
  await act(async () => { click("Approve"); });
  expect(onApprove).toHaveBeenCalledExactlyOnceWith(changed, 15);
  rerender(approval());
  await act(async () => { click("Decline"); });
  expect(onDecline).toHaveBeenCalledExactlyOnceWith(request);
});

it("has one emergency action and independent per-person countdown and revoke controls", async () => {
  const { container } = render(panel());
  expect(button("Revoke all access")).toBeEnabled();
  expect(screen.getAllByRole("timer")).toHaveLength(2);
  expect(container.querySelector("select")).toBeNull();
  expect(container.innerHTML).not.toContain(ownerId);
  expect(screen.getByText("Uses remaining: 1")).toBeVisible();
  const kim = within(screen.getByRole("article", { name: "@kim" }));
  await act(async () => { fireEvent.click(kim.getByRole("button", { name: "Revoke" })); });
  expect(onRevoke).toHaveBeenCalledExactlyOnceWith(second.leaseId);
  expect(onRevokeAll).not.toHaveBeenCalled();
  expect(button("Revoke")).toBeEnabled();
});

it("explains that every previous approval stops working, including unused ones", async () => {
  render(panel());
  click("Revoke all access");
  expect(screen.getByRole("alert")).toHaveTextContent(/not used their approval yet/i);
  expect(screen.getByRole("alert")).toHaveTextContent(/No previous approval will work again/);
  for (const item of screen.getAllByRole("button", { name: "Revoke" })) expect(item).toBeDisabled();
  click("Cancel");
  expect(onRevokeAll).not.toHaveBeenCalled();
  click("Revoke all access");
  await act(async () => { click("Confirm revoke all"); });
  expect(onRevokeAll).toHaveBeenCalledExactlyOnceWith(ownerId);
  expect(onRevoke).not.toHaveBeenCalled();
  expect(screen.getByText("Emergency revocation submitted.")).toBeVisible();
});

it("cancels stale consent on list or owner changes, even when a prior list returns", () => {
  const { rerender } = render(panel());
  click("Revoke all access");
  rerender(panel([first]));
  rerender(panel());
  expect(button("Revoke all access")).toBeEnabled();
  click("Revoke all access");
  rerender(panel([{ ...first, ownerId: other }], other));
  expect(button("Revoke all access")).toBeEnabled();
  expect(onRevokeAll).not.toHaveBeenCalled();
  rerender(panel([], other));
  expect(screen.getByText("No one has active access.")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

it("keeps a pending submission locked through refresh and ignores its result for another owner", async () => {
  let finish!: () => void;
  onRevokeAll.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const { rerender } = render(panel());
  click("Revoke all access");
  click("Confirm revoke all");
  rerender(panel([second]));
  expect(screen.queryByRole("button", { name: "Revoke all access" })).toBeNull();
  expect(button("Revoke")).toBeDisabled();
  rerender(panel([{ ...first, ownerId: other }], other));
  await act(async () => { finish(); });
  expect(button("Revoke all access")).toBeEnabled();
  expect(screen.queryByText(/submitted/)).toBeNull();
  expect(onRevokeAll).toHaveBeenCalledExactlyOnceWith(ownerId);
});
