import { DirectMessageVoiceRecorder } from "@/components/direct-messages/direct-message-voice-recorder";
import { DirectMessageVoicePlayer } from "@/components/direct-messages/direct-message-voice-player";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { act, fireEvent, render, screen, waitFor, within, type RenderResult } from "@testing-library/react";
import { expect, it, vi, type Mock } from "vitest";
import { createElement, type ReactElement } from "react";
import type { DirectMessage, DirectMessageConversation } from "@/lib/services/direct-messages-service";
import * as fileSharing from "@/lib/share/share-file";

type MediaCaseContext = {
  mocks: {
    conversation: DirectMessageConversation;
    getConversationMessages: Mock;
    getAttachment: Mock;
    morphyToast: { error: Mock };
    search: string;
    user: { uid: string; getIdToken: Mock };
  };
  visibleMessage: DirectMessage;
  renderConnectionThread: () => RenderResult;
  connectionThread: () => ReactElement;
};

// Register at the original positions inside the suite, reusing its setup and cleanup.
export function registerDirectMessageVideoCases({ mocks, visibleMessage, renderConnectionThread, connectionThread }: MediaCaseContext) {
  it("loads videos on request, retries failures, and releases URLs on reload and unmount", async () => {
    const share = vi.spyOn(fileSharing, "shareFile").mockResolvedValue("download");
    const create = vi.fn().mockReturnValueOnce("blob:first-video").mockReturnValueOnce("blob:second-video"), revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation,
      items: [{ ...visibleMessage, content: "", attachment: { kind: "video", name: "Clip.mp4", mimeType: "video/mp4", size: 24 } }],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    mocks.getAttachment.mockRejectedValueOnce(new Error("Temporary video download failure"))
      .mockResolvedValue(new Blob(["synthetic video"], { type: "video/mp4" }));
    const view = renderConnectionThread();
    const open = await screen.findByRole("button", { name: "Open video", exact: true });
    expect(mocks.getAttachment).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Video: Clip.mp4")).not.toBeInTheDocument();
    fireEvent.click(open);
    await waitFor(() => expect(mocks.morphyToast.error).toHaveBeenCalledWith("This attachment is unavailable. Try again."));
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    expect(await screen.findByLabelText("Video: Clip.mp4")).toHaveAttribute("src", "blob:first-video");
    fireEvent.click(screen.getByRole("button", { name: "Reload video", exact: true }));
    await waitFor(() => expect(screen.getByLabelText("Video: Clip.mp4")).toHaveAttribute("src", "blob:second-video"));
    expect(revoke).toHaveBeenCalledWith("blob:first-video");
    fireEvent.click(screen.getByRole("button", { name: "Download Clip.mp4", exact: true }));
    await waitFor(() => expect(share).toHaveBeenCalledWith({
      file: expect.objectContaining({ name: "Clip.mp4", type: "video/mp4" }), title: "Clip.mp4", isEffectCurrent: expect.any(Function),
    }));
    expect(screen.getByLabelText("Video: Clip.mp4")).toHaveAttribute("src", "blob:second-video");
    view.unmount();
    expect(revoke).toHaveBeenCalledWith("blob:second-video");
  });

  it.each(["owner", "conversation", "lane"] as const)("rejects a pending video after its %s changes", async (change) => {
    const create = vi.fn(), revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    mocks.search = "conversation=conversation-1";
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation,
      items: [{ ...visibleMessage, content: "", attachment: { kind: "video", name: "Clip.mp4", mimeType: "video/mp4", size: 24 } }],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    let finish!: (blob: Blob) => void;
    mocks.getAttachment.mockImplementation(() => new Promise<Blob>(resolve => { finish = resolve; }));
    const view = renderConnectionThread();
    fireEvent.click(await screen.findByRole("button", { name: "Open video", exact: true }));
    await waitFor(() => expect(mocks.getAttachment).toHaveBeenCalledOnce());
    const input = mocks.getAttachment.mock.calls[0]![0];
    if (change === "lane") fireEvent.click(screen.getByRole("tab", { name: /^Circles/ }));
    else {
      if (change === "owner") mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("second-token") };
      else mocks.search = "conversation=conversation-2";
      view.rerender(connectionThread());
    }
    expect(input.isEffectCurrent()).toBe(false);
    await act(async () => finish(new Blob(["retired video"], { type: "video/mp4" })));
    expect(create).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Video: Clip.mp4")).not.toBeInTheDocument();
    view.unmount();
  });

  it("retires video and hides attachment actions while a cached thread is reauthorized", async () => {
    const create = vi.fn().mockReturnValue("blob:private-video"), revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    const history = { conversation: mocks.conversation,
      items: [{ ...visibleMessage, content: "Cached message", attachment: { kind: "video", name: "Clip.mp4", mimeType: "video/mp4", size: 24 } }],
      canSend: true, disconnectedNotice: null, nextBefore: null };
    mocks.getConversationMessages.mockResolvedValue(history);
    mocks.getAttachment.mockResolvedValue(new Blob(["private video"], { type: "video/mp4" }));
    const view = renderConnectionThread();
    fireEvent.click(await screen.findByRole("button", { name: "Open video", exact: true }));
    expect(await screen.findByLabelText("Video: Clip.mp4")).toHaveAttribute("src", "blob:private-video");
    mocks.search = "conversation=another-thread";
    mocks.getConversationMessages.mockImplementation(() => new Promise(() => {}));
    view.rerender(connectionThread());
    expect(revoke).toHaveBeenCalledWith("blob:private-video");
    mocks.search = "person=person-1";
    let admit!: (value: unknown) => void;
    mocks.getConversationWithPerson.mockImplementation(() => new Promise(resolve => { admit = resolve; }));
    view.rerender(connectionThread());
    expect(within(screen.getByTestId("direct-message-list")).getByText("Cached message")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open video", exact: true })).toBeDisabled();
    await waitFor(() => expect(admit).toBeTypeOf("function"));
    mocks.getConversationMessages.mockResolvedValue(history);
    await act(async () => admit(history));
    expect(await screen.findByRole("button", { name: "Open video", exact: true })).toBeEnabled();
    view.unmount();
  });

}

