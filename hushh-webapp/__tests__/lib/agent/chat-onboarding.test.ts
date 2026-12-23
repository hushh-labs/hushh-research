import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  reduceChatOnboarding,
  type ChatOnboardingEvent,
  type ChatOnboardingResult,
  type ChatOnboardingState,
} from "@/lib/agent/chat-onboarding/chat-onboarding-machine";
import {
  CHAT_ONBOARDING_FOCUS,
  CHAT_ONBOARDING_FOCUS_PLAN,
  CHAT_ONBOARDING_QUESTIONS,
  CHAT_ONBOARDING_TONE_PREVIEW,
  type ChatOnboardingChipId,
} from "@/lib/agent/chat-onboarding/chat-onboarding-script";
import {
  pickDailyTip,
  progressFromWire,
  progressToWire,
} from "@/lib/agent/chat-onboarding/chat-onboarding-progress";
import {
  mergeCommunicationPreferences,
  ONBOARDING_TONE_STYLE,
  saveChatOnboardingPreferences,
} from "@/lib/agent/chat-onboarding/chat-onboarding-preferences";
import { ALL_WELCOME_PROMPTS } from "@/lib/agent/agent-welcome-prompts";
import { ROUTES } from "@/lib/navigation/routes";
import { saveOneName } from "@/lib/agent/one-name-preference-writer";
import type { DomainManifest } from "@/lib/personal-knowledge-model/manifest";
import { buildConfirmedPkmMutationPlanV2 } from "@/lib/personal-knowledge-model/mutation-plan";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";

vi.mock("@/lib/services/pkm-write-coordinator", () => ({
  PkmWriteCoordinator: { saveMergedDomain: vi.fn() },
}));

const TODAY = "2026-09-27";

function run(state: ChatOnboardingState | null, event: ChatOnboardingEvent): ChatOnboardingResult {
  return reduceChatOnboarding(state, event);
}

function start(): ChatOnboardingResult {
  return run(null, { type: "start", displayName: "Kushal", anchor: null });
}

function chip(state: ChatOnboardingState, chipId: ChatOnboardingChipId, anchor: string | null = null) {
  return run(state, { type: "chip", chipId, anchor, today: TODAY });
}

function lastAssistant(state: ChatOnboardingState) {
  return [...state.turns].reverse().find((turn) => turn.role === "assistant")!;
}

describe("2-beat chat onboarding sequence", () => {
  it("asks name (Beat 1), then tone (Beat 2) with style previews, and auto-saves immediately without manual confirmation", () => {
    expect(CHAT_ONBOARDING_QUESTIONS).toEqual(["name", "tone"]);
    const started = start();
    expect(started.state.step).toBe("name");
    const welcome = started.state.turns[0]!;
    expect(welcome.role).toBe("assistant");
    expect(welcome.text).toBe(
      "Hi Kushal, I'm One. I do your daily work for you, with a team of agents: mail, meetings, money, files.",
    );
    expect(welcome.text).not.toMatch(/[—–]/);
    expect(welcome.text.toLowerCase()).not.toContain("sandbox");
    // One is already the default name, so it is not offered as a choice.
    expect(welcome.chips?.map((c) => c.label)).toEqual([
      "Jack",
      "Max",
      "Custom name",
      "Skip",
    ]);

    const named = chip(started.state, "name_jack");
    expect(named.state.step).toBe("tone");
    expect(named.state.progress.questions.name).toBe("answered");
    expect(named.effects).toEqual([
      { type: "save_agent_name", name: "Jack" },
      { type: "persist_progress", progress: named.state.progress },
    ]);
    expect(lastAssistant(named.state).text).toBe("You can call me Jack. How should I talk with you?");
    expect(lastAssistant(named.state).chips).toEqual([
      {
        id: "tone_short_direct",
        label: "Short and direct",
        subtitle: CHAT_ONBOARDING_TONE_PREVIEW.short_direct,
      },
      {
        id: "tone_casual",
        label: "Warm and balanced",
        subtitle: CHAT_ONBOARDING_TONE_PREVIEW.casual,
      },
      {
        id: "tone_detailed",
        label: "Detailed and structured",
        subtitle: CHAT_ONBOARDING_TONE_PREVIEW.detailed,
      },
      { id: "skip", label: "Skip" },
    ]);

    // Beat 2 auto-saves immediately on selection: zero confirm step!
    const toned = chip(named.state, "tone_short_direct");
    expect(toned.state.step).toBe("done");
    expect(toned.state.progress.status).toBe("completed");
    expect(toned.effects).toEqual([
      { type: "save_tone", tone: "short_direct" },
      { type: "persist_progress", progress: toned.state.progress },
    ]);
    expect(lastAssistant(toned.state).text).toBe(
      "All set. I remember as we go, and you can edit anything in Memory.",
    );
  });

  it("skipping both beats ends without saving", () => {
    let state = start().state;
    const effects: ChatOnboardingResult["effects"] = [];
    for (let i = 0; i < 2; i += 1) {
      const next = chip(state, "skip");
      effects.push(...next.effects);
      state = next.state;
    }
    expect(state.step).toBe("done");
    expect(state.progress.status).toBe("completed");
    expect(state.progress.questions).toEqual({ name: "skipped", tone: "skipped" });
    expect(effects.some((effect) => effect.type === "save_tone" || effect.type === "save_agent_name")).toBe(false);
    expect(lastAssistant(state).text).toBe(
      "All set. I remember as we go, and you can edit anything in Memory.",
    );
  });
});

