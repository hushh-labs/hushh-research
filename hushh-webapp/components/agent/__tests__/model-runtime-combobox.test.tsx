// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { ModelRuntimeCombobox } from "@/components/agent/model-runtime-combobox";
import type { ModelPreference } from "@/lib/services/model-preference-service";

const preference: ModelPreference = {
  user_id: "owner",
  source: "owner_pod",
  selected_model: null,
  effective_model: "gemini-helium",
  verification: "previously_verified",
  choices: [
    { model_id: "gemini-helium", label: "Gemini Helium", is_default: true, is_active: true },
    { model_id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", is_default: false, is_active: false },
  ],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openPicker(overrides: Partial<ComponentProps<typeof ModelRuntimeCombobox>> = {}) {
  const onSurfaceChange = vi.fn();
  const onModelChange = vi.fn();
  render(
    <ModelRuntimeCombobox
      surface="one"
      preference={preference}
      saving={false}
      puppyLive
      puppyState="unlinked"
      onSurfaceChange={onSurfaceChange}
      onModelChange={onModelChange}
      {...overrides}
    />,
  );
  const trigger = screen.getByRole("combobox");
  expect(trigger).toBe(screen.getByTestId("agent-chat-model-picker"));
  fireEvent.click(trigger);
  const list = await screen.findByRole("listbox");
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  expect(document.getElementById(trigger.getAttribute("aria-controls")!)).toContainElement(list);
  return { trigger, list, menu: within(list), onSurfaceChange, onModelChange };
}

it("selects a served cloud model by ID and labels only the active default", async () => {
  const { menu, list, onModelChange } = await openPicker();
  expect(list.closest('[data-slot="popover-content"]')).toBeInTheDocument();
  const helium = menu.getByRole("option", { name: /Gemini Helium/ });
  expect(helium).toHaveAttribute("aria-selected", "true");
  expect(helium).toHaveTextContent("Default");
  const hydrogen = menu.getByRole("option", { name: /Gemini 4 Hydrogen/ });
  expect(hydrogen).not.toHaveTextContent("Default");
  fireEvent.click(hydrogen);
  expect(onModelChange).toHaveBeenCalledExactlyOnceWith("gemini-4-hydrogen");
});

it("does not mark an unverified connection as the default", async () => {
  const { menu } = await openPicker({ preference: { ...preference, verification: "unverified" } });
  expect(menu.queryByText("Default")).toBeNull();
});

it("opens pairing from the mobile sheet without changing the cloud model", async () => {
  const realMatch = window.matchMedia;
  vi.stubGlobal("matchMedia", (query: string) => ({
    ...realMatch(query), matches: query === "(max-width: 639px)",
  }));
  const { menu, list, onSurfaceChange, onModelChange } = await openPicker();
  expect(list.closest('[data-slot="sheet-content"]')).toBeInTheDocument();
  const puppy = menu.getByRole("option", { name: /Puppy One/ });
  expect(puppy).toHaveTextContent("Pair device");
  fireEvent.click(puppy);
  expect(onSurfaceChange).toHaveBeenCalledExactlyOnceWith("puppy");
  expect(onModelChange).not.toHaveBeenCalled();
});

it.each([["quiet", "Paired"], ["live", "Ready"]] as const)(
  "shows %s Puppy status and returns to the effective model without rewriting it",
  async (puppyState, status) => {
    const { menu, onSurfaceChange, onModelChange } = await openPicker({ surface: "puppy", puppyState });
    const puppy = menu.getByRole("option", { name: /Puppy One/ });
    expect(puppy).toHaveTextContent(status);
    expect(puppy).toHaveAttribute("aria-selected", "true");
    const helium = menu.getByRole("option", { name: /Gemini Helium/ });
    expect(helium).not.toHaveTextContent("Default");
    fireEvent.click(helium);
    expect(onSurfaceChange).toHaveBeenCalledExactlyOnceWith("one");
    expect(onModelChange).not.toHaveBeenCalled();
  },
);

it("offers only One as the cloud return when the catalog is unavailable", async () => {
  const { menu, onSurfaceChange, onModelChange } = await openPicker({ surface: "puppy", preference: null });
  expect(menu.getAllByRole("option")).toHaveLength(2);
  expect(menu.queryByText(/Gemini/)).toBeNull();
  fireEvent.click(menu.getByRole("option", { name: /^One\b/ }));
  expect(onSurfaceChange).toHaveBeenCalledExactlyOnceWith("one");
  expect(onModelChange).not.toHaveBeenCalled();
});

it("blocks another preference write while saving", async () => {
  const { menu, onModelChange } = await openPicker({ saving: true });
  fireEvent.click(menu.getByRole("option", { name: /Gemini 4 Hydrogen/ }));
  expect(onModelChange).not.toHaveBeenCalled();
});

it("labels Puppy when unavailable on this build and dismisses on Escape without a selection", async () => {
  const { trigger, menu, onSurfaceChange, onModelChange } = await openPicker({ puppyLive: false });
  expect(menu.getByRole("option", { name: /Puppy One/ })).toHaveTextContent("Coming soon");
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
  expect(onModelChange).not.toHaveBeenCalled();
  expect(onSurfaceChange).not.toHaveBeenCalled();
});

it("moves focus through options without committing until activation", async () => {
  const { menu, onModelChange, onSurfaceChange } = await openPicker();
  const helium = menu.getByRole("option", { name: /Gemini Helium/ });
  const hydrogen = menu.getByRole("option", { name: /Gemini 4 Hydrogen/ });
  await waitFor(() => expect(helium).toHaveFocus());
  fireEvent.keyDown(helium, { key: "ArrowDown" });
  expect(hydrogen).toHaveFocus();
  fireEvent.keyDown(hydrogen, { key: "End" });
  expect(menu.getByRole("option", { name: /Puppy One/ })).toHaveFocus();
  expect(onSurfaceChange).not.toHaveBeenCalled();
  expect(onModelChange).not.toHaveBeenCalled();
});
