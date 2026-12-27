// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { afterEach, expect, it, vi } from "vitest";
import { runModelRuntimeAction, runModelSwitchWhenReady } from "@/components/agent/model-runtime-actions";
import { executeAgentGatewayAction } from "@/lib/agent/agent-action-runtime";
import { resolveNavigationJourney } from "@/lib/finance/actions/navigation-journey";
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

it.each([
  { model: "deployment-B", verification: "previously_verified" },
  { model: "gemini 4 hydrogen", verification: "unverified" },
] as const)("requests the served ID for $model without claiming success", ({ model, verification }) => {
  const view = controls({ preference: { ...preference, verification } });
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
  { reason: "unoffered model", model: "deployment-B", preference: { ...preference, verification: "unverified", choices: [] } },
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

afterEach(() => vi.useRealTimers());

it("waits for the model list when Chat has only just opened", async () => {
  vi.useFakeTimers();
  let view = controls({ preference: null });
  const pending = runModelSwitchWhenReady({ model: "deployment-B" }, () => view);
  await vi.advanceTimersByTimeAsync(300);
  expect(view.onModelChange).not.toHaveBeenCalled();
  view = controls();
  await vi.advanceTimersByTimeAsync(100);
  expect((await pending).status).toBe("started");
  expect(view.onModelChange).toHaveBeenCalledExactlyOnceWith("deployment-B");
});

it("says so when the model list never loads, and changes nothing", async () => {
  vi.useFakeTimers();
  const view = controls({ preference: null });
  const pending = runModelSwitchWhenReady({ model: "deployment-B" }, () => view);
  await vi.advanceTimersByTimeAsync(6_000);
  expect((await pending).status).toBe("blocked");
  expect(view.onModelChange).not.toHaveBeenCalled();
});

it("does not change the model after the request is cancelled", async () => {
  vi.useFakeTimers();
  let view = controls({ preference: null });
  const abort = new AbortController();
  const pending = runModelSwitchWhenReady({ model: "deployment-B" }, () => view, abort.signal);
  await vi.advanceTimersByTimeAsync(100);
  abort.abort();
  view = controls();
  await vi.advanceTimersByTimeAsync(100);
  expect((await pending).status).toBe("blocked");
  expect(view.onModelChange).not.toHaveBeenCalled();
});

it.each(["chat.switch_model", "chat.switch_to_one", "chat.switch_to_puppy"])("%s opens Chat itself, not the dashboard", actionId => {
  expect(resolveNavigationJourney(actionId)).toMatchObject({
    navigationActionId: "route.one_chat", destinationRoute: "/", destinationScreen: "chat",
  });
});

it("opens Chat from Feed", async () => {
  const push = vi.fn();
  const result = await executeAgentGatewayAction({
    actionId: "route.one_chat",
    slots: {},
    userId: "owner",
    router: { push },
    appRuntimeState: {
      auth: { signed_in: true, user_id: "owner" },
      vault: { unlocked: true, token_available: true, token_valid: true },
      route: { pathname: "/one/feed", screen: "one_feed", subview: null },
      runtime: { analysis_active: false, analysis_ticker: null, analysis_run_id: null, import_active: false, import_run_id: null, busy_operations: [] },
      portfolio: { has_portfolio_data: false },
      voice: { available: true, tts_playing: false, last_tool_name: null, last_ticker: null },
    },
    surfaceMetadata: null,
    hasPortfolioData: false,
    busyOperations: {},
    setAnalysisParams: vi.fn(),
  } as unknown as Parameters<typeof executeAgentGatewayAction>[0]);
  expect(result.status).toBe("started");
  expect(push).toHaveBeenCalledExactlyOnceWith("/");
});
