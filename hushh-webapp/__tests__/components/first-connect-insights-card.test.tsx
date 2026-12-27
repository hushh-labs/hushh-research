import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { validateAndSanitizeEvent } from "@/lib/observability/schema";

// Only the lower layers are mocked: the card, its fetch parser and the Keep
// path (`keepFirstConnectInsight`) run for real, so "nothing is saved until
// Keep" is checked against the one function that writes memory, `addToPKM`.
const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  prepare: vi.fn(),
  addToPKM: vi.fn(),
  clearAgentPkmContext: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock("@/lib/observability/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/observability/client")>()),
  trackEvent: mocks.trackEvent,
}));

vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch: mocks.apiFetch } }));
vi.mock("@/lib/vault/one-chat-key", () => ({ oneChatKeyHeaders: async () => ({ "X-Hussh-Chat-Key": "k" }) }));
vi.mock("@/lib/pkm/pkm-natural-language-ingestion", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/pkm/pkm-natural-language-ingestion")>(),
  prepareNaturalLanguagePkm: mocks.prepare,
}));
vi.mock("@/lib/agent/agent-pkm-memory", () => ({
  addToPKM: mocks.addToPKM,
  clearAgentPkmContext: mocks.clearAgentPkmContext,
  isReservedPkmCard: (card: { write_mode?: string }) => card.write_mode === "do_not_save",
}));
vi.mock("@/lib/profile/pkm-agent-lab-capture", () => ({
  loadPkmAgentLabContext: async () => ({ metadata: { domains: [{ key: "professional" }] }, manifests: {} }),
}));
vi.mock("@/lib/profile/pkm-agent-lab-preview", () => ({ isDegradedPreviewCard: () => false }));
vi.mock("@/lib/agent/agent-pkm-context-store", () => ({
  AgentPkmContextStore: { findLocalDuplicate: () => ({ kind: "none" }), load: async () => null },
}));

import { FirstConnectInsightsCard, type FirstConnectInsightsCardProps } from "@/components/agent/first-connect-insights-card";

const MEETING = "I have a weekly 1:1 with Alex on Mondays";
const NEWSLETTERS = "I get a lot of newsletters from Substack";

function offer() {
  return {
    status: "offered",
    source: "calendar",
    sourceLabel: "Calendar",
    items: [
      { id: "insight-1", kind: "recurring_meeting", label: "You have a weekly 1:1 with Alex on Mondays", memory_text: MEETING, evidence: "4 Monday events" },
      { id: "insight-2", kind: "newsletter_heavy", label: "You get a lot of newsletters from Substack", memory_text: NEWSLETTERS, evidence: "12 senders" },
    ],
  };
}

function preparedCard(sourceText: string, recipients = 0) {
  return {
    cards: [
      {
        card_id: "c1",
        source_text: sourceText,
        write_mode: "confirm_first",
        ...(recipients ? { sharing_impact: { active_recipient_count: recipients } } : {}),
      },
    ],
  };
}

function renderCard(props: Partial<FirstConnectInsightsCardProps> = {}) {
  return render(
    <FirstConnectInsightsCard ownerId="owner" vaultKey="vault-key" vaultOwnerToken="vault-token" enabled {...props} />,
  );
}

