import { readFileSync } from "node:fs";
import { join } from "node:path";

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
  type ChatOnboardingChipId,
} from "@/lib/agent/chat-onboarding/chat-onboarding-script";
import {
  pickDailyTip,
  progressFromWire,
  progressToWire,
} from "@/lib/agent/chat-onboarding/chat-onboarding-progress";
import {
  mergeCommunicationPreferences,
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

describe("chat onboarding sequence", () => {
  it("asks name, then focus, then tone, one question per assistant turn, then confirms", () => {
    const started = start();
    expect(started.state.step).toBe("name");
    const welcome = started.state.turns[0]!;
    expect(welcome.role).toBe("assistant");
    expect(welcome.text).toMatch(/^Welcome, Kushal\. I'm Agent One on Hussh\./);
    expect(welcome.text).not.toMatch(/—/); // no em dashes
    expect(welcome.chips?.map((c) => c.label)).toEqual(["Jack", "Max", "One", "Choose another name", "Skip this question"]);

    const saving = chip(started.state, "name_jack");
    expect(saving.state.progress.questions.name).toBe("pending");
    expect(saving.effects).toEqual([{ type: "save_agent_name", name: "Jack" }]);
    const named = run(saving.state, { type: "save_result", ok: true, anchor: null, today: TODAY });
    expect(named.state.step).toBe("focus");
    expect(lastAssistant(named.state).text).toBe("You can call me Jack. What should I help with first?");
    expect(lastAssistant(named.state).chips?.map((c) => c.label)).toEqual([
      "Location", "Mail", "Calendar", "Finance", "Advisor", "Wallet", "Consent", "Memory", "Messages", "Skip this question",
    ]);

    const focused = chip(named.state, "focus_chat");
    expect(focused.state.step).toBe("tone");
    expect(lastAssistant(focused.state).chips?.map((c) => c.label)).toEqual([
      "Short and direct", "Detailed", "Casual", "Skip this question",
    ]);

    const toned = chip(focused.state, "tone_short_direct");
    expect(toned.state.step).toBe("confirm");
    expect(lastAssistant(toned.state).text).toContain("**short and direct**");

    // Every assistant turn carrying chips asks exactly one question.
    for (const turn of toned.state.turns.filter((t) => t.role === "assistant" && t.chips?.length)) {
      expect(turn.text.match(/\?/g)?.length ?? 0).toBe(1);
    }
  });

  it("skipping every question ends without a confirmation and without saving", () => {
    let state = start().state;
    const effects: ChatOnboardingResult["effects"] = [];
    for (let i = 0; i < 3; i += 1) {
      const next = chip(state, "skip");
      effects.push(...next.effects);
      state = next.state;
    }
    expect(state.step).toBe("done");
    expect(state.progress.status).toBe("completed");
    expect(state.progress.questions).toEqual({ name: "skipped", focus: "skipped", tone: "skipped" });
    expect(effects.some((effect) => effect.type === "save_tone" || effect.type === "save_agent_name")).toBe(false);
    expect(lastAssistant(state).text).toBe("You're all set. What's on your mind?");
  });
});

describe("custom name and tone saving", () => {
  it("takes a typed name as the answer while the name question is open, and retries a failed save", () => {
    const field = chip(start().state, "name_other").state;
    expect(lastAssistant(field).customName).toBe(true);
    const saving = run(field, { type: "custom_name", name: "Atlas", anchor: null });
    expect(saving.effects).toEqual([{ type: "save_agent_name", name: "Atlas" }]);
    const failed = run(saving.state, { type: "save_result", ok: false, anchor: null, today: TODAY });
    expect(failed.state.progress.questions.name).toBe("pending");
    expect(chip(failed.state, "retry_save").effects).toEqual(saving.effects);
    expect(chip(failed.state, "dont_save").state.progress.questions.name).toBe("skipped");
    // The question stays open after a failed save, so a retyped name answers it.
    expect(run(failed.state, { type: "custom_name", name: "Max", anchor: null }).effects)
      .toEqual([{ type: "save_agent_name", name: "Max" }]);
  });

  it("answers the name question from free text exactly as typed, then continues to the next question", () => {
    // No chip and no "Choose another name": the person just types the name.
    const typed = run(start().state, { type: "custom_name", name: "sharuk jr", anchor: null });
    expect(typed.effects).toEqual([{ type: "save_agent_name", name: "sharuk jr" }]);
    expect(typed.state.turns.filter((turn) => turn.role === "user").map((turn) => turn.text)).toEqual(["sharuk jr"]);
    const named = run(typed.state, { type: "save_result", ok: true, anchor: null, today: TODAY });
    expect(named.state.progress.questions.name).toBe("answered");
    expect(named.state.step).toBe("focus");
    expect(lastAssistant(named.state).text).toBe("You can call me sharuk jr. What should I help with first?");

    // Negative control: once the question has moved on, typed text is not a name.
    const later = run(named.state, { type: "custom_name", name: "Atlas", anchor: null });
    expect(later.effects).toEqual([]);
    expect(later.state).toBe(named.state);
  });

  it("confirms only the tone after the name step has ended", () => {
    const focus = chip(start().state, "skip").state;
    const tone = chip(focus, "skip").state;
    const confirm = chip(tone, "tone_casual");
    expect(confirm.effects.every(effect => effect.type === "persist_progress")).toBe(true);
    expect(chip(confirm.state, "save").effects).toEqual([{ type: "save_tone", tone: "casual" }]);
    expect(chip(confirm.state, "dont_save").state.step).toBe("done");
  });
});

describe("what to help with first", () => {
  it("maps each choice to one existing connect flow and never a write scope", () => {
    expect(CHAT_ONBOARDING_FOCUS_PLAN.email.action).toEqual({ kind: "connector", provider: "gmail", label: "Connect Gmail" });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.calendar.action).toEqual({ kind: "connector", provider: "calendar", label: "Connect Calendar" });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.money.action).toMatchObject({ kind: "route", href: ROUTES.KAI_PORTFOLIO_SOURCES });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.memory.action).toMatchObject({ kind: "route", href: ROUTES.PKM });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.location.action).toMatchObject({ kind: "route", href: ROUTES.ONE_SETUP_LOCATION });
    expect(CHAT_ONBOARDING_FOCUS_PLAN.chat.action).toBeNull();
    for (const focus of CHAT_ONBOARDING_FOCUS) {
      expect(CHAT_ONBOARDING_FOCUS_PLAN[focus].explanation).not.toMatch(/—/);
    }
  });

  it("asks for full Calendar access once and requests Gmail reading/sending in one connection", () => {
    // Calendar setup asks for scheduling, the calendar list and meeting files once, so nothing
    // prompts again later; task recovery stays in the conversation.
    // Gmail requests its combined grant once; this does not send an email.
    const root = process.cwd();
    const calendar = readFileSync(join(root, "components/calendar/calendar-agent-page.tsx"), "utf8");
    const connectors = readFileSync(join(root, "components/agent/connectors-panel.tsx"), "utf8");
    const workspace = readFileSync(join(root, "components/agent/agent-chat-workspace.tsx"), "utf8");
    expect(calendar).toContain('const connect = async (accessLevel: "read" | "manage" = "manage",');
    expect(connectors).toContain('accessLevel: "read" | "manage" = "manage"');
    expect(connectors).toContain('purpose: "full" | "send" | "compose" | "modify" = "full"');
    expect(connectors).toContain('createGmailOAuthPopupAttempt(applicationOwnerId, purpose === "send" ? "send" : "read")');
    expect(workspace).toMatch(
      /if \(adapter\?\.supportsInlineDirectiveConnect\) \{[\s\S]*?connectorContinueRef\.current\(adapter\.provider\);[\s\S]*?connectorInlineConnectRef\.current\(adapter\.provider\);/,
    );
    expect(workspace).not.toMatch(/if \(provider === "calendar"\) \{[\s\S]*?router\.push\(ROUTES\.CALENDAR\);/);
  });

  it.each(CHAT_ONBOARDING_FOCUS)("waits for a continuation before asking the tone after %s", (focus) => {
    const named = chip(start().state, "skip").state;
    const focused = chip(named, `focus_${focus}`).state;
    expect(focused.step).toBe("focus_action");
    expect(focused.progress.questions.focus).toBe("pending");
    expect(lastAssistant(focused)).toMatchObject({
      action: CHAT_ONBOARDING_FOCUS_PLAN[focus].action,
      chips: [{ id: "continue_after_focus", label: "Continue in chat" }],
    });
    expect(chip(focused, "tone_short_direct").state).toBe(focused);
    const continued = chip(focused, "continue_after_focus").state;
    expect(continued.progress.questions.focus).toBe("answered");
    expect(lastAssistant(continued).text).toBe("How should I talk with you?");
    expect(chip(continued, "continue_after_focus").state).toBe(continued);
  });
});

