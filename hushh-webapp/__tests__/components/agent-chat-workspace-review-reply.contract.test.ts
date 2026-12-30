import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const source = readFileSync(
  join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
  "utf8",
);

describe("the Location review surface", () => {
  it("enables the same inline capability for every conversation displayed by ONE on Home", () => {
    expect(source).toContain("const locationChatReviewEnabled = MAIN_CHAT_LOCATION_ENABLED && isCanonicalChatRoute && !isPuppySurface;");
    expect(source).toContain("mainChat: isMainChatTurn,");
    expect(source).toContain("locationChatReview: locationChatReviewEnabled,");
    expect(source).toContain("locationChatReviewEnabled && message.locationChatProposal");
    expect(source).not.toMatch(/(?:locationChatReviewEnabled|MAIN_CHAT_LOCATION_ENABLED)\s*&&\s*isMainChatTurn/);
  });

  it("preserves conversational Location composer authority on retry and mirrored live streams", () => {
    const retryHandler = source.slice(
      source.indexOf("const handleRetryAssistantResponse ="),
      source.indexOf("const handleRetryAssistantResponseRef ="),
    );
    expect(retryHandler).toContain("directLocationComposer: directLocationRetry");
    expect(retryHandler).toContain("locationShareSubmission");

    const mirrorCall = source.slice(
      source.indexOf("attachPodChatLiveStream({"),
      source.indexOf("onThinkingSummary:", source.indexOf("attachPodChatLiveStream({")),
    );
    expect(mirrorCall).toContain("locationChatReview: locationChatReviewEnabled");
    expect(mirrorCall).toContain("onLocationProposal:");
  });
});

describe("chat consent review boundary", () => {
  it("routes partial notifications to Consent Center without red chat errors and seals complete requests inline", () => {
    const handler = source.slice(
      source.indexOf("onPendingConsentApprove={"),
      source.indexOf("onPendingConsentDeny={", source.indexOf("onPendingConsentApprove={")),
    );
    expect(handler).toContain("router.push(`${ROUTES.CONSENTS}?${query.toString()}`)");
    expect(handler).toContain("requestId: item.id");
    expect(handler).toContain('query.set("bundleId", item.bundleId)');
    expect(handler).toContain("from: pathname || ROUTES.ONE_HOME");
    expect(handler).toContain("item.bundleScopeCount > hydratedCount");
    expect(handler).toContain("resolvePendingConsentCardTargets");
    expect(handler).toContain("consentActions.handleApproveBundle");
    expect(handler).toContain("durationHours: chosenHours");
    // Partial or unready notifications must never inject a red chat error bubble.
    expect(handler).not.toMatch(/addErrorMessage/);
  });
});

/**
 * agent-chat-workspace.tsx cannot be mounted in a unit test, so this guards the
 * wiring by source: a bare typed "yes"/"no" must be answered with a pointer to
 * the review card BEFORE any path that starts a turn or clears the card. The
 * classifier itself is covered in mcp-review-typed-reply.test.ts.
 */
