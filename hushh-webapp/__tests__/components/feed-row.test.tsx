import { Activity } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MapPin } from "lucide-react";

import { FeedRow } from "@/components/feed/feed-row";
import type { FeedItem } from "@/lib/services/feed-service";

vi.mock("@/lib/feed/feed-item-renderers", () => ({
  presentFeedItem: (item: FeedItem) => ({
    icon: MapPin,
    domainLabel: item.source_domain === "connections" ? "Connect" : "Location",
    label: "Someone shared location",
    description: "A routine location share.",
    href: item.metadata.hrefEnabled ? "/one/location" : null,
    person: item.metadata.person ?? null,
    symbol: item.metadata.ticker,
  }),
}));

function feedItem(overrides: Partial<FeedItem> = {}): FeedItem {
  return {
    id: "item-1",
    source_domain: "location",
    event_type: "location_share_created",
    actor_label: "A contact",
    metadata: {},
    read: false,
    created_at: "2026-08-12T15:45:00.000Z",
    ...overrides,
  };
}

function pointer(
  element: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  id: number,
  x: number,
  y: number,
) {
  // jsdom has no native PointerEvent constructor; preserve MouseEvent coords
  // while supplying the pointer fields React's gesture handler reads.
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
  });
  Object.defineProperties(event, {
    pointerId: { value: id },
    pointerType: { value: "touch" },
    isPrimary: { value: true },
  });
  fireEvent(element, event);
}