describe("custom name and tone saving", () => {
  it("expands inline custom name mode in place and commits custom names optimistically", () => {
    const field = chip(start().state, "name_other").state;
    expect(field.step).toBe("name_typing");
    expect(lastAssistant(field).customName).toBe(true);
    const saved = run(field, { type: "custom_name", name: "Jarvis", anchor: null });
    expect(saved.effects[0]).toEqual({ type: "save_agent_name", name: "Jarvis" });
    expect(saved.state.step).toBe("tone");
    expect(lastAssistant(saved.state).text).toBe("You can call me Jarvis. How should I talk with you?");
  });

  it("answers the name question from free text exactly as typed, then moves directly to tone", () => {
    const typed = run(start().state, { type: "custom_name", name: "sharuk jr", anchor: null });
    expect(typed.effects[0]).toEqual({ type: "save_agent_name", name: "sharuk jr" });
    expect(typed.state.turns.filter((turn) => turn.role === "user").map((turn) => turn.text)).toEqual(["sharuk jr"]);
    expect(typed.state.progress.questions.name).toBe("answered");
    expect(typed.state.step).toBe("tone");
    expect(lastAssistant(typed.state).text).toBe("You can call me sharuk jr. How should I talk with you?");

    // Negative control: once the name question has moved on, typed text is not a name.
    const later = run(typed.state, { type: "custom_name", name: "Atlas", anchor: null });
    expect(later.effects).toEqual([]);
    expect(later.state).toBe(typed.state);
  });
});

describe("legacy focus & durable progress compatibility", () => {
  it("retains legacy focus action definitions without write scopes", () => {
    expect(CHAT_ONBOARDING_FOCUS_PLAN.email.action).toEqual({ kind: "connector", provider: "gmail", label: "Connect Gmail" });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.calendar.action).toEqual({ kind: "connector", provider: "calendar", label: "Connect Google Calendar" });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.money.action).toMatchObject({ kind: "route", href: ROUTES.KAI_PORTFOLIO_SOURCES });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.memory.action).toMatchObject({ kind: "route", href: ROUTES.PKM });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.location.action).toMatchObject({ kind: "route", href: ROUTES.ONE_SETUP_LOCATION });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.chat.action).toBeNull();
    for (const focus of CHAT_ONBOARDING_FOCUS) {
      expect(CHAT_ONBOARDING_FOCUS_PLAN[focus].explanation).not.toMatch(/[—–]/);
    }
  });

  it("migrates older persisted progress (including legacy focus entries) cleanly to Beat 2 or completion", () => {
    const wire = progressToWire({
      version: 1,
      status: "in_progress",
      questions: { name: "answered", tone: "pending" },
      completedOn: null,
      tipDismissedOn: null,
    });
    expect(wire).toEqual({
      version: 1,
      status: "in_progress",
      answered: ["name"],
      skipped: [],
      completedOn: null,
      tipDismissedOn: null,
    });

    // Legacy wire record that still listed "focus" in skipped/answered migrates cleanly to tone:
    const legacyFromFocus = progressFromWire({
      version: 1,
      status: "in_progress",
      answered: ["name"],
      skipped: ["focus" as never],
      completedOn: null,
      tipDismissedOn: null,
    });
    const resumed = run(null, {
      type: "resume",
      progress: legacyFromFocus,
      anchor: "msg-9",
      today: TODAY,
    });
    expect(resumed.state.step).toBe("tone");
    expect(resumed.state.turns).toHaveLength(1);
    expect(resumed.state.turns[0]?.text).toBe("Picking up where we left off. How should I talk with you?");
    expect(resumed.state.turns[0]?.anchor).toBe("msg-9");
  });

  it("closes an older session whose name and tone were both answered before reload", () => {
    const resumed = run(null, {
      type: "resume",
      progress: progressFromWire({
        version: 1,
        status: "in_progress",
        answered: ["name", "focus" as never, "tone"],
        skipped: [],
        completedOn: null,
        tipDismissedOn: null,
      }),
      anchor: null,
      today: TODAY,
    });
    expect(resumed.state.turns).toEqual([]);
    expect(resumed.effects).toEqual([
      {
        type: "persist_progress",
        progress: expect.objectContaining({ status: "completed", completedOn: TODAY }),
      },
    ]);
  });
});

