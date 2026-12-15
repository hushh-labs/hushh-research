import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderA2uiDisplayPrimitive } from "@/components/a2ui/a2ui-display-primitives";
import type { A2uiComponent } from "@/lib/a2ui/surface-store";

function preview(children: string[], origin?: string) {
  const root: A2uiComponent = {
    id: "root", component: "SurfaceCard", title: "Private Browser", subtitle: "Private session", children,
  };
  const frame: A2uiComponent = {
    id: "preview", component: "LivePreviewFrame", title: "Private Browser", origin,
    phase: "running", openIntent: "browser.open", haltIntent: "browser.stop",
  };
  const trigger = vi.fn();
  const components = new Map<string, A2uiComponent>([[root.id, root], [frame.id, frame]]);
  render(renderA2uiDisplayPrimitive(frame, { components, dataModel: {} }, trigger));
  return trigger;
}

it("keeps one copy of the card heading and session label while preserving live controls", () => {
  const trigger = preview(["preview"], "sandbox.local");
  expect(screen.queryByText("Private session")).toBeNull();
  expect(screen.queryByText("Private Browser")).toBeNull();
  expect(screen.getByText("Working")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Open browser" }));
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(trigger.mock.calls).toEqual([["browser.open"], ["browser.stop"]]);
});

it("preserves a distinct origin and standalone headings", () => {
  preview([], "example.org");
  expect(screen.getByText("example.org")).toBeVisible();
  expect(screen.getByText("Private Browser")).toBeVisible();
});
