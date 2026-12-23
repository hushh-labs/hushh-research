import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readNativeAdkTurn } from "@/lib/a2ui/native-adk-visual-stream";
import { ONE_A2UI_CATALOG } from "@/lib/a2ui/surface-store";
import {
  AGENT_TURN_FINALIZE_WATCHDOG_MS,
  createChatFinalizationWatchdog,
} from "@/lib/agent/chat-finalization-watchdog";

function sseResponse(frames: string): Response {
  return new Response(frames, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("chat finalization watchdog and settled clean-EOF recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("(a) clean stream EOF without explicit done event after settled text", () => {
    it("completes cleanly on native ADK EOF after settled text and A2UI surfaces", async () => {
      const updates: Array<{ status: string; settledText: string; surfaceCount: number }> = [];
      const a2uiMessage = {
        version: "1.0",
        createSurface: {
          surfaceId: "holdings-card",
          catalogId: ONE_A2UI_CATALOG,
          components: [{ id: "root", component: "TextBlock", text: "Portfolio" }],
        },
      };
      const response = sseResponse(
        'event: start\ndata: {"sessionId":"conv-eof-1"}\n\n' +
          `data: ${JSON.stringify({
            id: "msg-1",
            author: "one",
            content: {
              parts: [
                { text: "Your portfolio is up 4.2% this week." },
                {
                  functionResponse: {
                    name: "send_a2ui_json_to_client",
                    response: { validated_a2ui_json: [a2uiMessage] },
                  },
                },
              ],
            },
          })}\n\n`,
      );

      const output = await readNativeAdkTurn(response, (turn) => {
        updates.push({
          status: turn.status,
          settledText: turn.settledText,
          surfaceCount: turn.surfaces.size,
        });
      });

      expect(output.status).toBe("complete");
      expect(output.settling).toBe(false);
      expect(output.settledText).toBe("Your portfolio is up 4.2% this week.");
      expect(output.partialText).toBe("");
      expect(output.surfaces.size).toBe(1);
      expect(updates.at(-1)).toEqual({
        status: "complete",
        settledText: "Your portfolio is up 4.2% this week.",
        surfaceCount: 1,
      });
    });

    it("flushes a trailing done block lacking final blank line on EOF", async () => {
      const response = sseResponse(
        'event: start\ndata: {"sessionId":"conv-eof-trailing"}\n\n' +
          'data: {"id":"msg-2","author":"one","content":{"parts":[{"text":"All set."}]}}\n\n' +
          "event: done\ndata: {}",
      );

      const output = await readNativeAdkTurn(response, () => undefined);
      expect(output.status).toBe("complete");
      expect(output.settledText).toBe("All set.");
    });

    it("still throws AGENT_STREAM_INCOMPLETE on EOF when no settled answer arrived or partial text was truncated", async () => {
      const startOnly = sseResponse('event: start\ndata: {"sessionId":"conv-empty"}\n\n');
      await expect(readNativeAdkTurn(startOnly, () => undefined)).rejects.toThrow(
        "AGENT_STREAM_INCOMPLETE",
      );

      const partialOnly = sseResponse(
        'event: start\ndata: {"sessionId":"conv-partial"}\n\n' +
          'data: {"author":"one","partial":true,"content":{"parts":[{"text":"Halfway through"}]}}\n\n',
      );
      await expect(readNativeAdkTurn(partialOnly, () => undefined)).rejects.toThrow(
        "AGENT_STREAM_INCOMPLETE",
      );
    });

    it("reports a dropped connection until the answer to a tool call has settled", async () => {
      const lead =
        'event: start\ndata: {"sessionId":"conv-tool"}\n\n' +
        'event: activity\ndata: {"label":"ask_email_agent","phase":"start","callId":"c1","tool":"ask_email_agent"}\n\n' +
        'data: {"id":"e1","author":"one","content":{"parts":[{"text":"Let me check your inbox."}]}}\n\n';
      const result =
        'event: activity\ndata: {"label":"ask_email_agent","phase":"result","callId":"c1","tool":"ask_email_agent"}\n\n';
      const answer =
        'data: {"id":"e2","author":"one","content":{"parts":[{"text":" You have 3 urgent emails."}]}}\n\n';

      for (const frames of [lead, lead + result]) {
        await expect(readNativeAdkTurn(sseResponse(frames), () => undefined)).rejects.toThrow(
          "AGENT_STREAM_INCOMPLETE",
        );
      }
      const output = await readNativeAdkTurn(sseResponse(lead + result + answer), () => undefined);
      expect(output.status).toBe("complete");
      expect(output.settledText).toContain("You have 3 urgent emails.");
    });
  });

  describe("(b) hanging tail after settled text triggers bounded watchdog", () => {
    it("fires after the bounded window once text is settled and no new frames arrive", () => {
      vi.useFakeTimers();
      const onTimeout = vi.fn();
      const watchdog = createChatFinalizationWatchdog({ onTimeout });

      watchdog.markTextSettled(true);
      expect(watchdog.isArmed).toBe(true);
      expect(watchdog.fired).toBe(false);

      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS - 1);
      expect(onTimeout).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(onTimeout).toHaveBeenCalledTimes(1);
      expect(watchdog.fired).toBe(true);
      expect(watchdog.isArmed).toBe(false);

      // Fires at most once even if late frames arrive afterwards.
      watchdog.markTextSettled(true);
      watchdog.noteProgress();
      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS * 2);
      expect(onTimeout).toHaveBeenCalledTimes(1);
    });

    it("does not arm when textSettled is called with no rendered answer", () => {
      vi.useFakeTimers();
      const onTimeout = vi.fn();
      const watchdog = createChatFinalizationWatchdog({ onTimeout });

      watchdog.markTextSettled(false);
      expect(watchdog.isArmed).toBe(false);
      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS * 2);
      expect(onTimeout).not.toHaveBeenCalled();
    });

    it("clears lingering tool state when the runner enters explicit settling", () => {
      vi.useFakeTimers();
      const onTimeout = vi.fn();
      const watchdog = createChatFinalizationWatchdog({ onTimeout });

      watchdog.noteToolStart("stale-call-1");
      watchdog.markTextSettled(true);
      expect(watchdog.isArmed).toBe(false);

      watchdog.markSettling(true);
      expect(watchdog.isArmed).toBe(true);

      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS);
      expect(onTimeout).toHaveBeenCalledTimes(1);
    });
  });

  describe("(c) active tool/progress frames reset and prevent premature watchdog firing", () => {
    it("pauses while visible tools are active and resumes only after all tools end when text settled after tool start", () => {
      vi.useFakeTimers();
      const onTimeout = vi.fn();
      const watchdog = createChatFinalizationWatchdog({ onTimeout });

      // Tool 1 and overlapping Tool 2 start before text settles.
      watchdog.noteToolStart("tool-1");
      watchdog.noteToolStart("tool-2");
      watchdog.markTextSettled(true);
      expect(watchdog.isArmed).toBe(false);
      vi.advanceTimersByTime(30_000);
      expect(onTimeout).not.toHaveBeenCalled();

      // Tool 1 completes while Tool 2 is still active: remains disarmed.
      watchdog.noteToolEnd("tool-1");
      expect(watchdog.isArmed).toBe(false);
      vi.advanceTimersByTime(20_000);
      expect(onTimeout).not.toHaveBeenCalled();

      // Tool 2 completes: re-arms a fresh full window.
      watchdog.noteToolEnd("tool-2");
      expect(watchdog.isArmed).toBe(true);
      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS - 1);
      expect(onTimeout).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(onTimeout).toHaveBeenCalledTimes(1);
    });

    it("does not arm on noteToolEnd after pre-tool text until post-tool text or explicit settling arrives", () => {
      vi.useFakeTimers();
      const onTimeout = vi.fn();
      const watchdog = createChatFinalizationWatchdog({ onTimeout });

      // Pre-tool text streams and settles, then a tool runs.
      watchdog.markTextStreaming();
      watchdog.markTextSettled(true);
      expect(watchdog.isArmed).toBe(true);

      watchdog.noteToolStart("tool-1");
      expect(watchdog.isArmed).toBe(false);

      // Tool ends while the next model call is still thinking (>12s silence).
      watchdog.noteToolEnd("tool-1");
      expect(watchdog.isArmed).toBe(false);
      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS * 3);
      expect(onTimeout).not.toHaveBeenCalled();
      expect(watchdog.fired).toBe(false);

      // Once post-tool text settles, watchdog arms and fires after the full window.
      watchdog.markTextStreaming();
      watchdog.markTextSettled(true);
      expect(watchdog.isArmed).toBe(true);
      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS - 1);
      expect(onTimeout).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onTimeout).toHaveBeenCalledTimes(1);

      // Explicit settling after noteToolEnd also arms cleanly.
      const onSettlingTimeout = vi.fn();
      const settlingWatchdog = createChatFinalizationWatchdog({ onTimeout: onSettlingTimeout });
      settlingWatchdog.markTextSettled(true);
      settlingWatchdog.noteToolStart("tool-2");
      settlingWatchdog.noteToolEnd("tool-2");
      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS * 2);
      expect(onSettlingTimeout).not.toHaveBeenCalled();

      settlingWatchdog.markSettling(true);
      expect(settlingWatchdog.isArmed).toBe(true);
      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS);
      expect(onSettlingTimeout).toHaveBeenCalledTimes(1);
    });

    it("resets the countdown on meaningful progress/surface frames without firing early", () => {
      vi.useFakeTimers();
      const onTimeout = vi.fn();
      const watchdog = createChatFinalizationWatchdog({ onTimeout });

      watchdog.markTextSettled(true);
      vi.advanceTimersByTime(8_000);
      watchdog.noteProgress();

      vi.advanceTimersByTime(8_000);
      expect(onTimeout).not.toHaveBeenCalled();
      watchdog.noteProgress();

      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS - 1);
      expect(onTimeout).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(onTimeout).toHaveBeenCalledTimes(1);
    });

    it("disarms when streaming text resumes and cancels cleanly on dispose", () => {
      vi.useFakeTimers();
      const onTimeout = vi.fn();
      const watchdog = createChatFinalizationWatchdog({ onTimeout });

      watchdog.markTextSettled(true);
      vi.advanceTimersByTime(10_000);
      watchdog.markTextStreaming();
      expect(watchdog.isArmed).toBe(false);
      vi.advanceTimersByTime(20_000);
      expect(onTimeout).not.toHaveBeenCalled();

      watchdog.markTextSettled(true);
      expect(watchdog.isArmed).toBe(true);
      watchdog.dispose();
      expect(watchdog.isArmed).toBe(false);
      vi.advanceTimersByTime(AGENT_TURN_FINALIZE_WATCHDOG_MS * 2);
      expect(onTimeout).not.toHaveBeenCalled();
      expect(watchdog.fired).toBe(false);
    });
  });

  describe("workspace and client finalization contracts", () => {
    const workspace = fs.readFileSync(
      path.join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
      "utf8",
    );
    const client = fs.readFileSync(
      path.join(process.cwd(), "lib/services/agent-chat-client.ts"),
      "utf8",
    );

    it("wires the bounded finalization watchdog without showing an error banner or calling /stop", () => {
      expect(workspace).toContain("createChatFinalizationWatchdog");
      expect(workspace).toContain("AGENT_TURN_FINALIZE_WATCHDOG_REASON");
      expect(workspace).toContain("settleFromFinalizationWatchdog");

      const watchdogBlockStart = workspace.indexOf("const settleFromFinalizationWatchdog =");
      expect(watchdogBlockStart).toBeGreaterThan(0);
      const watchdogBlockEnd = workspace.indexOf("const finalizationWatchdog =", watchdogBlockStart);
      const watchdogBlock = workspace.slice(watchdogBlockStart, watchdogBlockEnd);
      expect(watchdogBlock).toContain('status: "done"');
      expect(watchdogBlock).toContain("isStreaming: false");
      expect(watchdogBlock).toContain("stoppableTurn: false");
      expect(watchdogBlock).toContain("AGENT_TURN_FINALIZE_WATCHDOG_REASON");
      expect(watchdogBlock).not.toContain("settleAssistantMessageError");

      expect(client).toContain("AGENT_TURN_FINALIZE_WATCHDOG_REASON");
      expect(client).toContain("canCompleteSettledEof");
      expect(client).toContain("completeSettledEof");
    });
  });
});
