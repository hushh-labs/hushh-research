import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolvePublicInvite: vi.fn(),
  token: "public-token",
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: mocks.token }),
}));

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    resolvePublicInvite: mocks.resolvePublicInvite,
  },
}));

import { ApiError } from "@/lib/services/api-client";

import PublicLocationViewPageClient from "@/app/one/location/view/[token]/page-client";

function endedInviteError() {
  return new ApiError("This live location link is no longer active.", 410, {
    detail: { code: "LOCATION_PUBLIC_INVITE_NOT_ACTIVE" },
  });
}

/**
 * Expiry is relative to the run, not a literal date. The fixture used to pin
 * 2026-05-20, which silently became a past timestamp — harmless while nothing
 * compared it to the clock, and an "already expired" link the moment the
 * countdown landed.
 */
function invitePayload(
  expiresInMs: number,
  ownerLabel: string = "Neelesh Meena",
) {
  return {
    invite: {
      status: "active",
      durationHours: 1,
      expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
      ownerLabel,
      locationAvailable: true,
    },
    publicLocation: {
      latitude: 28.6139,
      longitude: 77.209,
      accuracyM: 18,
      capturedAt: new Date(Date.now() - 60_000).toISOString(),
      sourcePlatform: "web",
    },
  };
}

describe("PublicLocationViewPageClient", () => {
  it.each(["revoked","expired"])("terminal link %s has no live claims", async (status)=>{
    const data=invitePayload(3600000);
    data.invite.status=status;
    mocks.resolvePublicInvite.mockResolvedValueOnce(data);
    render(<PublicLocationViewPageClient/>);
    expect(await screen.findByText("Link "+status)).toBeTruthy();
    expect(screen.queryByText(/live location/i)).toBeNull();
    expect(screen.queryByTitle("Live location map")).toBeNull();
    expect(screen.queryByText(/Shared securely/)).toBeNull();
  });
  it("no live label on malformed coordinates",async()=>{
    const data=invitePayload(3600000);
    data.publicLocation.latitude=100;
    mocks.resolvePublicInvite.mockResolvedValueOnce(data);
    render(<PublicLocationViewPageClient/>);
    await screen.findByText(/no location has been attached/);
    expect(screen.queryByText("Live")).toBeNull();
  });

  beforeEach(() => {
    mocks.token = "public-token";
    mocks.resolvePublicInvite.mockResolvedValue(
      invitePayload(2 * 60 * 60 * 1000),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens a shared location directly without visitor intake", async () => {
    render(<PublicLocationViewPageClient />);

    await waitFor(() =>
      expect(mocks.resolvePublicInvite).toHaveBeenCalledWith("public-token"),
    );

    const map = await screen.findByTitle("Live location map");
    expect(map).toHaveAttribute("data-viewport-reset-key", "0");
    fireEvent.click(
      screen.getByRole("button", { name: "Recenter live location map" }),
    );

    expect(screen.getByTitle("Live location map")).toBe(map);
    expect(map).toHaveAttribute("data-viewport-reset-key", "1");
    expect(mocks.resolvePublicInvite).toHaveBeenCalledTimes(1);
    expect(screen.queryByPlaceholderText("Your name")).toBeNull();
    expect(screen.queryByPlaceholderText("Phone number")).toBeNull();
    expect(screen.queryByPlaceholderText("Optional message")).toBeNull();
  });

  it("names the person who shared, rather than a category", async () => {
    // Every shared link opened as "A trusted person" because
    // `create_public_invite` never wrote `metadata.owner_safe_label` — the one
    // field the recipient payload reads for a name. The recipient is deciding
    // whether they know the sender; a category cannot answer that.
    render(<PublicLocationViewPageClient />);

    expect(
      await screen.findByText("Neelesh Meena's live location"),
    ).toBeTruthy();
    expect(
      screen.getByText(/Live updates appear here automatically/),
    ).toBeTruthy();
    expect(screen.getByText("Latest update")).toBeTruthy();
    expect(screen.getAllByText(/Neelesh Meena/i)).toHaveLength(1);
    expect(screen.queryByText(/A trusted person/)).toBeNull();
  });

  it("keeps a generic line when the sender resolves to no name at all", async () => {
    // The server's fallback is a sentence fragment, so it must never be
    // possessive'd into a title: "A trusted person's live location".
    mocks.resolvePublicInvite.mockResolvedValue(
      invitePayload(30 * 60 * 1000, "A trusted person"),
    );
    render(<PublicLocationViewPageClient />);

    expect(await screen.findByText("Shared location")).toBeTruthy();
    expect(
      screen.getByText(/Live updates appear here automatically/),
    ).toBeTruthy();
    expect(screen.queryByText(/A trusted person's/)).toBeNull();
  });

  it("marks the map Live rather than describing who could open the link", async () => {
    render(<PublicLocationViewPageClient />);

    const badge = await screen.findByText("Live");
    expect(badge).toBeTruthy();
    // A calm, high-contrast glass chip: the green communicates live state,
    // while the neutral surface avoids a heavy block over the map.
    const chip = badge.closest("div");
    expect(chip?.className).toContain("bg-white/90");
    expect(chip?.className).toContain("text-[color:var(--app-success)]");
    expect(chip?.className).not.toContain("bg-[color:var(--app-success)]");
    expect(chip?.className).not.toContain("var(--app-accent)");
    expect(screen.queryByText("Public location")).toBeNull();
  });

  it("keeps the directions action compact and centered", async () => {
    render(<PublicLocationViewPageClient />);

    const directions = await screen.findByRole("link", { name: "Directions" });
    expect(directions).toHaveClass("w-fit", "min-w-36", "rounded-full");
    expect(directions).not.toHaveClass("w-full");
  });

  it("counts the window down instead of printing a timestamp to subtract", async () => {
    mocks.resolvePublicInvite.mockResolvedValue(invitePayload(90 * 60 * 1000));
    render(<PublicLocationViewPageClient />);

    // "1h 29m" rather than the old "Expires <date>" + "1h public viewing
    // window" pair, which made the reader do the arithmetic.
    expect(await screen.findByText(/Expires in 1h 29m/)).toBeTruthy();
  });

  it("takes the location off screen when the window closes while the tab is open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.resolvePublicInvite
      .mockResolvedValueOnce(invitePayload(5_000))
      .mockRejectedValue(endedInviteError());

    render(<PublicLocationViewPageClient />);
    expect(await screen.findByTitle("Live location map")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(6_000);
    });

    // The server refuses an expired token, but nobody reloads a map they are
    // already looking at — so without this the link outlives its own expiry
    // for as long as the tab stays open.
    await waitFor(() =>
      expect(screen.queryByTitle("Live location map")).toBeNull(),
    );
    expect(screen.getByText(/Link expired/)).toBeTruthy();
    expect(screen.getByText(/viewing window closed/i)).toBeTruthy();
  });

  it("keeps the pin current instead of freezing where the sender pressed Share", async () => {
    // The page read the link exactly once, on mount, and the snapshot on the
    // row was written exactly once, at create time. So a link sold as a live
    // location showed one point for its whole window.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const moved = invitePayload(60 * 60 * 1000);
    moved.publicLocation = {
      ...moved.publicLocation,
      latitude: 25.1441,
      longitude: 75.8446,
      capturedAt: new Date().toISOString(),
    };
    mocks.resolvePublicInvite
      .mockResolvedValueOnce(invitePayload(60 * 60 * 1000))
      .mockResolvedValue(moved);

    render(<PublicLocationViewPageClient />);
    await act(async () => {
      await Promise.resolve();
    });
    await screen.findByTitle("Live location map");
    expect(mocks.resolvePublicInvite).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(16_000);
    });

    expect(mocks.resolvePublicInvite.mock.calls.length).toBeGreaterThan(1);
    expect(
      screen.getByTitle("Live location map").getAttribute("data-map-query") ||
        screen.getByTitle("Live location map").getAttribute("src") ||
        "",
    ).toContain("25.144100");
  });

  it("asks the server before believing a viewer clock that says expired", async () => {
    // The countdown is expiresAt - Date.now(). A device running a few minutes
    // fast would take the map away while the server was still serving the
    // link -- a link created for an hour, gone early, for no reason the person
    // can see. That is the reported symptom, produced entirely on the client.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // Opens with a window that is about to close by this browser's clock...
    mocks.resolvePublicInvite.mockResolvedValueOnce(invitePayload(3_000));
    // ...but every later read says there is still half an hour on it.
    mocks.resolvePublicInvite.mockResolvedValue(invitePayload(30 * 60 * 1000));

    render(<PublicLocationViewPageClient />);
    expect(await screen.findByTitle("Live location map")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });

    await waitFor(() =>
      expect(mocks.resolvePublicInvite.mock.calls.length).toBeGreaterThan(1),
    );
    // Still watching, on the server's window rather than this device's.
    expect(screen.getByTitle("Live location map")).toBeTruthy();
    expect(screen.queryByText(/Link expired/)).toBeNull();
  });

  it("takes the location away when the server refuses the link", async () => {
    // Revoked mid-view. The countdown has not run out, but the link is gone.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.resolvePublicInvite.mockResolvedValueOnce(invitePayload(3_000));
    mocks.resolvePublicInvite.mockRejectedValue(endedInviteError());

    render(<PublicLocationViewPageClient />);
    expect(await screen.findByTitle("Live location map")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });

    await waitFor(() =>
      expect(screen.queryByTitle("Live location map")).toBeNull(),
    );
    expect(screen.getByText(/Link expired/)).toBeTruthy();
  });

  it("removes a revoked map on the next poll even with an hour remaining", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.resolvePublicInvite
      .mockResolvedValueOnce(invitePayload(60 * 60 * 1000))
      .mockRejectedValue(endedInviteError());
    render(<PublicLocationViewPageClient />);
    expect(await screen.findByTitle("Live location map")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(16_000);
    });
    expect(screen.queryByTitle("Live location map")).toBeNull();
    const requests = mocks.resolvePublicInvite.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(mocks.resolvePublicInvite).toHaveBeenCalledTimes(requests);
  });

  it("retains a server-approved link when the same expiry is behind the viewer clock", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const payload = invitePayload(3_000);
    mocks.resolvePublicInvite.mockResolvedValue(payload);
    render(<PublicLocationViewPageClient />);
    expect(await screen.findByTitle("Live location map")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(16_000);
    });
    expect(mocks.resolvePublicInvite.mock.calls.length).toBeGreaterThan(1);
    expect(screen.getByTitle("Live location map")).toBeTruthy();
    expect(screen.queryByText(/Link expired/)).toBeNull();
  });

  it("retries a transient expiry-check failure without declaring the link expired", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.resolvePublicInvite
      .mockResolvedValueOnce(invitePayload(3_000))
      .mockRejectedValueOnce(new ApiError("Temporarily unavailable", 503))
      .mockResolvedValue(invitePayload(30 * 60 * 1000));
    render(<PublicLocationViewPageClient />);
    expect(await screen.findByTitle("Live location map")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });
    expect(screen.queryByText(/Link expired/)).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(mocks.resolvePublicInvite.mock.calls.length).toBeGreaterThan(2);
    expect(screen.getByTitle("Live location map")).toBeTruthy();
  });

  it("hides a past-deadline pin during an outage, then restores it if the server renews the link", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.resolvePublicInvite
      .mockResolvedValueOnce({ ...invitePayload(60 * 60 * 1000), expiresInSeconds: 3 })
      .mockRejectedValueOnce(new ApiError("Temporarily unavailable", 503))
      .mockResolvedValue({ ...invitePayload(60 * 60 * 1000), expiresInSeconds: 1800 });

    render(<PublicLocationViewPageClient />);
    expect(await screen.findByTitle("Live location map")).toBeTruthy();
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(screen.queryByTitle("Live location map")).toBeNull();
    expect(screen.getByText(/Checking whether this live location link is still active/)).toBeTruthy();
    expect(screen.queryByText(/Link expired/)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(await screen.findByTitle("Live location map")).toBeTruthy();
  });

  it.each([404, 410])(
    "recovers from an untyped %i instead of permanently expiring a valid link",
    async (status) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      mocks.resolvePublicInvite
        .mockResolvedValueOnce(invitePayload(60 * 60 * 1000))
        .mockRejectedValueOnce(new ApiError("Request failed", status))
        .mockResolvedValue(invitePayload(60 * 60 * 1000));

      render(<PublicLocationViewPageClient />);
      expect(await screen.findByTitle("Live location map")).toBeTruthy();
      await act(async () => {
        vi.advanceTimersByTime(16_000);
      });
      expect(screen.getByTitle("Live location map")).toBeTruthy();
      expect(screen.queryByText(/Link expired/)).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      expect(mocks.resolvePublicInvite.mock.calls.length).toBeGreaterThan(2);
      expect(screen.getByTitle("Live location map")).toBeTruthy();
    },
  );

  it("keeps checking after an untyped 404 on the first open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.resolvePublicInvite
      .mockRejectedValueOnce(new ApiError("Route temporarily unavailable", 404))
      .mockResolvedValue(invitePayload(60 * 60 * 1000));

    render(<PublicLocationViewPageClient />);
    expect(await screen.findByText(/Retrying automatically/)).toBeTruthy();
    expect(screen.queryByText(/Link expired/)).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(16_000);
    });
    expect(await screen.findByTitle("Live location map")).toBeTruthy();
    expect(screen.queryByText(/Retrying automatically/)).toBeNull();
  });

  it("discards an earlier token's response after navigating to another link", async () => {
    let resolveOld!: (value: ReturnType<typeof invitePayload>) => void;
    mocks.resolvePublicInvite
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
      )
      .mockRejectedValue(
        new ApiError("This live location link is invalid.", 404, {
          detail: { code: "LOCATION_PUBLIC_INVITE_INVALID" },
        }),
      );
    const { rerender } = render(<PublicLocationViewPageClient />);
    mocks.token = "another-token";
    rerender(<PublicLocationViewPageClient />);
    expect(
      await screen.findByText("This live location link is invalid."),
    ).toBeTruthy();
    await act(async () => {
      resolveOld(invitePayload(60 * 60 * 1000));
    });
    expect(screen.queryByTitle("Live location map")).toBeNull();
    expect(screen.queryByText("Neelesh Meena's live location")).toBeNull();
  });

  it("does not overlap polls while a previous request is still pending", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let resolvePoll!: (value: ReturnType<typeof invitePayload>) => void;
    mocks.resolvePublicInvite
      .mockResolvedValueOnce(invitePayload(60 * 60 * 1000))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePoll = resolve;
        }),
      );
    render(<PublicLocationViewPageClient />);
    expect(await screen.findByTitle("Live location map")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(46_000);
    });
    expect(mocks.resolvePublicInvite).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolvePoll(invitePayload(60 * 60 * 1000));
    });
  });

  it("states what the link carries, and shows no contact detail", async () => {
    render(<PublicLocationViewPageClient />);

    expect(
      await screen.findByText(/Shared securely through Hussh/),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /This link shows a location, who shared it, and when it expires\./i,
      ),
    ).toBeTruthy();

    const body = document.body.textContent || "";
    expect(body).not.toMatch(/does not reveal the sender/i);
    expect(body).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}/i);
    expect(body).not.toMatch(/\+?\d[\d\s()-]{7,}\d/);
    const tryCta = screen.getByRole("link", { name: "Try Hussh Location" });
    expect(tryCta).toHaveAttribute(
      "href",
      "/one/location?utm_source=public_location_link",
    );
  });
});
