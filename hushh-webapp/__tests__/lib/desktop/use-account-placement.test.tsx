import { render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const statusMock = vi.hoisted(() => ({
  getPersonalAgentStatusForRouting: vi.fn(),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getPersonalAgentStatusForRouting: (options?: unknown) =>
      statusMock.getPersonalAgentStatusForRouting(options),
  },
}));

import { LocalAccountPlacementBanner } from "@/components/local-one/local-account-placement";
import {
  classifyAccountPlacement,
  useAccountPlacement,
} from "@/lib/desktop/use-account-placement";

describe("account placement detection", () => {
  beforeEach(() => {
    statusMock.getPersonalAgentStatusForRouting.mockReset();
  });

  it("classifies all five hostingMode states accurately", () => {
    expect(classifyAccountPlacement("unplaced")).toMatchObject({
      kind: "unplaced",
      canSetUpCloud: true,
      canOpenCloud: false,
    });
    expect(classifyAccountPlacement("hussh_pods")).toMatchObject({
      kind: "hussh_pods",
      canSetUpCloud: false,
      canOpenCloud: true,
    });
    expect(classifyAccountPlacement("byoc")).toMatchObject({
      kind: "byoc",
      canSetUpCloud: false,
      canOpenCloud: true,
    });
    expect(classifyAccountPlacement("pending")).toMatchObject({
      kind: "pending",
      canSetUpCloud: false,
      canOpenCloud: false,
    });
    expect(classifyAccountPlacement("unknown")).toMatchObject({
      kind: "unknown",
      canSetUpCloud: false,
      canOpenCloud: false,
    });
    expect(classifyAccountPlacement(undefined)).toMatchObject({
      kind: "unknown",
      canSetUpCloud: false,
      canOpenCloud: false,
    });
  });

  it("does not query status when disabled", () => {
    const { result } = renderHook(() =>
      useAccountPlacement({ enabled: false, ownerId: "user_1" }),
    );
    expect(result.current.status).toBe("idle");
    expect(statusMock.getPersonalAgentStatusForRouting).not.toHaveBeenCalled();
  });

  it.each([
    ["unplaced", "No cloud account yet", true],
    ["hussh_pods", "Private Sandbox detected", false],
    ["byoc", "Your own cloud detected", false],
    ["pending", "Account placement not confirmed yet", false],
    ["unknown", "Account placement could not be confirmed", false],
  ] as const)(
    "reads hostingMode=%s once read-only and renders fail-closed banner copy",
    async (hostingMode, title, showsSetupButton) => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      statusMock.getPersonalAgentStatusForRouting.mockResolvedValue({
        hostingMode,
      });

      const { result } = renderHook(() =>
        useAccountPlacement({ enabled: true, ownerId: "user_1" }),
      );

      await waitFor(() => {
        expect(result.current.status).toBe("resolved");
      });

      expect(statusMock.getPersonalAgentStatusForRouting).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();

      if (result.current.status !== "resolved") throw new Error("expected resolved");
      expect(result.current.kind).toBe(hostingMode);
      expect(result.current.title).toBe(title);

      render(
        <LocalAccountPlacementBanner
          mode="local"
          placement={result.current}
          onSetupCloud={vi.fn()}
          onOpenCloud={vi.fn()}
        />,
      );

      expect(screen.getByText(title)).toBeInTheDocument();
      expect(
        Boolean(screen.queryByRole("button", { name: "Set up cloud" })),
      ).toBe(showsSetupButton);
      expect(
        screen.getByRole("button", { name: "Switch to cloud One" }),
      ).toBeInTheDocument();
      fetchSpy.mockRestore();
    },
  );

  it("fails closed to unknown when the status lookup rejects", async () => {
    statusMock.getPersonalAgentStatusForRouting.mockRejectedValue(
      new Error("network down"),
    );

    const { result } = renderHook(() =>
      useAccountPlacement({ enabled: true, ownerId: "user_1" }),
    );

    await waitFor(() => {
      expect(result.current.status).toBe("resolved");
    });

    if (result.current.status !== "resolved") throw new Error("expected resolved");
    expect(result.current.kind).toBe("unknown");
    expect(result.current.canSetUpCloud).toBe(false);
    expect(result.current.canOpenCloud).toBe(false);
  });
});
