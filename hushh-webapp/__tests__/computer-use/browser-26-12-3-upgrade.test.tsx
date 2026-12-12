// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { useEffect, useRef } from "react";
import {
  snapAutoFitViewport,
  useAutoFitBrowserViewport,
} from "@/components/computer-use/computer-use-viewport";
import {
  WorkspaceSplitPaneDock,
  WorkspaceSplitPaneProvider,
  useWorkspaceSplitPaneHost,
} from "@/components/computer-use/workspace-split-pane";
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

  it("streams cursor_meta + focused_input feedback and sends non-mutating hover probes over WebSocket", async () => {
    const sent: string[] = [];
    let hoverSend: ((x: number, y: number) => void) | null = null;

    class FakeHoverSocket {
      binaryType = "blob";
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(_url: string) {
        queueMicrotask(() => {
          this.onopen?.();
          hoverSend?.(412, 228);
          this.onmessage?.({
            data: JSON.stringify({
              type: "cursor_meta",
              cursor: "text",
              focused_input: { x: 400, y: 210, width: 260, height: 38, kind: "text" },
            }),
          } as MessageEvent);
          this.onmessage?.({
            data: JSON.stringify({
              type: "frame_meta",
              sequence: 4,
              width: 1280,
              height: 720,
              control_epoch: 2,
              cursor: "text",
              focused_input: { x: 400, y: 210, width: 260, height: 38, kind: "text" },
            }),
          } as MessageEvent);
          const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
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
    const metas: unknown[] = [];
    await streamBrowserFramesOverWebSocket({
      wsUrl: "wss://sandbox.hussh.si/u/pod_1/api/one/pod/browser/tasks/browser_1/stream",
      token: "Bearer tok",
      binding: BINDING,
      signal: new AbortController().signal,
      onFrame: (f) => frames.push(f),
      onMeta: (m) => metas.push(m),
      onHoverSender: (fn) => {
        hoverSend = fn;
      },
      WebSocketCtor: FakeHoverSocket as unknown as typeof WebSocket,
    });

    expect(JSON.parse(sent[1]!)).toEqual({ type: "hover", x: 412, y: 228 });
    expect(frames[0]?.cursor).toBe("text");
    expect(frames[0]?.focusedInput).toEqual({
      x: 400,
      y: 210,
      width: 260,
      height: 38,
      kind: "text",
    });
    expect(metas).toHaveLength(2);
  });

  it("clears an open browser split-pane when switching to New Chat ('draft') while preserving draft-to-conversation promotion", () => {
    function RegisterOnce({ active }: { active: boolean }) {
      const host = useWorkspaceSplitPaneHost();
      useEffect(() => {
        if (active) {
          host?.setPane({
            id: "browser_main_1",
            render: () => <div data-testid="pinned-browser-pane">Main Browser</div>,
          });
        }
      }, [active, host]);
      return null;
    }

    const { rerender } = render(
      <WorkspaceSplitPaneProvider scopeKey="conv_main">
        <RegisterOnce active />
        <WorkspaceSplitPaneDock />
      </WorkspaceSplitPaneProvider>,
    );
    expect(screen.getByTestId("pinned-browser-pane")).toBeInTheDocument();

    // Switching from Main Chat ("conv_main") to New Chat ("draft") unpins immediately.
    rerender(
      <WorkspaceSplitPaneProvider scopeKey="draft">
        <RegisterOnce active={false} />
        <WorkspaceSplitPaneDock />
      </WorkspaceSplitPaneProvider>,
    );
    expect(screen.queryByTestId("pinned-browser-pane")).toBeNull();

    // Launching on "draft" and promoting "draft" -> "conv_new" keeps the pane open.
    rerender(
      <WorkspaceSplitPaneProvider scopeKey="draft">
        <RegisterOnce active />
        <WorkspaceSplitPaneDock />
      </WorkspaceSplitPaneProvider>,
    );
    expect(screen.getByTestId("pinned-browser-pane")).toBeInTheDocument();

    rerender(
      <WorkspaceSplitPaneProvider scopeKey="conv_new">
        <RegisterOnce active={false} />
        <WorkspaceSplitPaneDock />
      </WorkspaceSplitPaneProvider>,
    );
    expect(screen.getByTestId("pinned-browser-pane")).toBeInTheDocument();
  });

  it("streams live JPEG screencast frames, interactive_regions hit-map, and bidirectional WebSocket input_ack", async () => {
    const sent: string[] = [];
    let inputSend:
      | ((action: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>)
      | null = null;
    let ackPromise: Promise<unknown> | null = null;

    class FakeScreencastSocket {
      binaryType = "blob";
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(_url: string) {
        queueMicrotask(() => {
          this.onopen?.();
          ackPromise =
            inputSend?.(
              { operation: "click", x: 420, y: 48, sequence: 4, control_epoch: 2 },
              new AbortController().signal,
            ) ?? null;
          this.onmessage?.({
            data: JSON.stringify({
              type: "frame_meta",
              mime: "image/jpeg",
              screencast_seq: 11,
              sequence: 4,
              width: 1280,
              height: 720,
              control_epoch: 2,
              interactive_regions: [
                {
                  x: 360,
                  y: 28,
                  width: 480,
                  height: 42,
                  cursor: "text",
                  input_kind: "search",
                },
                {
                  x: 850,
                  y: 28,
                  width: 48,
                  height: 42,
                  cursor: "pointer",
                  input_kind: null,
                },
              ],
            }),
          } as MessageEvent);
          const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
          this.onmessage?.({ data: jpeg.buffer } as MessageEvent);
        });
      }
      send(data: string) {
        sent.push(data);
        const parsed = JSON.parse(data) as { type?: string; req_id?: string };
        if (parsed.type === "input" && parsed.req_id) {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: "input_ack",
                req_id: parsed.req_id,
                snapshot: { next_sequence: 5, control_epoch: 2, revision: 9 },
              }),
            } as MessageEvent);
            this.readyState = 3;
            this.onclose?.();
          });
        }
      }
      close() {
        this.readyState = 3;
      }
    }

    const frames: ComputerUseFrame[] = [];
    await streamBrowserFramesOverWebSocket({
      wsUrl: "wss://sandbox.hussh.si/u/pod_1/api/one/pod/browser/tasks/browser_1/stream",
      token: "Bearer tok",
      binding: BINDING,
      signal: new AbortController().signal,
      onFrame: (f) => frames.push(f),
      onInputSender: (fn) => {
        inputSend = fn;
      },
      WebSocketCtor: FakeScreencastSocket as unknown as typeof WebSocket,
    });

    expect(await ackPromise).toEqual({ next_sequence: 5, control_epoch: 2, revision: 9 });
    expect(frames).toHaveLength(1);
    expect(frames[0]?.mimeType).toBe("image/jpeg");
    expect(frames[0]?.screencastSeq).toBe(11);
    expect(frames[0]?.interactiveRegions).toEqual([
      { x: 360, y: 28, width: 480, height: 42, cursor: "text", inputKind: "search" },
      { x: 850, y: 28, width: 48, height: 42, cursor: "pointer" },
    ]);
  });
});
