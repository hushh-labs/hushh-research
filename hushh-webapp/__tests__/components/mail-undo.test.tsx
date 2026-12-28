import { act, cleanup, render, screen } from "@testing-library/react";
import { Toaster } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { nativeFeedbackToast } from "@/lib/capacitor/native-feedback";
import { dismissWithUndo } from "@/components/gmail/mail-undo";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const dismiss = (text: string) => dismissWithUndo(text, { hide: vi.fn(), show: vi.fn(), remove: async () => undefined, restore: async () => undefined });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("keeps each Undo on screen for its full time, also when another came just before", async () => {
  render(<Toaster duration={3600} visibleToasts={1} />);
  await act(async () => { dismiss("First"); });
  await pass(8_000);
  expect(screen.getByText("First")).toBeInTheDocument();
  await act(async () => { dismiss("Second"); });
  await pass(9_000);
  expect(screen.queryByText("First")).toBeNull();
  expect(screen.getByText("Second")).toBeInTheDocument();
  await pass(2_000);
  expect(screen.queryByText("Second")).toBeNull();
});

it("goes through the notices the iPhone app can show, with the Undo it knows", () => {
  const notice = vi.spyOn(nativeFeedbackToast, "noticeText");
  dismiss("Third");
  expect(notice).toHaveBeenCalledExactlyOnceWith("Third", expect.objectContaining({
    id: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/), action: expect.objectContaining({ token: "undo-feed-removal", label: "Undo" }),
  }));
  notice.mockRestore();
});
