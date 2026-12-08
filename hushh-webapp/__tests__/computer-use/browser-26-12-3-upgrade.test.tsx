// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { useRef } from "react";
import {
  snapAutoFitViewport,
  useAutoFitBrowserViewport,
} from "@/components/computer-use/computer-use-viewport";
import type { ComputerUseTaskController } from "@/lib/computer-use/task-controller";
import { parseComputerUseSnapshot } from "@/lib/computer-use/direct-transport";
import {
  PAUSE_REASON_COPY,
  isComputerUsePauseReason,
  normalizeStreamTabs,
  streamBrowserFramesOverWebSocket,
} from "@/lib/computer-use/ws-frame-stream";
import type { ComputerUseBinding, ComputerUseFrame } from "@/lib/computer-use/contracts";

const BINDING: ComputerUseBinding = {
  ownerId: "owner_1",
  podId: "pod_1",
  incarnation: "inc_1",
  taskId: "browser_0123456789abcdef0123456789abcdef",
  environment: "development",
};

describe("26.12.3 Sandbox Browser frontend WS stream, pause reasons & snapshot parsing", () => {
  it("parses typed pause_reason and linked_request_id and rejects invalid values", () => {
    const parsed = parseComputerUseSnapshot(
      {
        binding: {
          owner_id: BINDING.ownerId,
          pod_id: BINDING.podId,
          incarnation: BINDING.incarnation,
          task_id: BINDING.taskId,
          environment: BINDING.environment,
        },
        phase: "needs_owner",
        control_owner: "owner",
        control_epoch: 2,
        next_sequence: 4,
        revision: 5,
        capability: { available: true },
        pause_reason: "captcha_challenge",
        linked_request_id: "req_12345678",
      },
      BINDING,
    );
    expect(parsed.pauseReason).toBe("captcha_challenge");
    expect(parsed.linkedRequestId).toBe("req_12345678");
    expect(isComputerUsePauseReason("mfa_required")).toBe(true);
    expect(PAUSE_REASON_COPY.captcha_challenge.title).toContain("Human verification");

    expect(() =>
      parseComputerUseSnapshot(
        {
          binding: {
            owner_id: BINDING.ownerId,
            pod_id: BINDING.podId,
            incarnation: BINDING.incarnation,
            task_id: BINDING.taskId,
            environment: BINDING.environment,
          },
          phase: "needs_owner",
          control_owner: "owner",
          control_epoch: 2,
          next_sequence: 4,
          revision: 5,
          capability: { available: true },
          pause_reason: "invalid_reason",
        },
        BINDING,
      ),
    ).toThrow("BROWSER_RESPONSE_REFUSED");
  });

  it("streams auth handshake, JSON frame_meta, and binary PNG frames over WebSocket", async () => {
    const sent: string[] = [];
    class FakeWebSocket {
      binaryType = "blob";
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
          this.onmessage?.({
            data: JSON.stringify({
              type: "frame_meta",
              sequence: 3,
              width: 1280,
              height: 720,
              control_epoch: 2,
              pause_reason: "login_required",
              tabs: [{ tab_id: "tab_1", url: "https://example.com/", title: "Ex", active: true }],
            }),
          } as MessageEvent);
          const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
          this.onmessage?.({ data: png.buffer } as MessageEvent);
          this.readyState = 3;
          this.onclose?.();
        });
      }
      send(data: string) {
        sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }

    const frames: ComputerUseFrame[] = [];
    const onMeta = vi.fn();
    const ac = new AbortController();
    const hadFrames = await streamBrowserFramesOverWebSocket({
      wsUrl: "wss://sandbox.hussh.si/u/pod_1/api/one/pod/browser/tasks/browser_1/stream",
      token: "Bearer tok",
      binding: BINDING,
      signal: ac.signal,
      onFrame: (frame) => frames.push(frame),
      onMeta,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket,
    });

    expect(hadFrames).toBe(true);
    expect(JSON.parse(sent[0]!)).toEqual({
      type: "auth",
      token: "Bearer tok",
      incarnation: "inc_1",
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]?.sequence).toBe(3);
    expect(frames[0]?.width).toBe(1280);
    expect(normalizeStreamTabs(onMeta.mock.calls[0]?.[0]?.tabs)).toEqual([
      { tabId: "tab_1", url: "https://example.com/", title: "Ex", active: true },
    ]);
  });

  it("snaps auto-fit viewports to 16px multiples and resizes live owner sessions without interrupting input", async () => {
    expect(snapAutoFitViewport(846, 812)).toEqual({ width: 848, height: 816 });
    expect(snapAutoFitViewport(120, 100)).toEqual({ width: 320, height: 240 });
    expect(snapAutoFitViewport(2400, 1600)).toEqual({ width: 1920, height: 1080 });

    vi.useFakeTimers();
    try {
      const inputMock = vi.fn().mockResolvedValue(undefined);
      const fakeController = {
        getSnapshot: () => ({
          verified: true,
          pending: false,
          controlling: false,
          snapshot: {
            controlOwner: "owner",
            viewport: { width: 1280, height: 720 },
            review: null,
            credentialEntryActive: false,
          },
        }),
        input: inputMock,
      } as unknown as ComputerUseTaskController;

      const interacting = { current: true };
      function Harness() {
        const ref = useRef<HTMLDivElement | null>(null);
        useAutoFitBrowserViewport({
          controller: fakeController,
          surface: ref,
          enabled: true,
          mode: "auto",
          interactingRef: interacting,
        });
        return <div ref={ref} data-testid="pane" />;
      }

      const rectSpy = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockReturnValue({
          width: 846,
          height: 812,
          top: 0,
          left: 0,
          right: 846,
          bottom: 812,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        });
      render(<Harness />);
      await vi.advanceTimersByTimeAsync(300);
      expect(inputMock).not.toHaveBeenCalled();

      interacting.current = false;
      await vi.advanceTimersByTimeAsync(400);
      expect(inputMock).toHaveBeenCalledTimes(1);
      expect(inputMock).toHaveBeenCalledWith({
        operation: "resize",
        width: 848,
        height: 816,
      });
      rectSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
