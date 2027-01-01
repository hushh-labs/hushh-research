// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import type { ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { ModelRuntimeCombobox } from "@/components/agent/model-runtime-combobox";
import { createPuppyModelMenu, type PuppyModelOffer } from "@/lib/agent/puppy-model-menu";
import type { ModelPreference } from "@/lib/services/model-preference-service";

const pairing = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock("@/lib/services/puppy-link-store", () => ({
  watchPuppyPairing: () => { pairing.start(); return pairing.stop; },
}));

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
  vi.clearAllMocks();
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

it("fills its row and names the whole model", async () => {
  const { trigger } = await openPicker();
  expect(trigger).toHaveClass("w-full", "min-h-11");
  expect(trigger.className).not.toMatch(/max-w-/);
  expect(trigger).toHaveTextContent(/^Gemini Helium$/);
  expect(trigger).toHaveAccessibleName("Model and runtime, Gemini Helium");
});

it("allows offered models on an unverified connection without marking a default", async () => {
  const { menu, onModelChange } = await openPicker({ preference: { ...preference, verification: "unverified" } });
  expect(menu.queryByText("Default")).toBeNull();
  const hydrogen = menu.getByRole("option", { name: /Gemini 4 Hydrogen/ });
  expect(hydrogen).toBeEnabled();
  fireEvent.click(hydrogen);
  expect(onModelChange).toHaveBeenCalledExactlyOnceWith("gemini-4-hydrogen");
});

it("opens pairing from the mobile sheet without changing the cloud model", async () => {
  const realMatch = window.matchMedia;
  vi.stubGlobal("matchMedia", (query: string) => ({
    ...realMatch(query), matches: query === "(max-width: 639px)",
  }));
  const { menu, list, onSurfaceChange, onModelChange } = await openPicker();
  const panel = list.closest('[data-slot="sheet-content"]');
  // One's own sheet is open underneath, so the menu and its scrim sit above it,
  // and a tap to dismiss lands on the scrim instead of a row in that sheet.
  expect(panel).toHaveClass("z-(--z-transient)");
  expect(panel).not.toHaveClass("z-(--z-sheet)");
  const scrim = document.querySelector("[data-model-picker-scrim]");
  expect(scrim).toHaveClass("z-(--z-transient-scrim)");
  expect(scrim).not.toHaveClass("pointer-events-none");
  const puppy = menu.getByRole("option", { name: /Connect your Puppy/ });
  expect(puppy).toHaveTextContent("Not paired");
  fireEvent.click(puppy);
  expect(onSurfaceChange).toHaveBeenCalledExactlyOnceWith("puppy");
  expect(onModelChange).not.toHaveBeenCalled();
  expect(scrim).toHaveClass("pointer-events-none");
});

it.each([["quiet", "Offline"], ["live", "Live"]] as const)(
  "shows %s Puppy status and returns to the effective model without rewriting it",
  async (puppyState, status) => {
    const { menu, onSurfaceChange, onModelChange } = await openPicker({ surface: "puppy", puppyState });
    const puppy = menu.getByRole("option", { name: /Puppy One/ });
    expect(puppy).toHaveTextContent(status);
    expect(puppy).not.toHaveTextContent(/Paired|Ready/);
    if (puppyState === "quiet") expect(puppy).toHaveTextContent("Open Puppy on your computer to reconnect.");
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
  expect(pairing.start).not.toHaveBeenCalled();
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
  expect(menu.getByRole("option", { name: /Connect your Puppy/ })).toHaveFocus();
  expect(onSurfaceChange).not.toHaveBeenCalled();
  expect(onModelChange).not.toHaveBeenCalled();
});

const cloud = (count: number): ModelPreference => ({
  ...preference,
  choices: Array.from({ length: count }, (_, index) => ({
    model_id: index ? `cloud-${index}` : "gemini-helium", label: index ? `Cloud model ${index}` : "Gemini Helium",
    is_default: !index, is_active: !index,
  })),
});

it("keeps a short list without a search below five options", async () => {
  await openPicker({ preference: cloud(3) });
  expect(screen.getAllByRole("option")).toHaveLength(4);
  expect(screen.queryByRole("searchbox")).toBeNull();
});

it("searches from five options, counting Puppy One, and starts in the search with a mouse", async () => {
  const { menu, onModelChange } = await openPicker({ preference: cloud(4) });
  const search = screen.getByRole("searchbox", { name: "Search models" });
  await waitFor(() => expect(search).toHaveFocus());
  fireEvent.change(search, { target: { value: "MODEL 2" } });
  expect(menu.getAllByRole("option")).toHaveLength(1);
  expect(screen.queryByRole("group", { name: "On-device" })).toBeNull();
  fireEvent.keyDown(search, { key: "ArrowDown" });
  expect(menu.getByRole("option", { name: /Cloud model 2/ })).toHaveFocus();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onModelChange).toHaveBeenCalledExactlyOnceWith("cloud-2");
});

