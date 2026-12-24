import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import { PodSessionLockdownControl } from "@/components/connections/pod-session-lockdown-row";

const toastErrorMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    ownerPodRequest: vi.fn(),
  },
}));

vi.mock("@hushh/morphy/ui/morphy", async (original) => ({
  ...(await original<object>()),
  morphyToast: { error: toastErrorMock, success: vi.fn() },
}));

describe("PodSessionLockdownControl plain background-work toggle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner("owner-1");
  });

  it("flips optimistically at 0ms without disabling the switch and rolls back on failure", async () => {
    let rejectSave!: (reason?: unknown) => void;
    vi.mocked(ApiService.ownerPodRequest)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ config: { session_only_lockdown: false } }),
          { status: 200 },
        ),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((_resolve, reject) => {
            rejectSave = reject;
          }),
      );

    render(<PodSessionLockdownControl />);
    const control = await screen.findByTestId("pod-session-only-lockdown");
    expect(control).toHaveTextContent("Work in the background");
    expect(control).toHaveTextContent(
      "On · One finishes tasks, drafts, and memory updates while you are away.",
    );

    const toggle = screen.getByRole("switch", {
      name: "Work in the background",
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).not.toBeDisabled();

    // 0ms optimistic flip while request is still in flight
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).not.toBeDisabled();
    expect(control).toHaveTextContent(
      "Off · One works only while you have the app open.",
    );

    // Reject in-flight save -> rolls back and toasts error
    rejectSave(new Error("pod unreachable"));
    await waitFor(() => {
      expect(toggle).toHaveAttribute("aria-checked", "true");
    });
    expect(control).toHaveTextContent(
      "On · One finishes tasks, drafts, and memory updates while you are away.",
    );
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Could not update background work setting. Try again.",
    );
  });
});