describe("FeedRow", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-12T15:50:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses the compact feed layout with the local time beside the row copy", () => {
    const { container } = render(<FeedRow item={feedItem()} onOpen={() => {}} />);

    expect(
      screen.getAllByText(/^\d{1,2}:\d{2}\s?[AP]M$/i).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("A routine location share.")).toBeInTheDocument();
    expect(container.querySelector('[data-slot="feed-event-time"]')?.parentElement)
      .toHaveAttribute("data-slot", "feed-row-trailing");
    expect(screen.getByTestId("feed-row").querySelector("[data-person-row-action]")?.parentElement)
      .toHaveClass("min-h-[64px]");
  });

  it.each(["mail_message_sent", "kyc_status_changed", "kai_analysis_completed", "unknown_event"])("keeps the canonical icon when %s has no custom glyph", event_type => {
    const { container } = render(<FeedRow item={feedItem({ event_type })} onOpen={() => {}} />);
    expect(container.querySelector('[data-slot="feed-domain-icon"] svg')).not.toBeNull();
  });

  it("uses bundled company art and falls back visibly if it cannot load", () => {
    const { container } = render(<FeedRow item={feedItem({ metadata: { ticker: "AAPL" } })} onOpen={() => {}} />);
    const logo = container.querySelector('[data-slot="feed-domain-icon"] img')!;
    expect(new URL(logo.getAttribute("src")!, "http://localhost").pathname).toBe("/feed/apple.svg");
    fireEvent.error(logo);
    expect(container.querySelector('[data-slot="feed-domain-icon"] svg')).not.toBeNull();
    expect(container.querySelector('[data-slot="feed-domain-icon"] img')).toBeNull();
  });

  it("keeps an activity icon for an unbundled ticker without a provider request", () => {
    const { container } = render(<FeedRow item={feedItem({ metadata: { ticker: "MSFT" } })} onOpen={() => {}} />);
    expect(container.querySelector('[data-slot="feed-domain-icon"] svg')).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("never renders the old relative time format", () => {
    render(<FeedRow item={feedItem()} onOpen={() => {}} />);

    expect(screen.queryByText(/^\d+[mhd]$/)).toBeNull();
    expect(screen.queryByText(/^Today -/)).toBeNull();
    expect(screen.queryByText("now")).toBeNull();
  });

  it("uses Connect's same first-and-last initials and photo contract", () => {
    const photo = "https://example.test/profile.png";
    const { container } = render(
      <FeedRow
        item={feedItem({
          source_domain: "connections",
          metadata: {
            person: { displayName: "Manish Kumar Gupta", photoUrl: photo },
          },
        })}
        onOpen={() => {}}
      />,
    );
    expect(container.querySelector('[data-slot="avatar"]')).toHaveAttribute(
      "data-photo-url",
      photo,
    );
    expect(container.querySelector('[data-slot="avatar"]')).toHaveAttribute(
      "data-avatar-size",
      "comfortable",
    );
    expect(screen.getByText("MG")).toHaveAttribute("aria-hidden", "true");
  });

  it("shows the person on a Location row, with the source as a badge and a label", () => {
    const { container } = render(<FeedRow item={feedItem({ metadata: {
      person: { displayName: "Ankit", photoUrl: "https://example.test/ankit.png" },
    } })} onOpen={() => {}} />);
    expect(screen.getByText("Location")).toBeInTheDocument();
    expect(container.querySelector('[data-slot="avatar"]')).toHaveAttribute("data-photo-url", "https://example.test/ankit.png");
    expect(container.querySelector('[data-slot="feed-source-badge"] svg')).not.toBeNull();
  });

  it("leads with the time inside a repeated row and still opens its own item", () => {
    const onOpen = vi.fn();
    const item = feedItem();
    const { container } = render(<FeedRow item={item} nested openable onOpen={onOpen} />);
    expect(container.querySelector('[data-slot="settings-row-title"]')).toHaveTextContent(/\d{1,2}:\d{2}\s?[AP]M$/i);
    expect(screen.queryByText("A routine location share.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Open Someone shared location, \d/ }));
    expect(onOpen).toHaveBeenCalledWith(item);
  });

  it("shows the unread dot when the item is unread", () => {
    render(<FeedRow item={feedItem({ read: false })} onOpen={() => {}} />);

    expect(screen.getByText("Unread:")).toHaveClass("sr-only");
  });

  it("does not show the unread dot when the item is read", () => {
    render(<FeedRow item={feedItem({ read: true })} onOpen={() => {}} />);

    expect(screen.queryByText("Unread:")).toBeNull();
  });

  it("shows a chevron and opens the item when a href is present", () => {
    const onOpen = vi.fn();
    render(
      <FeedRow
        item={feedItem({ metadata: { hrefEnabled: true } })}
        onOpen={onOpen}
      />,
    );

    screen.getByRole("button", { name: /Open Someone shared location/i }).click();
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("mounts swipe feedback only during horizontal movement and preserves focus across reversal", () => {
    render(<FeedRow item={feedItem()} onOpen={() => {}} onRemove={vi.fn()} removeDirection="right" />);
    const row = screen.getByTestId("feed-row");
    const button = screen.getByRole("button", { name: /Remove Someone shared location/i });
    button.focus();
    const reveals = () => row.querySelectorAll('[data-slot^="feed-swipe-"]');
    expect(reveals()).toHaveLength(0);
    pointer(button, "pointerdown", 1, 150, 60);
    pointer(button, "pointermove", 1, 149, 120);
    expect(reveals()).toHaveLength(0);
    pointer(button, "pointerup", 1, 149, 120);

    pointer(button, "pointerdown", 2, 150, 60);
    pointer(button, "pointermove", 2, 230, 60);
    const first = reveals();
    expect(first).toHaveLength(2);
    expect(row.style.getPropertyValue("--feed-swipe-x")).toBe("80");
    pointer(button, "pointermove", 2, 150, 60);
    pointer(button, "pointermove", 2, 90, 60);
    expect(reveals()[0]).toBe(first[0]);
    expect(row.style.getPropertyValue("--feed-swipe-x")).toBe("-60");
    pointer(button, "pointercancel", 2, 90, 60);
    expect(reveals()).toHaveLength(0);
    expect(button).toHaveFocus();
  });

  it("drops a held pointer when the retained tab hides and accepts a fresh wheel gesture", () => {
    const remove = vi.fn();
    const renderTab = (mode: "hidden" | "visible") => (
      <Activity mode={mode}>
        <FeedRow item={feedItem()} onOpen={() => {}} onRemove={remove} />
      </Activity>
    );
    const view = render(renderTab("visible"));
    const button = screen.getByRole("button", { name: /Remove Someone shared location/i });
    pointer(button, "pointerdown", 1, 180, 60);
    pointer(button, "pointermove", 1, 75, 60);
    view.rerender(renderTab("hidden"));
    view.rerender(renderTab("visible"));
    const row = screen.getByTestId("feed-row");
    expect(row.querySelector('[data-slot="feed-swipe-remove"]')).toBeNull();
    fireEvent.wheel(row, { deltaX: 30 });
    expect(row.querySelector('[data-slot="feed-swipe-remove"]')).toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
  });

  it("cancels captured and trackpad swipes when Feed starts leaving before Activity hides it", async () => {
    const onRemove = vi.fn();
    const onOpen = vi.fn();
    const item = feedItem({ metadata: { hrefEnabled: true } });
    const tab = (leaving: boolean) => (
      <div data-retained-tab-pane="feed" hidden={leaving} style={{ display: "flex" }}>
        <Activity mode="visible">
          <FeedRow item={item} onOpen={onOpen} onRemove={onRemove} />
        </Activity>
      </div>
    );
    const view = render(tab(false));
    const button = screen.getByRole("button", { name: /Open Someone shared location/i });
    const row = screen.getByTestId("feed-row");
    button.setPointerCapture = vi.fn();
    pointer(button, "pointerdown", 1, 200, 60);
    pointer(button, "pointermove", 1, 100, 60);
    expect(button.setPointerCapture).toHaveBeenCalledWith(1);
    view.rerender(tab(true));
    pointer(button, "pointerup", 1, 100, 60);
    fireEvent.click(button);
    expect(onRemove).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    expect(row.style.getPropertyValue("--feed-swipe-x")).toBe("");

    view.rerender(tab(false));
    fireEvent.wheel(row, { deltaX: 100 });
    view.rerender(tab(true));
    await act(async () => { vi.advanceTimersByTime(140); });
    expect(onRemove).not.toHaveBeenCalled();

    view.rerender(tab(false));
    pointer(button, "pointerdown", 3, 200, 60);
    pointer(button, "pointermove", 3, 100, 60);
    view.rerender(tab(true));
    await act(async () => {});
    view.rerender(tab(false));
    pointer(button, "pointerup", 3, 100, 60);
    expect(onRemove).not.toHaveBeenCalled();

    pointer(button, "pointerdown", 2, 200, 60);
    pointer(button, "pointermove", 2, 100, 60);
    pointer(button, "pointerup", 2, 100, 60);
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("removes through its callback after a committed left swipe", () => {
    const onRemove = vi.fn();
    const onOpen = vi.fn();
    render(<FeedRow item={feedItem({ metadata: { hrefEnabled: true } })} onOpen={onOpen} onRemove={onRemove} />);
    const row = screen.getByRole("button", { name: /Open Someone shared location/i });

    pointer(row, "pointerdown", 1, 200, 60);
    pointer(row, "pointermove", 1, 100, 63);
    pointer(row, "pointerup", 1, 100, 63);
    fireEvent.click(row);

    expect(onRemove).toHaveBeenCalledOnce();
    expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ id: "item-1" }));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("keeps on right swipe and never commits a cancelled or vertical drag", () => {
    const onRemove = vi.fn();
    const onKeep = vi.fn();
    render(<FeedRow item={feedItem()} onOpen={() => {}} onRemove={onRemove} onKeep={onKeep} />);
    const row = screen.getByRole("button", { name: /Remove Someone shared location/i });

    pointer(row, "pointerdown", 2, 100, 60);
    pointer(row, "pointermove", 2, 200, 63);
    pointer(row, "pointerup", 2, 200, 63);
    expect(onKeep).toHaveBeenCalledOnce();
    expect(onRemove).not.toHaveBeenCalled();

    pointer(row, "pointerdown", 3, 200, 60);
    pointer(row, "pointermove", 3, 100, 63);
    pointer(row, "pointercancel", 3, 100, 63);
    fireEvent.click(row);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    pointer(row, "pointerdown", 4, 200, 60);
    pointer(row, "pointermove", 4, 190, 130);
    pointer(row, "pointerup", 4, 100, 130);
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("settles trackpad swipes once while preserving vertical scroll and zoom", async () => {
    const onRemove = vi.fn();
    const onKeep = vi.fn();
    render(<FeedRow item={feedItem()} onOpen={() => {}} onRemove={onRemove} onKeep={onKeep} />);
    const row = screen.getByTestId("feed-row");
    const vertical = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 10, deltaY: 80 });
    fireEvent(row, vertical);
    expect(vertical.defaultPrevented).toBe(false);
    const zoom = new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaX: 110 });
    fireEvent(row, zoom);
    expect(zoom.defaultPrevented).toBe(false);

    const remove = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 100 });
    fireEvent(row, remove);
    expect(remove.defaultPrevented).toBe(true);
    expect(row.querySelector('[data-slot="feed-swipe-remove"]')).toBeInTheDocument();
    expect(onRemove).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(140); });
    expect(onRemove).toHaveBeenCalledOnce();
    expect(row.querySelector('[data-slot="feed-swipe-remove"]')).toBeNull();

    fireEvent.wheel(row, { deltaX: 120 });
    await act(async () => { vi.advanceTimersByTime(140); });
    expect(onRemove).toHaveBeenCalledOnce();
    await act(async () => { vi.advanceTimersByTime(451); });
    fireEvent.wheel(row, { deltaX: -100 });
    await act(async () => { vi.advanceTimersByTime(140); });
    expect(onKeep).toHaveBeenCalledOnce();
  });

  it("cancels a short or reversed trackpad gesture without an action", () => {
    vi.setSystemTime(new Date("2026-08-12T15:51:00.000Z"));
    const onRemove = vi.fn();
    const onKeep = vi.fn();
    render(<FeedRow item={feedItem()} onOpen={() => {}} onRemove={onRemove} onKeep={onKeep} />);
    const row = screen.getByTestId("feed-row");
    fireEvent.wheel(row, { deltaX: 55 });
    fireEvent.wheel(row, { deltaX: -40 });
    act(() => vi.advanceTimersByTime(140));
    expect(onRemove).not.toHaveBeenCalled();
    expect(onKeep).not.toHaveBeenCalled();
  });

  it("commits only one row when a trackpad gesture crosses two rows", async () => {
    vi.setSystemTime(new Date("2026-08-12T15:52:00.000Z"));
    const onRemove = vi.fn();
    render(<>
      <FeedRow item={feedItem({ id: "first" })} onOpen={() => {}} onRemove={onRemove} />
      <FeedRow item={feedItem({ id: "second" })} onOpen={() => {}} onRemove={onRemove} />
    </>);
    const [first, second] = screen.getAllByTestId("feed-row");
    if (!first || !second) throw new Error("Both history rows must be mounted");
    fireEvent.wheel(first, { deltaX: 100 });
    act(() => vi.advanceTimersByTime(50));
    fireEvent.wheel(second, { deltaX: 100 });
    await act(async () => { vi.advanceTimersByTime(140); });
    expect(onRemove).toHaveBeenCalledOnce();
    expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ id: "first" }));
  });

  it("uses a confirmation for hold and keyboard Delete", () => {
    const onRemove = vi.fn();
    render(<FeedRow item={feedItem()} onOpen={() => {}} onRemove={onRemove} />);
    const row = screen.getByRole("button", { name: /Remove Someone shared location/i });

    pointer(row, "pointerdown", 5, 200, 60);
    act(() => vi.advanceTimersByTime(600));
    expect(screen.getByRole("alertdialog", { name: "Remove from feed?" })).toBeInTheDocument();
    expect(onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    pointer(row, "pointerup", 5, 200, 60);

    fireEvent.keyDown(row, { key: "Delete" });
    expect(screen.getByRole("alertdialog", { name: "Remove from feed?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(onRemove).toHaveBeenCalledOnce();
  });
});