it("finds Puppy One, says when nothing matches, and clears", async () => {
  const { menu, onSurfaceChange } = await openPicker({ preference: cloud(5) });
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "zzz" } });
  expect(menu.queryAllByRole("option")).toHaveLength(0);
  expect(screen.getByText("No matches found")).toBeInTheDocument();
  fireEvent.keyDown(search, { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(menu.getAllByRole("option")).toHaveLength(6);
  fireEvent.change(search, { target: { value: "puppy" } });
  expect(menu.getAllByRole("option")).toHaveLength(1);
  expect(onSurfaceChange).not.toHaveBeenCalled();
});

it("leaves the keyboard down on touch until the search is tapped", async () => {
  const realMatch = window.matchMedia;
  vi.stubGlobal("matchMedia", (query: string) => ({
    ...realMatch(query), matches: query === "(pointer: coarse)" || query === "(max-width: 639px)",
  }));
  const { menu } = await openPicker({ preference: cloud(5) });
  await waitFor(() => expect(menu.getByRole("option", { name: /Gemini Helium/ })).toHaveFocus());
  expect(screen.getByRole("searchbox")).not.toHaveFocus();
});

const linked = (offer: Partial<PuppyModelOffer> = {}) => {
  const puppyModels = createPuppyModelMenu();
  puppyModels.offer({}, { deviceId: "mac-a", scope: "scope-a", models: ["local/a", "local/b"], selected: "local/a", locked: false, loading: false, note: "", retry: null, ...offer });
  return puppyModels;
};

it("opens saved Puppy chats offline without requesting or picking a retained model", async () => {
  const puppyModels = linked();
  const { menu, onSurfaceChange, onModelChange } = await openPicker({ puppyState: "quiet", puppyModels });
  expect(puppyModels.get().open).toBe(false);
  expect(menu.queryByText("local/a")).toBeNull();
  const puppy = menu.getByRole("option", { name: /Puppy One/ });
  expect(puppy).toHaveTextContent("Offline");
  fireEvent.click(puppy);
  expect(onSurfaceChange).toHaveBeenCalledExactlyOnceWith("puppy");
  expect(puppyModels.get().picked).toBeNull();
  expect(onModelChange).not.toHaveBeenCalled();
});

it("renders one ripple per trigger and option, including local models", async () => {
  const { menu, trigger } = await openPicker({ puppyState: "live", puppyModels: linked() });
  expect(trigger.querySelector('[data-brand-mark="gemini"]')).toBeNull();
  expect(menu.getByText("Live")).toHaveClass("bg-emerald-500/10");
  for (const control of [trigger, ...menu.getAllByRole("option")]) {
    expect(control.querySelectorAll('[data-ripple-mode="material"]')).toHaveLength(1);
  }
});

it("lists the linked computer's models beside the cloud ones and picks one from One in a single tap", async () => {
  const puppyModels = linked();
  const { menu, trigger, onSurfaceChange, onModelChange } = await openPicker({ puppyState: "live", puppyModels });
  expect(puppyModels.get().open).toBe(true);
  expect(menu.getAllByRole("option").map((row) => row.textContent)).toEqual(
    ["Gemini HeliumDefault", "Gemini 4 Hydrogen", "local/a", "local/b"]);
  expect(menu.getAllByRole("option", { selected: true })).toHaveLength(1);
  expect(screen.queryByRole("searchbox")).toBeNull();
  fireEvent.click(menu.getByRole("option", { name: "local/b" }));
  expect(onSurfaceChange).toHaveBeenCalledExactlyOnceWith("puppy");
  expect(onModelChange).not.toHaveBeenCalled();
  expect(puppyModels.get()).toMatchObject({ open: false, picked: "local/b" });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
});

it("searches cloud and local models together once they make five", async () => {
  const { menu } = await openPicker({ puppyState: "live", puppyModels: linked({ models: ["local/a", "local/b", "local/c"] }) });
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "local/c" } });
  expect(menu.getAllByRole("option")).toHaveLength(1);
  expect(screen.queryByRole("group", { name: "Cloud" })).toBeNull();
  fireEvent.change(search, { target: { value: "helium" } });
  expect(screen.queryByRole("group", { name: "On-device" })).toBeNull();
});

