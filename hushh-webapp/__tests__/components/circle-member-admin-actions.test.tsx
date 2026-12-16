import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { CircleMemberActionsMenu } from "@/components/one-location/redesign/circles/circle-member-actions-menu";

describe("CircleMemberActionsMenu admin role controls", () => {
  it("offers Make admin and Remove admin actions for owners", async () => {
    const onToggleAdmin = vi.fn(async () => undefined);
    const { rerender } = render(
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

    rerender(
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

    const triggerAfter = screen.getByRole("button", { name: "Actions for Priya" });
    fireEvent.keyDown(triggerAfter, { key: "Enter" });
    expect(
      await screen.findByRole("menuitem", { name: "Remove admin" }),
    ).toBeInTheDocument();
  });
});