describe("typed reply to a connector review card", () => {
  it("is intercepted before a turn can queue, join or clear the card", () => {
    const enqueue = source.slice(source.indexOf("const enqueuePrompt ="), source.indexOf("const enqueueReviewedDirective ="));
    expect(enqueue).toContain("interceptBareReviewReply(text)");
    expect(enqueue.indexOf("interceptBareReviewReply(text)")).toBeLessThan(enqueue.indexOf("enqueueWorkspaceOperation"));

    const turn = source.slice(source.indexOf("const runAgentTurn = async ("), source.indexOf("runAgentTurnRef.current = runAgentTurn"));
    expect(turn).toContain("interceptBareReviewReply(text)");
    const reset = turn.indexOf("setPendingMcpReviews(");
    expect(turn.slice(reset)).toMatch(/^setPendingMcpReviews\(current => current.length \? \[\] : current\)/);
    expect(turn.indexOf("interceptBareReviewReply(text)")).toBeLessThan(reset);
  });

  it("only points at the card and never approves or declines", () => {
    const handler = source.slice(
      source.indexOf("const interceptBareReviewReply ="),
      source.indexOf("const runAgentTurn = async ("),
    );
    expect(handler).toContain("Use Allow once or Cancel on the review card.");
    expect(handler).toContain("renderAsPlainAssistantMessage: true");
    expect(handler).not.toMatch(/resume|confirmMcpCall|setPendingMcpReviews/);
  });

  it("points at the card only while its buttons exist", () => {
    const handler = source.slice(
      source.indexOf("const interceptBareReviewReply ="),
      source.indexOf("const runAgentTurn = async ("),
    );
    // A loading, busy or dead card has nothing to point at: behave as before.
    expect(handler).toContain("actionableMcpReviewsRef.current.has(review.reference.directiveId)");
    expect(source).toContain("onActionableChange={(actionable) => {");
  });

  it("reads the live card from a ref, not a stale closure", () => {
    expect(source).toContain("pendingMcpReviewsRef.current = pendingMcpReviews;");
  });

  it("holds a new typed turn while an approved review is still being carried out", () => {
    // A new turn deletes the card and aborts the approved resume; the write can still
    // happen with no result shown, and a repeat request could duplicate it.
    const handler = source.slice(
      source.indexOf("const interceptBareReviewReply ="),
      source.indexOf("const runAgentTurn = async ("),
    );
    expect(source).toContain("decidingMcpReviewsRef");
    expect(handler.indexOf("decidingMcpReviewsRef.current.size > 0")).toBeGreaterThan(-1);
    expect(handler.indexOf("decidingMcpReviewsRef.current.size > 0")).toBeLessThan(
      handler.indexOf("pendingMcpReviewsRef.current[0]"),
    );
    expect(source).toContain("onDecidingChange={(deciding)");
  });

  it("mirrors conversational Location text into the active turn session so stream settlement cannot wipe it", () => {
    const start = source.indexOf("const writeLocationConversationText = useCallback(");
    const end = source.indexOf("const lastCachedLocationText =", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const writer = source.slice(start, end);
    expect(writer).toContain("peekActiveAgentTurnSession<AgentMessage>(applicationOwnerId, vaultSessionEpoch)");
    expect(writer).toContain("applyActiveAgentTurnMessages<AgentMessage>(");
    expect(writer).toContain("setMessages(applyLocationText)");
  });
});

describe("completion signals", () => {
  it("clears only the current follow-up's output before failure or cancellation ends streaming", () => {
    const followUp = source.slice(source.indexOf("const sendFollowUpTurn ="), source.indexOf("const runIntroTurn ="));
    const reset = source.slice(source.indexOf("const resetResponseOutput ="), source.indexOf("const markResponseOutput ="));
    expect(reset).toContain("responseOutputRef.current = false");
    expect(reset).toContain("setHasResponseOutput(false)");
    expect(reset).not.toMatch(/setMessages|setPending|setActiveToolCalls/);
    expect(followUp).toContain("chatSessionRef.current.isCurrent(chatEpoch) && streamAbortControllerRef.current === streamAbortController");
    const callbacks = followUp.slice(followUp.indexOf("onComplete:"));
    expect(callbacks.slice(0, callbacks.indexOf("onError:"))).not.toContain("resetResponseOutput()");
    for (const start of ["onError:", "if (streamAbortController.signal.aborted) {", "} catch (error) {"]) {
      const branch = callbacks.slice(callbacks.indexOf(start));
      const terminal = branch.slice(0, branch.indexOf("setIsStreaming(false)"));
      expect(terminal).toContain("resetResponseOutput()");
    }
  });

  it("prevents retained partial messages or a late mirror stop from marking the next turn done", () => {
    expect(source).toContain("const streamingHasOutput = active.isStreaming && active.messages.some(");
    const stop = source.slice(source.indexOf("const requestStop = async"), source.indexOf("const outcome = liveQueue"));
    expect(stop).toMatch(/if \(isTurnSessionActive\(\)\)[\s\S]*resetResponseOutput\(\);[\s\S]*isStreaming: false/);
    const mirror = source.slice(source.indexOf("const stopMirror ="), source.indexOf("stopActiveTurnRef.current = stopMirror;"));
    const resumed = mirror.slice(mirror.indexOf("await stopMirroredPodTurn"));
    expect(resumed).toContain("if (!isStillMirroring() || stopActiveTurnRef.current !== stopMirror) return;");
    expect(resumed).toMatch(/resetResponseOutput\(\);[\s\S]*setIsStreaming\(false\)/);
  });

  it("keeps an inconclusive observation distinct from a new session and active work", () => {
    const confirmedStart = source.slice(
      source.indexOf("const isConfirmedStart ="),
      source.indexOf("const agentFault ="),
    );
    expect(confirmedStart).not.toContain('livePresence === "unknown"');
    const status = source.slice(source.indexOf("const statusText = useMemo"), source.indexOf("const pendingReplyPhase:"));
    const unknown = status.indexOf('if (appOpening || chatWake.livePresence === "unknown") return wakeStatus');
    expect(unknown).toBeGreaterThan(status.indexOf("if (isChatLoading || isStreaming)"));
    expect(unknown).toBeGreaterThan(status.indexOf("if (activeActionRun)"));
    expect(unknown).toBeGreaterThan(status.indexOf("if (agentFault)"));
    expect(unknown).toBeLessThan(status.indexOf('return refreshLine ?? "Ready"'));
    expect(source).toMatch(/livePresence: chatWake\.livePresence,\n\s+isStreaming,/);
  });
});

describe("typed yes on a waiting card", () => {
  const handler = source.slice(
    source.indexOf("const answerWaitingCards ="),
    source.indexOf("const interceptBareReviewReply ="),
  );

  it("confirms through the same path as the tap", () => {
    expect(handler).toContain("confirmAppActionCard(appCard)");
    expect(handler).toContain("enqueueCalendarDirective(directive, token, applicationOwnerId)");
    const tap = source.slice(source.indexOf("const renderAppCard = ("));
    const confirmStart = tap.indexOf("onConfirm={");
    expect(confirmStart).toBeGreaterThan(-1);
    expect(tap.slice(confirmStart, tap.indexOf("onCancel=", confirmStart))).toContain("await confirmAppActionCard(pending)");
  });

  it("asks which card with two or more, keeps restricted cards tap only, and repeats the first result", () => {
    expect(handler).toContain("typedYesDecision(cards, {");
    expect(handler).toContain('decision.kind === "ask_which"');
    expect(handler).toContain("typedYesAllowed(");
    expect(handler).toContain("readVoicePreferences(applicationOwnerId).requireTapConfirmation");
    expect(handler).toContain("!requireTapConfirmation && !calendarProposalNeedsTap(calendarPayload)");
    expect(handler).toContain("repeatedConfirmation(last, conversation, Date.now())");
    // Connector approvals are never confirmed by text; they only count toward "which one".
    expect(handler).not.toMatch(/confirmMcpCall|setPendingMcpReviews|resume\(/);
  });
});

describe("the repeat window for a typed yes", () => {
  it("ends on every new turn source, chat change, new message and new card", () => {
    const turn = source.slice(source.indexOf("const runAgentTurn = async ("), source.indexOf("runAgentTurnRef.current = runAgentTurn"));
    expect(turn.indexOf('noteChatActivity({ kind: "turn" })')).toBeGreaterThan(turn.indexOf("interceptBareReviewReply(text)"));
    const followUp = source.slice(source.indexOf("const sendFollowUpTurn ="), source.indexOf("const runIntroTurn ="));
    expect(followUp).toContain('noteChatActivity({ kind: "turn" })');
    const intro = source.slice(source.indexOf("const runIntroTurn ="));
    expect(intro.slice(0, 200)).toContain('noteChatActivity({ kind: "turn" })');
    expect(source).toContain('useEffect(() => { forgetTypedConfirmationOn({ kind: "chat" }); }, [conversationId]);');
    expect(source).toContain('forgetTypedConfirmationOn({ kind: "message", id: latestChatMessageId })');
    expect(source).toContain('forgetTypedConfirmationOn({ kind: "card" })');
  });
});

describe("the connection card for someone on Hussh", () => {
  const between = (from: string, to: string) =>
    source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

  it("answers only for people still waiting, through the same function as the tap", () => {
    const reply = between("const answerWaitingCards =", "const interceptBareReviewReply =");
    expect(reply).toContain('answerConnectCard(connectCard.pending, connectCard.unanswered, { kind: "declined" })');
    // A word list can turn a card down, never approve it. One's reading approves, by the tap's own path.
    expect(reply).not.toContain("sendAllFromConnectCard(");
    expect(between("const cardForWords = (", "const answerWaitingCards = (")).toContain("sendAllFromConnectCard(connect.pending,");
    expect(source).toContain("onSend={(people) => sendAllFromConnectCard(pending, people)}");
  });

  it("has one route for a typed answer, with no second listener on a card", () => {
    expect(source).not.toContain("confirm-active-ask-proposal");
    const askCard = readFileSync(join(process.cwd(), "components/agent/consent/ask-proposal-card.tsx"), "utf8");
    expect(askCard).not.toMatch(/window\.addEventListener|CustomEvent/);
  });

  it("stays only for the owner's own words, and never for a turn the app started", () => {
    const start = between("const runAgentTurn = async (", "setPendingMcpReviews([]);");
    expect(start).toContain("if (!plainWords || !connectCardStays()) retireConnectCard();");
    expect(start).toContain("const plainWords = options.typedAtMs !== undefined");
    // Only the message box counts, not a suggestion, a quote or text another screen handed over.
    expect(source).toContain("typedAtMs: options.ownWords ? current.createdAtMs : undefined");
    expect(source.match(/ownWords: /g)).toHaveLength(2);
    expect(source).toContain("ownWords: !activeReply && !attachment");
  });

  it("records a receipt only for a sent request and resumes only a waiting task", () => {
    const receipt = between("const showConnectReceipt = (", "const answerConnectCard = (");
    expect(receipt.indexOf("if (!sent.length) return")).toBeLessThan(receipt.indexOf('actionReceipt: "completed"'));
    expect(receipt).toContain("event.directiveId ?? proposalId");
    expect(receipt).toContain("reviewRow(");
    const settle = between("const settleConnectCard = (", "const answerPendingRequest");
    // A mixed card acknowledges completed sends once but keeps pending decisions open.
    expect(settle).toMatch(/if \(sendsSettled && !connectCardProgress\(previous, id, open\.card\.people\)\.sendsSettled\) \{\s*showConnectReceipt\(sent, open\.pending\)/);
    expect(settle).toMatch(/if \(!settled\) return;\s*closeConnectCard\(open\.pending\)/);
    expect(settle.indexOf("closeConnectCard(open.pending)")).toBeLessThan(settle.indexOf("open.card.resume"));
    expect(settle.indexOf("open.card.resume")).toBeLessThan(settle.indexOf("enqueuePromptRef.current"));
  });
});