describe("tip of the day", () => {
  const completed = {
    version: 1 as const,
    status: "completed" as const,
    answered: [],
    skipped: [],
    completedOn: "2026-09-26",
    tipDismissedOn: null,
  };

  it("shows one verified starter a day for three days, and never on a dismissed day", () => {
    expect(pickDailyTip(completed, "2026-09-26")).toBeNull();
    const day1 = pickDailyTip(completed, "2026-09-27");
    const day3 = pickDailyTip(completed, "2026-09-29");
    expect(day1 && ALL_WELCOME_PROMPTS.includes(day1)).toBe(true);
    expect(day3 && ALL_WELCOME_PROMPTS.includes(day3)).toBe(true);
    expect(day1).not.toBe(day3);
    expect(pickDailyTip(completed, "2026-09-30")).toBeNull();
    expect(pickDailyTip({ ...completed, tipDismissedOn: "2026-09-27" }, "2026-09-27")).toBeNull();
    expect(pickDailyTip({ ...completed, status: "in_progress" }, "2026-09-27")).toBeNull();
    expect(pickDailyTip(completed, "2026-09-27", [day1!])).not.toBe(day1);
  });
});

describe("encrypted preference write", () => {
  beforeEach(() => vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockReset());

  it("compiles full style.md preferences into identity.communication_preferences", () => {
    const merged = mergeCommunicationPreferences(
      {
        identity_profile: { full_name: "K T" },
        communication_preferences: { preferred_name: "Old" },
        _private_agent_preferences: { display_name: "Atlas" },
      },
      { name: null, tone: "short_direct" },
      "2026-09-27T00:00:00.000Z",
    );
    expect(merged).toEqual({
      identity_profile: { full_name: "K T" },
      _private_agent_preferences: { display_name: "Atlas" },
      communication_preferences: {
        preferred_name: "Old",
        ...ONBOARDING_TONE_STYLE.short_direct,
        updated_at: "2026-09-27T00:00:00.000Z",
      },
    });
  });

  it("binds the alias write to its authorized private branch alongside existing identity scopes", async () => {
    vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockResolvedValue({ success: true, saveState: "saved", fullBlob: {} });
    await saveOneName({
      userId: "u1",
      vaultKey: "k",
      vaultOwnerToken: "t",
      name: "One",
      surface: "web",
      isCurrent: () => true,
    });
    const request = vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.calls[0]![0];
    const currentManifest = { top_level_scope_paths: ["communication_preferences"] } as DomainManifest;
    const identity = {
      communication_preferences: { preferred_name: "Alex" },
      _private_agent_preferences: { display_name: "Atlas" },
    };
    const write = await request.build({
      currentDomainData: identity,
      currentManifest,
      currentEncryptedDomain: null,
      baseFullBlob: { identity },
      attempt: 0,
      upgradedInSession: false,
    });
    expect(write.domainData).toEqual({ communication_preferences: { preferred_name: "Alex" } });
    expect(write.mergeDecision?.merge_mode).toBe("replace_domain");
    const planInput = {
      domain: request.domain,
      userId: request.userId,
      currentManifest,
      scopePath: write.scopePath,
      confirmation: request.confirmation,
    };
    const plan = await buildConfirmedPkmMutationPlanV2(planInput);
    expect(plan.proposed_scope).toBe("_private_agent_preferences");
    expect(plan.affected_grant_ids).toEqual([]);
    await expect(
      buildConfirmedPkmMutationPlanV2({
        ...planInput,
        confirmation: { confirmedByUser: true, surface: "chat", source: "one_chat_preferred_name" },
      }),
    ).rejects.toThrow("not present in the current manifest");
  });

  it("writes tone immediately through the confirmed PKM coordinator", async () => {
    vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockResolvedValue({
      saveState: "saved",
      success: true,
      fullBlob: {},
    });
    await expect(
      saveChatOnboardingPreferences({
        userId: "u1",
        vaultKey: "k",
        vaultOwnerToken: "t",
        tone: "detailed",
      }),
    ).resolves.toBe(true);
    const call = vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.calls[0]![0];
    expect(call.domain).toBe("identity");
    expect(call.confirmation).toEqual({
      confirmedByUser: true,
      surface: "chat",
      source: "one_chat_onboarding",
    });
  });
});