export function registerDirectMessagePhotoPreviewCase({ renderConnectionThread }: Pick<MediaCaseContext, "renderConnectionThread">) {
  it("previews selected photos instead of filenames and releases their local URLs", async () => {
    const create = vi.fn().mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second"), revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    const view = renderConnectionThread();
    await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    const input = document.querySelector('input[accept="image/jpeg,image/png,image/webp"]')!;
    fireEvent.change(input, { target: { files: [new File(["photo"], "private-photo.png", { type: "image/png" })] } });
    expect(await screen.findByRole("img", { name: "Photo ready to send" })).toHaveAttribute("src", "blob:first");
    expect(screen.queryByText(/private-photo.png/)).not.toBeInTheDocument();
    fireEvent.change(input, { target: { files: [new File(["second"], "second.png", { type: "image/png" })] } });
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:first"));
    expect(screen.getByRole("img", { name: "Photo ready to send" })).toHaveAttribute("src", "blob:second");
    fireEvent.click(screen.getByRole("button", { name: "Remove attachment" }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:second"));
    expect(screen.queryByRole("img", { name: "Photo ready to send" })).not.toBeInTheDocument();
    view.unmount();
  });

}

export function registerDirectMessageReplyCases({ mocks, visibleMessage, renderConnectionThread }: Pick<MediaCaseContext, "mocks" | "visibleMessage" | "renderConnectionThread">) {
  it("describes attachment-only replies without revealing deleted quote text", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const original = { ...visibleMessage, content: "", attachment: { kind: "document", name: "Notes.pdf", mimeType: "application/pdf", size: 24 } };
    const reply = { ...visibleMessage, id: "reply", senderIsViewer: true, content: "Thanks",
      replyTo: { id: original.id, content: "", senderIsViewer: false, deletedForEveryoneAt: null } };
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [original, reply], canSend: true, disconnectedNotice: null, nextBefore: null });
    const view = renderConnectionThread();
    const quote = await screen.findByRole("button", { name: "Go to original message from Ankit Kumar Singh" });
    expect(quote).toHaveTextContent("Attachment");
    const row = within(screen.getByTestId("direct-message-list")).getByText("Notes.pdf").closest("article")!;
    fireEvent.keyDown(within(row).getByRole("button", { name: "Message options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reply", exact: true }));
    expect(document.querySelector('[class*="composerReplyPreview"]')).toHaveTextContent("Attachment");
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [original, { ...reply,
      replyTo: { ...reply.replyTo, content: "Deleted private text", deletedForEveryoneAt: "2026-10-06T10:02:00Z" } }], canSend: true, disconnectedNotice: null, nextBefore: null });
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(quote).toHaveTextContent("This message was deleted."));
    expect(quote).not.toHaveTextContent("Deleted private text");
    view.unmount();
  });

}

