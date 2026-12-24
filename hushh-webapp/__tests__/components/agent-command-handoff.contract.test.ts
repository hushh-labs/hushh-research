import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const workspacePath = path.resolve(
  process.cwd(),
  "components/agent/agent-chat-workspace.tsx",
);

describe("Agent command handoff contract", () => {
  it("routes Ask One prompts into the rolling Main chat after history is ready and prevents late history restoration", () => {
    const source = fs.readFileSync(workspacePath, "utf8");
    const handoffEffectStart = source.indexOf(
      "if (!handoff || consumedHandoffIdRef.current === handoff.id) return;",
    );
    const handoffMainGate = source.slice(
      handoffEffectStart,
      source.indexOf("consumedHandoffIdRef.current = handoff.id", handoffEffectStart),
    );
    const userRequestedStart = source.indexOf(
      'if (handoff.reason === "user_requested" && transcript)',
    );
    const userRequestedBranch = source.slice(
      userRequestedStart,
      source.indexOf("if (transcript)", userRequestedStart),
    );

    expect(source).toContain('const mainHandoff = handoff?.reason === "user_requested"');
    expect(handoffMainGate).toContain("if (mainHandoff && hasChatAccess)");
    expect(handoffMainGate).toContain("if (!mainReady) return;");
    expect(userRequestedBranch).toContain("historyRestoreEpochRef.current += 1;");
    expect(userRequestedBranch).toContain("setQueuedHandoffPrompt({ text: transcript })");
    expect(userRequestedBranch).toContain("consumeHandoff(handoff.id);");
    expect(userRequestedBranch).not.toContain("handleCreateNewChat(");
    expect(userRequestedBranch).not.toContain("skipInitialHistoryLoadRef.current");
    expect(source).toContain("const restoreEpoch = historyRestoreEpochRef.current");
    // Restoration now shares a positive authority guard across both cached
    // publication and background refresh; handoff still invalidates its epoch.
    expect(source).toContain("const authorityCurrent = () => !cancelled");
    expect(source).toContain(
      "const restoreCurrent = () => authorityCurrent() && restoreEpoch === historyRestoreEpochRef.current",
    );
  });

  it("brings One back on screen before a handoff runs a One turn", () => {
    // `openAgent({ handoff })` re-expands a workspace that may still be in
    // Puppy mode, and the handoff then enqueues a prompt to One, appends One's
    // "confirm here to continue" turn, or opens the vault dialog. Behind the
    // Puppy surface all three are invisible or over the wrong agent, and the
    // header would say the answer was generated on the owner's machine.
    const source = fs.readFileSync(workspacePath, "utf8");
    const effect = source.slice(
      source.indexOf("consumedHandoffIdRef.current === handoff.id"),
      source.indexOf(
        'if (handoff.reason === "user_requested" && emailDraftInstruction)',
      ),
    );

    expect(effect).toContain('setAgentSurface("one")');
    // After the dedupe guard, so a re-render carrying an already-consumed
    // handoff cannot yank the surface away from a reader who just switched.
    expect(effect.indexOf("consumedHandoffIdRef.current = handoff.id")).toBeLessThan(
      effect.indexOf('setAgentSurface("one")'),
    );
  });

  it("uses the current turn's warm cache before loading its private context", () => {
    const source = fs.readFileSync(workspacePath, "utf8");
    const loadContext = source.slice(
      source.indexOf("const loadTurnPkmContext"),
      source.indexOf(
        "let agentPkmContext = EMPTY_PKM_CONTEXT",
        source.indexOf("const loadTurnPkmContext"),
      ),
    );

    expect(loadContext).toContain("peekAgentPkmContext({");
    // The whole current turn: typed text plus any pasted attachment, which
    // now travels to One as its own part instead of inside `text`.
    expect(loadContext).toContain("message: turnSourceText");
    expect(loadContext).toContain("loadAgentPkmContext({");
  });
});
