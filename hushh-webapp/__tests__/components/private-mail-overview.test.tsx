/**
 * The private mailbox's Overview shows Recent mail by itself, opens an email from its own
 * text, and asks for the summary beside it, so a model that is down never hides an email.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PrivateMailOverview } from "@/components/gmail/private-mail-overview";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

const service = vi.hoisted(() => ({
  recent: vi.fn(),
  search: vi.fn(),
  open: vi.fn(),
  summary: vi.fn(),
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: service }));
const session = vi.hoisted(() => ({
  brief: undefined,
  briefUpdating: false,
  briefError: false,
  retryBrief: () => undefined,
  recentRows: undefined,
  recentScope: "scope",
  rememberRecent: () => undefined,
}));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => session }));
vi.mock("@/components/gmail/mail-brief-panel", () => ({
  MailBriefPanel: () => <div data-testid="brief-stub" />,
}));

const source = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const rows = {
  items: [
    { source: source("one"), subject: "Estimate for shelving", sender: "Sharukhan" },
    { source: source("two"), subject: "Phone link changed on One", sender: "One" },
  ],
};
const opened = {
  subject: "Estimate for shelving",
  sender: "Sharukhan",
  body: "The shelving estimate is ready.",
  body_truncated: false,
  files: [],
};
const mailbox = { accountId: "acct", credentialId: "cred", email: "me@example.com" } as unknown as PrivateMailAccount;

function mount() {
  return render(
    <PrivateMailOverview
      mailbox={mailbox}
      onDraft={vi.fn()}
      onOpenFollowups={vi.fn()}
      onOpenReceipt={vi.fn()}
      onReconnect={vi.fn()}
      onUnlock={vi.fn()}
    />,
  );
}

beforeEach(() => {
  Object.values(service).forEach((fn) => fn.mockReset());
  service.recent.mockResolvedValue(rows);
  service.open.mockResolvedValue(opened);
  service.summary.mockResolvedValue({ ...opened, summary: "Sharukhan sent the shelving estimate." });
});
afterEach(cleanup);

describe("Recent mail", () => {
  it("is on the Overview without opening anything, and the old toggle is gone", async () => {
    mount();
    expect(await screen.findByText("Estimate for shelving")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Recent mail" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Search mail" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /search and recent mail/i })).toBeNull();
    expect(service.recent).toHaveBeenCalledTimes(1);
  });

  it("tries a dropped read again before it says anything", async () => {
    service.recent.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(rows);
    mount();
    expect(await screen.findByText("Estimate for shelving", {}, { timeout: 3000 })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(service.recent).toHaveBeenCalledTimes(2);
  });

  it("asks the owner to try again only after the quiet tries are used", async () => {
    service.recent.mockRejectedValue(new Error("unavailable"));
    mount();
    expect(await screen.findByRole("alert", {}, { timeout: 5000 })).toHaveTextContent("Couldn’t load mail.");
    expect(service.recent).toHaveBeenCalledTimes(3);
    service.recent.mockResolvedValue(rows);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Estimate for shelving")).toBeVisible();
  });
});

describe("opening an email", () => {
  it("shows the email and the summary beside it", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /Estimate for shelving/ }));
    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("The shelving estimate is ready.");
    expect(await screen.findByTestId("brief-summary")).toHaveTextContent("Sharukhan sent the shelving estimate.");
  });

  it("still shows the email when the summary fails", async () => {
    service.summary.mockRejectedValue(new Error("model unavailable"));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /Estimate for shelving/ }));
    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("The shelving estimate is ready.");
    await waitFor(() => expect(service.summary).toHaveBeenCalled(), { timeout: 4000 });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens the same email again without reading it again", async () => {
    mount();
    const row = await screen.findByRole("button", { name: /Estimate for shelving/ });
    fireEvent.click(row);
    expect(await screen.findByTestId("brief-message-body")).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: /close/i }));
    await waitFor(() => expect(screen.queryByTestId("brief-message-body")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /Estimate for shelving/ }));
    expect(await screen.findByTestId("brief-message-body")).toBeVisible();
    expect(service.open).toHaveBeenCalledTimes(1);
    expect(service.summary).toHaveBeenCalledTimes(1);
  });
});