it("keeps the running local model without a pick, and fixes it while an answer runs", async () => {
  const puppyModels = linked();
  const { menu } = await openPicker({ surface: "puppy", puppyState: "live", puppyModels });
  const running = menu.getByRole("option", { name: "local/a" });
  expect(running).toHaveAttribute("aria-selected", "true");
  act(() => puppyModels.offer({}, { ...puppyModels.get().offer!, locked: true, note: "You can switch models after this answer." }));
  expect(menu.getByRole("option", { name: "local/b" })).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent("You can switch models after this answer.");
  act(() => puppyModels.offer({}, { ...puppyModels.get().offer!, locked: false, note: "" }));
  fireEvent.click(menu.getByRole("option", { name: "local/a" }));
  expect(puppyModels.get().picked).toBeNull();
});

it.each(["unlinked", "revoked", null] as const)("refreshes the %s link only while the picker is open", async puppyState => {
  const { menu } = await openPicker({ puppyState });
  expect(pairing.start).toHaveBeenCalledOnce();
  fireEvent.click(menu.getByRole("option", { name: /Gemini Helium/ }));
  expect(pairing.stop).toHaveBeenCalledOnce();
});

it.each(["live", "quiet", "unavailable"] as const)("leaves %s reads to the normal heartbeat", async puppyState => {
  await openPicker({ puppyState });
  expect(pairing.start).not.toHaveBeenCalled();
});

it("never lists models from a computer that is no longer paired", async () => {
  const { menu } = await openPicker({ puppyState: "revoked", puppyModels: linked() });
  expect(menu.queryByText("local/a")).toBeNull();
  expect(menu.getByRole("option", { name: /Connect your Puppy/ })).toHaveTextContent("Not paired");
});

it("offers another try when the list could not be read, and forgets a pick on the way back to One", async () => {
  const retry = vi.fn();
  const puppyModels = linked({ models: [], note: "Could not read the models.", retry });
  puppyModels.pick("local/b");
  const { menu } = await openPicker({ surface: "puppy", puppyState: "quiet", puppyModels });
  const puppy = menu.getByRole("option", { name: /Puppy One/ });
  expect(puppy).toHaveTextContent("Offline");
  expect(puppy).not.toHaveTextContent("local/a");
  expect(screen.getByRole("status")).toHaveTextContent("Could not read the models.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(retry).toHaveBeenCalledOnce();
  fireEvent.click(menu.getByRole("option", { name: /Gemini Helium/ }));
  expect(puppyModels.get().picked).toBeNull();
});

it.each([[null, "Status unknown"], ["unavailable", "Unavailable"]] as const)(
  "suppresses retained models when the link is %s", async (puppyState, label) => {
    const puppyModels = linked({ note: "Former Mac" });
    const { menu, trigger } = await openPicker({ puppyState, puppyModels });
    expect(menu.getByRole("option", { name: /Puppy One/ })).toHaveTextContent(label);
    expect(menu.queryByText("local/a")).toBeNull();
    expect(menu.queryByText("Former Mac")).toBeNull();
    expect(puppyModels.get().open).toBe(false);
    expect(trigger).not.toHaveTextContent("Checking");
  },
);

it("waits for the current Mac's list after switching devices", async () => {
  const puppyModels = linked({ note: "Former Mac" });
  const { menu } = await openPicker({ puppyState: "live", puppyDeviceId: "mac-b", puppyModels });
  expect(menu.queryByText("local/a")).toBeNull();
  expect(menu.queryByText("Former Mac")).toBeNull();
  act(() => puppyModels.offer({}, {
    ...puppyModels.get().offer!, deviceId: "mac-b", scope: "scope-b", models: ["fresh"], selected: "fresh", note: "",
  }));
  expect(menu.getByRole("option", { name: /fresh/ })).toBeVisible();
});

it("opens the computer without changing the cloud model or sending a Puppy request", async () => {
  const onOpenComputer = vi.fn();
  const { menu, onModelChange, onSurfaceChange } = await openPicker({ onOpenComputer });
  fireEvent.click(menu.getByRole("option", { name: "This computer" }));
  expect(onOpenComputer).toHaveBeenCalledOnce();
  expect(onModelChange).not.toHaveBeenCalled();
  expect(onSurfaceChange).not.toHaveBeenCalled();
});

it("says why this computer can't run models instead of offering it", async () => {
  const { menu } = await openPicker({ onOpenComputer: vi.fn(), computerUnavailable: "No local models here." });
  expect(menu.queryByRole("option", { name: "This computer" })).toBeNull();
  expect(screen.getByText("No local models here.")).toBeVisible();
});
