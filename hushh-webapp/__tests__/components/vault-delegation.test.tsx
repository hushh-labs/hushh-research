import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultDelegationActiveCard } from "@/components/vault-delegation/vault-delegation-active-card";
import { VaultDelegationHistoryList } from "@/components/vault-delegation/vault-delegation-history-list";
import { VaultDelegationRequestCard } from "@/components/vault-delegation/vault-delegation-request-card";
import type { ActiveLease, DelegationRequest, HistoryEntry } from "@/lib/vault-delegation/contracts";

function id(n: number) {
  return `adfc3659-34dc-4f17-b422-${String(n).padStart(12, "0")}`;
}

const request: DelegationRequest = {
  ownerId: id(1),
  requesterId: id(2),
  requestId: id(3),
  credentialId: id(4),
  connectionId: id(5),
  credentialName: "Family flights",
  verifiedHandle: "@alex",
  purpose: "sign_in",
  origin: "https://airline.example",
  maxUses: 2,
};

const now = 1_820_000_000;

const lease: ActiveLease = {
  ...request,
  leaseId: id(6),
  expiresAt: now + 900,
  usedCount: 0,
};

function button(name: string) {
  return screen.getByRole("button", { name });
}

function click(name: string) {
  fireEvent.click(button(name));
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
  vi.stubEnv("NEXT_PUBLIC_VAULT_DELEGATION_ENABLED", "true");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("delegation review", () => {
  it("does not mount any controls or clocks without an explicit dev opt-in", () => {
    vi.stubEnv("NEXT_PUBLIC_VAULT_DELEGATION_ENABLED", undefined);
    vi.useFakeTimers();
    const action = vi.fn();
    const { container } = render(
      <>
        <VaultDelegationRequestCard request={request} onApprove={action} onDecline={action} />
        <VaultDelegationActiveCard lease={lease} onRevoke={action} onRevokeAll={action} />
        <VaultDelegationHistoryList entries={[]} />
      </>,
    );
    expect(container).toBeEmptyDOMElement();
    expect(vi.getTimerCount()).toBe(0);
    expect(action).not.toHaveBeenCalled();
  });

  it("shows the verified recipient and exact scope without exposing full IDs", async () => {
    const approve = vi.fn();
    const { container } = render(
      <VaultDelegationRequestCard request={request} onApprove={approve} onDecline={vi.fn()} />,
    );
    expect(screen.getByText("@alex")).toBeVisible();
    expect(screen.getByText(/Verified · 00000002/)).toBeVisible();
    expect(screen.getByText(request.credentialName)).toBeVisible();
    expect(screen.getByText(request.origin)).toBeVisible();
    expect(screen.getByText("Up to 2 uses")).toBeVisible();
    expect(container.innerHTML).not.toContain(request.requesterId);
    expect(container.querySelector("select")).toBeNull();
    expect(button("15 min")).toHaveAttribute("aria-pressed", "true");
    expect(approve).not.toHaveBeenCalled();
    click("Approve");
    expect(approve).toHaveBeenCalledWith(request, 15);
    expect(await screen.findByText("Approval submitted.")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each(["1", "1440"])("accepts custom minutes at the %s boundary", async (value) => {
    const approve = vi.fn();
    render(<VaultDelegationRequestCard request={request} onApprove={approve} onDecline={vi.fn()} />);
    click("Custom");
    const field = screen.getByLabelText(/Minutes/);
    for (const invalid of ["", "0", "-1", "1.2", "1e2", "1441", "10 minutes"]) {
      fireEvent.change(field, { target: { value: invalid } });
      expect(button("Approve")).toBeDisabled();
      expect(button("Decline")).toBeEnabled();
    }
    fireEvent.change(field, { target: { value } });
    expect(approve).not.toHaveBeenCalled();
    click("Approve");
    expect(approve).toHaveBeenCalledWith(request, Number(value));
    await screen.findByText("Approval submitted.");
  });

  it("prevents competing actions and ignores a stale completion after a scope change", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const approve = vi.fn(() => pending);
    const decline = vi.fn();
    const view = (item: DelegationRequest) => (
      <VaultDelegationRequestCard request={item} onApprove={approve} onDecline={decline} />
    );
    const { rerender } = render(view(request));
    click("1 hour");
    click("Approve");
    click("Approve");
    click("Decline");
    expect(approve).toHaveBeenCalledExactlyOnceWith(request, 60);
    expect(decline).not.toHaveBeenCalled();
    const changed = { ...request, origin: "https://other.example" };
    rerender(view(changed));
    await act(async () => { finish(); });
    expect(button("15 min")).toHaveAttribute("aria-pressed", "true");
    click("Decline");
    expect(decline).toHaveBeenCalledExactlyOnceWith(changed);
    await screen.findByText("Decline submitted.");
  });

  it("submits only the exact reviewed scope, even if the source object changes", async () => {
    const item = { ...request };
    const approve = vi.fn();
    render(<VaultDelegationRequestCard request={item} onApprove={approve} onDecline={vi.fn()} />);
    item.origin = "https://other.example";
    click("Approve");
    expect(approve).toHaveBeenCalledExactlyOnceWith(request, 15);
    await screen.findByText("Approval submitted.");
  });

  it("never renders callback errors and permits an explicit retry", async () => {
    const approve = vi.fn().mockRejectedValueOnce(new Error("private-marker"));
    const { container } = render(
      <VaultDelegationRequestCard request={request} onApprove={approve} onDecline={vi.fn()} />,
    );
    click("Approve");
    expect(await screen.findByRole("alert")).toHaveTextContent("Check history before trying again");
    expect(container.innerHTML).not.toContain("private-marker");
    click("Approve");
    await screen.findByText("Approval submitted.");
    expect(approve).toHaveBeenCalledTimes(2);
  });

  it("does not render invalid or self-directed delegations", () => {
    const action = vi.fn();
    const invalid = { ...request, requesterId: request.ownerId };
    const { container } = render(
      <>
        <VaultDelegationRequestCard request={invalid} onApprove={action} onDecline={action} />
        <VaultDelegationActiveCard lease={{ ...lease, verifiedHandle: "" }} onRevoke={action} onRevokeAll={action} />
      </>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe("active access", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
  });

  it("counts down to hard expiry and releases the timer", () => {
    const revoke = vi.fn();
    const { unmount } = render(
      <VaultDelegationActiveCard lease={lease} onRevoke={revoke} onRevokeAll={vi.fn()} />,
    );
    expect(screen.getByRole("timer")).toHaveTextContent("00:15:00");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole("timer")).toHaveTextContent("00:14:59");
    vi.setSystemTime(lease.expiresAt * 1000 - 1000);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText("Access expired.")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks time again on confirmation even before a suspended timer wakes", () => {
    const revokeAll = vi.fn();
    render(<VaultDelegationActiveCard lease={lease} onRevoke={vi.fn()} onRevokeAll={revokeAll} />);
    click("Emergency Revoke All");
    vi.setSystemTime(lease.expiresAt * 1000);
    click("Confirm revoke all");
    expect(revokeAll).not.toHaveBeenCalled();
    expect(screen.getByText("Access expired.")).toBeVisible();
  });

  it("requires confirmation for this owner and forgets it across recipients", async () => {
    const revokeAll = vi.fn();
    const revoke = vi.fn();
    const view = (value: ActiveLease) => (
      <VaultDelegationActiveCard lease={value} onRevoke={revoke} onRevokeAll={revokeAll} />
    );
    const { rerender } = render(view(lease));
    click("Emergency Revoke All");
    click("Cancel");
    click("Emergency Revoke All");
    rerender(view({ ...lease, verifiedHandle: "@kim", requesterId: id(7) }));
    expect(screen.queryByRole("button", { name: "Confirm revoke all" })).toBeNull();
    expect(revokeAll).not.toHaveBeenCalled();
    click("Emergency Revoke All");
    await act(async () => click("Confirm revoke all"));
    expect(revokeAll).toHaveBeenCalledExactlyOnceWith(lease.ownerId);
    expect(revoke).not.toHaveBeenCalled();
    expect(screen.getByText("Emergency revocation submitted.")).toBeVisible();
  });

  it("revokes just the lease in one tap and suppresses controls after the use limit", async () => {
    const revoke = vi.fn();
    const revokeAll = vi.fn();
    const { rerender } = render(
      <VaultDelegationActiveCard lease={lease} onRevoke={revoke} onRevokeAll={revokeAll} />,
    );
    await act(async () => click("Revoke"));
    expect(revoke).toHaveBeenCalledExactlyOnceWith(lease.leaseId);
    expect(revokeAll).not.toHaveBeenCalled();
    expect(screen.getByText("Revocation submitted.")).toBeVisible();
    rerender(
      <VaultDelegationActiveCard
        lease={{ ...lease, leaseId: id(9), usedCount: lease.maxUses }}
        onRevoke={revoke}
        onRevokeAll={revokeAll}
      />,
    );
    expect(screen.getByText("Use limit reached.")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("owner history", () => {
  const events = ["requested", "approved", "declined", "expired", "revoked", "consumed", "refused"] as const;
  const entries: HistoryEntry[] = events.map((event, index) => ({
    id: id(10 + index),
    ownerId: request.ownerId,
    at: now + index,
    request,
    event,
    usedCount: event === "consumed" ? 1 : 0,
  }));
  entries.push({ id: id(18), ownerId: request.ownerId, event: "emergency_revoked_all", at: now + 7, usedCount: 0 });

  it("keeps all audit events and separates unused requests from owner-wide events", () => {
    render(<VaultDelegationHistoryList entries={entries} />);
    const list = within(screen.getByRole("list"));
    expect(list.getAllByRole("listitem")).toHaveLength(8);
    for (const event of ["Requested", "Approved", "Declined", "Expired", "Revoked", "Use authorized", "Refused", "All revoked"]) {
      click(event);
      expect(list.getAllByRole("listitem")).toHaveLength(1);
      expect(list.getByText(event)).toBeVisible();
    }
    click("Used");
    expect(list.getByText("Authorizations: 1")).toBeVisible();
    click("Unused");
    expect(list.getAllByRole("listitem")).toHaveLength(6);
    click("All");
    expect(list.getAllByRole("listitem")).toHaveLength(8);
  });

  it("does not combine owners, repeat event IDs or accept extra credential fields", () => {
    const other = { ...entries[0]!, id: id(31), ownerId: id(32), request: { ...request, ownerId: id(32) } };
    const extra = { ...request, secret: "private-marker" };
    const action = vi.fn();
    const { container } = render(
      <>
        <VaultDelegationHistoryList entries={[...entries, other]} />
        <VaultDelegationHistoryList entries={[...entries, entries[0]!]} />
        <VaultDelegationHistoryList entries={[{ ...entries[0]!, request: extra }]} />
        <VaultDelegationRequestCard request={extra} onApprove={action} onDecline={action} />
        <VaultDelegationActiveCard lease={{ ...lease, ...extra }} onRevoke={action} onRevokeAll={action} />
      </>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("resets history filters when switching owners", () => {
    const { rerender } = render(<VaultDelegationHistoryList entries={entries} />);
    click("Used");
    const ownerId = id(42);
    rerender(<VaultDelegationHistoryList entries={[{ ...entries[0]!, ownerId, request: { ...request, ownerId } }]} />);
    expect(button("All")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("listitem")).toHaveTextContent("Requested");
  });
});
