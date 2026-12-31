import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocationMemoryView } from "@/components/profile/location-memory-view";
import {
  ScheduledTasksPanelBody,
  type useScheduledTasksModel,
} from "@/components/scheduled-tasks/scheduled-tasks-panel";
import type { LocationMemoryPresentation } from "@/lib/profile/location-memory-presentation";
import { ONE_TASK_TEMPLATE, type ScheduledTask } from "@/lib/services/pod-scheduled-tasks";

vi.mock("@/lib/services/pod-scheduled-tasks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/pod-scheduled-tasks")>();
  return {
    ...actual,
    areScheduledTasksAvailable: () => true,
  };
});

let reachEnd: (() => void) | null = null;

beforeEach(() => {
  reachEnd = null;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        reachEnd = () => callback([{ isIntersecting: true }]);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        reachEnd = null;
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Long list scroll-paged rendering", () => {
  it("pages LocationMemoryView rows 20 at a time, opens more on scroll, and searches the full set", () => {
    const presentation: LocationMemoryPresentation = {
      sections: Array.from({ length: 35 }, (_, index) => ({
        key: `place-${index + 1}`,
        title: `Place ${String(index + 1).padStart(2, "0")}`,
        kind: "place" as const,
        fields: [
          {
            context: `Place ${String(index + 1).padStart(2, "0")}`,
            selector: `visit-${index + 1}`,
            label: `Label ${String(index + 1).padStart(2, "0")}`,
            value: `City ${index + 1}`,
            card: {
              id: `loc-${index + 1}`,
              domainKey: "location",
              domainTitle: "Location",
              title: `Place ${index + 1}`,
              value: `City ${index + 1}`,
              pathSegments: ["places", index],
              pathLabel: `Places · ${index + 1}`,
              sourceLabel: "Location",
              updatedAt: null,
              leafType: "string",
            } as never,
          },
        ],
      })),
      navigationFields: [],
      incomplete: false,
    };

    const { container } = render(
      <LocationMemoryView
        presentation={presentation}
        loading={false}
        error={false}
        onRetry={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    expect(container.querySelectorAll('[data-testid^="location-memory-place-"]')).toHaveLength(20);
    expect(screen.getByTestId("long-list-end")).toBeVisible();

    act(() => reachEnd!());
    expect(container.querySelectorAll('[data-testid^="location-memory-place-"]')).toHaveLength(35);
    expect(screen.queryByTestId("long-list-end")).toBeNull();

    // Searching filters the full list and finds sections beyond page 1.
    fireEvent.change(screen.getByLabelText("Search Location memory"), {
      target: { value: "City 35" },
    });
    expect(container.querySelectorAll('[data-testid^="location-memory-place-"]')).toHaveLength(1);
    expect(screen.getByText("Label 35")).toBeVisible();
  });

  it("pages ScheduledTasksPanelBody rows 20 at a time, loads more on scroll, and keeps opened pages on refresh", () => {
    const makeTasks = (count: number): ScheduledTask[] =>
      Array.from({ length: count }, (_, index) => ({
        id: `sched-${index + 1}`,
        title: `Scheduled Run ${String(index + 1).padStart(2, "0")}`,
        capability: ONE_TASK_TEMPLATE,
        revision: 1,
        state: "scheduled",
        repeat: "daily",
        timezone: "UTC",
        next_run_at: 1_900_000_000 + index * 60,
        authorization_expires_at: 2_000_000_000,
        last_run: null,
      }));

    const buildModel = (tasks: ScheduledTask[]) =>
      ({
        open: true,
        changeOpen: vi.fn(),
        close: vi.fn(),
        client: undefined,
        status: {
          available: true,
          templates: [ONE_TASK_TEMPLATE],
          tasks,
        },
        message: "",
        checking: false,
        busy: "",
        placementMessage: "",
        control: vi.fn(),
        refresh: vi.fn(),
      }) as unknown as ReturnType<typeof useScheduledTasksModel>;

    const view = render(
      <ScheduledTasksPanelBody model={buildModel(makeTasks(35))} inline onOpen={vi.fn()} />,
    );

    expect(screen.getAllByRole("listitem")).toHaveLength(20);
    expect(screen.getByTestId("long-list-end")).toBeVisible();

    act(() => reachEnd!());
    expect(screen.getAllByRole("listitem")).toHaveLength(35);
    expect(screen.queryByTestId("long-list-end")).toBeNull();

    // Refreshing with one more task preserves the opened 40-row window.
    view.rerender(
      <ScheduledTasksPanelBody model={buildModel(makeTasks(36))} inline onOpen={vi.fn()} />,
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(36);
  });
});
