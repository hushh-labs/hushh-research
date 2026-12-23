// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { expect, it, vi } from "vitest";
import { runModelRuntimeAction } from "@/components/agent/model-runtime-actions";
import type { ModelPreference } from "@/lib/services/model-preference-service";

const preference: ModelPreference = {
  user_id: "owner",
  source: "owner_pod",
  verification: "previously_verified",
  effective_model: "helium",
  selected_model: null,
  choices: [
    { model_id: "helium", label: "Gemini Helium", is_default: true, is_active: true },
    { model_id: "deployment-B", label: "Gemini 4 Hydrogen", is_default: false, is_active: false },
  ],
};

type Controls = Parameters<typeof runModelRuntimeAction>[2];

function controls(overrides: Partial<Controls> = {}) {
  return {
    surface: "puppy" as const,
    preference,
    saving: false,
    puppyLive: true,
    onSurfaceChange: vi.fn(),
    onModelChange: vi.fn(),
    ...overrides,
  };
}

it("switches the Chat surface without requiring a model catalog or changing preferences", () => {
  const cloud = controls({ surface: "one", preference: null });
  expect(runModelRuntimeAction("chat.switch_to_puppy", {}, cloud).status).toBe("succeeded");
  expect(cloud.onSurfaceChange).toHaveBeenCalledExactlyOnceWith("puppy");
  expect(cloud.onModelChange).not.toHaveBeenCalled();
  const puppy = controls({ preference: null });
  expect(runModelRuntimeAction("chat.switch_to_one", {}, puppy).status).toBe("succeeded");
  expect(puppy.onSurfaceChange).toHaveBeenCalledExactlyOnceWith("one");
  expect(puppy.onModelChange).not.toHaveBeenCalled();
});

it("refuses Puppy when disabled on this build", () => {
  const view = controls({ surface: "one", puppyLive: false });
  expect(runModelRuntimeAction("chat.switch_to_puppy", {}, view).status).toBe("blocked");
  expect(view.onSurfaceChange).not.toHaveBeenCalled();
});

it.each(["deployment-B", "gemini 4 hydrogen"])("requests the served ID for %s without claiming success", model => {
  const view = controls();
  expect(runModelRuntimeAction("chat.switch_model", { model }, view).status).toBe("started");
  expect(view.onSurfaceChange).toHaveBeenCalledExactlyOnceWith("one");
  expect(view.onModelChange).toHaveBeenCalledExactlyOnceWith("deployment-B");
});

it("returns to the running cloud model without saving again", () => {
  const view = controls();
  expect(runModelRuntimeAction("chat.switch_model", { model: "Gemini Helium" }, view).status).toBe("succeeded");
  expect(view.onSurfaceChange).toHaveBeenCalledExactlyOnceWith("one");
  expect(view.onModelChange).not.toHaveBeenCalled();
});

it.each<{ reason: string; model: unknown } & Partial<Controls>>([
  { reason: "missing name", model: undefined },
  { reason: "partial name", model: "Hydrogen" },
  { reason: "wrong ID case", model: "deployment-b" },
  { reason: "missing catalog", model: "helium", preference: null },
  { reason: "unverified connection", model: "helium", preference: { ...preference, verification: "unverified" } },
  { reason: "pending write", model: "deployment-B", saving: true },
  { reason: "ambiguous label", model: "Duplicate", preference: {
    ...preference, choices: preference.choices.map(choice => ({ ...choice, label: "Duplicate" })),
  } },
])("leaves the runtime untouched for $reason", ({ model, reason: _reason, ...overrides }) => {
  const view = controls(overrides);
  expect(runModelRuntimeAction("chat.switch_model", { model }, view).status).toBe("blocked");
  expect(view.onSurfaceChange).not.toHaveBeenCalled();
  expect(view.onModelChange).not.toHaveBeenCalled();
});
