import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailReminderPrompt } from "@/components/gmail/mail-reminder-prompt";
import {
  installOneLocationNotificationSound,
  ringingMailReminders,
  startMailReminderAlarm,
  stopMailReminderAlarm,
} from "@/lib/one-location/notification-sound";

import { reminderSoundOn, setReminderSoundOn } from "../mail-reminder-sound";

let tones: Array<{ start: ReturnType<typeof vi.fn> }>;
let audioState: "running" | "suspended";
let release: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  tones = [];
  audioState = "running";
  window.localStorage.clear();
  vi.stubGlobal(
    "AudioContext",
    class {
      get state() {
        return audioState;
      }
      currentTime = 0;
      destination = {};
      close = vi.fn().mockResolvedValue(undefined);
      resume = vi.fn().mockResolvedValue(undefined);
      createOscillator() {
        const tone = {
          frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          onended: null,
        };
        tones.push(tone);
        return tone;
      }
      createGain() {
        return { gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
      }
    },
  );
  release = installOneLocationNotificationSound();
});

afterEach(() => {
  cleanup();
  stopMailReminderAlarm();
  release();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a waiting reminder rings until it is answered", () => {
  it("rings once at once, then on a gentle interval, and never twice for the same reminder", () => {
    startMailReminderAlarm("task:rem-1");
    startMailReminderAlarm("task:rem-1");
    expect(tones).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(2500));
    expect(tones).toHaveLength(2);
    expect(ringingMailReminders()).toEqual(["task:rem-1"]);
  });

  it("stops one reminder without silencing another, and stops all when asked", () => {
    startMailReminderAlarm("a");
    startMailReminderAlarm("b");
    stopMailReminderAlarm("a");
    expect(ringingMailReminders()).toEqual(["b"]);
    const before = tones.length;
    act(() => void vi.advanceTimersByTime(2500));
    expect(tones.length).toBe(before + 1);
    stopMailReminderAlarm();
    act(() => void vi.advanceTimersByTime(60_000));
    expect(tones.length).toBe(before + 1);
  });

  it("stops by itself after a minute rather than ringing for ever", () => {
    startMailReminderAlarm("long");
    act(() => void vi.advanceTimersByTime(10 * 60_000));
    expect(tones).toHaveLength(12);
    expect(ringingMailReminders()).toEqual([]);
  });

  it("keeps trying while the browser holds audio suspended, and rings once a tap unlocks it", () => {
    audioState = "suspended";
    startMailReminderAlarm("late");
    act(() => void vi.advanceTimersByTime(5000));
    expect(tones).toHaveLength(0);
    audioState = "running";
    act(() => void vi.advanceTimersByTime(2500));
    expect(tones).toHaveLength(1);
  });
});

describe("the reminder prompt", () => {
  const items = [
    { key: "t1:r1", title: "Atlas demo" },
    { key: "t2:r2", title: "Send the deck" },
  ];
  const noop = () => undefined;
  const prompt = (rows: typeof items) => (
    <MailReminderPrompt items={rows} onOpen={noop} onSnooze={() => Promise.resolve()} onDismiss={noop} />
  );

  it("rings one alarm for each waiting reminder, not one for each render", () => {
    const { rerender } = render(prompt(items));
    expect(ringingMailReminders().sort()).toEqual(["t1:r1", "t2:r2"]);
    const rung = tones.length;
    rerender(prompt([...items]));
    expect(tones.length).toBe(rung);
  });

  it("stops the alarm of the reminder that was opened, snoozed or dismissed, and keeps the other's", () => {
    const { rerender } = render(prompt(items));
    rerender(prompt([items[1]!]));
    expect(ringingMailReminders()).toEqual(["t2:r2"]);
    rerender(prompt([]));
    expect(ringingMailReminders()).toEqual([]);
  });

  it("goes quiet when the prompt leaves the screen, as it does when the vault locks", () => {
    const { unmount } = render(prompt(items));
    expect(ringingMailReminders()).toHaveLength(2);
    unmount();
    expect(ringingMailReminders()).toEqual([]);
  });

  it("is on until the owner mutes it, and mutes every alarm at once", () => {
    render(prompt(items));
    expect(reminderSoundOn()).toBe(true);
    expect(screen.getByTestId("reminder-prompt-sound")).toHaveTextContent("Sound on");
    fireEvent.click(screen.getByTestId("reminder-prompt-sound"));
    expect(reminderSoundOn()).toBe(false);
    expect(screen.getByTestId("reminder-prompt-sound")).toHaveTextContent("Sound off");
    expect(ringingMailReminders()).toEqual([]);
    fireEvent.click(screen.getByTestId("reminder-prompt-sound"));
    expect(ringingMailReminders()).toHaveLength(2);
  });

  it("does not ring at all for an owner who muted it earlier", () => {
    setReminderSoundOn(false);
    render(prompt(items));
    expect(ringingMailReminders()).toEqual([]);
    expect(tones).toHaveLength(0);
    // The reminder itself is still on screen: sound is only added to it.
    expect(screen.getAllByTestId("reminder-prompt-row")).toHaveLength(2);
  });
});
