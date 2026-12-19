import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatTasksAvailable } from "@/lib/agent/chat-tasks-availability";

describe("chatTasksAvailable", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED;
    delete process.env.NEXT_PUBLIC_APP_ENV;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("defaults to false on localhost/development when not explicitly enabled", () => {
    expect(chatTasksAvailable()).toBe(false);
  });

  it("returns true on localhost only when explicitly opted in via NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED=1", () => {
    process.env.NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED = "1";
    expect(chatTasksAvailable()).toBe(true);
  });
});