describe("FirstConnectInsightsCard", () => {
  beforeEach(() => {
    delete window.__HUSHH_NATIVE_TEST__;
    publishValidatedAuthSessionOwner("owner");
    mocks.apiFetch.mockReset().mockResolvedValue(new Response(JSON.stringify(offer()), { status: 200 }));
    mocks.prepare.mockReset().mockImplementation(async ({ message }: { message: string }) => preparedCard(message));
    mocks.addToPKM.mockReset().mockResolvedValue({ attempted: 1, saved: 1, failed: 0, domains: ["professional"], results: [] });
    mocks.clearAgentPkmContext.mockReset();
    mocks.trackEvent.mockReset();
  });
  afterEach(() => { cleanup(); publishValidatedAuthSessionOwner(null); delete window.__HUSHH_NATIVE_TEST__; });

  it.each(["read_only", "preparation_only", "bounded_mutation"] as const)(
    "does not consume an insights offer during %s automation", async (policy) => {
      window.__HUSHH_NATIVE_TEST__ = {
        enabled: true,
        autoReviewerLogin: true,
        reviewerMutationPolicy: policy,
      };
      await act(async () => { renderCard(); });
      expect(mocks.apiFetch).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(mocks.addToPKM).not.toHaveBeenCalled();
      expect(screen.queryByTestId("first-connect-insights-card")).toBeNull();
    },
  );

  it.each([undefined, "mutation_authorized"] as const)("shows an approval card and saves nothing until Keep; Forget discards (%s)", async (policy) => {
    if (policy) {
      window.__HUSHH_NATIVE_TEST__ = {
        enabled: true,
        autoReviewerLogin: true,
        reviewerMutationPolicy: policy,
      };
    }
    const onPromptSelect = vi.fn();
    renderCard({ onPromptSelect });
    expect(await screen.findByTestId("first-connect-insights-card")).toHaveTextContent(
      "Here's what I picked up from Calendar",
    );
    expect(screen.getByText("Choose what One should remember.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show my week" })).toBeNull();
    const keepActions = screen.getAllByRole("button", { name: "Keep", exact: true });
    const forgetActions = screen.getAllByRole("button", { name: "Forget", exact: true });
    for (const [index, item] of offer().items.entries()) {
      expect(keepActions[index]).toHaveAccessibleDescription(item.label);
      expect(forgetActions[index]).toHaveAccessibleDescription(item.label);
    }
    // Asked with the chat's own gate: vault-owner token plus chat key.
    const [, init] = mocks.apiFetch.mock.calls[0]!;
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer vault-token");
    expect(init.headers["X-Hussh-Chat-Key"]).toBe("k");
    // Shown is not saved.
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.addToPKM).not.toHaveBeenCalled();

    // Forget removes the item and writes nothing.
    fireEvent.click(screen.getAllByTestId("first-connect-insight-forget")[1]!);
    expect(screen.getAllByTestId("first-connect-insight")).toHaveLength(1);
    expect(mocks.addToPKM).not.toHaveBeenCalled();

    // Keep saves exactly that one item, owner-confirmed.
    await act(async () => {
      fireEvent.click(screen.getByTestId("first-connect-insight-keep"));
    });
    await waitFor(() => expect(mocks.addToPKM).toHaveBeenCalledTimes(1));
    const save = mocks.addToPKM.mock.calls[0]![0];
    expect(save.sourceMessage).toBe(MEETING);
    expect(save.confirmation).toMatchObject({ confirmedByUser: true, surface: "chat" });
    expect(save.vaultKey).toBe("vault-key");
    // The forgotten item never reached the memory path.
    const everything = JSON.stringify([mocks.prepare.mock.calls, mocks.addToPKM.mock.calls]);
    expect(everything).not.toContain(NEWSLETTERS);
    // Negative control: the same check does catch it when it is there.
    expect(JSON.stringify([everything, NEWSLETTERS])).toContain(NEWSLETTERS);
    expect(await screen.findByTestId("first-connect-insights-receipt")).toHaveTextContent(
      "1 detail from Calendar is in your private",
    );
    expect(onPromptSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Show my week" }));
    expect(onPromptSelect).toHaveBeenCalledExactlyOnceWith("What's on my calendar this week?");
    expect(screen.queryByRole("button", { name: "Show my week" })).toBeNull();
    expect(mocks.addToPKM).toHaveBeenCalledTimes(1);
  });

  it("offers the week after dismissing everything without claiming a save, and waits until chat is ready", async () => {
    const onPromptSelect = vi.fn();
    const root = renderCard({ onPromptSelect, promptDisabled: true });
    await screen.findByTestId("first-connect-insights-card");
    for (const action of screen.getAllByTestId("first-connect-insight-forget")) fireEvent.click(action);
    expect(screen.queryByTestId("first-connect-insights-receipt")).toBeNull();
    const showWeek = screen.getByRole("button", { name: "Show my week" });
    expect(showWeek).toBeDisabled();
    fireEvent.click(showWeek);
    expect(onPromptSelect).not.toHaveBeenCalled();
    root.rerender(<FirstConnectInsightsCard ownerId="owner" vaultKey="vault-key" vaultOwnerToken="vault-token" enabled onPromptSelect={onPromptSelect} />);
    fireEvent.click(screen.getByRole("button", { name: "Show my week" }));
    expect(onPromptSelect).toHaveBeenCalledExactlyOnceWith("What's on my calendar this week?");
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.addToPKM).not.toHaveBeenCalled();
  });

  it.each(["gmail", "drive"])("does not offer a Calendar follow-up for %s", async (source) => {
    mocks.apiFetch.mockResolvedValue(new Response(JSON.stringify({ ...offer(), source, sourceLabel: "Calendar" }), { status: 200 }));
    const onPromptSelect = vi.fn();
    const { container } = renderCard({ onPromptSelect });
    await screen.findByTestId("first-connect-insights-card");
    expect(screen.getByText("Tap ✓ to keep a detail or × to dismiss it.")).toBeInTheDocument();
    for (const action of screen.getAllByTestId("first-connect-insight-forget")) fireEvent.click(action);
    expect(container).toBeEmptyDOMElement();
    expect(onPromptSelect).not.toHaveBeenCalled();
  });

  it.each([
    { ownerId: "other-owner", vaultKey: "other-key", vaultOwnerToken: "other-token", enabled: true },
    { ownerId: "owner", vaultKey: null, vaultOwnerToken: "vault-token", enabled: true },
    { ownerId: "owner", vaultKey: "vault-key", vaultOwnerToken: "vault-token", enabled: false },
  ])("hides a completed review when access changes: %j", async (credentials) => {
    const onPromptSelect = vi.fn();
    const root = renderCard({ onPromptSelect });
    await screen.findByTestId("first-connect-insights-card");
    for (const action of screen.getAllByTestId("first-connect-insight-forget")) fireEvent.click(action);
    expect(screen.getByRole("button", { name: "Show my week" })).toBeInTheDocument();
    mocks.apiFetch.mockResolvedValue(new Response(JSON.stringify({ status: "none" }), { status: 200 }));
    root.rerender(<FirstConnectInsightsCard {...credentials} onPromptSelect={onPromptSelect} />);
    expect(screen.queryByRole("button", { name: "Show my week" })).toBeNull();
    expect(onPromptSelect).not.toHaveBeenCalled();
  });

  it("asks once more before a Keep that would change what others receive", async () => {
    mocks.prepare.mockImplementation(async ({ message }: { message: string }) => preparedCard(message, 2));
    renderCard({ onPromptSelect: vi.fn() });
    await screen.findByTestId("first-connect-insights-card");
    fireEvent.click(screen.getAllByTestId("first-connect-insight-forget")[1]);
    const keep = (await screen.findAllByTestId("first-connect-insight-keep"))[0]!;
    await act(async () => {
      fireEvent.click(keep);
    });
    expect(await screen.findByText(/share with 2 people/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show my week" })).toBeNull();
    expect(mocks.addToPKM).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getAllByTestId("first-connect-insight-keep")[0]!);
    });
    await waitFor(() => expect(mocks.addToPKM).toHaveBeenCalledTimes(1));
    expect(mocks.addToPKM.mock.calls[0]![0].confirmation.sharingImpactAcknowledged).toBe(true);
    expect(screen.getByRole("button", { name: "Show my week" })).toBeInTheDocument();
  });

  it("shows nothing when the server has nothing to offer or the vault is locked", async () => {
    mocks.apiFetch.mockResolvedValue(new Response(JSON.stringify({ status: "none" }), { status: 200 }));
    const { container, rerender } = renderCard();
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();

    mocks.apiFetch.mockClear();
    rerender(<FirstConnectInsightsCard ownerId="owner" vaultKey={null} vaultOwnerToken="t" enabled />);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  it("rejects a former owner's late preparation and clears the old offer immediately", async () => {
    let resolve!: (value: ReturnType<typeof preparedCard>) => void;
    mocks.prepare.mockReturnValue(new Promise(done => { resolve = done; }));
    const root = renderCard(); await screen.findByTestId("first-connect-insights-card");
    fireEvent.click(screen.getAllByTestId("first-connect-insight-keep")[0]);
    await waitFor(() => expect(mocks.prepare).toHaveBeenCalledTimes(1));
    publishValidatedAuthSessionOwner("other-owner");
    mocks.apiFetch.mockResolvedValue(new Response(JSON.stringify({ status: "none" }), { status: 200 }));
    root.rerender(<FirstConnectInsightsCard ownerId="other-owner" vaultKey="other-key" vaultOwnerToken="other-token" enabled />);
    expect(screen.queryByText("You have a weekly 1:1 with Alex on Mondays")).toBeNull();
    await act(async () => { resolve(preparedCard(MEETING)); });
    expect(mocks.addToPKM).not.toHaveBeenCalled();
  });

  it("keeps an accepted save private when the component unmounts before its receipt", async () => {
    let resolve!: (value: { saved: number }) => void;
    mocks.addToPKM.mockReturnValue(new Promise(done => { resolve = done; }));
    const root = renderCard(); await screen.findByTestId("first-connect-insights-card");
    fireEvent.click(screen.getAllByTestId("first-connect-insight-keep")[0]);
    await waitFor(() => expect(mocks.addToPKM).toHaveBeenCalledTimes(1));
    const write = mocks.addToPKM.mock.calls[0][0];
    root.unmount();
    await act(async () => { resolve({ saved: 1 }); });
    expect(write.mayPublish()).toBe(false);
    expect(mocks.clearAgentPkmContext).not.toHaveBeenCalled();
    expect(screen.queryByTestId("first-connect-insights-receipt")).toBeNull();
  });

  it("does not save late prepared notes after unmount while the same owner stays signed in", async () => {
    let resolve!: (value: ReturnType<typeof preparedCard>) => void;
    mocks.prepare.mockReturnValue(new Promise(done => { resolve = done; }));
    const root = renderCard(); await screen.findByTestId("first-connect-insights-card");
    fireEvent.click(screen.getAllByTestId("first-connect-insight-keep")[0]);
    await waitFor(() => expect(mocks.prepare).toHaveBeenCalledTimes(1));
    root.unmount();
    await act(async () => { resolve(preparedCard(MEETING)); });
    expect(mocks.addToPKM).not.toHaveBeenCalled();
    expect(mocks.clearAgentPkmContext).not.toHaveBeenCalled();
  });
  it("recognizes exact duplicates without writing or showing a save error", async () => {
    mocks.prepare.mockResolvedValue({ cards: [], sourceCoverage: [{
      disposition: "intentionally_ignored", detectedFactCount: 1,
      accountedFactCount: 1, duplicateCount: 1,
    }] });
    renderCard();
    fireEvent.click((await screen.findAllByTestId("first-connect-insight-keep"))[0]);
    expect(await screen.findByText("Already in Memory")).toBeInTheDocument();
    expect(mocks.addToPKM).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not claim an intentionally empty proposal was saved or failed", async () => {
    mocks.prepare.mockResolvedValue({ cards: [], sourceCoverage: [{
      disposition: "intentionally_ignored", detectedFactCount: 0, accountedFactCount: 0,
    }] });
    renderCard();
    fireEvent.click((await screen.findAllByTestId("first-connect-insight-keep"))[0]);
    expect(await screen.findByText("No new detail to save. Nothing was changed.")).toBeInTheDocument();
    expect(mocks.addToPKM).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Already in Memory")).toBeNull();
  });

  it("serializes Keep actions and lets the next detail save after completion", async () => {
    let resolve!: (value: ReturnType<typeof preparedCard>) => void;
    mocks.prepare.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    renderCard();
    const buttons = await screen.findAllByTestId("first-connect-insight-keep");
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    await waitFor(() => expect(mocks.prepare).toHaveBeenCalledTimes(1));
    expect(buttons[0]).toBeDisabled();
    expect(buttons[1]).toBeDisabled();
    await act(async () => { resolve(preparedCard(MEETING)); });
    await waitFor(() => expect(mocks.addToPKM).toHaveBeenCalledTimes(1));
    const remaining = screen.getByTestId("first-connect-insight-keep");
    expect(remaining).toBeEnabled();
    fireEvent.click(remaining);
    await waitFor(() => expect(mocks.addToPKM).toHaveBeenCalledTimes(2));
    expect(mocks.addToPKM.mock.calls[1][0].sourceMessage).toBe(NEWSLETTERS);
  });

  it("still reports actual write failure without claiming success", async () => {
    mocks.addToPKM.mockResolvedValue({ attempted: 1, saved: 0, failed: 1, results: [] });
    renderCard({ onPromptSelect: vi.fn() });
    await screen.findByTestId("first-connect-insights-card");
    fireEvent.click(screen.getAllByTestId("first-connect-insight-forget")[1]);
    fireEvent.click((await screen.findAllByTestId("first-connect-insight-keep"))[0]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Saving couldn't finish");
    expect(screen.queryByText("Kept privately")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show my week" })).toBeNull();
  });

  it("never writes an incomplete detail or double-counts duplicate coverage", async () => {
    mocks.prepare.mockResolvedValue({ ...preparedCard(MEETING), sourceCoverage: [{
      disposition: "review_required", detectedFactCount: 2, accountedFactCount: 1, duplicateCount: 1,
    }] });
    renderCard();
    fireEvent.click((await screen.findAllByTestId("first-connect-insight-keep"))[0]);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(mocks.addToPKM).not.toHaveBeenCalled();
  });

  it("keeps the exact reviewed sharing proposal for the confirmation tap", async () => {
    const reviewed = preparedCard(MEETING, 2);
    mocks.prepare.mockResolvedValueOnce(reviewed).mockResolvedValue(preparedCard(NEWSLETTERS, 9));
    renderCard();
    fireEvent.click((await screen.findAllByTestId("first-connect-insight-keep"))[0]);
    await screen.findByText(/share with 2 people/);
    fireEvent.click(screen.getByRole("button", { name: "Keep and share" }));
    await waitFor(() => expect(mocks.addToPKM).toHaveBeenCalledTimes(1));
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
    expect(mocks.addToPKM.mock.calls[0][0].cards).toEqual(reviewed.cards);
  });

  it("emits schema-valid, content-free telemetry for Forget, Keep sharing hold, and Keep save without leaking insight text", async () => {
    mocks.prepare.mockImplementation(async ({ message }: { message: string }) => preparedCard(message, 2));
    renderCard();
    await screen.findByTestId("first-connect-insights-card");

    // 1. Forget emits check/declined.
    fireEvent.click(screen.getAllByTestId("first-connect-insight-forget")[1]!);
    // 2. First Keep hits sharing confirmation hold: compile/prepared + check/held.
    await act(async () => {
      fireEvent.click(screen.getAllByTestId("first-connect-insight-keep")[0]!);
    });
    await screen.findByText(/share with 2 people/);
    // 3. Confirmed Keep & share emits commit/saved.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Keep and share" }));
    });
    await waitFor(() => expect(mocks.addToPKM).toHaveBeenCalledTimes(1));

    expect(
      mocks.trackEvent.mock.calls.map(([name, payload]) => [
        name,
        payload.operation,
        payload.source_kind,
        payload.outcome,
        payload.ops_bucket,
      ]),
    ).toEqual([
      ["one_memory_autowriter", "check", "import", "declined", "1"],
      ["one_memory_autowriter", "compile", "import", "prepared", "1"],
      ["one_memory_autowriter", "check", "import", "held", "1"],
      ["one_memory_autowriter", "commit", "import", "saved", "1"],
    ]);

    for (const [name, payload] of mocks.trackEvent.mock.calls) {
      const checked = validateAndSanitizeEvent(name, {
        env: "uat", platform: "web", event_category: "system", app_version: "1.0.0", ...payload,
      });
      expect(checked.fatal).toBe(false);
      expect(checked.ok).toBe(true);
    }
    const serialized = JSON.stringify(mocks.trackEvent.mock.calls);
    expect(serialized).not.toContain(MEETING);
    expect(serialized).not.toContain(NEWSLETTERS);
    expect(serialized).not.toContain("Substack");
    expect(serialized).not.toContain("Alex");
  });

});
