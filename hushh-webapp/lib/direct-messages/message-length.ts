import type { ClipboardEvent, FormEvent } from "react";
import { DIRECT_MESSAGE_MAX_LENGTH } from "./limits";

export function messageLimitFeedback(limit = DIRECT_MESSAGE_MAX_LENGTH): string {
  return `${limit.toLocaleString()}-character limit. Your text wasn’t changed.`;
}

export function messageInsertionFits(input: HTMLTextAreaElement, text: string, limit = DIRECT_MESSAGE_MAX_LENGTH): boolean {
  return input.value.length - (input.selectionEnd - input.selectionStart) + text.length <= limit;
}

export function guardMessagePaste(event: ClipboardEvent<HTMLTextAreaElement>, reject: (message: string) => void, limit = DIRECT_MESSAGE_MAX_LENGTH) {
  const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
  if (!messageInsertionFits(event.currentTarget, text, limit)) {
    event.preventDefault();
    reject(`Paste not added. ${messageLimitFeedback(limit)}`);
  }
}

export function guardMessageTyping(event: FormEvent<HTMLTextAreaElement> & { data?: string | null }, reject: (message: string) => void, limit = DIRECT_MESSAGE_MAX_LENGTH) {
  const native = event.nativeEvent as InputEvent;
  // IME owns pre-edit; the caller checks the complete committed value onChange.
  if (native.isComposing || native.type === "compositionend") return;
  const text = event.data ?? native.data ?? (native.inputType === "insertLineBreak" ? "\n" : null);
  if (text && !messageInsertionFits(event.currentTarget, text, limit)) {
    event.preventDefault();
    reject(messageLimitFeedback(limit));
  }
}

export function messageLengthLabel(length: number, limit = DIRECT_MESSAGE_MAX_LENGTH): string {
  return `${length.toLocaleString()}/${limit.toLocaleString()}${length >= limit ? " · Character limit reached" : ""}`;
}
