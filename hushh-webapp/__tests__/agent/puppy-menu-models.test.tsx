// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import type { ComponentProps } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  getPuppyDirectModels: vi.fn(),
  getPuppyModelSelection: vi.fn(),
  setPuppyGlobalModel: vi.fn(),
}));
vi.mock("@/lib/services/api-service", () => ({ ApiService: api }));

import { PuppyMenuModels } from "@/components/agent/puppy-menu-models";
import { createPuppyModelMenu } from "@/lib/agent/puppy-model-menu";
import { resetPuppyCatalogMemory } from "@/lib/agent/use-puppy-catalog";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

beforeEach(() => {
  vi.clearAllMocks();
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner-1");
  resetPuppyCatalogMemory();
  api.getPuppyDirectModels.mockResolvedValue({
    status: "available", defaultModel: "local/default", catalogVersion: "catalog-1",
    models: [{ id: "local/default" }, { id: "local/other" }],
  });
  api.getPuppyModelSelection.mockResolvedValue({ status: "applied", version: 1 });
});

function setup(props: Partial<ComponentProps<typeof PuppyMenuModels>> = {}) {
  const menu = createPuppyModelMenu();
  const onChatModel = vi.fn();
  const node = (more: Partial<ComponentProps<typeof PuppyMenuModels>> = {}) => (
    <PuppyMenuModels menu={menu} onScreen hushhId="owner-1" deviceId="device-1" vaultOwnerToken="owner-capability"
      machine="MacBook Pro" machineState="live" onChatModel={onChatModel} {...props} {...more} />
  );
  return { menu, onChatModel, node, view: render(node()) };
}

it("asks the computer from One only once the menu opens, and never opens a window there", async () => {
  const { menu } = setup({ onScreen: false });
  await act(async () => { await Promise.resolve(); });
  expect(api.getPuppyDirectModels).not.toHaveBeenCalled();
  act(() => menu.setOpen(true));
  await waitFor(() => expect(menu.get().offer?.models).toEqual(["local/default", "local/other"]));
  act(() => { menu.pick("local/other"); menu.setOpen(false); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(menu.get().picked).toBe("local/other");
});

it("confirms a pick made in One as soon as Puppy is on screen, then uses it for the chat", async () => {
  const { menu, onChatModel, view, node } = setup({ onScreen: false });
  act(() => menu.setOpen(true));
  await waitFor(() => expect(menu.get().offer?.models).toHaveLength(2));
  act(() => { menu.pick("local/other"); menu.setOpen(false); });
  view.rerender(node({ onScreen: true }));
  expect(await screen.findByRole("heading", { name: "Use local/other?" })).toBeVisible();
  expect(menu.get().picked).toBeNull();
  expect(onChatModel).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Use this model" }));
  expect(onChatModel).toHaveBeenCalledExactlyOnceWith("local/other", "catalog-1");
});

it("waits for the menu to close, and says nothing about the model already in use", async () => {
  const { menu, onChatModel } = setup();
  act(() => menu.setOpen(true));
  await waitFor(() => expect(menu.get().offer?.selected).toBe("local/default"));
  act(() => menu.pick("local/other"));
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => { menu.pick("local/default"); menu.setOpen(false); });
  await waitFor(() => expect(menu.get().picked).toBeNull());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onChatModel).not.toHaveBeenCalled();
});

it("locks the list while an answer runs, reports a quiet computer and takes its list when it leaves", async () => {
  const { menu, view, node } = setup({ machineState: "quiet" });
  await waitFor(() => expect(menu.get().offer?.models).toHaveLength(2));
  expect(menu.get().offer).toMatchObject({ locked: false, note: expect.stringContaining("MacBook Pro") });
  view.rerender(node({ busy: true }));
  expect(menu.get().offer).toMatchObject({ locked: true, note: "You can switch models after this answer." });
  view.unmount();
  expect(menu.get().offer).toBeNull();
});

it("lets a new chat's list stand when the previous chat leaves after it", () => {
  const menu = createPuppyModelMenu();
  const [first, second] = [{}, {}];
  const offer = { deviceId: "mac-a", scope: "scope-a", models: ["local/a"], selected: null, locked: false, loading: false, note: "", retry: null };
  menu.offer(first, offer);
  menu.offer(second, { ...offer, models: ["local/b"] });
  menu.withdraw(first);
  expect(menu.get().offer?.models).toEqual(["local/b"]);
});

it("drops a pending pick when a different Mac offers an identically named model", async () => {
  const { menu, onChatModel, view, node } = setup({ onScreen: false });
  act(() => menu.setOpen(true));
  await waitFor(() => expect(menu.get().offer?.models).toHaveLength(2));
  act(() => { menu.pick("local/other"); menu.setOpen(false); });
  view.rerender(node({ onScreen: true, deviceId: "device-2" }));
  await waitFor(() => expect(menu.get().offer).toMatchObject({
    deviceId: "device-2", models: ["local/default", "local/other"],
  }));
  expect(menu.get().picked).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onChatModel).not.toHaveBeenCalled();
});

it.each(["disconnect", "sign-in"] as const)("dismisses a pending confirmation after %s", async change => {
  const { menu, onChatModel, view, node } = setup();
  await waitFor(() => expect(menu.get().offer?.models).toHaveLength(2));
  act(() => menu.pick("local/other"));
  expect(await screen.findByRole("heading", { name: "Use local/other?" })).toBeVisible();
  if (change === "disconnect") view.rerender(node({ machineState: "quiet" }));
  else act(() => {
    publishValidatedAuthSessionOwner(null);
    publishValidatedAuthSessionOwner("owner-1");
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  view.rerender(node());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onChatModel).not.toHaveBeenCalled();
  expect(api.setPuppyGlobalModel).not.toHaveBeenCalled();
});
