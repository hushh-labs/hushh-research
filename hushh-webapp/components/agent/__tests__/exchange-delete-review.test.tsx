import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useExchangeDeleteReview } from "@/components/agent/workspace/use-exchange-delete-review";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { advanceVaultSessionEpoch, snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

type Options = Parameters<typeof useExchangeDeleteReview>[0];

function Harness(props: Options) {
  const { requestDeleteExchange, deleteExchangeDialog } = useExchangeDeleteReview(props);
  return (
    <>
      <button type="button" onClick={() => requestDeleteExchange("reply-a")}>Review</button>
      {deleteExchangeDialog}
    </>
  );
}

function openReview(overrides: Partial<Options> = {}) {
  const onDelete = vi.fn();
  const props = {
    ownerId: "owner", conversationId: "thread", pathname: "/one", active: true,
    unlockGeneration: snapshotVaultUnlockGeneration(), isCurrent: () => true, onDelete,
    ...overrides,
  };
  const view = render(<Harness {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  return { ...view, props, onDelete, dialog: screen.getByRole("alertdialog") };
}

describe("One exchange deletion review", () => {
  it("keeps the prompt simple and reveals history and memory details under Learn more", () => {
    const { dialog, onDelete } = openReview();
    expect(dialog).toHaveAccessibleName("Delete this message?");
    expect(dialog).toHaveAccessibleDescription(/Removes your message and One’s reply.*This can’t be undone/);
    expect(within(dialog).queryByTestId("exchange-delete-details")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Learn more" }));
    expect(within(dialog).getByTestId("exchange-delete-details")).toHaveTextContent(
      /chat history and future context.*Saved memories stay in Memory.*Completed actions won’t be undone/,
    );
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith("reply-a");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("does not promise remote deletion for a chat without a conversation ID", () => {
    const { dialog, onDelete } = openReview({ conversationId: null });
    expect(dialog).toHaveAccessibleName("Remove from this screen?");
    expect(dialog).toHaveAccessibleDescription(/Hides this message from this screen only/);
    expect(within(dialog).queryByRole("button", { name: "Delete" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Learn more" }));
    expect(within(dialog).getByTestId("exchange-delete-details")).toHaveTextContent(
      /still appear in chat history/,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith("reply-a");
  });

  it.each(["Cancel", "Escape", "Back"])("dismisses on %s without deleting", (action) => {
    const { dialog, onDelete, props } = openReview();
    if (action === "Back") {
      act(() => { expect(unwindBackLayer(props.pathname)).toBe(true); });
    } else if (action === "Escape") {
      fireEvent.keyDown(dialog, { key: "Escape" });
    } else {
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    }
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it.each([
    { ownerId: "another-owner" }, { conversationId: "another-thread" }, { active: false },
    { pathname: "/another-route" }, { unlockGeneration: -1 },
  ])("discards a stale confirmation across %o, including on return", (change) => {
    const { props, rerender, onDelete } = openReview();
    rerender(<Harness {...props} {...change} />);
    rerender(<Harness {...props} />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it.each(["vault", "thread"])("rechecks the live %s at confirmation before a rerender", (change) => {
    let current = true;
    const { dialog, onDelete } = openReview({ isCurrent: () => current });
    if (change === "vault") advanceVaultSessionEpoch();
    else current = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(onDelete).not.toHaveBeenCalled();
  });
});
