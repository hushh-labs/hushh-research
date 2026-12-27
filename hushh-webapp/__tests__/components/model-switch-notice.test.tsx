import { act, render, renderHook, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ModelSwitchNotice, useModelSwitchNotice } from "@/components/agent/model-switch-notice";
import type { ModelPreference } from "@/lib/services/model-preference-service";

const helium = "gemini-helium";
const hydrogen = "gemini-4-hydrogen";
function preference(effective_model: string): ModelPreference {
  return {
    user_id: "owner", source: "owner_pod", selected_model: effective_model, effective_model,
    verification: "unverified",
    choices: [
      { model_id: helium, label: "Gemini Helium", is_default: true, is_active: effective_model === helium },
      { model_id: hydrogen, label: "Gemini 4 Hydrogen", is_default: false, is_active: effective_model === hydrogen },
    ],
  };
}

type Options = Parameters<typeof useModelSwitchNotice>[0];
function setup(overrides: Partial<Options> = {}) {
  const change = vi.fn<Options["onModelChange"]>();
  const options: Options = {
    ownerId: "owner", threadId: "thread", hasTurns: true, surface: "one",
    preference: preference(helium), onModelChange: change, onSurfaceChange: vi.fn(),
    ...overrides,
  };
  const hook = renderHook(useModelSwitchNotice, { initialProps: options });
  return { ...hook, options, change };
}

it("keeps hydration, background refresh and an unconfirmed request silent", () => {
  const { result, rerender, options } = setup({ preference: null });
  expect(result.current.message).toBeNull();
  rerender({ ...options, preference: preference(helium) });
  expect(result.current.message).toBeNull();
  act(() => result.current.onModelChange(hydrogen));
  expect(result.current.message).toBeNull();
  rerender({ ...options, preference: preference(hydrogen) });
  expect(result.current.message).toBeNull();
});

it("shows the effective cloud choice only after confirmation, then clears on owner change", () => {
  const { result, rerender, options, change } = setup();
  act(() => result.current.onModelChange(hydrogen));
  expect(change).toHaveBeenCalledWith(hydrogen, expect.any(Function));
  act(() => change.mock.calls[0]![1]!());
  expect(result.current.message).toBeNull();
  const saved = { ...options, preference: preference(hydrogen) };
  rerender(saved);
  const view = render(<ModelSwitchNotice message={result.current.message} />);
  expect(screen.getByRole("status").textContent).toBe(
    "Switched to Gemini 4 Hydrogen · Same chat. The new model may reread earlier messages.",
  );
  rerender({ ...saved, ownerId: "next-owner" });
  rerender(saved);
  view.rerender(<ModelSwitchNotice message={result.current.message} />);
  expect(screen.queryByRole("status")).toBeNull();
});

it("retires a pending confirmation when leaving a thread, even after returning", () => {
  const { result, rerender, options, change } = setup();
  act(() => result.current.onModelChange(hydrogen));
  rerender({ ...options, threadId: "other" });
  rerender({ ...options, preference: preference(hydrogen) });
  act(() => change.mock.calls[0]![1]!());
  expect(result.current.message).toBeNull();
});

it("keeps the resumed cloud thread until the new choice is confirmed on return", () => {
  const { result, rerender, options, change } = setup();
  act(() => result.current.onSurfaceChange("puppy"));
  expect(options.onSurfaceChange).toHaveBeenCalledWith("puppy");
  expect(result.current.message).toBeNull();
  rerender({ ...options, surface: "puppy" });
  expect(result.current.message).toBe("Switched to Puppy One · Local device session (separate from cloud chat)");
  act(() => {
    result.current.onSurfaceChange("one");
    result.current.onModelChange(hydrogen);
  });
  rerender(options);
  expect(result.current.message).toBe("Switched to Gemini Helium · Cloud thread resumed");
  act(() => change.mock.calls[0]![1]!());
  expect(result.current.message).toBe("Switched to Gemini Helium · Cloud thread resumed");
  rerender({ ...options, preference: preference(hydrogen) });
  expect(result.current.message).toBe("Switched to Gemini 4 Hydrogen · Same chat. The new model may reread earlier messages.");
  expect(result.current.compact).toBe("Gemini 4 Hydrogen · May reread this chat");
});

it("keeps a simple resume on an unchanged or rejected selection and retires stale notices", () => {
  const { result, rerender, options } = setup({ surface: "puppy" });
  act(() => {
    result.current.onSurfaceChange("one");
    result.current.onModelChange(hydrogen);
  });
  const cloud = { ...options, surface: "one" as const };
  rerender(cloud);
  expect(result.current.message).toBe("Switched to Gemini Helium · Cloud thread resumed");
  rerender({ ...cloud, preference: preference(hydrogen) });
  expect(result.current.message).toBeNull();
  rerender(cloud);
  expect(result.current.message).toBeNull();
});

it("keeps an empty chat silent even when its first turn appears later", () => {
  const { result, rerender, options, change } = setup({ hasTurns: false });
  act(() => result.current.onModelChange(hydrogen));
  expect(change).toHaveBeenCalledWith(hydrogen);
  act(() => result.current.onSurfaceChange("puppy"));
  rerender({ ...options, surface: "puppy", hasTurns: true });
  expect(result.current.message).toBeNull();
});

it("clears a saved switch when deleting the last exchange and keeps the next turn clean", () => {
  const { result, rerender, options, change } = setup();
  act(() => result.current.onModelChange(hydrogen));
  act(() => change.mock.calls[0]![1]!());
  const saved = { ...options, preference: preference(hydrogen) };
  rerender(saved);
  expect(result.current.message).toContain("Hydrogen");
  rerender({ ...saved, hasTurns: false });
  expect(result.current.message).toBeNull();
  rerender(saved);
  expect(result.current.message).toBeNull();
});
