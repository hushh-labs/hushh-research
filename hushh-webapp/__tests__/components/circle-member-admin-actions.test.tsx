import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { CircleMemberActionsMenu } from "@/components/one-location/redesign/circles/circle-member-actions-menu";

describe("CircleMemberActionsMenu admin role controls", () => {
  it("offers Make admin for a non-admin member", async () => {
    const onToggleAdmin = vi.fn(async () => undefined);
    render(
      <CircleMemberActionsMenu
        displayName="Priya"
        initials="PR"
        canShare={false}
        canRemove
        canToggleAdmin
        isAdmin={false}
        busy={false}
        onShare={vi.fn()}
        onRemove={vi.fn(async () => undefined)}
        onToggleAdmin={onToggleAdmin}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Actions for Priya" });
    fireEvent.keyDown(trigger, { key: "Enter" });

    const makeAdmin = await screen.findByRole("menuitem", { name: "Make admin" });
    fireEvent.click(makeAdmin);
    expect(onToggleAdmin).toHaveBeenCalledTimes(1);
  });

  it("offers Remove admin for an existing admin member", async () => {
    const onToggleAdmin = vi.fn(async () => undefined);
    render(
      <CircleMemberActionsMenu
        displayName="Priya"
        initials="PR"
        canShare={false}
        canRemove
        canToggleAdmin
        isAdmin
        busy={false}
        onShare={vi.fn()}
        onRemove={vi.fn(async () => undefined)}
        onToggleAdmin={onToggleAdmin}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Actions for Priya" });
    fireEvent.keyDown(trigger, { key: "Enter" });

    const removeAdmin = await screen.findByRole("menuitem", { name: "Remove admin" });
    expect(removeAdmin).toBeInTheDocument();
    fireEvent.click(removeAdmin);
    expect(onToggleAdmin).toHaveBeenCalledTimes(1);
  });
});