type VoiceCaseContext = {
  mocks: {
    captureStart: Mock; captureFinish: Mock; captureCancel: Mock;
    captureInstances: unknown[]; morphyToast: { error: Mock };
  };
  validVoiceWav: () => Uint8Array;
};

export function registerDirectMessageVoiceCases({ mocks, validVoiceWav }: VoiceCaseContext) {
  const recording = (durationMs = 1000) => {
    const bytes = new Uint8Array(44 + durationMs * 32);
    bytes.set(validVoiceWav().subarray(0, 44));
    const view = new DataView(bytes.buffer);
    view.setUint32(4, bytes.length - 8, true);
    view.setUint32(40, bytes.length - 44, true);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    return { audioBase64: btoa(binary), mimeType: "audio/wav" };
  };

  it("pauses without sending or advancing time, then resumes and sends all recorded audio exactly once", async () => {
    vi.useFakeTimers();
    mocks.captureFinish.mockResolvedValue(recording());
    const onRecorded = vi.fn(), onRecordingChange = vi.fn();
    const view = render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded, onRecordingChange }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Record voice message" })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Pause recording" })); });
    expect(screen.getByRole("status")).toHaveTextContent("0:01 · Paused");
    expect(onRecordingChange).toHaveBeenLastCalledWith(true);
    expect(onRecorded).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByRole("status")).toHaveTextContent("0:01 · Paused");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Resume recording" }));
      fireEvent.click(screen.getByRole("button", { name: "Resume recording" }));
    });
    expect(mocks.captureStart).toHaveBeenCalledTimes(2);
    act(() => { mocks.captureStart.mock.calls[0]![1](); mocks.captureStart.mock.calls[0]![3](); });
    expect(screen.getByRole("button", { name: "Pause recording" })).toBeEnabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByRole("status")).toHaveTextContent("0:02");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send voice message" }));
      fireEvent.click(screen.getByRole("button", { name: "Send voice message" }));
    });
    expect(onRecorded).toHaveBeenCalledOnce();
    expect(onRecorded.mock.calls[0]![0]).toMatchObject({ size: 64044, type: "audio/wav" });
    expect(mocks.captureFinish).toHaveBeenCalledTimes(2);
    expect(onRecordingChange).toHaveBeenLastCalledWith(false);
    view.unmount();
  });

  it.each(["start", "finish"])("retains earlier paused audio when a resumed segment fails to %s", async (failure) => {
    mocks.captureFinish.mockResolvedValue(recording());
    const onRecorded = vi.fn();
    const view = render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded, onRecordingChange: vi.fn() }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Record voice message" })); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Pause recording" })); });
    if (failure === "start") mocks.captureStart.mockRejectedValueOnce(new Error("Microphone unavailable"));
    else mocks.captureFinish.mockRejectedValueOnce(new Error("No audio was captured."));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Resume recording" })); });
    if (failure === "finish") await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Pause recording" })); });
    expect(screen.getByRole("status")).toHaveTextContent("0:01 · Paused");
    expect(onRecorded).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send voice message" })); });
    expect(onRecorded).toHaveBeenCalledOnce();
    expect(onRecorded.mock.calls[0]![0]).toMatchObject({ size: 32044 });
    view.unmount();
  });

  it.each(["discard", "background", "disabled", "unmount", "superseded"])("discards a late pause completion after %s", async (reason) => {
    let resolvePause!: (value: ReturnType<typeof recording>) => void;
    mocks.captureFinish.mockImplementationOnce(() => new Promise(resolve => { resolvePause = resolve; }));
    const onRecorded = vi.fn();
    const props = { disabled: false, onRecorded, onRecordingChange: vi.fn() };
    const view = render(createElement(DirectMessageVoiceRecorder, props));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Record voice message" })); });
    fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
    expect(screen.getByRole("button", { name: "Pause recording" })).toBeDisabled();
    if (reason === "discard") fireEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    else if (reason === "background") act(() => appInteractionCoordinator.handleLifecycle("background"));
    else if (reason === "disabled") view.rerender(createElement(DirectMessageVoiceRecorder, { ...props, disabled: true }));
    else if (reason === "unmount") view.unmount();
    else act(() => { appInteractionCoordinator.acquireVoiceLease({ owner: "other-recording", onRevoked: vi.fn() }).release(); });
    await act(async () => { resolvePause(recording()); });
    expect(onRecorded).not.toHaveBeenCalled();
    expect(mocks.morphyToast.error).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Voice recording" })).not.toBeInTheDocument();
    if (reason !== "unmount") view.unmount();
  });

  it.each([59000, 59999.9375])("stops resumed capture at the combined minute limit after %sms without counting pauses", async (duration) => {
    vi.useFakeTimers();
    mocks.captureFinish.mockResolvedValueOnce(recording(duration)).mockResolvedValueOnce(recording(2000));
    const onRecorded = vi.fn();
    const view = render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded, onRecordingChange: vi.fn() }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Record voice message" })); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Pause recording" })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(onRecorded).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Resume recording" })); });
    const remaining = 60000 - duration;
    if (remaining >= 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(remaining - 1); });
      expect(onRecorded).not.toHaveBeenCalled();
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(remaining >= 1 ? 1 : 2); });
    expect(onRecorded).toHaveBeenCalledOnce();
    expect(onRecorded.mock.calls[0]![0]).toMatchObject({ size: 44 + 60000 * 32 });
    expect(mocks.captureFinish).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it("never lets an old pause completion replace a new recording after Discard", async () => {
    let resolvePause!: (value: ReturnType<typeof recording>) => void;
    mocks.captureFinish.mockImplementationOnce(() => new Promise(resolve => { resolvePause = resolve; }))
      .mockResolvedValue(recording());
    const onRecorded = vi.fn();
    const view = render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded, onRecordingChange: vi.fn() }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Record voice message" })); });
    fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Record voice message" })); });
    await act(async () => { resolvePause(recording()); });
    expect(screen.getByRole("button", { name: "Pause recording" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Resume recording" })).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send voice message" })); });
    expect(onRecorded).toHaveBeenCalledOnce();
    expect(onRecorded.mock.calls[0]![0]).toMatchObject({ size: 32044 });
    view.unmount();
  });

  it.each(["resolve", "reject"])("retires a stalled microphone and ignores its late %s after a retry", async (outcome) => {
    vi.useFakeTimers();
    let resolveStart!: () => void;
    let rejectStart!: (error: Error) => void;
    mocks.captureStart.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    }));
    const onRecorded = vi.fn(), onRecordingChange = vi.fn();
    const view = render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded, onRecordingChange }));
    fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
    expect(screen.getByRole("button", { name: "Send voice message" })).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(screen.getByRole("button", { name: "Record voice message" })).toBeEnabled();
    expect(onRecordingChange).toHaveBeenLastCalledWith(false);
    expect(mocks.captureCancel).toHaveBeenCalledOnce();
    expect(mocks.morphyToast.error).toHaveBeenCalledExactlyOnceWith(
      "The microphone took too long to start. Check microphone access and try again.",
    );

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Record voice message" })); });
    expect(mocks.captureInstances).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Send voice message" })).toBeEnabled();
    await act(async () => {
      if (outcome === "resolve") resolveStart();
      else rejectStart(new Error("Late microphone failure"));
    });
    expect(screen.getByRole("button", { name: "Send voice message" })).toBeEnabled();
    expect(mocks.captureCancel).toHaveBeenCalledOnce();
    expect(mocks.morphyToast.error).toHaveBeenCalledOnce();
    expect(onRecorded).not.toHaveBeenCalled();
    view.unmount();
  });

  it.each(["cancel", "disabled", "unmount", "background"])("clears the startup deadline after %s without a delayed error", async (reason) => {
    vi.useFakeTimers();
    let resolveStart!: () => void;
    mocks.captureStart.mockImplementationOnce(() => new Promise<void>(resolve => { resolveStart = resolve; }));
    const onRecorded = vi.fn(), onRecordingChange = vi.fn();
    const props = { disabled: false, onRecorded, onRecordingChange };
    const view = render(createElement(DirectMessageVoiceRecorder, props));
    fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
    if (reason === "cancel") fireEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    else if (reason === "disabled") view.rerender(createElement(DirectMessageVoiceRecorder, { ...props, disabled: true }));
    else if (reason === "unmount") view.unmount();
    else act(() => appInteractionCoordinator.handleLifecycle("background"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
      resolveStart();
    });
    expect(mocks.captureCancel).toHaveBeenCalled();
    expect(mocks.morphyToast.error).not.toHaveBeenCalled();
    expect(onRecorded).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Voice recording" })).not.toBeInTheDocument();
    if (reason !== "unmount") view.unmount();
  });

  it("starts the duration clock only after microphone readiness and clears its startup deadline", async () => {
    vi.useFakeTimers();
    let resolveStart!: () => void;
    mocks.captureStart.mockImplementationOnce(() => new Promise<void>(resolve => { resolveStart = resolve; }));
    const view = render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded: vi.fn(), onRecordingChange: vi.fn() }));
    fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); resolveStart(); });
    expect(screen.getByRole("status")).toHaveTextContent("0:00");
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(screen.getByRole("status")).toHaveTextContent("0:06");
    expect(screen.getByRole("button", { name: "Send voice message" })).toBeEnabled();
    expect(mocks.morphyToast.error).not.toHaveBeenCalled();
    view.unmount();
  });

  it("reuses a permission-granted capture on retry and discards a late finished recording after backgrounding", async () => {
    mocks.captureStart.mockRejectedValueOnce(new Error("Microphone permission updated. Tap Talk to One to record."));
    const onRecorded = vi.fn(), onRecordingChange = vi.fn();
    render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded, onRecordingChange }));
    fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
    await waitFor(() => expect(mocks.morphyToast.error).toHaveBeenCalledWith("Microphone enabled. Tap the mic again to record."));
    fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send voice message" })).toBeEnabled());
    expect(mocks.captureInstances).toHaveLength(1);
    let finish!: (value: unknown) => void;
    mocks.captureFinish.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Send voice message" }));
    act(() => appInteractionCoordinator.handleLifecycle("background"));
    await act(async () => { finish({ audioBase64: "invalid-stale-bytes" }); });
    expect(onRecorded).not.toHaveBeenCalled();
    expect(mocks.captureCancel).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Record voice message" })).toBeEnabled();
  });

  it("never lets a pending voice download supersede a newer recording", async () => {
    let loaded!: (blob: Blob) => void;
    const loadAudio = vi.fn(() => new Promise<Blob>(resolve => { loaded = resolve; }));
    const createObjectURL = vi.fn(); vi.stubGlobal("URL", class extends URL { static createObjectURL = createObjectURL; });
    render(createElement(DirectMessageVoicePlayer, { durationMs: 1000, loadAudio }));
    fireEvent.click(screen.getByRole("button", { name: "Play voice message" }));
    const recording = appInteractionCoordinator.acquireVoiceLease({ owner: "new-recording", onRevoked: vi.fn() });
    await act(async () => { loaded({ arrayBuffer: async () => validVoiceWav().buffer } as Blob); });
    expect(recording.isCurrent()).toBe(true);
    expect(createObjectURL).not.toHaveBeenCalled();
    recording.release();
  });

  it("uses the latest playback speed after a voice download and releases playback resources", async () => {
    let loaded!: (blob: Blob) => void;
    const player = { paused: true, playbackRate: 1, src: "", pause: vi.fn(), play: vi.fn().mockResolvedValue(undefined) };
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("Audio", vi.fn(function () { return player; }));
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL = vi.fn(() => "blob:voice");
      static revokeObjectURL = revokeObjectURL;
    });
    const view = render(createElement(DirectMessageVoicePlayer, { durationMs: 1000, loadAudio: () => new Promise<Blob>(resolve => { loaded = resolve; }) }));
    fireEvent.click(screen.getByRole("button", { name: "Play voice message" }));
    fireEvent.click(screen.getByRole("button", { name: "Playback speed 1x" }));
    fireEvent.click(screen.getByRole("button", { name: "Playback speed 1.5x" }));
    await act(async () => { loaded({ arrayBuffer: async () => validVoiceWav().buffer } as Blob); });
    expect(player.play).toHaveBeenCalledOnce();
    expect(player.playbackRate).toBe(2);
    view.unmount();
    expect(player.pause).toHaveBeenCalledOnce();
    expect(player.src).toBe("");
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:voice");
  });

  it.each(["leaving the chat", "a new recording"])("stops a voice message that is still starting on %s", async (reason) => {
    const player = { paused: true, playbackRate: 1, src: "blob:voice", pause: vi.fn(), play: vi.fn(() => new Promise<void>(() => undefined)) };
    vi.stubGlobal("Audio", vi.fn(function () { return player; }));
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL = vi.fn(() => "blob:voice");
      static revokeObjectURL = revokeObjectURL;
    });
    const view = render(createElement(DirectMessageVoicePlayer, { durationMs: 1000,
      loadAudio: async () => ({ arrayBuffer: async () => validVoiceWav().buffer }) as Blob }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Play voice message" })); });
    expect(player.play).toHaveBeenCalledOnce();
    if (reason === "a new recording") {
      const recording = appInteractionCoordinator.acquireVoiceLease({ owner: "new-recording", onRevoked: vi.fn() });
      expect(player.pause).toHaveBeenCalledOnce();
      recording.release();
    }
    view.unmount();
    expect(player.pause).toHaveBeenCalled();
    expect(player.src).toBe("");
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:voice");
  });

  it("loads a voice message again after playback fails to start", async () => {
    const play = vi.fn().mockRejectedValueOnce(new Error("decode")).mockResolvedValue(undefined);
    vi.stubGlobal("Audio", vi.fn(function () { return { paused: true, playbackRate: 1, src: "", pause: vi.fn(), play }; }));
    vi.stubGlobal("URL", class extends URL { static createObjectURL = vi.fn(() => "blob:voice"); static revokeObjectURL = vi.fn(); });
    const loadAudio = vi.fn(async () => ({ arrayBuffer: async () => validVoiceWav().buffer }) as Blob);
    render(createElement(DirectMessageVoicePlayer, { durationMs: 1000, loadAudio }));
    const button = screen.getByRole("button", { name: "Play voice message" });
    await act(async () => { fireEvent.click(button); });
    await act(async () => { fireEvent.click(button); });
    expect(loadAudio).toHaveBeenCalledTimes(2);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("offers Discard while recording and keeps the granted microphone for the next recording", async () => {
    render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded: vi.fn(), onRecordingChange: vi.fn() }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Record voice message" })); });
    fireEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Record voice message" })); });
    expect(mocks.captureInstances).toHaveLength(1);
  });

  it("validates a bounded WAV before handing it to the send owner and releases the microphone", async () => {
    mocks.captureFinish.mockResolvedValue({ audioBase64: btoa(String.fromCharCode(...validVoiceWav())), mimeType: "audio/wav" });
    const onRecorded = vi.fn(), onRecordingChange = vi.fn();
    render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded, onRecordingChange }));
    fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send voice message" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send voice message" }));
    await waitFor(() => expect(onRecorded).toHaveBeenCalledOnce());
    expect(onRecorded.mock.calls[0]![0]).toMatchObject({ name: "Voice message.wav", type: "audio/wav", size: 32044 });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(onRecordingChange).toHaveBeenLastCalledWith(false);
    expect(mocks.captureCancel).toHaveBeenCalled();
  });

  it("returns to idle without sending when the microphone ends unexpectedly", async () => {
    const onRecorded = vi.fn();
    render(createElement(DirectMessageVoiceRecorder, { disabled: false, onRecorded, onRecordingChange: vi.fn() }));
    fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send voice message" })).toBeEnabled());
    act(() => mocks.captureStart.mock.calls[0]![3]());
    expect(screen.getByRole("button", { name: "Record voice message" })).toBeEnabled();
    expect(mocks.morphyToast.error).toHaveBeenCalledWith("The microphone disconnected. Record your message again.");
    expect(onRecorded).not.toHaveBeenCalled();
    expect(mocks.captureFinish).not.toHaveBeenCalled();
  });

  it("routes permission retry through resume after a denied pause, preserves captured audio, and clears the notice on discard", async () => {
    const segmentBase64 = btoa(String.fromCharCode(...validVoiceWav()));
    mocks.captureFinish.mockResolvedValue({ audioBase64: segmentBase64, mimeType: "audio/wav" });
    mocks.captureStart
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Microphone permission denied"))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Microphone permission denied"));

    const onRecorded = vi.fn();
    let latestNotice: { message: string; retry: () => void; dismiss: () => void } | null = null;
    const onPermissionNotice = vi.fn((notice) => { latestNotice = notice; });
    render(createElement(DirectMessageVoiceRecorder, {
      disabled: false,
      onRecorded,
      onRecordingChange: vi.fn(),
      onPermissionNotice,
    }));

    // Start, capture first segment, and pause.
    fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Pause recording" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Resume recording" })).toBeEnabled());

    // Resume hits permission denial; recording stays paused with captured audio preserved.
    fireEvent.click(screen.getByRole("button", { name: "Resume recording" }));
    await waitFor(() => expect(latestNotice).not.toBeNull());
    expect(screen.getByRole("button", { name: "Resume recording" })).toBeEnabled();

    // Retry routes through resume and appends to previously captured audio.
    await act(async () => { latestNotice!.retry(); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send voice message" })).toBeEnabled());
    expect(latestNotice).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send voice message" }));
    await waitFor(() => expect(onRecorded).toHaveBeenCalledOnce());
    // Two 1-second 16kHz PCM16 segments concatenated: 44-byte WAV header + 2 * 32000 bytes = 64044 bytes.
    expect(onRecorded.mock.calls[0]![0]).toMatchObject({ name: "Voice message.wav", type: "audio/wav", size: 64044 });

    // Start another recording, pause, trigger denied resume, and verify Discard clears the permission notice.
    fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Pause recording" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Resume recording" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Resume recording" }));
    await waitFor(() => expect(latestNotice).not.toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    expect(latestNotice).toBeNull();
    expect(screen.getByRole("button", { name: "Record voice message" })).toBeEnabled();
  });

}
