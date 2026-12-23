// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import type { LocalOnboardingActionResult } from "@/lib/agent/local-onboarding-actions";
import type { ModelPreference } from "@/lib/services/model-preference-service";

type Surface = "one" | "puppy";
type RuntimeControls = {
  surface: Surface;
  preference: ModelPreference | null;
  saving: boolean;
  puppyLive: boolean;
  onSurfaceChange: (surface: Surface) => void;
  onModelChange: (id: string) => void;
};

export function runModelRuntimeAction(
  action: "chat.switch_to_puppy" | "chat.switch_to_one" | "chat.switch_model",
  slots: Record<string, unknown>,
  controls: RuntimeControls,
): LocalOnboardingActionResult {
  const { surface, preference, saving, puppyLive, onSurfaceChange, onModelChange } = controls;
  if (action === "chat.switch_to_puppy") {
    if (!puppyLive) return { status: "blocked", summary: "Puppy One is unavailable on this build." };
    if (surface !== "puppy") onSurfaceChange("puppy");
    return { status: "succeeded", summary: "Puppy One is open." };
  }
  if (action === "chat.switch_to_one") {
    if (surface !== "one") onSurfaceChange("one");
    return { status: "succeeded", summary: "Cloud chat is open." };
  }

  const model = typeof slots.model === "string" ? slots.model.trim() : "";
  if (!model) return { status: "blocked", summary: "Which cloud model should I use?" };
  if (!preference || preference.verification === "unverified") {
    return { status: "blocked", summary: "Check your cloud connection before choosing a model." };
  }
  if (saving) return { status: "blocked", summary: "A model change is already in progress." };

  // Spoken labels ignore capitalization. Provider IDs keep their exact spelling.
  const matches = preference.choices.filter(choice =>
    choice.model_id === model || choice.label.toLowerCase() === model.toLowerCase(),
  );
  if (matches.length !== 1 || !matches[0]?.model_id) {
    return { status: "blocked", summary: "Choose a model from the Cloud list in Chat." };
  }
  const choice = matches[0];
  if (surface !== "one") onSurfaceChange("one");
  if (choice.model_id === preference.effective_model) {
    return { status: "succeeded", summary: "That model is already selected for cloud chat." };
  }
  onModelChange(choice.model_id);
  return { status: "started", summary: "Requested a cloud model change. Check the Chat header for the active model." };
}