describe("durable progress", () => {
  it("round-trips without answer values and resumes at the first open question", () => {
    const wire = progressToWire({
      version: 1,
      status: "in_progress",
      questions: { name: "answered", focus: "skipped", tone: "pending" },
      completedOn: null,
      tipDismissedOn: null,
    });
    expect(wire).toEqual({
      version: 1, status: "in_progress", answered: ["name"], skipped: ["focus"],
      completedOn: null, tipDismissedOn: null,
    });
    const resumed = run(null, {
      type: "resume", progress: progressFromWire(wire), anchor: "msg-9", today: TODAY,
    });
    expect(resumed.state.step).toBe("tone");
    expect(resumed.state.turns).toHaveLength(1);
    expect(resumed.state.turns[0]?.text).toBe("Picking up where we left off. How should I talk with you?");
    expect(resumed.state.turns[0]?.anchor).toBe("msg-9");
  });

  it("closes a flow whose confirmation was lost to a reload, saving nothing", () => {
    const resumed = run(null, {
      type: "resume",
      progress: progressFromWire({
        version: 1, status: "in_progress", answered: ["name", "focus", "tone"], skipped: [],
        completedOn: null, tipDismissedOn: null,
      }),
      anchor: null, today: TODAY,
    });
    expect(resumed.state.turns).toEqual([]);
    expect(resumed.effects).toEqual([
      { type: "persist_progress", progress: expect.objectContaining({ status: "completed", completedOn: TODAY }) },
    ]);
  });
});

