import {
  InteractiveSettlementProbe,
  OrdinarySignOutProbe,
  SessionProbe,
  cleanupWebAuthMocks,
  mocks,
  resetWebAuthMocks,
} from "./fixtures/auth-context-web-harness";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthProvider } from "@/lib/firebase/auth-context";
import {
  clearInAppChatSelection,
  isInAppNewChatSelected,
  rememberInAppChat,
  selectedInAppChat,
} from "@/lib/agent/in-app-chat-selection";

const ACTIVE_CHAT_ID = "13230b09-0345-453a-b126-b5a5cb2d57dd";

describe("AuthProvider chat screen continuity across refresh, sign-out, and fresh login", () => {
  beforeEach(() => {
    resetWebAuthMocks();
    clearInAppChatSelection();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    clearInAppChatSelection();
    window.sessionStorage.clear();
    cleanupWebAuthMocks();
  });

  it("preserves the active chat selection during passive session restore (page refresh)", async () => {
    rememberInAppChat("account-owner", ACTIVE_CHAT_ID);
    render(
      <AuthProvider>
        <SessionProbe />
      </AuthProvider>,
    );
    await screen.findByText("Vault content for account-owner");
    expect(selectedInAppChat("account-owner")).toBe(ACTIVE_CHAT_ID);
    expect(isInAppNewChatSelected("account-owner")).toBe(false);
  });

  it("selects a fresh new chat screen after interactive sign-in", async () => {
    rememberInAppChat("account-owner", ACTIVE_CHAT_ID);
    render(
      <AuthProvider>
        <SessionProbe />
        <InteractiveSettlementProbe />
      </AuthProvider>,
    );
    await screen.findByText("Vault content for account-owner");
    expect(selectedInAppChat("account-owner")).toBe(ACTIVE_CHAT_ID);

    fireEvent.click(screen.getByText("Complete interactive sign-in"));
    await waitFor(() => expect(isInAppNewChatSelected("account-owner")).toBe(true));
    expect(selectedInAppChat("account-owner")).toBeNull();
  });

  it("clears selection on sign-out and starts on fresh new chat when signing in again", async () => {
    rememberInAppChat("account-owner", ACTIVE_CHAT_ID);
    const view = render(
      <AuthProvider>
        <SessionProbe />
        <OrdinarySignOutProbe />
        <InteractiveSettlementProbe />
      </AuthProvider>,
    );
    await screen.findByText("Vault content for account-owner");

    fireEvent.click(screen.getByText("Leave profile"));
    await waitFor(() => expect(mocks.replaceDocument).toHaveBeenCalled());
    expect(selectedInAppChat("account-owner")).toBeNull();
    expect(isInAppNewChatSelected("account-owner")).toBe(false);
    view.unmount();

    // Simulate returning to sign in again in the app.
    resetWebAuthMocks();
    render(
      <AuthProvider>
        <SessionProbe />
        <InteractiveSettlementProbe />
      </AuthProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByText("Complete interactive sign-in"));
    });
    await waitFor(() => expect(isInAppNewChatSelected("account-owner")).toBe(true));
    expect(selectedInAppChat("account-owner")).toBeNull();
  });
});