describe("tip of the day", () => {
  const completed = {
    version: 1 as const, status: "completed" as const, answered: [], skipped: [],
    completedOn: "2026-09-26", tipDismissedOn: null,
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
    // Never repeats a starter already on screen.
    expect(pickDailyTip(completed, "2026-09-27", [day1!])).not.toBe(day1);
  });
});

describe("encrypted preference write", () => {
  beforeEach(() => vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockReset());

  it("merges only confirmed answers into identity.communication_preferences", () => {
    const merged = mergeCommunicationPreferences(
      { identity_profile: { full_name: "K T" }, communication_preferences: { preferred_name: "Old" },
        _private_agent_preferences: { display_name: "Atlas" } },
      { name: null, tone: "short_direct" },
      "2026-09-27T00:00:00.000Z",
    );
    expect(merged).toEqual({
      identity_profile: { full_name: "K T" },
      _private_agent_preferences: { display_name: "Atlas" },
      communication_preferences: {
        preferred_name: "Old",
        tone: "direct",
        length: "short",
        updated_at: "2026-09-27T00:00:00.000Z",
      },
    });
  });

  it("binds the alias write to its authorized private branch alongside existing identity scopes", async () => {
    vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockResolvedValue({ success: true, saveState: "saved", fullBlob: {} });
    await saveOneName({ userId: "u1", vaultKey: "k", vaultOwnerToken: "t", name: "One",
      surface: "web", isCurrent: () => true });
    const request = vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.calls[0]![0];
    const currentManifest = { top_level_scope_paths: ["communication_preferences"] } as DomainManifest;
    const identity = { communication_preferences: { preferred_name: "Alex" },
      _private_agent_preferences: { display_name: "Atlas" } };
    const write = await request.build({
      currentDomainData: identity, currentManifest, currentEncryptedDomain: null,
      baseFullBlob: { identity }, attempt: 0, upgradedInSession: false,
    });
    expect(write.domainData).toEqual({ communication_preferences: { preferred_name: "Alex" } });
    expect(write.mergeDecision?.merge_mode).toBe("replace_domain");
    const planInput = { domain: request.domain, userId: request.userId, currentManifest,
      scopePath: write.scopePath, confirmation: request.confirmation };
    const plan = await buildConfirmedPkmMutationPlanV2(planInput);
    expect(plan.proposed_scope).toBe("_private_agent_preferences");
    expect(plan.affected_grant_ids).toEqual([]);
    await expect(buildConfirmedPkmMutationPlanV2({
      ...planInput,
      confirmation: { confirmedByUser: true, surface: "chat", source: "one_chat_preferred_name" },
    })).rejects.toThrow("not present in the current manifest");
  });

  it("writes tone through the confirmed PKM coordinator", async () => {
    vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockResolvedValue({
      saveState: "saved", success: true, fullBlob: {},
    });
    await expect(saveChatOnboardingPreferences({
      userId: "u1", vaultKey: "k", vaultOwnerToken: "t", tone: "detailed",
    })).resolves.toBe(true);
    const call = vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.calls[0]![0];
    expect(call.domain).toBe("identity");
    expect(call.confirmation).toEqual({ confirmedByUser: true, surface: "chat", source: "one_chat_onboarding" });

  });
});
